// Actual Chromium collection-interface tests. No OpenAI credits, Stripe, or Supabase.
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
const page=await browser.newPage({acceptDownloads:true});
const errors=[];page.on('pageerror',e=>errors.push(e.message));

function entry(id,player,serial,autograph=true){
 return {id,savedAt:'2026-10-10T14:00:00.000Z',data:{
  scan:{player,year:2025,brand:'Topps',set:'Resurgence',cardNumber:'196',parallel:'Aqua',serialNumber:serial,numberedTo:375,autograph},
  verification:{status:'verified'},comps:{count:1,median:15,items:[],currency:'USD'},soldComps:{query:'2025 Topps Resurgence Gunnar Helm'},
  pipeline:{fields:{},allConfirmed:false},market:{active:{count:0}}}};
}
try{
 await page.goto(origin,{waitUntil:'domcontentloaded'});
 // Checklist coverage UI uses mocked metadata; never exposes full third-party checklists.
 let coverageCalls=0;
 await page.route('**/api/catalog-coverage',async route=>{
  coverageCalls++;
  await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({products:[
   {id:'optic',label:'2025 Donruss Optic Football',sport:'football',subsetCount:2,variantRows:12,crossCheckedRows:8,conflictRows:1,
    subsets:[{id:'rookie',label:'Rated Rookies',rookie:true,autograph:false,rows:7,crossChecked:5},
             {id:'auto',label:'Rookie Autographs',rookie:true,autograph:true,rows:5,crossChecked:3}]},
   {id:'chrome',label:'2025 Topps Chrome Baseball',sport:'baseball',subsetCount:1,variantRows:5,crossCheckedRows:4,conflictRows:0,
    subsets:[{id:'base',label:'Base',rookie:false,autograph:false,rows:5,crossChecked:4}]}
  ]})});
 });
 await page.locator('[data-view="catalog"]').click();
 await page.waitForFunction(()=>document.getElementById('catalogStatus').textContent.includes('2 of 2'));
 assert.match(await page.locator('#catalogResults').innerText(),/Rated Rookies/);
 assert.match(await page.locator('#catalogResults').innerText(),/Rookie Autographs/);
 await page.locator('#catalogSearch').fill('Optic');
 assert.equal(await page.locator('.catalog-product').count(),1);
 await page.locator('#catalogType').selectOption('autograph');
 assert.equal(await page.locator('.catalog-subset').count(),1);
 assert.match(await page.locator('.catalog-subset').innerText(),/Rookie Autographs/);
 await page.locator('#catalogSport').selectOption('baseball');
 assert.match(await page.locator('#catalogResults').innerText(),/No covered releases/);
 await page.locator('[data-view="scanner"]').click();
 await page.locator('[data-view="catalog"]').click();
 assert.equal(coverageCalls,1,'Coverage metadata should be cached per page');
 await page.locator('[data-view="scanner"]').click();
 await page.unroute('**/api/catalog-coverage');

 // Local listing-photo editor: upload PNG, rotate, zoom and export JPG with no network AI requests.
 const pngBase64='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/Zk0AAAAASUVORK5CYII=';
 await page.locator('#listingPhotoFile').setInputFiles({name:'test-card.png',mimeType:'image/png',buffer:Buffer.from(pngBase64,'base64')});
 await page.waitForFunction(()=>!document.getElementById('listingDownload').disabled || document.getElementById('listingPhotoStatus').textContent.includes('Unable'));
 assert.equal(await page.locator('#listingDownload').isDisabled(),false,'Valid image must become downloadable');
 await page.locator('#listingZoom').fill('150');
 await page.getByRole('button',{name:'Rotate 90°'}).click();
 assert.match(await page.locator('#listingPhotoStatus').innerText(),/preview ready/i);
 const [listingDownload]=await Promise.all([page.waitForEvent('download'),page.getByRole('button',{name:'Export JPG'}).click()]);
 assert.match(listingDownload.suggestedFilename(),/\.jpg$/);
 const jpeg=readFileSync(await listingDownload.path());
 assert.equal(jpeg[0],255);assert.equal(jpeg[1],216);
 await page.getByRole('button',{name:'Reset crop'}).click();
 assert.equal(await page.locator('#listingZoom').inputValue(),'100');
 // Synthetic card against a plain background: auto-frame must find interior edges.
 const synthetic=await page.evaluate(()=>{
  const c=document.createElement('canvas');c.width=320;c.height=400;
  const g=c.getContext('2d');
  g.fillStyle='#eaeaea';g.fillRect(0,0,320,400);
  g.fillStyle='#173252';g.fillRect(80,55,160,260);
  return c.toDataURL('image/png').split(',')[1];
 });
 await page.locator('#listingPhotoFile').setInputFiles({name:'framing-test.png',mimeType:'image/png',buffer:Buffer.from(synthetic,'base64')});
 await page.waitForFunction(()=>!document.getElementById('listingAutoFrame').disabled);
 await page.getByRole('button',{name:'Auto-frame card'}).click();
 assert.equal(await page.evaluate(()=>Boolean(listingFrame)),true,'Card on a plain contrasting surface should auto-frame');
 const frame=await page.evaluate(()=>listingFrame);
 assert.ok(frame.x>40 && frame.x<100 && frame.width>130 && frame.width<210,'Expected conservative interior crop');
 assert.equal(await page.locator('#listingCorners').isVisible(),true,'Corner previews should appear after framing');
 const qualityCases=await page.evaluate(()=>{
  const sample=color=>{
   const c=document.createElement('canvas');c.width=100;c.height=140;
   const ctx=c.getContext('2d');ctx.fillStyle=color;ctx.fillRect(0,0,100,140);
   return listingPhotoQuality(c,{x:0,y:0,width:100,height:140});
  };
  return {dark:sample('#121212'),bright:sample('#fefefe'),flat:sample('#888888')};
 });
 assert.ok(qualityCases.dark.flags.some(x=>/too dark/i.test(x)));
 assert.ok(qualityCases.bright.flags.some(x=>/overexposed/i.test(x)));
 assert.ok(qualityCases.flat.flags.some(x=>/Low visible detail/i.test(x)));
 assert.match(await page.locator('#listingQuality').innerText(),/Photo review recommended|Basic brightness|corner photos need a closer look/i);
 // Each corner gets independent feedback, not an invented card-condition score.
 const cornerLabels=await Promise.all(['TL','TR','BL','BR'].map(id=>page.locator('#listingCornerQuality'+id).innerText()));
 assert.equal(cornerLabels.length,4);
 for(const label of cornerLabels)assert.match(label,/Check photo:|Basic lighting\/detail check passed/);
 // A single artificially dark corner should generate its own warning without falsely
 // labeling the other three as damaged.
 const darkCorner=await page.evaluate(()=>{
  const img=document.createElement('canvas');img.width=320;img.height=400;
  const ctx=img.getContext('2d');ctx.fillStyle='#ddd';ctx.fillRect(0,0,320,400);
  ctx.fillStyle='#18324a';ctx.fillRect(80,55,160,260);
  ctx.fillStyle='#050505';ctx.fillRect(80,55,45,55);
  return img.toDataURL('image/png').split(',')[1];
 });
 await page.locator('#listingPhotoFile').setInputFiles({name:'dark-corner.png',mimeType:'image/png',buffer:Buffer.from(darkCorner,'base64')});
 await page.waitForFunction(()=>!document.getElementById('listingAutoFrame').disabled);
 await page.getByRole('button',{name:'Auto-frame card'}).click();
 assert.equal(await page.locator('#listingCorners').isVisible(),true);
 const warnings=await page.locator('.corner-quality.needs-review').count();
 assert.ok(warnings>=1,'At least one dark corner must be flagged for photo review');
 assert.match(await page.locator('#listingQuality').innerText(),/corner photos need a closer look/);


 for(const id of ['TL','TR','BL','BR']){
  const pixels=await page.locator('#listingCorner'+id).evaluate(canvas=>Array.from(canvas.getContext('2d').getImageData(120,120,1,1).data));
  assert.ok(pixels[3]>0,'Corner '+id+' must contain visible pixels');
 }
 const [cornersDownload]=await Promise.all([page.waitForEvent('download'),page.getByRole('button',{name:'Export corner collage JPG'}).click()]);
 assert.match(cornersDownload.suggestedFilename(),/corners\.jpg$/);
 const cornerBytes=readFileSync(await cornersDownload.path());
 assert.equal(cornerBytes[0],255);assert.equal(cornerBytes[1],216);

 await page.locator('#listingFineRotate').fill('7');
 assert.equal(await page.locator('#listingAngleValue').innerText(),'7°');
 await page.getByRole('button',{name:'Reset crop'}).click();
 assert.equal(await page.evaluate(()=>listingFrame),null,'Reset should restore full original image');
 assert.equal(await page.locator('#listingCorners').isVisible(),false,'Reset must hide stale corner crops');
 assert.equal(await page.locator('#listingFineRotate').inputValue(),'0','Reset also clears fine straightening');
 // Harder simulated photographs: a mild tilt with glare should still be a candidate,
 // while busy or cut-off scenes must NOT produce a confident crop.
 const cases=await page.evaluate(()=>{
  const render=kind=>{
   const c=document.createElement('canvas');c.width=320;c.height=400;
   const g=c.getContext('2d');g.fillStyle='#eaeaea';g.fillRect(0,0,320,400);
   if(kind==='busy'){
    for(let y=0;y<400;y+=34)for(let x=0;x<320;x+=34){
     g.fillStyle=(x+y)%3===0?'#173252':'#9a6c3f';g.fillRect(x+3,y+3,24,24);
    }
   }else{
    g.save();g.translate(kind==='edge'?24:160,190);g.rotate(kind==='tilted'?8*Math.PI/180:0);
    g.fillStyle='#173252';g.fillRect(-80,-130,160,260);
    if(kind==='tilted'){g.fillStyle='rgba(255,255,255,0.9)';g.fillRect(-70,-65,130,15);}
    g.restore();
   }
   return c.toDataURL('image/png').split(',')[1];
  };
  return {tilted:render('tilted'),busy:render('busy'),edge:render('edge')};
 });
 for(const [kind,expected] of [['tilted',true],['busy',false],['edge',false]]){
  await page.locator('#listingPhotoFile').setInputFiles({name:kind+'.png',mimeType:'image/png',buffer:Buffer.from(cases[kind],'base64')});
  await page.waitForFunction(()=>!document.getElementById('listingAutoFrame').disabled);
  await page.getByRole('button',{name:'Auto-frame card'}).click();
  const result=await page.evaluate(()=>({hasFrame:Boolean(listingFrame),angle:Number(document.getElementById('listingFineRotate').value)}));
  assert.equal(result.hasFrame,expected,kind+' should '+(expected?'be detected':'remain unframed'));
  if(kind==='tilted')assert.ok(Math.abs(result.angle)<=15,'Tilt estimate must remain bounded');
  if(!expected)assert.match(await page.locator('#listingPhotoStatus').innerText(),/could not confidently/i);
  await page.getByRole('button',{name:'Reset crop'}).click();
 }
 // Scanner failures are tested with mocked responses, never calling the paid AI endpoint.
 let apiRequests=0;
 await page.route('**/api/scan',async route=>{
  apiRequests++;
  await route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'Provider temporarily unavailable'})});
 });
 await page.locator('#imageUpload').setInputFiles({name:'bad.txt',mimeType:'text/plain',buffer:Buffer.from('not an image')});
 await page.locator('#scanButton').click();
 assert.equal(apiRequests,0,'Invalid upload should not reach API');
 assert.equal(await page.locator('#scanButton').isDisabled(),false);
 await page.locator('#imageUpload').setInputFiles({name:'photo.jpg',mimeType:'image/jpeg',buffer:Buffer.from([255,216,255,217])});
 // Mock only local compression to avoid needing a photograph fixture.
 await page.evaluate(()=>{window.compressImage=async()=>new Blob(['jpeg-fixture'],{type:'image/jpeg'});});
 await page.locator('#scanButton').click();
 // The request goes out after the page measures the whole upload size (2026-12-12), so wait for it.
 for(let i=0;i<100&&apiRequests<1;i++)await page.waitForTimeout(50);
 assert.equal(apiRequests,1);
 await page.waitForFunction(()=>document.getElementById('emptyResult')?.textContent?.includes('temporarily unavailable')); 
 assert.match(await page.locator('#emptyResult').innerText(),/temporarily unavailable/i);
 assert.equal(await page.locator('#scanButton').isDisabled(),false);
 assert.equal(await page.locator('#imageUpload').isDisabled(),false);
 await page.unroute('**/api/scan');
 await page.locator('#imageUpload').setInputFiles([]);
 await page.locator('[data-view="collection"]').click();
 assert.match(await page.locator('#collectionSummary').innerText(),/0 of 0/);
 await page.evaluate((records)=>localStorage.setItem('gv-collection-v3',JSON.stringify(records)),[
  entry('one','Gunnar Helm','371/375'),
  entry('two','Gunnar Helm','371/375'),
  entry('three','Bijan Robinson','12/99',false)
 ]);
 await page.reload({waitUntil:'domcontentloaded'});
 await page.locator('[data-view="collection"]').click();
 assert.match(await page.locator('#collectionSummary').innerText(),/3 of 3/);
 assert.equal(await page.locator('.saved-card').count(),3);
 await page.locator('#collectionSearch').fill('gunnar');
 assert.match(await page.locator('#collectionSummary').innerText(),/2 of 3/);
 await page.locator('#collectionSearch').fill('');
 // A saved card says "Identity verified" only when every detail was confirmed, the same rule as the result screen.
 const setAllConfirmed=v=>page.evaluate(v=>{const k=Object.keys(localStorage).find(k=>{try{return JSON.parse(localStorage[k]).some?.(x=>x.id==='one')}catch{return false}});
  const l=JSON.parse(localStorage[k]);l.find(x=>x.id==='one').data.pipeline.allConfirmed=v;localStorage[k]=JSON.stringify(l);renderCollection();},v);
 assert.doesNotMatch(await page.locator('#collectionItems').innerText(),/Identity verified/);
 await setAllConfirmed(true);
 assert.equal((await page.locator('#collectionItems').innerText()).match(/Identity verified/g)?.length,1);
 await setAllConfirmed(false);
 await page.locator('#collectionFilter').selectOption('duplicates');
 assert.equal(await page.locator('.saved-card').count(),2);
 await page.locator('#collectionFilter').selectOption('autograph');
 assert.equal(await page.locator('.saved-card').count(),2);
 await page.locator('#collectionFilter').selectOption('all');
 await page.locator('[data-edit="one"]').click();
 assert.equal(await page.locator('#collectionEditDialog').evaluate(el=>el.open),true);
 await page.locator('#collectionEditSerial').fill('370/375');
 await page.locator('#collectionEditForm button[type="submit"]').click();
 assert.equal(await page.locator('#collectionEditDialog').evaluate(el=>el.open),false);
 const saved=await page.evaluate(()=>JSON.parse(localStorage.getItem('gv-collection-v3')));
 const corrected=saved.find(x=>x.id==='one');
 assert.equal(corrected.data.scan.serialNumber,'370/375');
 assert.equal(corrected.data.comps.count,0);
 assert.equal(corrected.userEdited,true);
 await page.locator('#collectionFilter').selectOption('duplicates');
 assert.equal(await page.locator('.saved-card').count(),0);
 await page.locator('#collectionFilter').selectOption('all');
 const [csv]=await Promise.all([page.waitForEvent('download'),page.getByRole('button',{name:'Export CSV'}).click()]);
 assert.match(csv.suggestedFilename(),/\.csv$/);
 const csvPath=await csv.path();
 const csvText=readFileSync(csvPath,'utf8');
 assert.match(csvText,/Gunnar Helm/);
 assert.match(csvText,/370\/375/);
 const [json]=await Promise.all([page.waitForEvent('download'),page.getByRole('button',{name:/Export backup/}).click()]);
 const exported=JSON.parse(readFileSync(await json.path(),'utf8'));
 assert.equal(exported.length,3);
 page.once('dialog',dialog=>dialog.accept());
 await page.locator('[data-delete="three"]').click();
 assert.equal(await page.locator('.saved-card').count(),2);
 // Exercise duplicate-save flow without invoking paid scanner API.
 await page.evaluate(()=>{
  window.gvLast=JSON.parse(localStorage.getItem('gv-collection-v3'))[0].data;
  document.getElementById('saveCard').disabled=false;
 });
 page.once('dialog',dialog=>dialog.dismiss());
 await page.evaluate(()=>saveCard());
 assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem('gv-collection-v3')).length),2);
 page.once('dialog',dialog=>dialog.accept());
 await page.evaluate(()=>saveCard());
 assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem('gv-collection-v3')).length),3);
 // Backup restore: MERGE preserves existing IDs; REPLACE requires explicit second confirmation.
 const beforeRestore=await page.evaluate(()=>JSON.parse(localStorage.getItem('gv-collection-v3')));
 const imported=entry('backup-new','Jahmyr Gibbs','10/35');
 const uploadBackup=async data=>{
  await page.locator('#collectionRestoreFile').setInputFiles({
   name:'genius-vault-collection.json',mimeType:'application/json',buffer:Buffer.from(data)
  });
 };
 page.once('dialog',dialog=>dialog.accept('MERGE'));
 await uploadBackup(JSON.stringify([beforeRestore[0],imported]));
 await page.waitForFunction(()=>JSON.parse(localStorage.getItem('gv-collection-v3')).length===4);
 assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem('gv-collection-v3')).length),4);
 assert.equal(await page.locator('.saved-card').count(),4);
 const merged=await page.evaluate(()=>JSON.parse(localStorage.getItem('gv-collection-v3')));
 assert.ok(merged.some(x=>x.id==='backup-new'));
 // A failed or malformed import must not destroy a valid collection.
 await uploadBackup('{not json');
 assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem('gv-collection-v3')).length),4);
 await uploadBackup(JSON.stringify([{id:'invalid'}]));
 assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem('gv-collection-v3')).length),4);
 // Canceling REPLACE at final confirmation must preserve everything.
 const declineReplace=dialog=>dialog.type()==='prompt'?dialog.accept('REPLACE'):dialog.dismiss();
 page.on('dialog',declineReplace);
 await uploadBackup(JSON.stringify([imported]));
 page.off('dialog',declineReplace);
 assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem('gv-collection-v3')).length),4);
 // Full restore.
 const acceptReplace=dialog=>dialog.type()==='prompt'?dialog.accept('REPLACE'):dialog.accept();
 page.on('dialog',acceptReplace);
 await uploadBackup(JSON.stringify(beforeRestore));
 await page.waitForFunction(()=>JSON.parse(localStorage.getItem('gv-collection-v3')).length===3);
 page.off('dialog',acceptReplace);
 assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem('gv-collection-v3')).length),3);
 assert.equal(await page.locator('.saved-card').count(),3);
 // Corrupted local storage must not be overwritten on attempted save.
 await page.evaluate(()=>localStorage.setItem('gv-collection-v3','{broken'));
 await page.evaluate(()=>{window.gvLast={scan:{player:'Test card',year:2025}};saveCard();});
 assert.equal(await page.evaluate(()=>localStorage.getItem('gv-collection-v3')),'{broken');
 await page.evaluate(records=>localStorage.setItem('gv-collection-v3',JSON.stringify(records)),beforeRestore);
 await page.reload({waitUntil:'domcontentloaded'});
 await page.locator('[data-view="collection"]').click();
 assert.equal(await page.locator('.saved-card').count(),3);
 // Simulate narrow phone and tablet viewports in Chromium; test real touch-size controls.
 for(const width of [320,375,390,768]){
  await page.setViewportSize({width,height:812});
  await page.locator('[data-view="collection"]').click();
  const dimensions=await page.evaluate(()=>({
   pageWidth:document.documentElement.scrollWidth,
   viewportWidth:document.documentElement.clientWidth
  }));
  assert.ok(dimensions.pageWidth<=dimensions.viewportWidth+1,
   'Collection overflows viewport at '+width+'px: '+JSON.stringify(dimensions));
  assert.equal(await page.locator('#collectionSearch').isVisible(),true);
  assert.equal(await page.locator('#collectionFilter').isVisible(),true);
  await page.locator('#collectionSearch').fill('bijan');
  assert.match(await page.locator('#collectionSummary').innerText(),/0 of 3|0 of 2/);
  await page.locator('#collectionSearch').fill('');
  const box=await page.locator('#collectionSearch').boundingBox();
  assert.ok(box&&box.width>=180,'Search too narrow on '+width+'px');
 }
 // Touch-capable iPhone-sized browser context (emulation, not physical Safari).
 const phoneContext=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true,deviceScaleFactor:3,acceptDownloads:true});
 try {
  const phone=await phoneContext.newPage();
  const phoneErrors=[];phone.on('pageerror',e=>phoneErrors.push(e.message));
  await phone.goto(origin,{waitUntil:'domcontentloaded'});
  await phone.evaluate((records)=>localStorage.setItem('gv-collection-v3',JSON.stringify(records)),[
   entry('mobile-one','Gunnar Helm','371/375'),entry('mobile-two','Bijan Robinson','12/99',false)
  ]);
  await phone.reload({waitUntil:'domcontentloaded'});
  await phone.locator('[data-view="collection"]').tap();
  assert.equal(await phone.locator('.saved-card').count(),2);
  await phone.locator('#collectionSearch').fill('bijan');
  assert.equal(await phone.locator('.saved-card').count(),1);
  await phone.locator('#collectionSearch').fill('');
  await phone.locator('#collectionFilter').selectOption('numbered');
  assert.equal(await phone.locator('.saved-card').count(),2);
  await phone.locator('[data-edit="mobile-one"]').tap();
  assert.equal(await phone.locator('#collectionEditDialog').evaluate(el=>el.open),true);
  await phone.locator('#collectionEditSerial').fill('370/375');
  await phone.locator('#collectionEditForm button[type="submit"]').tap();
  assert.equal(await phone.locator('#collectionEditDialog').evaluate(el=>el.open),false);
  assert.equal(await phone.evaluate(()=>JSON.parse(localStorage.getItem('gv-collection-v3'))[0].data.scan.serialNumber),'370/375');
  const mobileWidth=await phone.evaluate(()=>({scroll:document.documentElement.scrollWidth,client:document.documentElement.clientWidth}));
  assert.ok(mobileWidth.scroll<=mobileWidth.client+1,'Mobile touch interface overflows horizontally: '+JSON.stringify(mobileWidth));
  assert.deepEqual(phoneErrors,[]);
  console.log('PASS simulated iPhone touch: navigation, search, filters, edit dialog and save.');
 }finally{await phoneContext.close();}
 assert.deepEqual(errors,[]);
 console.log('PASS Chromium collection UI: search, sorting/filter state, duplicates, edit/invalidate comps, JSON/CSV exports, remove, duplicate save.');
}finally{
 await browser.close();
 await new Promise(resolve=>server.close(resolve));
}
