// Real Chromium check (2026-12-12; updated the same day from 2400 px to the BENCHMARKED setting): front/back photos are
// sent at up to 1200 px wide at JPEG quality 0.75, exactly what the H3 serial retry was validated on (close-up
// unchanged), and the WHOLE encoded request (every photo, the optional close-up and every form field) stays under the
// size limit, stepping quality/size down when needed. /api/scan is answered by a fake.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {chromium} from 'playwright';

const LIMIT=3800000; // must match SCAN_BODY_LIMIT in index.html (Vercel's request limit is 4.5 MB)
const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
assert.match(html,/const SCAN_BODY_LIMIT = 3800000;/,'limit constant in the page');
const server=createServer((req,res)=>{
 if(req.url==='/api/public-config'){res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({enabled:false}));return;}
 if(req.url==='/'||req.url==='/index.html'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});res.end(html);return;}
 res.writeHead(404);res.end('Not found');
});
server.listen(0,'127.0.0.1');await once(server,'listening');
const origin='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({headless:true,args:['--no-sandbox'],...(process.env.GV_CHROME_PATH?{executablePath:process.env.GV_CHROME_PATH}:{})});

// JPEG width/height from its SOF marker.
function jpegSize(buf){
 for(let i=2;i<buf.length-9;){
  if(buf[i]!==0xFF){i++;continue;}
  const m=buf[i+1];
  if(m>=0xC0&&m<=0xCF&&![0xC4,0xC8,0xCC].includes(m))return {h:buf.readUInt16BE(i+5),w:buf.readUInt16BE(i+7)};
  if(m===0xD8||m===0x01||(m>=0xD0&&m<=0xD7)){i+=2;continue;}
  i+=2+buf.readUInt16BE(i+2);
 }
 return null;
}
// The JPEG quantization tables (DQT segments): the same encoder at the same quality writes identical tables.
function dqt(buf){
 const out=[];
 for(let i=2;i<buf.length-4;){
  if(buf[i]!==0xFF){i++;continue;}
  const m=buf[i+1];
  if(m===0xD8||m===0x01||(m>=0xD0&&m<=0xD7)){i+=2;continue;}
  if(m===0xDA)break;
  const len=buf.readUInt16BE(i+2);
  if(m===0xDB)out.push(buf.subarray(i,i+2+len).toString('hex'));
  i+=2+len;
 }
 return out.join('|');
}
// Split a multipart body into named parts.
function parts(body,contentType){
 const boundary='--'+contentType.split('boundary=')[1];
 const out={};let pos=body.indexOf(boundary);
 while(pos!==-1){
  const next=body.indexOf(boundary,pos+boundary.length);if(next===-1)break;
  const chunk=body.subarray(pos+boundary.length+2,next-2);
  const headEnd=chunk.indexOf('\r\n\r\n');const head=chunk.subarray(0,headEnd).toString('latin1');
  const name=(head.match(/name="([^"]+)"/)||[])[1];if(name)out[name]=chunk.subarray(headEnd+4);
  pos=next;
 }
 return out;
}
const result={scan:{player:'TEST PLAYER',year:2025,brand:'BRAND',set:'Set',cardNumber:'1',parallel:null,numberedTo:null,serialNumber:null,rookie:false,autograph:false,memorabilia:false},
 verification:{status:'needs_review',warnings:[]},confidence:'needs review',comps:{count:0,min:null,max:null,median:null,status:'exact_match_unverified',source:'ebay_sold'},pipeline:{allConfirmed:false,fields:{}}};

