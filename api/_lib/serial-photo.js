// H3 (2026-12-12, Gary-approved offline development): the crops are the original ones (same regions, order, prompt,
// models and agreement rule); only their size changes, to the size OpenAI keeps anyway (see presized-crop.js).
import { presizedCropper } from './presized-crop.js';
import { cropAndEnlarge } from './copyright-closeup.js';

// Rollback switch (2026-12-12): the original method's crops (enlarged to 2048 px, as benchmarked 2026-12-12) are kept.
// Only the exact server setting GV_SERIAL_CROP=original selects them; anything else, or nothing, uses H3. Both modes run
// the same rounds, order, prompt, models and two-reader agreement rule; only the crop size differs.
export function serialCropMode(env = process.env) { return env.GV_SERIAL_CROP === 'original' ? 'original' : 'h3'; }

const schema = { type:'object', additionalProperties:false, properties:{
 stampedSerial:{type:['string','null']}, stampedSerialSide:{type:['string','null'],enum:['front','back',null]},
 stampedSerialAppearance:{type:['string','null']}, isDate:{type:'boolean'} },
 required:['stampedSerial','stampedSerialSide','stampedSerialAppearance','isDate'] };
export function serialValue(text) {
 const m=String(text||'').trim().match(/^(\d+)\s*\/\s*(\d+)$/);
 if(!m) return null;
 const num=Number(m[1]),den=Number(m[2]);
 return num>0 && den>=num ? {num,den,text:m[1]+'/'+m[2]} : null;
}
// sentSides: the sides whose photos were actually sent to the readers in this round (2026-12-12, Gary-approved).
// A reading placed on a side the readers were never shown is refused: it means the readers are confused.
export function agreeSerialReads(reads,sentSides=['front','back']) {
 const [a,b]=reads||[],x=serialValue(a?.stampedSerial),y=serialValue(b?.stampedSerial);
 const sent=(Array.isArray(sentSides)?sentSides:[]).filter(s=>s==='front'||s==='back');
 return x && y && !a.isDate && !b.isDate && x.num===y.num && x.den===y.den
  && sent.includes(a.stampedSerialSide) && a.stampedSerialSide===b.stampedSerialSide
  ? {...x,side:a.stampedSerialSide} : null;
}
// Retry the original photos automatically. No catalog name or print run is supplied to the readers.
// The stamp's side counts as clear only when BOTH independent full-card checks report a stamped serial on the
// same side ("front" or "back"), and that side has a photo. Anything else (a check missing or failed, no side,
// sides that disagree) = not clear, and the retry runs exactly as before. The side only decides where to look:
// the digits must still be read again and agree between the two readers.
export function clearStampSide(checks,{front=true,back=true}={}) {
 const list=Array.isArray(checks)?checks:[];
 if(list.length<2) return null;
 const sides=list.map(c=>c && serialValue(c.stampedSerial) && typeof c.stampedSerialSide==='string'
  ? c.stampedSerialSide.trim().toLowerCase() : null);
 if(!sides.every(s=>s==='front'||s==='back')) return null;
 if(!sides.every(s=>s===sides[0])) return null;
 if((sides[0]==='front' && !front) || (sides[0]==='back' && !back)) return null;
 return sides[0];
}
const STRIPS=[['top strip',{x0:0,x1:1,y0:0,y1:0.4}],
              ['middle strip',{x0:0,x1:1,y0:0.3,y1:0.7}],
              ['bottom strip',{x0:0,x1:1,y0:0.6,y1:1}]];
// Diagnostic record of one retry round: which sides were sent, what each reader said, the outcome. Text only:
// never images, keys or customer data (2026-12-12, reviewer specification).
// Model output is never logged as free text: a serial is kept only in the n/d digit form, a side only as
// front/back; anything else becomes "unrecognized"/"other".
export function diagSerial(v) {
 if(v===null||v===undefined) return null;
 const m=String(v).trim().match(/^(\d{1,5})\s*\/\s*(\d{1,5})$/);
 return m?`${m[1]}/${m[2]}`:'unrecognized';
}
export function diagSide(v) {
 if(v===null||v===undefined) return null;
 const t=String(v).trim().toLowerCase();
 return t==='front'||t==='back'?t:'other';
}
const roundRecord=(name,sentSides,reads,models,serial,unsent)=>({name,sentSides,
 reads:[models.fast,models.strong].map((model,i)=>({model,serial:diagSerial(reads[i]?.stampedSerial),side:diagSide(reads[i]?.stampedSerialSide),isDate:typeof reads[i]?.isDate==='boolean'?reads[i].isDate:null,answered:Boolean(reads[i])})),
 agreed:serial?serial.text:null,...(unsent?{refusedUnsentSide:unsent}:{})});
