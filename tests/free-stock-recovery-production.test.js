'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {allowFreeStockAllocationDatabase}=require('../functions/free-stock-allocation-gate');
const {createFreeStockRecoveryCallables}=require('../functions/free-stock-recovery-callable');
const {advanceReleasedV2FreeStock}=require('../functions/single-item-location-service');
const production={GCLOUD_PROJECT:'yu-shing-company',ENABLE_PRODUCTION_FREE_STOCK_RECOVERY_BACKEND:'true'};
class HttpsError extends Error { constructor(code,message){super(message);this.code=code;} }

test('cancellation recovery requires its independent production gate and excludes main-transfer purpose',()=>{
 const db={projectId:'yu-shing-company'};
 assert.equal(allowFreeStockAllocationDatabase(db,production,'CANCELLED_ORDER_RELEASE'),true);
 for(const env of [{...production,ENABLE_PRODUCTION_FREE_STOCK_RECOVERY_BACKEND:'false'},
  {...production,GCP_PROJECT:'other'}, {...production,FIRESTORE_EMULATOR_HOST:'localhost:8080'}])
  assert.equal(allowFreeStockAllocationDatabase(db,env,'CANCELLED_ORDER_RELEASE'),false);
 for(const purpose of ['', 'MAIN_TRANSFER','CLOSED_CUSTOMER_RETURN'])
  assert.equal(allowFreeStockAllocationDatabase(db,production,purpose),false);
});

test('recovery callables reject disabled gates, missing login and wrong database before source access',async()=>{
 let reads=0;
 const create=(env,db)=>createFreeStockRecoveryCallables({env,HttpsError,onCall:(_,fn)=>fn,
  getDatabase:()=>{reads++;return db;}});
 await assert.rejects(create({},{ }).listV2FreeStockRecovery({auth:{uid:'U'},data:{}}),{code:'failed-precondition'});
 await assert.rejects(create(production,{}).resumeV2FreeStockRecovery({data:{movementId:'M'}}),{code:'unauthenticated'});
 assert.equal(reads,0);
 await assert.rejects(create(production,{projectId:'yu-shing-company',databaseId:'other'})
  .listV2FreeStockRecovery({auth:{uid:'U'},data:{}}),{code:'failed-precondition'});
});

test('production recovery refuses a receipt or main-transfer movement as a cancellation source',async()=>{
 const keys=['GCLOUD_PROJECT','GCP_PROJECT','GOOGLE_CLOUD_PROJECT','FIREBASE_CONFIG','FUNCTIONS_EMULATOR',
  'FIRESTORE_EMULATOR_HOST','FIREBASE_AUTH_EMULATOR_HOST','ENABLE_PRODUCTION_FREE_STOCK_RECOVERY_BACKEND'];
 const saved=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
 try{
  for(const k of keys)delete process.env[k];Object.assign(process.env,production);
  for(const event of [{type:'warehouse_transfer_in',sourceType:'WAREHOUSE_TRANSFER'},
   {type:'receipt',sourceType:'SUPPLY_ORDER',receiptId:'R'},
   {v2FreeStockSource:'CLOSED_CUSTOMER_RETURN'}]){
   let writes=0;
   const db={projectId:'yu-shing-company',collection:name=>({doc:id=>({path:name+'/'+id})}),
    runTransaction:fn=>fn({get:async ref=>({exists:true,data:()=>ref.path.startsWith('users/')?{role:'warehouse',active:true}:event}),
     set:()=>writes++,update:()=>writes++})};
   await assert.rejects(advanceReleasedV2FreeStock(db,'U',{movementId:'M'},'CANCELLED_ORDER_RELEASE'));
   assert.equal(writes,0);
  }
 }finally{for(const k of keys){if(saved[k]===undefined)delete process.env[k];else process.env[k]=saved[k];}}
});
