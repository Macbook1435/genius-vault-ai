import {subscriptionsEnabled} from './_lib/subscriptions.js';
export default function handler(req,res){
 if(req.method!=='GET')return res.status(405).end();
 const enabled=subscriptionsEnabled();
 res.setHeader('Cache-Control','no-store');
 return res.status(200).json({
  enabled,
  supabaseUrl:enabled?(process.env.SUPABASE_URL||null):null,
  supabaseAnonKey:enabled?(process.env.SUPABASE_ANON_KEY||null):null,
  checkoutReady:enabled&&Boolean(process.env.STRIPE_SECRET_KEY&&process.env.STRIPE_PRICE_ID)
 });
}