export async function readSerialFromPhotos(front,back,askVision,models,crop=null,{side=null}={}) {
 crop=crop||(serialCropMode()==='original'?cropAndEnlarge:presizedCropper());
 const rounds=[];
 const out=await readSerialRounds(front,back,askVision,models,crop,side,rounds);
 return {...out,rounds};
}
async function readSerialRounds(front,back,askVision,models,crop,side,rounds) {
 try {
  // Start with only the four enlarged upper corners: most serial stamps are
  // here, and sending ten images to two vision models slows every scan.
  const readRegions=async(regions,name,only=null)=>{
   const images=[],labels=[],sentSides=[];
   for(const [side,photo] of [['front',front],['back',back]]) {
    if(!photo || (only && side!==only)) continue;
    sentSides.push(side);
    for(const [label,region] of regions) {
     images.push(await crop(photo,region,{padX:0,padY:0,targetWidth:2048}));
     labels.push(`${images.length}: ${side}, ${label}`);
    }
   }
   if(!images.length) return {status:'no_photo',reads:[],serial:null};
   const prompt=`These are enlarged crops of trading-card photos. Image labels: ${labels.join('; ')}.
Find a physical foil-stamped serial number. Transcribe EACH digit separately, then return the exact number as printed (e.g. 371/375 is NOT 037/375). Inspect the numerator carefully for faint, overlapping, or stylized digits. Never infer digits from the parallel, checklist, card number, or another listing. Dates and copyright text are not serials. If any digit is unclear, return null, not a guess. Report which side shows the stamp.`;
   const read=model=>askVision({model,name,schema,maxTokens:180,frontImage:images[0],extraImages:images.slice(1),prompt}).catch(()=>null);
   const reads=await Promise.all([read(models.fast),read(models.strong)]);
   const serial=agreeSerialReads(reads,sentSides);
   // Both readers agree on a serial, but on a side they were not shown: refused, and recorded.
   const unsentSide=!serial && agreeSerialReads(reads,['front','back']) ? reads[0].stampedSerialSide : null;
   rounds.push(roundRecord(name,sentSides,reads,models,serial,unsentSide));
   return {status:'ok',reads,serial,sentSides,...(unsentSide?{refusedUnsentSide:unsentSide}:{})};
  };
  // Stamp side clear (2026-12-12, Gary-approved offline change): read all three strips of that side in one round
  // (2 requests). On a miss, read the three strips of the other side (2 more). Together these are the same six strips
  // as the full round below, so the most this path can send is 4, the same as before; a hit costs 2 instead of 4.
  if(side==='front' || side==='back') {
   const other=side==='front'?'back':'front';
   const hit=await readRegions(STRIPS,'serial_side_retry',side);
   if(hit.serial || hit.status==='no_photo') return {...hit,targeted:side};
   const otherPhoto=other==='front'?front:back;
   if(!otherPhoto) return {...hit,targeted:side};
   const second=await readRegions(STRIPS,'serial_other_side_retry',other);
   return second.serial ? {...second,targeted:side} : {...hit,targeted:side,fallback:second};
  }
  const corners=[['upper left',{x0:0,x1:0.46,y0:0,y1:0.48}],
                 ['upper right',{x0:0.54,x1:1,y0:0,y1:0.48}]];
  const first=await readRegions(corners,'serial_corner_retry');
  if(first.serial || first.status==='no_photo') return first;
  // Only on a miss: inspect the remaining full-width strips, including
  // bottom corners and middle stamps. This avoids a second call on successes.
  const second=await readRegions(STRIPS,'serial_full_retry');
  return second.serial ? second : {...first,fallback:second};
 } catch(e) {return {status:'error',reads:[],serial:null};}
}
