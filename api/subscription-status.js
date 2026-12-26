import {authenticatedUser,entitlement,entitlementActive,explicitScanLimit,checkoutEnabled,emailConfirmed,usageCount,subscriptionsEnabled,freeScansEnabled,FREE_SCAN_LIMIT,FREE_SCAN_PERIOD_START} from './_lib/subscriptions.js';
export default async function handler(req,res){
 if(req.method!=='GET')return res.status(405).json({error:'GET only'});
 res.setHeader('Cache-Control','no-store, private');
 if(!subscriptionsEnabled())return res.status(200).json({enabled:false,checkoutReady:false});
 const user=await authenticatedUser(req);
 if(!user)return res.status(401).json({error:'Sign in required'});
 try{
  const plan=await entitlement(user.id);
  const given=explicitScanLimit(plan),confirmed=emailConfirmed(user); // same rule as scanAccess
  const free=!entitlementActive(plan)&&confirmed&&freeScansEnabled();
  const limit=given||(free?FREE_SCAN_LIMIT:0);
  const used=given?await usageCount(user.id,plan.period_start):free?await usageCount(user.id,FREE_SCAN_PERIOD_START):0;
  return res.status(200).json({
   enabled:true,
   checkoutReady:checkoutEnabled(),
   plan,used,remaining:Math.max(0,limit-used),
   allowanceActive:limit>0,freeScans:free,emailConfirmed:confirmed,limit
  });
 }catch(e){
  console.error('Subscription status lookup failed',e);
  return res.status(503).json({error:'Subscription status unavailable'});
 }
}
