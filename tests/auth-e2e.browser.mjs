// Real sign-up, email confirmation and password reset, end to end, on this computer only (2026-12-25).
// Real: Supabase's own open-source sign-in service (github.com/supabase/auth), PostgreSQL with this repo's membership
// SQL, the site's real page and API code, real emails over SMTP (caught by a local inbox), Chromium.
// Fake: the AI. Nothing here contacts a Supabase project, sends mail out or costs anything; all of it is deleted after.
// Not part of CI (it needs the sign-in service built from source):
//   GV_AUTH_BIN=/path/to/auth GV_AUTH_MIGRATIONS=/path/to/auth/migrations node tests/auth-e2e.browser.mjs
import assert from 'node:assert/strict';
import {register} from 'node:module';
import {execFile,execFileSync,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {createHmac,randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import {once} from 'node:events';
import {chromium} from 'playwright';
import {fakes,schemaFill} from './helpers/fake-state.mjs';
register('./helpers/scan-hooks.mjs',import.meta.url);

const {GV_AUTH_BIN,GV_AUTH_MIGRATIONS}=process.env;
if(!GV_AUTH_BIN||!GV_AUTH_MIGRATIONS){console.error('Set GV_AUTH_BIN and GV_AUTH_MIGRATIONS (see the top of this file).');process.exit(2);}
for(const k of Object.keys(process.env))if(/^PG|SUPABASE|OPENAI|STRIPE|^GV_(?!AUTH_|CHROME_PATH)/.test(k))delete process.env[k];
const root=new URL('..',import.meta.url).pathname;
const tmp=fs.mkdtempSync('/tmp/gv-auth-e2e-');fs.chmodSync(tmp,0o755);
const asRoot=process.getuid()===0;if(asRoot)execFileSync('chown',['postgres',tmp]);
const bin=process.env.PG_BIN||'/usr/lib/postgresql/'+fs.readdirSync('/usr/lib/postgresql').sort((a,b)=>b-a)[0]+'/bin';
const pg=cmd=>execFileSync(asRoot?'su':'bash',asRoot?['postgres','-c',cmd]:['-c',cmd],{cwd:'/',stdio:'pipe'});
const freePort=async()=>{const s=net.createServer().listen(0,'127.0.0.1');await once(s,'listening');const {port}=s.address();s.close();await once(s,'close');return port;};
const [pgPort,authPort]=[await freePort(),await freePort()];
const psql=(...args)=>execFileSync('psql',['-h',tmp,'-p',pgPort,'-U','postgres','-d','postgres','-X','-A','-t','-q','-v','ON_ERROR_STOP=1',...args],{encoding:'utf8'}).trim();
const servers=[];let auth=null,browser=null;
const listen=async s=>{servers.push(s);s.listen(0,'127.0.0.1');await once(s,'listening');return 'http://127.0.0.1:'+s.address().port;};
const bodyOf=async req=>{const c=[];for await(const b of req)c.push(b);return Buffer.concat(c);};
const step=m=>console.log('PASS  '+m);
try{
 // ---- database ----
 pg(`${bin}/initdb -D ${tmp}/data -A trust -U postgres`);
 pg(`${bin}/pg_ctl -D ${tmp}/data -o "-c listen_addresses=127.0.0.1 -c port=${pgPort} -c unix_socket_directories=${tmp}" -l ${tmp}/log -w start`);
 psql('-f',root+'tests/db/00_supabase_like.sql','-c',"create role supabase_auth_admin noinherit createrole login; create schema auth authorization supabase_auth_admin; grant create on database postgres to supabase_auth_admin; alter role supabase_auth_admin set search_path='auth'");
 // ---- inbox: a minimal SMTP server that keeps every message ----
 const inbox=[];
 const smtp=net.createServer(c=>{let data=null,buf='';c.on('error',()=>{});c.write('220 inbox\r\n');c.on('data',d=>{buf+=d;let i;while((i=buf.indexOf('\r\n'))>=0){const l=buf.slice(0,i);buf=buf.slice(i+2);
  if(data!==null){if(l==='.'){inbox.push(data);data=null;c.write('250 ok\r\n');}else data+=l+'\n';}
  else if(/^DATA/i.test(l)){data='';c.write('354 go\r\n');}else if(/^QUIT/i.test(l)){c.end('221 bye\r\n');}else c.write('250 ok\r\n');}});});
 const smtpPort=+(await listen(smtp)).split(':').pop();
 const mail=async n=>{for(let i=0;i<100&&inbox.length<n;i++)await new Promise(r=>setTimeout(r,100));assert.equal(inbox.length,n,'emails received');
  const m=inbox[n-1].replace(/=\n/g,'').replace(/=3D/g,'=').replace(/&amp;/g,'&');return {to:m.match(/^To: (.*)$/m)[1],subject:m.match(/^Subject: (.*)$/m)[1],link:m.match(/href="([^"]+)"/)[1]};};
 // ---- keys, gateway (sign-in service + the few database calls the site makes), site ----
 const secret=randomBytes(32).toString('hex'),b64=o=>Buffer.from(JSON.stringify(o)).toString('base64url');
 const jwt=role=>{const h=b64({alg:'HS256',typ:'JWT'})+'.'+b64({role,exp:Math.floor(Date.now()/1000)+3600});return h+'.'+createHmac('sha256',secret).update(h).digest('base64url');};
 const anon=jwt('anon'),service=jwt('service_role');
 const uuid=v=>{assert.match(v,/^[0-9a-f-]{36}$/);return v;};
 const asService=sql=>psql('-c',"set role service_role; set request.jwt.claim.role='service_role'; "+sql);
 const gateway=await listen(createServer(async(req,res)=>{
  const u=new URL(req.url,'http://x'),raw=await bodyOf(req);
  const cors={'access-control-allow-origin':'*','access-control-allow-headers':'*, authorization','access-control-allow-methods':'*'};
  const json=(s,b)=>{res.writeHead(s,{...cors,'content-type':'application/json'});res.end(JSON.stringify(b));};
  try{
   if(req.method==='OPTIONS')return json(200,{});
   if(u.pathname.startsWith('/auth/v1/')){
    const h={};for(const k of ['authorization','content-type','apikey'])if(req.headers[k])h[k]=req.headers[k];
    const r=await fetch(`http://127.0.0.1:${authPort}`+u.pathname.slice(8)+u.search,{method:req.method,headers:h,body:raw.length?raw:undefined,redirect:'manual'});
    res.writeHead(r.status,{...cors,'content-type':r.headers.get('content-type')||'text/plain',...(r.headers.get('location')?{location:r.headers.get('location')}:{})});return res.end(Buffer.from(await r.arrayBuffer()));
   }
   if(req.headers.apikey!==service)return json(401,{message:'server only'});
   const b=raw.length?JSON.parse(raw):{};
   if(u.pathname==='/rest/v1/gv_entitlements')return json(200,JSON.parse(asService(`select coalesce(json_agg(e),'[]') from (select status,period_start,period_end,scan_limit,unlimited_scans from gv_entitlements where user_id='${uuid(u.searchParams.get('user_id').slice(3))}') e`)));
   if(u.pathname==='/rest/v1/rpc/gv_reserve_scan')return json(200,asService(`select gv_reserve_scan('${uuid(b.p_user_id)}','${uuid(b.p_request_id)}')`)==='t');
   if(u.pathname==='/rest/v1/rpc/gv_usage_count')return json(200,+asService(`select gv_usage_count('${uuid(b.p_user_id)}','${new Date(b.p_period_start).toISOString()}')`));
   return json(404,{});
  }catch(e){console.error('gateway',e.message);json(500,{});}
 }));
 // The real site: page, styles and API handlers. Settings that turn sign-in on are deliberately NOT set.
 Object.assign(process.env,{SUPABASE_URL:gateway,SUPABASE_ANON_KEY:anon,SUPABASE_SERVICE_ROLE_KEY:service,OPENAI_API_KEY:'offline-placeholder',GV_SCAN_LOG:'0',GV_SPEND_ENVIRONMENT:'isolated-test'});
 const {setSpendStoreForTests}=await import('../api/_lib/spend-guard.js');const {setScanClaimStoreForTests,memoryClaimStore}=await import('../api/_lib/scan-claims.js');
 setSpendStoreForTests({take:async()=>({ok:true,reason:null,environment:'isolated-test'})});setScanClaimStoreForTests(memoryClaimStore());
 fakes.vision=async(name,p)=>schemaFill(p.response_format.json_schema.schema);
 const api={};for(const n of ['scan','public-config','subscription-status','create-checkout'])api['/api/'+n]=(await import(`../api/${n}.js`)).default;
 const photoPath=path.join(tmp,'front.jpg');let shot=0;
 const site=await listen(createServer(async(req,res)=>{
  const p=new URL(req.url,'http://x').pathname;
  if(api[p]){await bodyOf(req);
   fs.writeFileSync(photoPath,Buffer.concat([Buffer.from([0xff,0xd8,0xff,0xe0]),Buffer.alloc(60,++shot)])); // a different photo each time
   fakes.form={fields:{},files:{front:{filepath:photoPath,size:64,mimetype:'image/jpeg',originalFilename:'front.jpg'}}};
   res.status=c=>{res.statusCode=c;return res;};res.json=b=>{res.setHeader('content-type','application/json');res.end(JSON.stringify(b));return res;};
   return api[p](req,res);}
  if(p==='/'){res.setHeader('content-type','text/html; charset=utf-8');return res.end(fs.readFileSync(root+'index.html'));}
  if(p==='/assets/vault-theme.css'){res.setHeader('content-type','text/css');return res.end(fs.readFileSync(root+'assets/vault-theme.css'));}
  res.statusCode=404;res.end();
 }));
 // ---- the sign-in service, set up as proposed: confirmation required, only this site's address allowed in links ----
 auth=spawn(GV_AUTH_BIN,[],{cwd:tmp,stdio:['ignore',fs.openSync(tmp+'/auth.log','w'),fs.openSync(tmp+'/auth.log','a')],env:{PATH:process.env.PATH,
  GOTRUE_DB_DRIVER:'postgres',DB_NAMESPACE:'auth',DATABASE_URL:`postgres://supabase_auth_admin@127.0.0.1:${pgPort}/postgres?sslmode=disable`,GOTRUE_DB_MIGRATIONS_PATH:GV_AUTH_MIGRATIONS,
  GOTRUE_API_HOST:'127.0.0.1',PORT:String(authPort),API_EXTERNAL_URL:gateway+'/auth/v1',GOTRUE_SITE_URL:site,GOTRUE_URI_ALLOW_LIST:site+'/',
  GOTRUE_JWT_SECRET:secret,GOTRUE_JWT_EXP:'3600',GOTRUE_JWT_AUD:'authenticated',GOTRUE_JWT_DEFAULT_GROUP_NAME:'authenticated',GOTRUE_JWT_ADMIN_ROLES:'service_role',
  GOTRUE_EXTERNAL_EMAIL_ENABLED:'true',GOTRUE_MAILER_AUTOCONFIRM:'false',GOTRUE_SMTP_HOST:'127.0.0.1',GOTRUE_SMTP_PORT:String(smtpPort),GOTRUE_SMTP_ADMIN_EMAIL:'vault@example.com',GOTRUE_SMTP_SENDER_NAME:'Genius Vault AI',GOTRUE_SMTP_MAX_FREQUENCY:'1s',
  GOTRUE_MAILER_URLPATHS_CONFIRMATION:'/auth/v1/verify',GOTRUE_MAILER_URLPATHS_RECOVERY:'/auth/v1/verify',GOTRUE_RATE_LIMIT_EMAIL_SENT:'100'}});
 for(let i=0;;i++){try{if((await fetch(`http://127.0.0.1:${authPort}/health`)).ok)break;}catch{}if(i>150||auth.exitCode!==null)throw Error('sign-in service did not start:\n'+fs.readFileSync(tmp+'/auth.log','utf8').slice(-2000));await new Promise(r=>setTimeout(r,200));}
 psql('-f',root+'database/subscription-foundation.sql');
 // ---- the visitor ----
 browser=await chromium.launch({headless:true,args:['--no-sandbox'],...(process.env.GV_CHROME_PATH?{executablePath:process.env.GV_CHROME_PATH}:{})});
 const page=await browser.newPage({viewport:{width:390,height:844}});const errors=[];page.on('pageerror',e=>errors.push(e.message));
 const EMAIL='visitor@example.com',OLD='first-password-1',NEW='second-password-2';
 const enter=async url=>{await page.goto('about:blank');await page.goto(url);if(await page.isVisible('#gvUnlock')){await page.click('#gvUnlock');await page.waitForSelector('#gvEntrance',{state:'hidden'});}};
 const status=re=>page.waitForFunction(s=>new RegExp(s).test(document.getElementById('memberStatus').textContent),re.source,{timeout:15000}).catch(async()=>assert.fail(`expected ${re}, page says: ${await page.innerText('#memberStatus')}`));
 const signIn=async pw=>{await page.fill('#memberEmail',EMAIL);await page.fill('#memberPassword',pw);await page.click('#memberLogin >> text=Sign in');};
 const stored=()=>page.evaluate(()=>sessionStorage.getItem('gv-member-token'));
 const scan=token=>page.evaluate(async t=>{const r=await fetch('/api/scan',{method:'POST',headers:t?{Authorization:'Bearer '+t}:{},body:new FormData()});return {status:r.status,body:await r.json()};},token);
 const ai=()=>fakes.visionCalls.length;

 await enter(site+'/');await status(/Sign in or create an account to scan/);
 assert.equal((await scan(null)).status,401);assert.equal(ai(),0);step('signed out: scan refused with every sign-in setting missing');
 await page.fill('#memberEmail',EMAIL);await page.fill('#memberPassword',OLD);await page.click('text=Create account');await status(/Check your email/);
 const confirm=await mail(1);assert.match(confirm.to,/visitor@example\.com/);step('sign-up: a real confirmation email arrived ("'+confirm.subject+'")');
 await signIn(OLD);await page.waitForTimeout(1500);assert.equal(await stored(),null);step('before confirming: sign-in refused');
 await enter(confirm.link);await status(/^Email confirmed\. Sign in/);
 assert.equal(page.url(),site+'/');assert.equal(await stored(),null);step('confirmation link: email confirmed, token gone from the address bar, not signed in automatically');
 await enter(confirm.link);await status(/link has expired or was already used/);step('the same link a second time: refused');
 await signIn(OLD);await status(/not open for your account yet/);let token=await stored();assert.ok(token);
 let r=await scan(token);assert.deepEqual([r.status,r.body.code],[402,'no_active_plan']);assert.equal(ai(),0);step('confirmed account without a scan limit: refused, no AI call');
 const id=uuid(psql('-c',`select id from auth.users where email='${EMAIL}'`));
 psql('-c',`insert into gv_entitlements(user_id,status,period_start,period_end,scan_limit,unlimited_scans) values('${id}','active',now()-interval '1 day',now()+interval '1 day',2,true)`);
 r=await scan(token);assert.deepEqual([r.status,r.body.code],[402,'no_active_plan']);assert.equal(ai(),0);step('"unlimited" account: refused, no AI call');
 psql('-c','update gv_entitlements set unlimited_scans=false');
 for(let i=0;i<2;i++)assert.equal((await scan(token)).status,200);const n=ai();assert.ok(n>0);
 assert.equal((await scan(token)).status,402);assert.equal(ai(),n);step('account limited to 2: two scans allowed, the third refused before any AI call');
 // Twenty requests at the same instant, from separate connections, still can't pass the limit (now 5, 2 already used).
 psql('-c','update gv_entitlements set scan_limit=5');
 const many=await Promise.all(Array.from({length:20},()=>promisify(execFile)('psql',['-h',tmp,'-p',String(pgPort),'-U','postgres','-d','postgres','-X','-A','-t','-q','-c',`set role service_role; set request.jwt.claim.role='service_role'; select gv_reserve_scan('${id}',gen_random_uuid())`])));
 assert.equal(many.filter(x=>x.stdout.trim()==='t').length,3);step('20 scans requested at once: exactly the 3 left are allowed');
 // Someone who edits their own profile can't raise their limit or confirm themselves.
 await fetch(gateway+'/auth/v1/user',{method:'PUT',headers:{apikey:anon,authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({data:{scan_limit:999,email_confirmed_at:'2020-01-01'}})});
 assert.equal((await scan(token)).status,402);step('editing your own profile does not add scans');
 // ---- forgotten password ----
 await page.click('text=Sign out');await page.fill('#memberEmail',EMAIL);await page.click('text=Forgot password?');await status(/^If that email has an account/);
 const reset=await mail(2);step('forgot password: a real reset email arrived ("'+reset.subject+'")');
 await page.reload();await status(/Sign in or create/);
 await page.fill('#memberEmail','nobody@example.com');await page.click('text=Forgot password?');await status(/^If that email has an account/);await page.waitForTimeout(1500);assert.equal(inbox.length,2);step('unknown email: same message, no email sent');
 await enter(reset.link);await page.waitForSelector('#memberReset:not([hidden])');assert.equal(page.url(),site+'/');assert.equal(await stored(),null);
 await page.fill('#memberNewPassword',NEW);await page.click('text=Save new password');await status(/^Password saved/);step('reset link: new password saved');
 await signIn(OLD);await page.waitForTimeout(1500);assert.equal(await stored(),null);step('old password no longer works');
 await signIn(NEW);await status(/^Signed in/);assert.ok(await stored());step('new password works');
 await page.click('text=Sign out');await enter(reset.link);await status(/link has expired or was already used/);step('the reset link cannot be used twice');
 // A reset request can't be pointed at another website.
 await new Promise(r=>setTimeout(r,1200));
 await fetch(gateway+'/auth/v1/recover?redirect_to='+encodeURIComponent('https://evil.example/'),{method:'POST',headers:{apikey:anon,'content-type':'application/json'},body:JSON.stringify({email:EMAIL})});
 const evil=await mail(3);assert.equal(new URL(evil.link).searchParams.get('redirect_to'),site);step('reset links only ever return to this site');
 assert.deepEqual(errors,[]);
 console.log('PASS  real email confirmation and password reset, end to end');
}finally{
 await browser?.close();auth?.kill();for(const s of servers){s.closeAllConnections?.();s.close();}
 try{pg(`${bin}/pg_ctl -D ${tmp}/data -m immediate stop`);}catch{}
 fs.rmSync(tmp,{recursive:true,force:true});
}
process.exit(process.exitCode||0);
