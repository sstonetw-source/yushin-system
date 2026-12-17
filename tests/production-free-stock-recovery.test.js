'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');

test('production recovery refuses the legacy writer before reading or changing any ledger',async()=>{
 const context=vm.createContext({APP_ENVIRONMENT:'production'});
 vm.runInContext(fs.readFileSync('modules/free-stock-recovery.js','utf8'),context);
 let transactions=0;
 await assert.rejects(context.YushinFreeStockRecovery.recoverLocation({
  runTransaction:async()=>{transactions++;},
  assertContext:()=>{throw Error('legacy worker entered');}
 }),/待配貨紀錄已保留/);
 assert.equal(transactions,0);
});

test('production recovery uses the original movement after a lost reply and refuses role or project changes',async()=>{
 const calls=[];
 let lost=true,role='warehouse';
 const app={options:{projectId:'yu-shing-company'}};
 const context=vm.createContext({APP_ENVIRONMENT:'production',
  location:{origin:'https://sstonetw-source.github.io',pathname:'/yushin-system/'},
  currentUser:{uid:'U'},currentUserRole:role,canReceiveInventoryCapability:()=>true,canAccessPage:()=>true,
  db:{app},firebase:{auth:()=>({app,currentUser:{uid:'U'}}),app:()=>({functions:()=>({app,
   httpsCallable:name=>async payload=>{
    calls.push({name,payload:structuredClone(payload)});
    if(lost){lost=false;throw Error('reply lost');}
    return {data:{sourceMovementId:payload.movementId,status:'completed',productKey:'P',warehouseId:'W',
     maxQty:2,allocatedQty:2,recoveryPending:false,affectedOrderIds:['O']}};
   }})}),functions:()=>{}}
 });
 vm.runInContext(fs.readFileSync('transaction-rollout-config.js','utf8'),context);
 vm.runInContext(fs.readFileSync('modules/free-stock-recovery.js','utf8'),context);
 const api=context.YushinFreeStockRecovery;
 await assert.rejects(api.resumeV2Recovery('original-movement'),/reply lost/);
 await api.resumeV2Recovery('original-movement');
 assert.deepEqual(calls[0],calls[1]);
 context.currentUserRole='sales';
 await assert.rejects(api.resumeV2Recovery('original-movement'),/權限/);
 context.currentUserRole='warehouse';app.options.projectId='other';
 await assert.rejects(api.resumeV2Recovery('original-movement'),/專案/);
 assert.equal(calls.length,2);
});
