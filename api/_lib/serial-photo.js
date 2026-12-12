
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
// Serial retry crops (2026-12-12, Gary-approved offline change): an overlapping 3x3 grid per side, cut at the
// photo's own resolution (no enlargement: OpenAI shrinks any image whose short side exceeds 768 px, so enlarging only
// costs time and data). Each tile is 45% of the width and height; tiles start at 0, 27.5% and 55%, so neighbours
// overlap by 17.5% of the card in both directions and together cover the whole photo. Anything up to 17.5% of the
// card wide or tall (a serial stamp) lies entirely inside at least one tile, so no stamp is cut in half everywhere.
export const GRID_TILE=0.45, GRID_STARTS=[0,0.275,0.55];
const ROWS=['top','middle','bottom'], COLS=['left','centre','right'];
export const GRID=GRID_STARTS.flatMap((y0,r)=>GRID_STARTS.map((x0,c)=>[`${ROWS[r]} ${COLS[c]}`,
 {x0,x1:Math.min(1,+(x0+GRID_TILE).toFixed(4)),y0,y1:Math.min(1,+(y0+GRID_TILE).toFixed(4))}]));
// Default cropper: decodes each photo ONCE per retry and cuts every tile from that copy at native resolution.
export function nativeCropper() {
 const decoded=new Map();
 return async (dataUrl,box)=>{
  const { Jimp } = await import('jimp');
  if(!decoded.has(dataUrl)) decoded.set(dataUrl, await Jimp.read(Buffer.from(String(dataUrl).split(',')[1]||'','base64')));
  const img=decoded.get(dataUrl), W=img.bitmap.width, H=img.bitmap.height;
  const x=Math.max(0,Math.floor(box.x0*W)), y=Math.max(0,Math.floor(box.y0*H));
  const w=Math.max(8,Math.min(W-x,Math.ceil((box.x1-box.x0)*W))), h=Math.max(8,Math.min(H-y,Math.ceil((box.y1-box.y0)*H)));
  return img.clone().crop({x,y,w,h}).getBase64('image/jpeg',{quality:92});
 };
}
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
 const rounds=[];
 const out=await readSerialRounds(front,back,askVision,models,crop||nativeCropper(),side,rounds);
 return {...out,rounds};
}
async function readSerialRounds(front,back,askVision,models,crop,side,rounds) {
 try {
  const readRegions=async(regions,name,only=null)=>{
   const images=[],labels=[],sentSides=[];
   for(const [side,photo] of [['front',front],['back',back]]) {
    if(!photo || (only && side!==only)) continue;
    sentSides.push(side);
    for(const [label,region] of regions) {
     images.push(await crop(photo,region));
     labels.push(`${images.length}: ${side}, ${label}`);
    }
   }
   if(!images.length) return {status:'no_photo',reads:[],serial:null};
   const prompt=`These are overlapping close crops of trading-card photos (a 3 x 3 grid per side; the same stamp may appear in two crops). Image labels: ${labels.join('; ')}.
Find a physical foil-stamped serial number. Transcribe EACH digit separately, then return the exact number as printed (e.g. 371/375 is NOT 037/375). Inspect the numerator carefully for faint, overlapping, or stylized digits. Never infer digits from the parallel, checklist, card number, or another listing. Dates and copyright text are not serials. If any digit is unclear, return null, not a guess. Report which side shows the stamp.`;
   const read=model=>askVision({model,name,schema,maxTokens:180,frontImage:images[0],extraImages:images.slice(1),prompt}).catch(()=>null);
   const reads=await Promise.all([read(models.fast),read(models.strong)]);
   const serial=agreeSerialReads(reads,sentSides);
   // Both readers agree on a serial, but on a side they were not shown: refused, and recorded.
   const unsentSide=!serial && agreeSerialReads(reads,['front','back']) ? reads[0].stampedSerialSide : null;
   rounds.push(roundRecord(name,sentSides,reads,models,serial,unsentSide));
   return {status:'ok',reads,serial,sentSides,...(unsentSide?{refusedUnsentSide:unsentSide}:{})};
  };
  // Stamp side clear: that side's grid first (2 requests); on a miss, the other side's grid (2 more). Max 4, as before.
  if(side==='front' || side==='back') {
   const other=side==='front'?'back':'front';
   const hit=await readRegions(GRID,'serial_grid_side_retry',side);
   if(hit.serial || hit.status==='no_photo') return {...hit,targeted:side};
   const otherPhoto=other==='front'?front:back;
   if(!otherPhoto) return {...hit,targeted:side};
   const second=await readRegions(GRID,'serial_grid_other_side_retry',other);
   return second.serial ? {...second,targeted:side} : {...hit,targeted:side,fallback:second};
  }
  // Side not clear: one round with both sides' grids (2 requests; before: corners then strips, up to 4). The grid
  // covers every part of both photos, so a second round would only repeat the same areas.
  return await readRegions(GRID,'serial_grid_retry');
 } catch(e) {return {status:'error',reads:[],serial:null};}
}
