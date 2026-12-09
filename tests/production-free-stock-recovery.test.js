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
