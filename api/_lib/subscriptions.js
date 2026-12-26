// Server-only Supabase authentication and scan allowance enforcement.
// Sign-in is ALWAYS required on a Vercel deployment (production or preview), whatever GV_REQUIRE_SUBSCRIPTION says, so a
// missing or mistyped setting can never leave paid scanning open. Off Vercel, GV_REQUIRE_SUBSCRIPTION=1 turns it on.
const headers = (key, bearer) => ({apikey:key,Authorization:'Bearer '+(bearer||key),'Content-Type':'application/json'});
export async function supabaseRequest(path,{method='GET',body,admin=false,token,prefer}={}) {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_ANON_KEY || (admin && !process.env.SUPABASE_SERVICE_ROLE_KEY)) {
    const e = new Error('Subscription database is not configured');
    e.code = 'gv_config_missing';
    throw e;
  }
  const key=admin?process.env.SUPABASE_SERVICE_ROLE_KEY:process.env.SUPABASE_ANON_KEY;
  const response=await fetch(process.env.SUPABASE_URL.replace(/\/$/,'')+path,{method,headers:{...headers(key,token||key),...(prefer?{Prefer:prefer}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const text=await response.text();let data;try{data=JSON.parse(text)}catch{data=text}
  if(!response.ok)throw new Error('Database request failed ('+response.status+')');
  return data;
}
export async function authenticatedUser(req){
  const bearer=String(req.headers.authorization||'').match(/^Bearer\s+(.+)$/i)?.[1];
  if(!bearer)return null;
  try {const u=await supabaseRequest('/auth/v1/user',{token:bearer});return u?.id?u:null;}catch(e){
    // Log only a fixed classification and numeric HTTP status, never credentials or response bodies.
    const status = /^Database request failed \((\d{3})\)$/.exec(String(e?.message || ""))?.[1];
    console.warn("GV auth verification failed", status ? Number(status) : e?.code === "gv_config_missing" ? "configuration_missing" : "transport_failure");
    return null;
  }
}
export async function reserveScan(userId,requestId){
  const data=await supabaseRequest('/rest/v1/rpc/gv_reserve_scan',{method:'POST',admin:true,body:{p_user_id:userId,p_request_id:requestId}});
  return data===true;
}
// Release a reserved scan when processing fails before a result is delivered.
export async function releaseScan(userId,requestId){
  if(!userId||!requestId)return;
  await supabaseRequest('/rest/v1/gv_scan_usage?user_id=eq.'+encodeURIComponent(userId)+'&request_id=eq.'+encodeURIComponent(requestId),{method:'DELETE',admin:true});
}
export async function entitlement(userId){
  const rows=await supabaseRequest('/rest/v1/gv_entitlements?user_id=eq.'+encodeURIComponent(userId)+'&select=status,period_start,period_end,scan_limit,unlimited_scans',{admin:true});
  return rows?.[0]||null;
}
export async function usageCount(userId,periodStart){
  if(!periodStart)return 0;
  const count=await supabaseRequest('/rest/v1/rpc/gv_usage_count',{method:'POST',admin:true,body:{p_user_id:userId,p_period_start:periodStart}});
  if(!Number.isSafeInteger(Number(count))||Number(count)<0)throw new Error('Invalid usage count');
  return Number(count);
}
export function subscriptionsEnabled(){return Boolean(process.env.VERCEL_ENV)||process.env.GV_REQUIRE_SUBSCRIPTION==='1';}
// Only the confirmation time Supabase Auth itself records counts. user_metadata is editable by the user, so it is never read.
export function emailConfirmed(user){
  return Boolean(user?.email)&&user.is_anonymous!==true&&Number.isFinite(Date.parse(user.email_confirmed_at||''));
}
// Free scans are OFF unless GV_FREE_SCANS is exactly "1". The database's gv_reserve_scan may grant free scans
// to accounts without a plan, so while this is off such accounts must be refused BEFORE that function is called.
export function freeScansEnabled(){return process.env.GV_FREE_SCANS==='1';}
// Same values as gv_reserve_scan, which does the enforcing; used here for display only.
export const FREE_SCAN_LIMIT=4;
export const FREE_SCAN_PERIOD_START='2000-01-01T00:00:00Z';
export function entitlementActive(plan,now=Date.now()){
  const start=plan?.period_start?Date.parse(plan.period_start):NaN,end=plan?.period_end?Date.parse(plan.period_end):NaN;
  return ['active','trialing'].includes(plan?.status)&&Number.isFinite(start)&&Number.isFinite(end)&&start<=now&&end>now;
}
// The one rule for who may scan, checked before any photo is read, claim is made or paid request is sent.
// Returns {member} or {refusal:{status,body}}. Anything that cannot be checked is a refusal.
export async function scanAccess(req){
  const member=await authenticatedUser(req);
  if(!member)return {refusal:{status:401,body:{code:'sign_in_required',error:'Sign in to scan cards.'}}};
  if(!emailConfirmed(member))return {refusal:{status:403,body:{code:'email_unconfirmed',error:'Confirm your email address before scanning. Check your inbox for the confirmation link.'}}};
  if(!freeScansEnabled()){
    let plan;
    try{plan=await entitlement(member.id);}
    catch(e){
      console.error('Scan access check failed',e?.message);
      return {refusal:{status:503,body:{code:'account_check_unavailable',error:'Your account could not be checked, so the scan was not started. Please try again later.'}}};
    }
    if(!entitlementActive(plan))return {refusal:{status:402,body:{code:'no_active_plan',error:'Scanning is not open for your account yet. No scan was used.'}}};
  }
  return {member};
}
