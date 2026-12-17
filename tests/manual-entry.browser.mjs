// Real Chromium check (2026-12-09 owner safeguard): when no photo read saw a card number, the result screen offers a
// manual entry backed by an official manufacturer checklist, never prefilled, and re-scanning needs an explicit yes.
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
try{
 await page.goto(origin,{waitUntil:'domcontentloaded'});
 const base={scan:{player:'BUCKY IRVING',year:2025,brand:'TOPPS',set:'Resurgence',cardNumber:null,parallel:null,numberedTo:null,serialNumber:null,rookie:true,autograph:true,memorabilia:false},
  verification:{status:'needs_review',warnings:[]},confidence:'needs review',comps:{count:0,min:null,max:null,median:null,status:'exact_match_unverified',source:'ebay_sold'},pipeline:{allConfirmed:false,fields:{}}};
 const offer={...base,manualEntry:{field:'cardNumber',reason:'The card number could not be read from the photos (it may be covered by a sticker or glare).',needs:[],costsAnotherScan:true}};
 const posts=[];
 await page.route('**/api/scan',async route=>{posts.push(route.request().postDataBuffer()?.toString('latin1')||'');
  return route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(posts.length===1?offer:{...base,scan:{...base.scan,cardNumber:'RRS-BI'},manualNumber:{status:'accepted',value:'RRS-BI'}})});});
 const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEklEQVR4nGP4z8DAwMDAxMDAAAAQBAEAsWbuZwAAAABJRU5ErkJggg==','base64');
 await page.setInputFiles('#imageUpload',{name:'front.png',mimeType:'image/png',buffer:png});
 await page.setInputFiles('#backImageUpload',{name:'back.png',mimeType:'image/png',buffer:png});
 await page.click('#scanButton');
 await page.waitForSelector('#manualEntry',{timeout:20000});
 // 1. Offered, explained, and never prefilled.
 assert.match(await page.textContent('#manualEntry'),/could not be read/);
 for(const id of ['#manualCardNumber','#manualChecklistUrl','#manualProductName'])assert.equal(await page.inputValue(id),'',id+' must start empty');
 // 2. Incomplete or non-https entries are not sent.
 await page.fill('#manualCardNumber','RRS-BI');
 await page.click('#manualEntry button');await page.waitForTimeout(300);
 assert.equal(posts.length,1,'nothing sent without the checklist link and product name');
 await page.fill('#manualChecklistUrl','http://www.topps.com/x');await page.fill('#manualProductName','2024 Topps Resurgence Football');
 await page.click('#manualEntry button');await page.waitForTimeout(300);
 assert.equal(posts.length,1,'a non-https link is not sent');
 // 3. Cancel at the "uses another scan" question → nothing sent.
 await page.fill('#manualChecklistUrl','https://ripped.topps.com/checklist');
 page.once('dialog',d=>d.dismiss());
 await page.click('#manualEntry button');await page.waitForTimeout(300);
 assert.equal(posts.length,1,'no paid re-scan without a yes');
 // 4. Yes → one re-scan carrying the entered details; the form is replaced by the accepted note.
 page.once('dialog',d=>d.accept());
 await page.click('#manualEntry button');
 await page.waitForFunction(()=>!document.getElementById('manualEntry'),null,{timeout:20000});
 assert.equal(posts.length,2);
 assert.match(posts[1],/name="manualCardNumber"[\s\S]*RRS-BI/);
 assert.match(posts[1],/name="productEvidence"[\s\S]*manufacturer_checklist[\s\S]*ripped\.topps\.com/);
 assert.match(await page.textContent('#manualEntrySlot'),/checked against the official manufacturer checklist/);
 assert.deepEqual(errors,[]);
 console.log('manual card-number entry (hidden number, official checklist): all checks passed');
}finally{await browser.close();server.close();}