async function run(label,{w,h,noise,closeup,testLimit}){
 const page=await (await browser.newContext()).newPage();
 const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto(origin,{waitUntil:'domcontentloaded'});
 const posts=[];
 await page.route('**/api/scan',async route=>{const r=route.request();posts.push({body:r.postDataBuffer(),type:r.headers()['content-type']});
  return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(result)});});
 const make=async(W,H)=>Buffer.from(await page.evaluate(async([W,H,noise])=>{const c=document.createElement('canvas');c.width=W;c.height=H;const x=c.getContext('2d');
  if(noise){const d=x.createImageData(W,H);for(let i=0;i<d.data.length;i+=4){d.data[i]=Math.random()*255;d.data[i+1]=Math.random()*255;d.data[i+2]=Math.random()*255;d.data[i+3]=255;}x.putImageData(d,0,0);}
  else{const g=x.createLinearGradient(0,0,W,H);g.addColorStop(0,'#c33');g.addColorStop(1,'#33c');x.fillStyle=g;x.fillRect(0,0,W,H);x.fillStyle='#fff';x.font=(W/20)+'px sans-serif';x.fillText('TEST 1/99',W*0.1,H*0.1);}
  const blob=await new Promise(r=>c.toBlob(r,'image/jpeg',0.95));const b=new Uint8Array(await blob.arrayBuffer());let s='';for(const v of b)s+=String.fromCharCode(v);return btoa(s);},[W,H,noise]),'base64');
 const card=await make(w,h);
 await page.setInputFiles('#imageUpload',{name:'front.jpg',mimeType:'image/jpeg',buffer:card});
 await page.setInputFiles('#backImageUpload',{name:'back.jpg',mimeType:'image/jpeg',buffer:card});
 if(closeup){await page.evaluate(()=>{document.getElementById('serialDetails').open=true;});
  await page.setInputFiles('#serialUpload',{name:'serial.jpg',mimeType:'image/jpeg',buffer:await make(closeup[0],closeup[1])});}
 if(testLimit)await page.evaluate((l)=>{window.gvTestScanBodyLimit=l;},testLimit); // tests may only LOWER the limit
 await page.click('#scanButton');
 await page.waitForFunction(()=>!document.getElementById('scanButton').disabled,null,{timeout:120000});
 assert.equal(posts.length,1,`${label}: one request sent`);
 const {body,type}=posts[0];
 const upload=await page.evaluate(()=>window.gvLastUpload);
 const p=parts(body,type);
 // Reference tables: this browser's own JPEG encoder at quality 0.75 and 0.70.
 const ref=await page.evaluate(async()=>{const out={};for(const q of [0.75,0.7]){const c=document.createElement('canvas');c.width=64;c.height=64;c.getContext('2d').fillRect(0,0,9,9);
  const b=new Uint8Array(await (await new Promise(r=>c.toBlob(r,'image/jpeg',q))).arrayBuffer());let s='';for(const v of b)s+=String.fromCharCode(v);out[q]=btoa(s);}return out;});
 const q75=dqt(Buffer.from(ref['0.75'],'base64')),q70=dqt(Buffer.from(ref['0.7'],'base64'));
 const quality=(b)=>dqt(b)===q75?0.75:dqt(b)===q70?0.7:'other';
 const sizes={step:upload.step,measured:upload.bytes,total:body.length,front:jpegSize(p.image),back:jpegSize(p.back),serial:p.serial?jpegSize(p.serial):null,
  frontQuality:quality(p.image),backQuality:quality(p.back)};
 console.log(`${label}: step ${upload.step}, body ${(body.length/1e6).toFixed(2)} MB, front ${sizes.front.w}x${sizes.front.h}, back ${sizes.back.w}x${sizes.back.h}${sizes.serial?`, close-up ${sizes.serial.w}x${sizes.serial.h}`:''}`);
 assert.ok(body.length<=Math.min(LIMIT,testLimit||Infinity),`${label}: whole request ${body.length} bytes must be <= ${Math.min(LIMIT,testLimit||Infinity)}`);
 assert.ok(Math.abs(upload.bytes-body.length)<=2048,`${label}: the page measured the real body (${upload.bytes} vs ${body.length})`);
 assert.deepEqual(errors,[],`${label}: no page errors`);
 await page.context().close();
 return sizes;
}
try{
 // 1. A normal phone photo: sent at 1200 px wide, as benchmarked; close-up 1200 px wide.
 const a=await run('phone photo 3024x4032 + close-up 4032x3024',{w:3024,h:4032,noise:false,closeup:[4032,3024]});
 assert.equal(a.step,0,'no step-down for a normal photo');
 assert.deepEqual([a.front.w,a.front.h],[1200,1600]);assert.deepEqual([a.back.w,a.back.h],[1200,1600]);
 assert.equal(a.frontQuality,0.75,'front sent at JPEG quality 0.75, as benchmarked');assert.equal(a.backQuality,0.75,'back sent at JPEG quality 0.75, as benchmarked');
 assert.equal(a.serial.w,1200,'close-up keeps its earlier size');
 // 2. Landscape photo: 1200 px wide too (width cap, exactly like the benchmarked setting).
 const b=await run('landscape 4032x3024, no close-up',{w:4032,h:3024,noise:false});
 assert.deepEqual([b.front.w,b.front.h],[1200,900]);assert.equal(b.frontQuality,0.75);
 // 3. Small photos are never enlarged.
 const c=await run('small 900x1200',{w:900,h:1200,noise:false});
 assert.equal(c.front.w,900);
 // 4. Worst case: three very detailed (random noise) photos. At 1200 px they fit the real limit at the benchmarked
 //    setting; with a lower limit (tests may only lower it) the guard steps down until the WHOLE request fits.
 const d=await run('worst case noise 5000x5000 x2 + close-up 4000x4000',{w:5000,h:5000,noise:true,closeup:[4000,4000]});
 assert.ok(d.front.w<=1200&&d.back.w<=1200,'never larger than the benchmarked width');
 const d2=await run('same worst case, limit lowered to 700,000 bytes',{w:5000,h:5000,noise:true,closeup:[4000,4000],testLimit:700000});
 assert.ok(d2.step>0,'the guard stepped down to fit');
 assert.ok(d2.front.w<=1200&&d2.back.w<=1200,'a step-down is never larger than the benchmarked width');
 // 4b. Unusually tall / wide photos: every canvas stays inside Safari's limits (<= 4096 px a side, <= 16 MP),
 //     including the close-up, which is only width-capped otherwise.
 const tall=await run('very tall 600x16000 photos + tall close-up 800x16000',{w:600,h:16000,noise:false,closeup:[800,16000]});
 for(const [k,v] of Object.entries({front:tall.front,back:tall.back,serial:tall.serial})){
  assert.ok(v.w<=4096&&v.h<=4096,`${k} ${v.w}x${v.h}: no side above 4096`);
  assert.ok(v.w*v.h<=16000000,`${k}: at most 16 MP`);
 }
 const wide=await run('very wide 16000x700 photos, close-up 16000x900',{w:16000,h:700,noise:false,closeup:[16000,900]});
 for(const v of [wide.front,wide.back,wide.serial])assert.ok(v.w<=4096&&v.h<=4096&&v.w*v.h<=16000000);
 // 5. Every step too big: NOTHING is sent, the user is told, and the button works again.
 {
  const page=await (await browser.newContext()).newPage();
  await page.goto(origin,{waitUntil:'domcontentloaded'});
  let posts=0;await page.route('**/api/scan',r=>{posts++;return r.fulfill({status:200,contentType:'application/json',body:JSON.stringify(result)});});
  const jpg=Buffer.from(await page.evaluate(async()=>{const c=document.createElement('canvas');c.width=1600;c.height=1200;c.getContext('2d').fillRect(0,0,50,50);
   const b=new Uint8Array(await (await new Promise(r=>c.toBlob(r,'image/jpeg',0.9))).arrayBuffer());let s='';for(const v of b)s+=String.fromCharCode(v);return btoa(s);}),'base64');
  await page.setInputFiles('#imageUpload',{name:'f.jpg',mimeType:'image/jpeg',buffer:jpg});
  await page.setInputFiles('#backImageUpload',{name:'b.jpg',mimeType:'image/jpeg',buffer:jpg});
  await page.evaluate(()=>{window.gvTestScanBodyLimit=1000;}); // below what any step can reach
  await page.click('#scanButton');
  await page.waitForFunction(()=>!document.getElementById('scanButton').disabled,null,{timeout:60000});
  assert.equal(posts,0,'an oversized request is never sent');
  assert.match(await page.textContent('#emptyResult'),/too large to send/);
  assert.equal(await page.locator('#imageUpload').isDisabled(),false,'the user can pick smaller photos');
  // A raised test value is ignored: the limit can only go down.
  await page.evaluate(()=>{window.gvTestScanBodyLimit=99999999;});
  await page.click('#scanButton');
  await page.waitForFunction(()=>!document.getElementById('scanButton').disabled,null,{timeout:60000});
  assert.equal(posts,1);
  assert.ok((await page.evaluate(()=>window.gvLastUpload)).bytes<=LIMIT);
  await page.context().close();
  console.log('every step too big: nothing sent, user told, button usable again');
 }
 // 6. If the browser cannot measure the body exactly, the fallback estimate is never lower than the real body.
 {
  const page=await (await browser.newContext()).newPage();
  await page.goto(origin,{waitUntil:'domcontentloaded'});
  let body=null;await page.route('**/api/scan',r=>{body=r.request().postDataBuffer();return r.fulfill({status:200,contentType:'application/json',body:JSON.stringify(result)});});
  const big=Buffer.from(await page.evaluate(async()=>{const c=document.createElement('canvas');c.width=3000;c.height=4000;const x=c.getContext('2d');const d=x.createImageData(3000,4000);
   for(let i=0;i<d.data.length;i+=4){d.data[i]=Math.random()*255;d.data[i+1]=Math.random()*255;d.data[i+2]=Math.random()*255;d.data[i+3]=255;}x.putImageData(d,0,0);
   const b=new Uint8Array(await (await new Promise(r=>c.toBlob(r,'image/jpeg',0.9))).arrayBuffer());let s='';for(const v of b)s+=String.fromCharCode(v);return btoa(s);}),'base64');
  await page.setInputFiles('#imageUpload',{name:'f.jpg',mimeType:'image/jpeg',buffer:big});
  await page.setInputFiles('#backImageUpload',{name:'b.jpg',mimeType:'image/jpeg',buffer:big});
  await page.evaluate(()=>{const R=window.Response;window.Response=function(b,o){if(b instanceof FormData)throw new Error('no exact measurement');return new R(b,o);};});
  await page.click('#scanButton');
  await page.waitForFunction(()=>!document.getElementById('scanButton').disabled,null,{timeout:120000});
  const est=(await page.evaluate(()=>window.gvLastUpload)).bytes;
  assert.ok(body,'sent');
  assert.ok(est>=body.length,`fallback estimate ${est} must not be below the real body ${body.length}`);
  assert.ok(body.length<=LIMIT);
  console.log(`fallback estimate ${est} >= real body ${body.length}`);
  await page.context().close();
 }
 console.log('upload size: 1200 px wide photos at quality 0.75 (benchmarked), close-up unchanged, whole request always under the limit');
}finally{await browser.close();server.close();}
