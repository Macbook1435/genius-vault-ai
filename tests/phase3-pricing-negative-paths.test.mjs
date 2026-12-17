// Ported from test/cardlists-license-coverage-audit-20261010. Kept: the gate test (unchanged).
// Replaced for review: its three safeSoldResponse tests -> equivalent backstop tests in tests/pricing-safety.test.mjs
// (safe-sold-response is not adopted; scan-response-policy is the single backstop).
import test from 'node:test';
import assert from 'node:assert/strict';
import {requestExactSales} from '../api/_lib/exact-pricing-gate.js';

const sales=()=>({status:'comps_found',count:2,min:10,max:900,median:455,mean:455,items:[{price:10},{price:900}]});

test('Tuten 33/50: verified stamp without verified parallel never calls pricing',async()=>{
 let calls=0;
 const result=await requestExactSales({
   identityTrusted:true,mode:'parallel',parallelId:null,
   serialNumber:'33/50',numberedTo:50,serialVerified:true,
   parallelMatched:false,catalogAvailable:false,
 },()=>{calls++;return sales()});
 assert.equal(result.called,false);
 assert.equal(result.result,null);
 assert.equal(calls,0);
});
