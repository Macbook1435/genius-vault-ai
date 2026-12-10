// Real Chromium check (2026-12-09 owner safeguard): the app's side of cross-server duplicate-scan protection.
// - A repeat the owner confirms carries allowRepeat=1; the first scan does not.
// - A server "recent_duplicate" refusal (e.g. after a page reload) is explained, and resent only after a yes.
// - A server "in_flight" refusal is shown and never resent automatically.
// No AI or CardSight calls: /api/scan is answered by a fake.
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
server.listen(0,'127.0.0.1');await once(server,'listening');
const origin='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({headless:true,args:['--no-sandbox'],...(process.env.GV_CHROME_PATH?{executablePath:process.env.GV_CHROME_PATH}:{})});
const page=await browser.newPage();
const errors=[];page.on('pageerror',e=>errors.push(e.message));
const ok={scan:{player:'TEST PLAYER',year:2025,brand:'Topps',set:'Chrome',cardNumber:'1',parallel:null,numberedTo:null,serialNumber:null},
 verification:{status:'needs_review',warnings:[]},confidence:'needs review',comps:{count:0,min:null,max:null,median:null,status:'not_searched',source:'ebay_sold'},pipeline:{allConfirmed:false,fields:{}}};
const dup=(reason)=>({code:'duplicate_scan',duplicate:{reason,scanLogId:null,secondsAgo:30},error:reason==='in_flight'?'These exact photos are already being scanned. Nothing more was charged.':'You scanned these exact photos a few minutes ago. Nothing was charged. Confirm if you want to scan them again.'});
try{
 await page.goto(origin,{waitUntil:'domcontentloaded'});
 const posts=[];let replies=[];
 await page.route('**/api/scan',async route=>{posts.push(route.request().postDataBuffer()?.toString('latin1')||'');const [status,body]=replies.shift()||[200,ok];return route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});});
 const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEklEQVR4nGP4z8DAwMDAxMDAAAAQBAEAsWbuZwAAAABJRU5ErkJggg==','base64');
 await page.setInputFiles('#imageUpload',{name:'front.png',mimeType:'image/png',buffer:png});
 const idle=()=>page.waitForFunction(()=>document.getElementById('scanButton').disabled===false,null,{timeout:20000});
 // 1. First scan: no allowRepeat.
 await page.click('#scanButton');await page.waitForFunction(()=>!document.getElementById('scanStatus').hidden,null,{timeout:20000});
 assert.equal(posts.length,1);assert.doesNotMatch(posts[0],/name="allowRepeat"/);
 // 2. Same photos, owner says yes -> sent with allowRepeat=1.
 page.once('dialog',d=>d.accept());await page.click('#scanButton');await idle();await page.waitForTimeout(200);
 assert.equal(posts.length,2);assert.match(posts[1],/name="allowRepeat"\r\n\r\n1/);
 // 3. Server says recent_duplicate (e.g. after a reload): message shown; "Cancel" -> not resent.
 await page.evaluate(()=>{window.gvLastScanFingerprint=null;});
 replies=[[409,dup('recent_duplicate')]];
 page.once('dialog',d=>d.dismiss());await page.click('#scanButton');await idle();await page.waitForTimeout(300);
 assert.equal(posts.length,3,'not resent without a yes');assert.doesNotMatch(posts[2],/name="allowRepeat"/);
 assert.match(await page.textContent('#emptyResult'),/Nothing was charged/);
 // 4. Same, owner says yes -> resent once with allowRepeat=1.
 replies=[[409,dup('recent_duplicate')],[200,ok]];
 page.once('dialog',d=>d.accept());await page.click('#scanButton');
 await page.waitForTimeout(1500);await idle();
 assert.equal(posts.length,5);assert.match(posts[4],/name="allowRepeat"\r\n\r\n1/);
 // 5. Server says in_flight: shown, never resent automatically.
 await page.evaluate(()=>{window.gvLastScanFingerprint=null;});
 replies=[[409,dup('in_flight')]];let asked=false;page.once('dialog',d=>{asked=true;d.dismiss();});
 await page.click('#scanButton');await idle();await page.waitForTimeout(300);
 assert.equal(posts.length,6);assert.equal(asked,false,'no repeat question for an in-flight duplicate');
 assert.match(await page.textContent('#emptyResult'),/already being scanned/);
 // 6. Protection unavailable (503): explained, nothing resent.
 replies=[[503,{code:'duplicate_protection_unavailable',error:'Scanning is paused: duplicate-scan protection is not available, so the scan was not started. Nothing was charged.'}]];
 await page.click('#scanButton');await idle();await page.waitForTimeout(300);
 assert.equal(posts.length,7);assert.match(await page.textContent('#emptyResult'),/duplicate-scan protection is not available/);
 page.removeAllListeners('dialog');
 assert.deepEqual(errors,[]);
 console.log('duplicate-scan protection (app side): all checks passed');
}finally{await browser.close();server.close();}
