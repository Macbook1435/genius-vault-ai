import assert from 'node:assert/strict';
import { serialValue, agreeSerialReads, readSerialFromPhotos } from '../api/_lib/serial-photo.js';
const read=(text='033/250',side='front')=>({stampedSerial:text,stampedSerialSide:side,stampedSerialAppearance:'upper left foil stamp',isDate:false});
assert.equal(serialValue('033/250').text,'033/250');
assert.equal(serialValue('9/14/25'),null);
assert.equal(serialValue('251/250'),null);
assert.equal(agreeSerialReads([read(),read()]).den,250);
assert.equal(agreeSerialReads([read(),read('034/250')]),null);
assert.equal(agreeSerialReads([read(),read('033/250','back')]),null);
assert.equal(agreeSerialReads([read(),{...read(),isDate:true}]),null);
assert.equal(agreeSerialReads([read(),null]),null);
const crops=[],calls=[];
const crop=async(photo,box)=>{crops.push({photo,box});return photo+'-slice';};
const ask=async args=>{calls.push(args);return read();};
const out=await readSerialFromPhotos('front','back',ask,{fast:'reader-a',strong:'reader-b'},crop);
// Location not clear: the 4 enlarged upper corners first (front + back); a hit stops there (2 requests).
assert.equal(out.serial.text,'033/250');assert.equal(crops.length,4);assert.equal(calls.length,2);
assert.ok(calls.every(c=>c.extraImages.length===3));
assert.ok(calls.every(c=>c.name==='serial_corner_retry'));
// Corner miss: then all 6 strips of both sides (2 more requests, 4 total, 10 crops).
crops.length=0;calls.length=0;
const askMiss=async args=>{calls.push(args);return args.name==='serial_full_retry'?read():read(null,null);};
const miss=await readSerialFromPhotos('front','back',askMiss,{fast:'reader-a',strong:'reader-b'},crop);
assert.equal(miss.serial.text,'033/250');assert.equal(calls.length,4);assert.equal(crops.length,10);
// Stamp side clear (both full-card checks agree): only that side's 3 strips, one round (2 requests).
crops.length=0;calls.length=0;
const side=await readSerialFromPhotos('front','back',ask,{fast:'reader-a',strong:'reader-b'},crop,{side:'front'});
assert.equal(side.serial.text,'033/250');assert.equal(crops.length,3);assert.equal(calls.length,2);
assert.ok(crops.every(c=>c.photo==='front'));
// Side clear but nothing readable: other side's strips, never more than 4 requests.
crops.length=0;calls.length=0;
const none=await readSerialFromPhotos('front','back',async a=>{calls.push(a);return read(null,null);},{fast:'reader-a',strong:'reader-b'},crop,{side:'back'});
assert.equal(none.serial,null);assert.equal(calls.length,4);
assert.ok(calls.every(c=>!c.prompt.includes('Aqua')&&!c.prompt.includes('Tyler')));
const failure=await readSerialFromPhotos('front',null,async()=>{throw Error('unavailable')},{fast:'a',strong:'b'},crop);
assert.equal(failure.serial,null);
console.log('Serial photo checks passed: corner-first retry, strip fallback, side-targeted retry, enlarged front/back retry, two independent readers, leading zeros, mismatched digits/sides, dates, invalid runs, and safe failure.');
