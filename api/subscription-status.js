import {authenticatedUser,entitlement,entitlementActive,emailConfirmed,usageCount,subscriptionsEnabled,freeScansEnabled,FREE_SCAN_LIMIT,FREE_SCAN_PERIOD_START} from './_lib/subscriptions.js';
export default async function handler(req,res){
 if(req.method!=='GET')return res.status(405).json({error:'GET only'});
 res.setHeader('Cache-Control','no-store, private');
 if(!subscriptionsEnabled())return res.status(200).json({enabled:false,checkoutReady:false});
 const user=await authenticatedUser(req);
 if(!user)return res.status(401).json({error:'Sign in required'});
 try{
  const plan=await entitlement(user.id);
  const active=entitlementActive(plan);
  const confirmed=emailConfirmed(user);
  const free=!active&&confirmed&&freeScansEnabled();
  const used=active?await usageCount(user.id,plan.period_start):free?await usageCount(user.id,FREE_SCAN_PERIOD_START):0;
  const unlimited=active&&plan?.unlimited_scans===true;
  const limit=active?Math.max(0,Number(plan.scan_limit)||0):free?FREE_SCAN_LIMIT:0;
  return res.status(200).json({
   enabled:true,
   checkoutReady:Boolean(process.env.STRIPE_SECRET_KEY&&process.env.STRIPE_PRICE_ID),
   plan,used,unlimitedScans:unlimited,remaining:unlimited?null:Math.max(0,limit-used),
   allowanceActive:active||free,freeScans:free,emailConfirmed:confirmed,limit
  });
 }catch(e){
  console.error('Subscription status lookup failed',e);
  return res.status(503).json({error:'Subscription status unavailable'});
 }
}
