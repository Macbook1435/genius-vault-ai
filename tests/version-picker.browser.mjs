// Real Chromium check of the version/parallel pickers (no AI or CardSight calls).
// Changed by pricing safety v3 (for review): pickers are reference only and never request prices.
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
const browser=await chromium.launch({headless:true,args:['--no-sandbox']});
const page=await browser.newPage();
const errors=[];page.on('pageerror',e=>errors.push(e.message));
const BASE='11111111-1111-4111-8111-111111111111', CHROME='22222222-2222-4222-8222-222222222222', ORANGE='33333333-3333-4333-8333-333333333333';
const requested=[];
try{
 // Pricing safety v3 (changed for review): the pickers are reference only. No request may go to
 // /api/parallel-comps, no "load prices" button exists, and choosing a version or parallel prices nothing.
 await page.route('**/api/parallel-comps**',async route=>{requested.push(route.request().url());return route.fulfill({status:410,body:'{}'});});
 await page.goto(origin,{waitUntil:'domcontentloaded'});
 await page.evaluate(([BASE,CHROME])=>{
  const data={scan:{player:'Phil Mafah',year:2025,brand:'Topps',set:null,cardNumber:'188',parallel:null,numberedTo:50,serialNumber:'42/50',autograph:true,memorabilia:true},
   verification:{status:'verified',warnings:[]},confidence:'high',
   comps:{count:0,items:[],status:'exact_match_unverified',currency:'USD'},soldComps:{query:'2025 Topps Phil Mafah 188',summary:''},
   pipeline:{fields:{},allConfirmed:false},market:{active:{count:0}},parallelPicker:null,
   versionPicker:{reason:'2 versions of this card match the player and number.',candidates:[
    {id:BASE,name:'Phil Mafah',number:'188',release:'Topps Signature Class',set:'Base Set',year:'2025'},
    {id:CHROME,name:'Phil Mafah',number:'188',release:'Topps Signature Class',set:'Chrome',year:'2025'}]}};
  window.gvLast=data;renderScan(data);
 },[BASE,CHROME]);
 await page.waitForSelector('#versionPick');
 assert.ok((await page.textContent('#resultBody')).includes('Yes — patch or relic detected'),'patch field missing');
 const labels=await page.$$eval('#versionPick option',o=>o.map(x=>x.textContent));
 assert.ok(labels.some(l=>l.includes('Topps Signature Class Chrome Phil Mafah #188')),labels.join('|'));
 const vtext=await page.textContent('.parallel-picker');
 assert.ok(vtext.includes('NOT PRICED')&&vtext.includes('no price is shown'),vtext);
 assert.equal(await page.$('text=USE THIS VERSION'),null,'version button must be gone');
 await page.selectOption('#versionPick',CHROME);
 // Parallel list from the scan: reference only, print-run filter still works, no price button.
 await page.evaluate(([CHROME,ORANGE])=>{const d={...window.gvLast,versionPicker:null,
  parallelPicker:{cardId:CHROME,options:[{id:'null',name:'Base',numberedTo:null},{id:ORANGE,name:'Orange Refractor',numberedTo:50},{id:'44444444-4444-4444-8444-444444444444',name:'Gold Refractor',numberedTo:25}],selectedId:null,needsPick:false,suggestedIds:[ORANGE]}};
  window.gvLast=d;renderScan(d);},[CHROME,ORANGE]);
 await page.click('.parallel-picker summary');
 const likely=await page.$$eval('#parallelPick optgroup[label="Most likely"] option',o=>o.map(x=>x.textContent));
 assert.deepEqual(likely,['Orange Refractor /50']);
 await page.fill('#parallelRun','25');
 assert.deepEqual(await page.$$eval('#parallelPick option:not([disabled])',o=>o.map(x=>x.textContent)),['Gold Refractor /25']);
 assert.ok((await page.textContent('#parallelRunNote')).includes('Only one /25 version'));
 await page.fill('#parallelRun','');
 assert.ok((await page.$$eval('#parallelPick option',o=>o.length))>=3);
 await page.selectOption('#parallelPick',ORANGE);
 assert.equal(await page.$('text=LOAD SOLD PRICES FOR THIS PARALLEL'),null,'price button must be gone');
 assert.ok((await page.textContent('.parallel-picker')).includes('NOT PRICED'));
 await page.waitForTimeout(300);
 assert.equal(await page.evaluate(()=>window.gvLast.comps.count),0,'choosing a parallel must not price it');
 assert.deepEqual(requested,[],'no request to /api/parallel-comps is allowed');
 assert.deepEqual(errors,[]);
 console.log('PASS version picker (pricing safety v3): reference-only pickers, no price requests, print-run filter works.');
}finally{await browser.close();server.close();}
