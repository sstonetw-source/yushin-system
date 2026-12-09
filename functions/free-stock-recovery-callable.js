'use strict';
const {allowProductionTransaction}=require('./production-transaction-gate');
const {listReleasedV2FreeStock,resumeReleasedV2FreeStock}=require('./single-item-location-service');

// Recovery delegates to the original movement and coordinator checkpoint.
// Clients cannot specify quantities, warehouses or replacement operation IDs.
function createFreeStockRecoveryCallables({onCall,HttpsError,getDatabase,env=process.env}){
 const wrap=service=>onCall({region:'asia-east1'},async request=>{
  if(!allowProductionTransaction('FREE_STOCK_RECOVERY',env))
   throw new HttpsError('failed-precondition','取消釋放庫存續傳尚未正式啟用');
  if(!request.auth?.uid)throw new HttpsError('unauthenticated','請先登入');
  const db=getDatabase();
  if(db.projectId!=='yu-shing-company'||db.databaseId!=='(default)')
   throw new HttpsError('failed-precondition','配貨續傳資料庫與授權專案不一致');
  try{return await service(db,request.auth.uid,request.data,'CANCELLED_ORDER_RELEASE');}
  catch(error){
   if(['invalid-argument','permission-denied','failed-precondition','not-found','already-exists'].includes(error.code))
    throw new HttpsError(error.code,error.message);
   console.error('Free stock recovery failed',error);
   throw new HttpsError('internal','配貨結果尚未確認，請保留原釋放憑證再核對');
  }
 });
 return {listV2FreeStockRecovery:wrap(listReleasedV2FreeStock),
  resumeV2FreeStockRecovery:wrap(resumeReleasedV2FreeStock)};
}
module.exports={createFreeStockRecoveryCallables};
