// Real Chromium check (2026-12-12, Gary-approved): adding the front, back and serial close-up photos must never widen
// the page or shrink the Identify button. Reported on iPhone: after adding a serial close-up, the page zoomed out and
// the Identify button became tiny, because the close-up preview had no size limit (a phone photo showed at full size).
// Phone, small phone and desktop viewports; portrait, landscape and very large photos. No AI or network calls.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {chromium, devices} from 'playwright';

const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
const server=createServer((req,res)=>{
 if(req.url==='/api/public-config'){res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({enabled:false}));return;}
 if(req.url==='/'||req.url==='/index.html'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});res.end(html);return;}
 res.writeHead(404);res.end('Not found');
});
server.listen(0,'127.0.0.1');await once(server,'listening');
const origin='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({headless:true,args:['--no-sandbox'],...(process.env.GV_CHROME_PATH?{executablePath:process.env.GV_CHROME_PATH}:{})});

// Real-size test images drawn in the browser (plain colour; no card content), returned as JPEG bytes.
async function makeJpeg(page,w,h){
 const b64=await page.evaluate(async([w,h])=>{const c=document.createElement('canvas');c.width=w;c.height=h;const x=c.getContext('2d');
  x.fillStyle='#b4a090';x.fillRect(0,0,w,h);x.fillStyle='#223';x.fillRect(w*0.1,h*0.1,w*0.2,h*0.05);
  const blob=await new Promise(r=>c.toBlob(r,'image/jpeg',0.5));const buf=new Uint8Array(await blob.arrayBuffer());
  let s='';for(const v of buf)s+=String.fromCharCode(v);return btoa(s);},[w,h]);
 return Buffer.from(b64,'base64');
}
async function measure(page){
 return page.evaluate(()=>{const b=document.getElementById('scanButton').getBoundingClientRect();
  const r=(id)=>{const e=document.getElementById(id);return e?Math.round(e.getBoundingClientRect().width):0;};
  return {viewport:window.innerWidth,docWidth:document.documentElement.scrollWidth,bodyWidth:document.body.scrollWidth,
   button:Math.round(b.width),buttonHeight:Math.round(b.height),front:r('preview'),back:r('backPreview'),serial:r('serialPreview')};});
}

const profiles=[['iPhone 13',devices['iPhone 13']],['iPhone SE',devices['iPhone SE']],['desktop',{viewport:{width:1280,height:900}}]];
const photos=[['portrait 3024x4032',3024,4032],['landscape 4032x3024',4032,3024],['very large 6000x8000',6000,8000]];
const errors=[];
try{
 for(const [name,profile] of profiles){
  const ctx=await browser.newContext(profile);const page=await ctx.newPage();page.on('pageerror',e=>errors.push(e.message));
  await page.goto(origin,{waitUntil:'domcontentloaded'});
  const start=await measure(page);
  assert.equal(start.docWidth,start.viewport,`${name}: page starts at the screen width`);
  for(const [label,w,h] of photos){
   const jpg=await makeJpeg(page,w,h);
   await page.setInputFiles('#imageUpload',{name:'front.jpg',mimeType:'image/jpeg',buffer:jpg});
   await page.setInputFiles('#backImageUpload',{name:'back.jpg',mimeType:'image/jpeg',buffer:jpg});
   await page.evaluate(()=>{document.getElementById('serialDetails').open=true;});
   await page.setInputFiles('#serialUpload',{name:'serial.jpg',mimeType:'image/jpeg',buffer:jpg});
   await page.waitForFunction(()=>['preview','backPreview','serialPreview'].every(id=>{const e=document.getElementById(id);return e.complete&&e.naturalWidth>0;}),null,{timeout:15000});
   const m=await measure(page);
   const tag=`${name}, ${label}`;
   assert.equal(m.docWidth,m.viewport,`${tag}: page must not get wider than the screen (got ${m.docWidth} > ${m.viewport})`);
   assert.ok(m.bodyWidth<=m.viewport,`${tag}: body must not overflow`);
   assert.equal(m.button,start.button,`${tag}: Identify button keeps its width (${m.button} vs ${start.button})`);
   assert.ok(m.buttonHeight>=30,`${tag}: Identify button stays tall enough to tap`);
   assert.ok(m.serial>0&&m.serial<=m.viewport,`${tag}: close-up preview is shown and fits (${m.serial}px)`);
   assert.ok(m.back<=m.viewport&&m.front<=m.viewport,`${tag}: front/back previews fit`);
   // The Identify button can be reached and is fully on screen once scrolled to.
   await page.locator('#scanButton').scrollIntoViewIfNeeded();
   const box=await page.locator('#scanButton').boundingBox();
   assert.ok(box&&box.x>=0&&box.x+box.width<=m.viewport+1,`${tag}: Identify button fully inside the screen`);
  }
  await ctx.close();
 }
 assert.deepEqual(errors,[],'no page errors');
 console.log('photo preview layout: page width and Identify button unchanged after front, back and close-up photos (iPhone 13, iPhone SE, desktop; portrait, landscape, very large)');
}finally{await browser.close();server.close();}
