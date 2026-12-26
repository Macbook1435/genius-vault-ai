// Real Chromium check (2026-12-25): visitors can look around, but scanning asks for an account first.
// The sign-in service, account status and /api/scan are fakes: no accounts, emails, AI or paid calls.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {chromium} from 'playwright';

const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
const css=readFileSync(new URL('../assets/vault-theme.css',import.meta.url),'utf8');
const server=createServer((req,res)=>{
 if(req.url==='/'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});res.end(html);return;}
 if(req.url==='/assets/vault-theme.css'){res.writeHead(200,{'Content-Type':'text/css'});res.end(css);return;}
 res.writeHead(404);res.end('Not found');
});
server.listen(0,'127.0.0.1');await once(server,'listening');
const origin='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({headless:true,args:['--no-sandbox'],...(process.env.GV_CHROME_PATH?{executablePath:process.env.GV_CHROME_PATH}:{})});
const AUTH='https://auth.example.test';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEklEQVR4nGP4z8DAwMDAxMDAAAAQBAEAsWbuZwAAAABJRU5ErkJggg==','base64');
const noPlan={enabled:true,checkoutReady:false,plan:null,used:0,unlimitedScans:false,remaining:0,allowanceActive:false,freeScans:false,emailConfirmed:true,limit:0};
const errors=[];
async function open(hash='',overrides={}){
 const context=await browser.newContext({viewport:{width:390,height:844}});const page=await context.newPage();
 page.on('pageerror',e=>errors.push(e.message));
 const s={auth:[],scans:[],config:{enabled:true,supabaseUrl:AUTH,supabaseAnonKey:'anon',checkoutReady:false},status:[200,noPlan],scan:[402,{code:'no_active_plan',error:'Scanning is not open for your account yet. No scan was used.'}],put:[200,{id:'x'}],...overrides};
 const json=(route,[status,body])=>route.fulfill({status,contentType:'application/json',headers:{'access-control-allow-origin':'*','access-control-allow-headers':'*','access-control-allow-methods':'*'},body:JSON.stringify(body)});
 await page.route('**/api/public-config',r=>json(r,[200,s.config]));
 await page.route('**/api/subscription-status',r=>json(r,s.status));
 await page.route('**/api/scan',r=>{s.scans.push(r.request().headers().authorization||null);return json(r,s.scan);});
 await page.route(AUTH+'/**',r=>{
  const q=r.request();if(q.method()==='OPTIONS')return json(r,[200,{}]);
  const u=new URL(q.url());s.auth.push({method:q.method(),path:u.pathname,query:Object.fromEntries(u.searchParams),bearer:q.headers().authorization||null,body:q.postDataJSON()});
  if(u.pathname.endsWith('/token'))return json(r,[200,{access_token:'session-token'}]);
  if(u.pathname.endsWith('/user'))return json(r,s.put);
  return json(r,[200,{}]);
 });
 await page.goto(origin+'/'+hash,{waitUntil:'load'});
 if(await page.isVisible('#gvUnlock')){await page.click('#gvUnlock');await page.waitForSelector('#gvEntrance',{state:'hidden'});}
 return {page,s,text:sel=>page.innerText(sel),close:()=>context.close()};
}
const statusIs=(page,re)=>page.waitForFunction(([src])=>new RegExp(src).test(document.getElementById('memberStatus').textContent),[re.source],{timeout:10000});
try{
 // 1. Signed out: the entrance and scanner are open to look at; Identify asks for sign-in and uploads nothing.
 let v=await open();
 await v.page.waitForSelector('#memberLogin:not([hidden])');
 assert.ok(await v.page.isVisible('#scanButton'));
 await v.page.setInputFiles('#imageUpload',{name:'front.png',mimeType:'image/png',buffer:png});
 await v.page.click('#scanButton');await statusIs(v.page,/Sign in or create an account to scan\.$/);
 assert.equal(v.s.scans.length,0,'no photo leaves the browser');
 assert.equal(await v.page.evaluate(()=>document.activeElement.id),'memberEmail');
 assert.ok(await v.page.evaluate(()=>{const r=document.getElementById('memberEmail').getBoundingClientRect();return r.top>=0&&r.bottom<=innerHeight;}),'email box is on screen');
 assert.doesNotMatch(await v.text('#memberPanel'),/unlimited/i,'no unlimited promise');
 // 2. Sign up: asks for email confirmation, does not sign in.
 await v.page.fill('#memberEmail','a@example.com');await v.page.fill('#memberPassword','secret1');
 await v.page.click('text=Create account');await statusIs(v.page,/Check your email/);
 assert.equal(v.s.auth[0].path,'/auth/v1/signup');assert.equal(v.s.auth[0].query.redirect_to,origin+'/');
 // 3. Forgot password: neutral wording.
 await v.page.click('text=Forgot password?');await statusIs(v.page,/^If that email has an account/);
 assert.equal(v.s.auth[1].path,'/auth/v1/recover');assert.deepEqual(v.s.auth[1].body,{email:'a@example.com'});
 // 4. Sign in without a plan: clear message; the server's refusal is shown as an account message, not a failure.
 await v.page.click('#memberLogin >> text=Sign in');await statusIs(v.page,/not open for your account yet/);
 assert.equal(await v.text('#memberRemaining'),'Not open yet');
 await v.page.click('#scanButton');await v.page.waitForFunction(()=>/not open for your account/.test(document.getElementById('emptyResult').textContent));
 assert.deepEqual(v.s.scans,['Bearer session-token']);
 assert.doesNotMatch(await v.text('#emptyResult'),/Scan failed/);
 // 5. Session expired: back to sign-in, photo kept.
 v.s.scan=[401,{code:'sign_in_required',error:'Sign in to scan cards.'}];
 await v.page.click('#scanButton');await statusIs(v.page,/Sign in or create an account to scan\.$/);
 assert.ok(await v.page.isVisible('#memberLogin'));
 assert.equal(await v.page.evaluate(()=>document.getElementById('imageUpload').files.length),1);
 assert.equal(await v.page.evaluate(()=>sessionStorage.getItem('gv-member-token')),null);
 assert.equal(await v.page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,'no sideways scroll');
 await v.close();
 // 6. Free scans on: the true number is shown.
 v=await open('',{status:[200,{...noPlan,used:1,remaining:3,limit:4,allowanceActive:true,freeScans:true}]});
 await v.page.fill('#memberEmail','a@example.com');await v.page.fill('#memberPassword','secret1');
 await v.page.click('#memberLogin >> text=Sign in');await statusIs(v.page,/You can scan cards/);
 assert.equal(await v.text('#memberRemaining'),'3');assert.match(await v.text('#memberUsed'),/1 of 4 free scans used/);
 await v.close();
 // 7. Account details unavailable: says so, still offers sign out.
 v=await open('',{status:[503,{error:'x'}]});
 await v.page.fill('#memberEmail','a@example.com');await v.page.fill('#memberPassword','secret1');
 await v.page.click('#memberLogin >> text=Sign in');await statusIs(v.page,/could not be checked/);
 assert.ok(await v.page.isVisible('text=Sign out'));await v.close();
 // 8. Reset link: token leaves the address bar, is never stored, and sets the password once.
 v=await open('#access_token=reset-token&refresh_token=r&type=recovery');
 await v.page.waitForSelector('#memberReset:not([hidden])');
 assert.equal(v.page.url(),origin+'/');assert.ok(!await v.page.isVisible('#memberLogin'));
 assert.equal(await v.page.evaluate(()=>JSON.stringify({...sessionStorage,...localStorage}).includes('reset-token')),false);
 await v.page.fill('#memberNewPassword','new-secret');await v.page.click('text=Save new password');await statusIs(v.page,/Password saved/);
 assert.deepEqual([v.s.auth[0].method,v.s.auth[0].path,v.s.auth[0].bearer,v.s.auth[0].body.password],['PUT','/auth/v1/user','Bearer reset-token','new-secret']);
 assert.ok(await v.page.isVisible('#memberLogin'));await v.close();
 // 9. Expired reset token, and an expired link.
 v=await open('#access_token=old&type=recovery',{put:[401,{msg:'expired'}]});
 await v.page.waitForSelector('#memberReset:not([hidden])');
 await v.page.fill('#memberNewPassword','new-secret');await v.page.click('text=Save new password');await statusIs(v.page,/reset link has expired/);await v.close();
 v=await open('#error=access_denied&error_description=%3Cb%3Eexpired%3C%2Fb%3E');await statusIs(v.page,/^That email link has expired/);await v.close();
 // 10. A confirmation link never signs anyone in by itself.
 v=await open('#access_token=someone-elses&type=signup');await statusIs(v.page,/^Email confirmed\. Sign in/);
 assert.equal(await v.page.evaluate(()=>sessionStorage.getItem('gv-member-token')),null);assert.equal(v.page.url(),origin+'/');await v.close();
 // 11. Sign-in on but not configured: says scanning is paused, shows no dead form.
 v=await open('',{config:{enabled:true,supabaseUrl:null,supabaseAnonKey:null}});await statusIs(v.page,/temporarily unavailable/);
 assert.ok(!await v.page.isVisible('#memberLogin'));await v.close();
 assert.deepEqual(errors,[]);
 console.log('PASS accounts: sign-in before scanning, honest status, password reset');
}finally{await browser.close();server.close();}
