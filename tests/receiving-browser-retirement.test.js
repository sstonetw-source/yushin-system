'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync('src/services/receiving-browser.js','utf8');
test('published app includes only receipt transport, never the retained server accounting source',()=>{
 const app=fs.readFileSync('app.js','utf8'),core=fs.readFileSync('src/services/receiving.js','utf8');
 assert.ok(app.includes(source));assert.equal(app.includes(core),false);
 assert.doesNotMatch(app,/async function validateV2ReceiptSource\(/);
 assert.doesNotMatch(app,/async function validateReceiptPurchaseDocument\(/);
 assert.doesNotMatch(source,/runRoleTransaction|db\.|tx\.|transaction\.|\.collection\(/);
 assert.ok(fs.readFileSync('tools/build-receiving-runtime.cjs','utf8').includes("read('src/services/receiving.js')"));
});
test('receipt retry always delegates the original ID and options, including after a lost backend response',async()=>{
 const calls=[],options={actorUid:'buyer',actorRole:'purchaser'};let lost=true;
 const c=vm.createContext({APP_ENVIRONMENT:'production',receiveV2SupplyEmulator:async(...args)=>{
  calls.push(args);if(lost){lost=false;throw Error('reply lost');}return {receiptId:'original-op'};
 }});vm.runInContext(source,c);
 await assert.rejects(c.receiveSupplyOrderRecord('S',2,'LOT','2028-01-01','original-op',options),/reply lost/);
 assert.equal((await c.receiveSupplyOrderRecord('S',2,'LOT','2028-01-01','original-op',options)).receiptId,'original-op');
 assert.deepEqual(calls[0],calls[1]);assert.equal(calls[0][5],options);
});
test('missing or disabled backend cannot revive a browser stock writer in any environment',async()=>{
 for(const environment of ['production','preview','emulator',undefined]){
  let writes=0;
  const c=vm.createContext({APP_ENVIRONMENT:environment,db:{collection:()=>writes++},runRoleTransaction:()=>writes++});
  vm.runInContext(source,c);
  await assert.rejects(c.receiveSupplyOrderRecord('S',1,'','','original-op'),/禁止改用舊入庫交易/);
  c.receiveV2SupplyEmulator=async()=>{throw Error('backend gate disabled');};
  await assert.rejects(c.receiveSupplyOrderRecord('S',1,'','','original-op'),/backend gate disabled/);
  await assert.rejects(c.allocateFreeReceiptStockToShortages('P','W',1,'actor'),/瀏覽器直接配貨已停用/);
  assert.equal(writes,0);
 }
});
test('standalone transfer transport preserves old documents and refuses browser writes in every environment',async()=>{
 const transfer=fs.readFileSync('src/services/warehouse-transfer.js','utf8');
 assert.doesNotMatch(transfer,/runRoleTransaction|tx\.(?:set|update|delete)|function writeTransferLots/);
 assert.equal(fs.readFileSync('app.js','utf8').includes("type:'warehouse_transfer_out'"),false);
 for(const environment of ['production','preview','emulator',undefined]){
  let writes=0;
  const c=vm.createContext({APP_ENVIRONMENT:environment,currentUser:{uid:'W'},currentUserRole:'warehouse',
   runRoleTransaction:()=>writes++,db:{collection:()=>({doc:()=>({get:async()=>({exists:true,data:()=>({status:'IN_TRANSIT'})})})})}});
  vm.runInContext(transfer,c);
  await assert.rejects(c.commitWarehouseTransfer({id:'original-transfer',qty:1}),/請保留原資料/);
  await assert.rejects(c.commitWarehouseTransferReceipt('original-transfer'),/請保留原調撥憑證/);
  assert.equal(writes,0);
 }
});
