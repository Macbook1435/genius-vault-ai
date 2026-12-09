// Real Chromium check of the result screen against the FIRST PAID TEST SCAN (2026-12-09, Bucky Irving card 08,
// 2024 Topps Resurgence Rookie Signatures RRS-BI, sticker over the card number). No AI or CardSight calls.
// Regressions it locks in:
//  1. A blank set must show "Unconfirmed" - never the brand ("TOPPS") in the Set box.
//  2. "Confirmed" may only label a field that has a value: the old server said serial "confirmed" with no value,
//     and the grid showed "Unconfirmed" + "Confirmed" at once.
//  3. No price, and no "verified" badge, for this identity.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {chromium} from 'playwright';

const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
const server=createServer((req,res)=>{
 if(req.url==='/api/public-config'){res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({enabled:false}));return;}
 if(req.url==='/'||req.url==='/index.html'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});res.end(html);return;}
 res.writeHead(404);res.end('Not found');
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const origin='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({headless:true,args:['--no-sandbox'],...(process.env.GV_CHROME_PATH?{executablePath:process.env.GV_CHROME_PATH}:{})});
const page=await browser.newPage();
const errors=[];page.on('pageerror',e=>errors.push(e.message));
const outbound=[];page.on('request',r=>{if(!r.url().startsWith(origin))outbound.push(r.url());});
try{
 await page.goto(origin,{waitUntil:'domcontentloaded'});
 // The scan as saved in gv_scan_log (card fields) + the field statuses the OLD server produced (serial "confirmed"
 // with no value) - the screen must stay honest even if a server ever sends that again.
 const out=await page.evaluate(()=>{
  const data={scan:{player:'BUCKY IRVING',year:2025,brand:'TOPPS',set:null,cardNumber:null,parallel:null,numberedTo:null,serialNumber:null,rookie:true,autograph:true,memorabilia:false},
   verification:{status:'likely',warnings:[]},confidence:'medium',
   comps:{count:0,min:null,max:null,median:null,status:'exact_match_unverified',source:'ebay_sold'},
   pipeline:{allConfirmed:false,fields:{
    year:{value:2025,status:'unconfirmed',basis:'Visible identity evidence is missing or conflicting; manual review required.'},
    set:{value:null,status:'unconfirmed',basis:'Visible identity evidence is missing or conflicting; manual review required.'},
    cardNumber:{value:null,status:'unconfirmed',basis:'Visible identity evidence is missing or conflicting; manual review required.'},
    parallel:{value:null,status:'unconfirmed',basis:'Catalog/photo candidate only.'},
    serial:{value:null,status:'confirmed',basis:'No serial number found (not numbered).'}}}};
  renderScan(data);
  const grid={};for(const el of document.querySelectorAll('#output .identity-field')){const k=el.querySelector('small')?.textContent;grid[k]={value:el.querySelector('strong')?.textContent,tag:el.querySelector('span')?.textContent};}
  const checks={};for(const el of document.querySelectorAll('#accuracyChecks .accuracy-check')){checks[el.querySelector('b').textContent]={value:el.querySelector('strong').textContent,state:el.querySelector('.accuracy-state').textContent};}
  return {grid,checks,overview:document.getElementById('accuracyOverview').textContent,badge:document.getElementById('resultBadge').textContent,raw:document.getElementById('rawValue').textContent,title:document.getElementById('resultTitle').textContent};
 });
 // 1. Set never shows the brand
 assert.equal(out.grid.SET.value,'Unconfirmed',JSON.stringify(out.grid.SET));
 assert.equal(out.grid.SET.tag,'Unconfirmed');
 assert.equal(out.checks.Set.value,'Not verified',JSON.stringify(out.checks.Set));
 assert.ok(!/TOPPS/i.test(out.grid.SET.value+out.checks.Set.value),'brand must not appear as the set');
 // 2. No "Confirmed" tag without a value, anywhere in the grid
 for(const [k,v] of Object.entries(out.grid)) if(v.tag==='Confirmed') assert.ok(v.value&&v.value!=='Unconfirmed',k+' says Confirmed with no value');
 assert.equal(out.grid['SERIAL NUMBER'].value,'Unconfirmed'); assert.equal(out.grid['SERIAL NUMBER'].tag,'Unconfirmed');
 assert.equal(out.checks['Stamped serial'].state,'Not verified');
 // 3. Honest overall state: correct player, not verified, no price
 assert.equal(out.title,'BUCKY IRVING');
 assert.match(out.overview,/0 of 5 details confirmed/); assert.match(out.overview,/No verified sold-price estimate/);
 assert.notEqual(out.badge,'Identity verified');
 assert.ok(!/\$\d/.test(out.raw),'no price shown: '+out.raw);
 assert.deepEqual(errors,[]); assert.deepEqual(outbound,[],'no outside requests');
 // 4. Persistent completion message + duplicate-scan protection, through the real "Identify card" button
 const scanReply={scan:{player:'BUCKY IRVING',year:2025,brand:'TOPPS',set:null,cardNumber:null,parallel:null,numberedTo:null,serialNumber:null,rookie:true,autograph:true,memorabilia:false},
  verification:{status:'likely',warnings:[]},confidence:'medium',comps:{count:0,min:null,max:null,median:null,status:'exact_match_unverified',source:'ebay_sold'},pipeline:{allConfirmed:false,fields:{}}};
 let scanPosts=0;
 await page.route('**/api/scan',async route=>{scanPosts++;return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(scanReply)});});
 const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEklEQVR4nGP4z8DAwMDAxMDAAAAQBAEAsWbuZwAAAABJRU5ErkJggg==','base64');
 await page.setInputFiles('#imageUpload',{name:'front.png',mimeType:'image/png',buffer:png});
 await page.setInputFiles('#backImageUpload',{name:'back.png',mimeType:'image/png',buffer:png});
 await page.click('#scanButton');
 await page.waitForFunction(()=>!document.getElementById('scanStatus').hidden,null,{timeout:20000});
 assert.equal(scanPosts,1);
 assert.match(await page.textContent('#scanStatus'),/Scan complete/);
 await page.waitForTimeout(6600); // the old pop-up (notice) clears after 6 seconds; the status must not
 assert.equal(await page.isVisible('#scanStatus'),true,'completion message still on screen after 6.6 s');
 assert.match(await page.textContent('#scanStatus'),/Scan complete/);
 // same photos again, answer "Cancel" -> nothing sent
 const dialogs=[];
 page.once('dialog',d=>{dialogs.push(d.message());d.dismiss();});
 await page.click('#scanButton'); await page.waitForTimeout(500);
 assert.equal(scanPosts,1,'no second paid scan without a yes'); assert.match(dialogs[0]||'',/already scanned these exact photos/);
 assert.match(await page.textContent('#scanStatus'),/Scan complete/,'previous result kept');
 // same photos again, answer "OK" -> sent once more
 page.once('dialog',d=>{dialogs.push(d.message());d.accept();});
 await page.click('#scanButton');
 await page.waitForFunction(()=>!document.getElementById('scanStatus').hidden&&document.getElementById('scanButton').disabled===false,null,{timeout:20000});
 assert.equal(scanPosts,2,'sent only after an explicit yes'); assert.equal(dialogs.length,2);
 // new photos -> no question
 await page.setInputFiles('#imageUpload',{name:'front2.png',mimeType:'image/png',buffer:png});
 let asked=false; page.once('dialog',d=>{asked=true;d.dismiss();});
 await page.click('#scanButton');
 await page.waitForFunction(()=>document.getElementById('scanButton').disabled===false&&!document.getElementById('scanStatus').hidden,null,{timeout:20000});
 assert.equal(asked,false); assert.equal(scanPosts,3);
 page.removeAllListeners('dialog');
 assert.deepEqual(errors,[]);
 console.log('result-screen honesty (Bucky Irving card 08 first paid test scan): all checks passed');
}finally{await browser.close();server.close();}
