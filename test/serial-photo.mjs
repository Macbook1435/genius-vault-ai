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
// Location not clear: one round with the 3 x 3 grid of both sides (18 crops, 2 requests).
assert.equal(out.serial.text,'033/250');assert.equal(crops.length,18);assert.equal(calls.length,2);
assert.ok(calls.every(c=>c.extraImages.length===17));
assert.ok(calls.every(c=>c.name==='serial_grid_retry'));
// Nothing readable: still only 2 requests (one round covers every part of both photos).
crops.length=0;calls.length=0;
const askMiss=async args=>{calls.push(args);return read(null,null);};
const miss=await readSerialFromPhotos('front','back',askMiss,{fast:'reader-a',strong:'reader-b'},crop);
assert.equal(miss.serial,null);assert.equal(calls.length,2);assert.equal(crops.length,18);
// Stamp side clear (both full-card checks agree): only that side's grid, one round (2 requests).
crops.length=0;calls.length=0;
const side=await readSerialFromPhotos('front','back',ask,{fast:'reader-a',strong:'reader-b'},crop,{side:'front'});
assert.equal(side.serial.text,'033/250');assert.equal(crops.length,9);assert.equal(calls.length,2);
assert.ok(crops.every(c=>c.photo==='front'));
// Side clear but nothing readable: other side's grid, never more than 4 requests.
crops.length=0;calls.length=0;
const none=await readSerialFromPhotos('front','back',async a=>{calls.push(a);return read(null,null);},{fast:'reader-a',strong:'reader-b'},crop,{side:'back'});
assert.equal(none.serial,null);assert.equal(calls.length,4);
assert.ok(calls.every(c=>!c.prompt.includes('Aqua')&&!c.prompt.includes('Tyler')));
const failure=await readSerialFromPhotos('front',null,async()=>{throw Error('unavailable')},{fast:'a',strong:'b'},crop);
assert.equal(failure.serial,null);
console.log('Serial photo checks passed: 3x3 grid retry, side-targeted retry, enlarged front/back retry, two independent readers, leading zeros, mismatched digits/sides, dates, invalid runs, and safe failure.');
