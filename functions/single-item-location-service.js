'use strict';
// Internal v2 location planner and Emulator-only atomic writer. Do NOT expose
// a Callable until all fulfillment writers support the same location ledger.
const {createHash}=require('node:crypto');
const core=require('./shared/reservation-core');
const {allowFreeStockAllocationDatabase}=require('./free-stock-allocation-gate');
function reject(message,code='failed-precondition'){const e=new Error(message);e.code=code;throw e;}
function ident(v,name){if(typeof v!=='string'||!v||v!==v.trim()||v.includes('/')||v.length>160)reject(name+'不正確','invalid-argument');return v;}
function integer(v,name){if(!Number.isSafeInteger(v)||v<0)reject(name+'異常');return v;}
function normalizeSingleItemIntent(data){
 if(!data||typeof data!=='object'||Array.isArray(data)||Object.keys(data).some(x=>!['orderId','itemId','warehouseIds'].includes(x)))
   reject('請求內容不正確','invalid-argument');
 const orderId=ident(data.orderId,'訂單'),itemId=ident(data.itemId,'品項');
 if(!Array.isArray(data.warehouseIds)||(data.warehouseIds.length<1||data.warehouseIds.length>2))
   reject('必須提供 1–2 個候選倉','invalid-argument');
 const warehouseIds=data.warehouseIds.map(w=>ident(w,'倉庫')).sort();
 if(warehouseIds[0]===warehouseIds[1])reject('候選倉庫重複','invalid-argument');
 return {orderId,itemId,warehouseIds};
}
function checkStock(s,label){
 const onHand=integer(s.onHand,'實貨'),reserved=integer(s.reserved,'預留');
 const transferFreeInTransit=integer(s.transferFreeInTransit??0,'途中');
 if(reserved+transferFreeInTransit>onHand)reject(label+'庫存與途中帳不一致');
 return {onHand,reserved,transferFreeInTransit};
}
function normalizeCommitIntent(data){
 if(!data||typeof data!=='object'||Array.isArray(data)
   ||Object.keys(data).some(k=>!['orderId','itemId','warehouseIds','attemptId','syncAttemptId'].includes(k)))
   reject('請求內容不正確','invalid-argument');
 const intent=normalizeSingleItemIntent({orderId:data.orderId,itemId:data.itemId,warehouseIds:data.warehouseIds});
 const attemptId=ident(data.attemptId,'操作識別碼'),syncAttemptId=ident(data.syncAttemptId,'同步識別碼');
 if(!/^[a-zA-Z0-9_-]{12,96}$/.test(attemptId)||syncAttemptId.length>96)
   reject('操作或同步識別碼格式不正確','invalid-argument');
 const hash=createHash('sha256').update(JSON.stringify({...intent,syncAttemptId})).digest('hex');
 return {...intent,attemptId,syncAttemptId,hash};
}
function normalizeOrderCommitIntent(data){
 const fields=['orderId','itemIds','warehouseIds','attemptId','syncAttemptId'];
 if(!data||typeof data!=='object'||Array.isArray(data)||Object.keys(data).some(k=>!fields.includes(k))
   ||!Array.isArray(data.itemIds)||data.itemIds.length<1||data.itemIds.length>15)
  reject('整單雙倉一次須包含 1 至 15 個品項','invalid-argument');
 const itemIds=data.itemIds.map(value=>ident(value,'品項')).sort();
 if(new Set(itemIds).size!==itemIds.length)reject('訂單品項重複','invalid-argument');
 const single=normalizeCommitIntent({orderId:data.orderId,itemId:itemIds[0],warehouseIds:data.warehouseIds,
  attemptId:data.attemptId,syncAttemptId:data.syncAttemptId});
 const intent={orderId:single.orderId,itemIds,warehouseIds:single.warehouseIds,syncAttemptId:single.syncAttemptId};
 return {...intent,attemptId:single.attemptId,hash:createHash('sha256').update(JSON.stringify(intent)).digest('hex')};
}
async function commitOrderTwoWarehouse(db,uid,data){
 if(!process.env.FIRESTORE_EMULATOR_HOST||db.projectId!=='demo-yushin')
  reject('整單雙倉 v2 提交目前僅允許 demo-yushin Emulator');
 const operation=normalizeOrderCommitIntent(data);
 return runLocationReservation(db,uid,{orderId:operation.orderId,itemIds:operation.itemIds,
  warehouseIds:operation.warehouseIds},operation);
}
async function commitSingleItemTwoWarehouse(db,uid,data){
 // Even a direct accidental import cannot write v2 into Preview/production yet.
 if(!process.env.FIRESTORE_EMULATOR_HOST||db.projectId!=='demo-yushin')
   reject('雙倉 v2 提交目前僅允許 demo-yushin Emulator');
 const operation=normalizeCommitIntent(data);
 const {orderId,itemId,warehouseIds}=operation;
 return runLocationReservation(db,uid,{orderId,itemId,warehouseIds},operation);
}
async function planSingleItemTwoWarehouse(db,uid,input){
 return runLocationReservation(db,uid,normalizeSingleItemIntent(input));
}
async function runLocationReservation(db,uid,input,operation=null){
 ident(uid,'登入者');
 const wholeOrder=Array.isArray(input?.itemIds);
 const {orderId,warehouseIds}=wholeOrder?input:normalizeSingleItemIntent(input);
 const requestedItemIds=wholeOrder?input.itemIds:[input.itemId];
 const ref=(name,id)=>db.collection(name).doc(id);
 const action=wholeOrder?'order_location_reservation':'single_item_location_reservation';
 const receiptRef=operation?ref('reservationOperationReceipts',(wholeOrder?'order-v2-':'single-v2-')+operation.attemptId):null;
 return db.runTransaction(async tx=>{
  const profile=await tx.get(ref('users',uid));
  if(!profile.exists||profile.data().active===false||profile.data().disabled===true)
    reject('使用者已停用或不存在','permission-denied');
  const role=profile.data().role;
  if(!['admin','purchaser','warehouse','sales','engineer'].includes(role))
    reject('角色不可檢視預留','permission-denied');
  // Re-read the current owner even when returning an already-applied receipt.
  // A former sales/engineer owner must not inspect a result after reassignment.
  const orderRef=ref('orders',orderId),snap=await tx.get(orderRef);
  if(!snap.exists)reject('訂單不存在','not-found');
  const order=snap.data();
  if(['sales','engineer'].includes(role)&&order.ownerUid!==uid)
    reject('非負責業務不得檢視庫存配置','permission-denied');
  if(operation){
   const applied=await tx.get(receiptRef);
   if(applied.exists){
    const receipt=applied.data();
    if(receipt.actorUid!==uid||receipt.actorRole!==role||receipt.intentHash!==operation.hash
      ||receipt.orderId!==orderId||receipt.action!==action
      ||(wholeOrder?JSON.stringify(receipt.itemIds)!==JSON.stringify(requestedItemIds):receipt.itemId!==requestedItemIds[0]))
      reject('操作識別碼已用於其他交易','already-exists');
    return {...receipt.result,status:'already-applied',receiptId:receiptRef.id};
   }
  }
  if(operation&&(!order.ownerUid||!order.salesCode||order.inventoryReservationStatus!=='pending'
    ||order.inventoryReservationAttemptId!==operation.syncAttemptId))
    reject('來源訂單同步狀態或所有權已變更，請重新讀取');
  if(['cancelled','canceled','void','voided','deleted','closed','completed','已取消','作廢','已完成','結案'].some(x=>
      [order.status,order.orderStatus].some(v=>String(v||'').toLowerCase()===x)))
    reject('已取消或結案訂單不可建立預留');
  if(!Array.isArray(order.items))reject('訂單缺少品項');
  if(wholeOrder){
   const sourceIds=order.items.map(row=>row?.itemId);
   if(sourceIds.length!==requestedItemIds.length||new Set(sourceIds).size!==sourceIds.length
     ||sourceIds.some(value=>!requestedItemIds.includes(value)))
    reject('整單雙倉必須包含來源全部且唯一的品項');
   if(['deliveryRecords','returnRecords','warehouseShipmentRecords'].some(key=>
       order[key]!==undefined&&(!Array.isArray(order[key])||order[key].length))
     ||integer(order.logisticsTransfersPending??0,'調撥途中')>0)
    reject('整單初始預留不可含既有物流或退貨紀錄');
  }
  // Read each authoritative stock document once. Later lines see the proposed
  // balance after earlier source-order lines, never independent old snapshots.
  // Nothing is queued for Firestore until every line has validated successfully.
  const companyStates=new Map(),warehouseStates=new Map(),masters=new Map(),products=new Map(),plans=[];
  const previousCompanyHolds=new Map(),previousWarehouseHolds=new Map();
  const itemIds=wholeOrder?order.items.map(row=>row.itemId):requestedItemIds;
  for(const itemId of itemIds){
   const matches=order.items.map((v,index)=>({v,index,id:String(v.itemId||'item-'+(index+1))})).filter(x=>x.id===itemId);
   if(matches.length!==1)reject('來源品項不是唯一');
   const item=matches[0].v;
   if(wholeOrder&&String(item.productType||item.type||'').trim().toUpperCase()==='SERVICE'){
    const product=await tx.get(ref('products',ident(item.productId,'服務主檔')));
    if(!product.exists||product.data().active===false
      ||String(product.data().productType||product.data().type||'').trim().toUpperCase()!=='SERVICE')
     reject('服務品項主檔不一致');
    const ledger=await tx.get(ref('inventoryReservations',orderId+'__'+itemId));
    if(ledger.exists)reject('服務品項已有實貨預留來源，須先稽核');
    if(item.fulfillmentType==='DIRECT_SHIP')reject('服務品項不能使用商品直送');
    for(const field of ['reservedQty','shortageQty','supplyOrderedQty','receivedQty','dispatchPreparedQty','warehouseShippedQty','deliveredQty','returnedQty'])
     if(item[field]!==undefined&&item[field]!==0)reject('服務品項不可有實貨數量');
    continue;
   }
   if((item.fulfillmentType||'WAREHOUSE')!=='WAREHOUSE'||String(item.productType||item.type||'').toUpperCase()==='SERVICE'
     ||item.transferPendingId||item.custodyTransferId||integer(item.dispatchPreparedQty??0,'備貨量')>0)
     reject('非實體倉或已開始物流的品項不可預留');
   if(operation&&(integer(item.supplyOrderedQty??0,'供應量')||integer(item.receivedQty??0,'已收貨')))
     reject('已開始供應或收貨的品項不可用初始雙倉提交');
   const requested=integer(item.qty??item.orderedQty,'訂購量');
   if(wholeOrder&&(!requested||(item.qty!==undefined&&item.orderedQty!==undefined&&item.qty!==item.orderedQty)))
    reject('整單雙倉訂購數量必須為一致的正整數');
   const productId=ident(item.productId,'產品主檔');
   const productKey=ident(item.inventoryProductKey||productId,'庫存產品');
   const hint=ident(item.warehouseId||order.warehouseId,'來源倉');
   if(!warehouseIds.includes(hint))reject('候選倉庫須包含來源指定倉');
   if(!products.has(productId))products.set(productId,await tx.get(ref('products',productId)));
   const productSnap=products.get(productId);
   if(!productSnap.exists||String(productSnap.data().productType||productSnap.data().type||'').toUpperCase()==='SERVICE')
     reject('服務商品不可實體預留');
   if(!companyStates.has(productKey)){
    const stockRef=ref('inventory',encodeURIComponent(productKey)),companySnap=await tx.get(stockRef);
    if(!companySnap.exists||companySnap.data().productKey!==productKey)reject('公司庫存資料不完整');
    const stock={...checkStock(companySnap.data(),'公司'),productKey};
    companyStates.set(productKey,{ref:stockRef,initialReserved:stock.reserved,current:stock});
   }
   const companyState=companyStates.get(productKey),company=companyState.current;
   const warehouses=[],stocks={};
   for(const warehouseId of warehouseIds){
     if(!masters.has(warehouseId))masters.set(warehouseId,await tx.get(ref('warehouses',warehouseId)));
     const wh=masters.get(warehouseId);
     const stockRef=ref('warehouseStocks',encodeURIComponent(warehouseId)+'__'+encodeURIComponent(productKey));
     if(!warehouseStates.has(stockRef.path)){
      const raw=await tx.get(stockRef);
      if(!raw.exists)reject('來源分倉資料不存在');
      if(raw.data().productKey!==productKey||raw.data().warehouseId!==warehouseId)reject('候選位置不是啟用中實體倉');
      const stock={...checkStock(raw.data(),warehouseId),productKey,warehouseId};
      warehouseStates.set(stockRef.path,{ref:stockRef,initialReserved:stock.reserved,current:stock});
     }
     const stock=warehouseStates.get(stockRef.path).current;
     if(!wh.exists)reject('來源分倉資料不存在');
     const master={...wh.data(),id:warehouseId};
     if(master.active===false||master.systemCustody||master.warehouseType==='CUSTODY'
       ||warehouseId.startsWith('custody-'))
       reject('候選位置不是啟用中實體倉');
     warehouses.push(master);
     stocks[warehouseId]=stock;
   }
   const reservationRef=ref('inventoryReservations',orderId+'__'+itemId);
   const reservation=await tx.get(reservationRef);
   const previous=reservation.exists?reservation.data():{};
   if(wholeOrder&&reservation.exists&&(previous.locationSchemaVersion!==2
     ||integer(previous.quantity,'既有預留')+integer(previous.shortageQty,'既有缺口')!==requested))
    reject('整單初始化只接受需求一致的 v2 預留，不執行歷史格式遷移');
   if(wholeOrder&&reservation.exists&&Object.entries({orderId,itemId,productKey,
     ownerUid:order.ownerUid,salesCode:order.salesCode}).some(([field,expected])=>previous[field]!==expected))
    reject('整單既有預留來源或所有權不完整');
   if(previous.productKey&&previous.productKey!==productKey)reject('既有預留產品不符');
   if(previous.orderId&&previous.orderId!==orderId)reject('既有預留訂單不符');
   if(previous.itemId&&previous.itemId!==itemId)reject('既有預留品項不符');
   for(const [field,expected] of Object.entries({ownerUid:order.ownerUid,salesCode:order.salesCode}))
    if(previous[field]!==undefined&&previous[field]!==expected)reject('既有預留所有權不符');
   if(previous.lifecycleWarehouseIds!==undefined
     &&(!Array.isArray(previous.lifecycleWarehouseIds)
       ||JSON.stringify([...previous.lifecycleWarehouseIds].sort())!==JSON.stringify(warehouseIds)))
     reject('初始預留來源的原候選倉不得任意替換');
   const returned=integer(item.returnedQty??0,'退貨量'),delivered=integer(item.deliveredQty??0,'已交付量');
   if(returned>delivered)reject('累計交付與退貨數量不符');
   // Initial-only safe preview: no goods have moved; supply commitments are
   // excluded from actual available stock by the shared Reservation Core.
   if(delivered||returned||item.transferPendingId||item.custodyTransferId)reject('非初始預留不得使用本試點');
   const outstanding=requested;
   const inTransit=Math.max(0,integer(item.supplyOrderedQty??0,'供應量')-integer(item.receivedQty??0,'已收貨'));
   const plan=core.planLocationReservation({productKey,requestedQty:outstanding,
     itemReservedQty:item.reservedQty??0,inTransitQty:inTransit,
     reservation:previous,aggregateStock:company,warehouses,stocks,currentWarehouseId:hint});
   if(plan.companyReservedDelta!==plan.warehouseDeltas.reduce((s,r)=>s+r.reservedDelta,0))
     reject('預留差額不守恆');
   if(wholeOrder&&reservation.exists){
    // Validate the combined prior claims against the ORIGINAL accounts. Looking
    // at each line alone can conceal two ledgers claiming the same held units.
    const held=core.reservationStockDeltas({},previous);
    previousCompanyHolds.set(productKey,integer((previousCompanyHolds.get(productKey)||0)+held.companyReservedDelta,'整單既有預留合計'));
    for(const row of held.warehouseDeltas){
     const path=ref('warehouseStocks',encodeURIComponent(row.warehouseId)+'__'+encodeURIComponent(productKey)).path;
     previousWarehouseHolds.set(path,integer((previousWarehouseHolds.get(path)||0)+row.reservedDelta,'整單既有分倉預留合計'));
    }
   }
   const itemResult={orderId,itemId,productKey,requestedQty:outstanding,
     locations:plan.reservation.locations,reservedQty:plan.reservation.quantity,
     shortageQty:plan.reservation.shortageQty,remainingToOrderQty:plan.remainingToOrderQty,
     companyReservedDelta:plan.companyReservedDelta,
     warehouseDeltas:plan.warehouseDeltas};
   const nextCompany=company.reserved+plan.companyReservedDelta;
   integer(nextCompany,'公司預留');
   if(nextCompany+company.transferFreeInTransit>company.onHand)reject('公司庫存不足');
   // Validate every target before queuing any writes; callback retries re-read
   // the order, role, receipts, and all stock balances above.
   const changes=plan.warehouseDeltas.map(row=>{
    const stock=stocks[row.warehouseId];
    if(!stock)reject('預留差額含非候選倉');
    const reserved=integer(stock.reserved+row.reservedDelta,'分倉預留');
    if(reserved+stock.transferFreeInTransit>stock.onHand)reject('分倉庫存不足');
    return {...row,reserved};
   });
   companyState.current={...company,reserved:nextCompany};
   for(const row of changes){
    const state=warehouseStates.get(ref('warehouseStocks',encodeURIComponent(row.warehouseId)+'__'+encodeURIComponent(productKey)).path);
    state.current={...state.current,reserved:row.reserved};
   }
   plans.push({itemId,itemIndex:matches[0].index,productKey,previous,plan,changes,result:itemResult});
  }
  for(const [productKey,held] of previousCompanyHolds)
   if(companyStates.get(productKey).initialReserved<held)reject('公司原預留不足以支持整單既有預留合計');
  for(const [path,held] of previousWarehouseHolds)
   if(!warehouseStates.has(path)||warehouseStates.get(path).initialReserved<held)
    reject('分倉原預留不足以支持整單既有預留合計');
  const result=wholeOrder?{orderId,items:plans.map(row=>row.result)}:plans[0].result;
  if(!operation)return result;
  const now=new Date().toISOString();
  // Stable priority comes from the persisted source order, never the caller.
  // Older v2 ledgers without a valid source date keep their legacy fallback.
  const sourceDate=String(order.orderDate||order.date||order.createdAt||'').slice(0,10);
  const priorityDate=/^\d{4}-\d{2}-\d{2}$/.test(sourceDate)
    &&Number.isFinite(Date.parse(sourceDate+'T00:00:00Z'))
    &&new Date(sourceDate+'T00:00:00Z').toISOString().slice(0,10)===sourceDate
    ?sourceDate:'';
  const nextItems=[...order.items];
  for(const states of [companyStates,warehouseStates]){
   for(const state of states.values())if(state.current.reserved!==state.initialReserved)
    tx.update(state.ref,{reserved:state.current.reserved,updatedAt:now});
  }
  for(const context of plans){
   const {itemId,itemIndex,productKey,previous,plan,changes}=context;
   const next={...previous,...plan.reservation,orderId,itemId,productKey,
    ownerUid:order.ownerUid,salesCode:order.salesCode,lifecycleWarehouseIds:warehouseIds,
    ...(priorityDate?{orderDate:previous.orderDate||priorityDate}:{}),
    orderItemIndex:itemIndex,updatedAt:now};
   // The legacy warehouseId is a hint on the order, never a v2 quantity authority.
   delete next.warehouseId;
   nextItems[itemIndex]={...nextItems[itemIndex],reservedQty:next.quantity,shortageQty:next.shortageQty,inventoryProductKey:productKey};
   for(const row of changes){
    const movementPrefix=wholeOrder?'order-v2-'+operation.attemptId+'-'+itemIndex:'single-v2-'+operation.attemptId;
    tx.create(ref('inventoryMovements',movementPrefix+'-'+encodeURIComponent(row.warehouseId)),
     {sourceType:'order',sourceId:orderId,itemId,productKey,warehouseId:row.warehouseId,
      type:row.reservedDelta>0?'reserve':'release',qty:row.reservedDelta,
      actorUid:uid,actorRole:role,reservationOperationId:receiptRef.id,createdAt:now});
   }
   tx.set(ref('inventoryReservations',orderId+'__'+itemId),next);
  }
  tx.update(orderRef,{items:nextItems,updatedAt:now});
  tx.create(receiptRef,{action,orderId,...(wholeOrder?{itemIds:requestedItemIds}:{itemId:plans[0].itemId,productKey:plans[0].productKey}),
   actorUid:uid,actorRole:role,intentHash:operation.hash,syncAttemptId:operation.syncAttemptId,
   result,createdAt:now,status:'applied'});
  return {...result,status:'applied',receiptId:receiptRef.id};
 });
}

// Incremental, Emulator-only redistribution of genuinely free stock to an
// existing v2 single-item shortage. The initial reservation writer remains the
// same authority, and the Reservation Core owns all stock/ledger arithmetic.
const demandCore=require('./shared/procurement-demand-core');
function normalizeFreeStockIntent(input){
 const fields=['orderId','itemId','warehouseId','quantity','operationId','syncAttemptId'];
 if(!input||typeof input!=='object'||Array.isArray(input)
   ||Object.keys(input).some(k=>!fields.includes(k)))
   reject('自由庫存分配請求含未授權欄位','invalid-argument');
 const intent={};
 for(const field of ['orderId','itemId','warehouseId','operationId','syncAttemptId'])
  intent[field]=ident(input[field],field);
 if(!/^[a-zA-Z0-9_-]{12,96}$/.test(intent.operationId)||intent.syncAttemptId.length>96)
  reject('自由庫存操作或同步識別碼不正確','invalid-argument');
 intent.quantity=integer(input.quantity,'最大分配量');
 if(!intent.quantity)reject('分配量必須大於零','invalid-argument');
 return {...intent,hash:createHash('sha256').update(JSON.stringify(intent)).digest('hex')};
}
function freeStockTargetItem(order,itemId){
 if(!Array.isArray(order.items)||!order.items.length||order.items.length>15)
  reject('來源訂單不是可分配的有效訂單');
 const itemIds=order.items.map(row=>row?.itemId);
 if(itemIds.some(value=>typeof value!=='string'||!value)||new Set(itemIds).size!==itemIds.length)
  reject('來源訂單品項識別碼缺失或重複');
 const itemIndex=itemIds.indexOf(itemId);
 if(itemIndex<0)reject('找不到原分配品項');
 return {item:order.items[itemIndex],itemIndex};
}
async function commitSingleItemFreeStockAllocation(db,uid,input,batchContext=null,productionPurpose=''){
 if(!allowFreeStockAllocationDatabase(db,process.env,productionPurpose))
  reject('跨 v2 訂單自由庫存分配僅允許 demo-yushin Emulator');
 ident(uid,'登入者');
 const intent=normalizeFreeStockIntent(input),{orderId,itemId,warehouseId,operationId}=intent;
 const ref=(name,key)=>db.collection(name).doc(key);
 const movementRef=ref('inventoryMovements','single-v2-free-'+operationId);
 return db.runTransaction(async tx=>{
  const actor=await tx.get(ref('users',uid));
  if(!actor.exists||actor.data().active===false||actor.data().disabled===true
    ||!['admin','purchaser','warehouse'].includes(actor.data().role))
   reject('目前登入角色不可重新分配庫存','permission-denied');
  const actorRole=actor.data().role;
  let batchJob=null;
  if(batchContext){
   const runId=ident(batchContext.runId,'批次 ID');
   if(!/^[A-Za-z0-9_-]{12,80}$/.test(runId))reject('批次 ID 不正確','invalid-argument');
   const batchSnap=await tx.get(ref('reservationOperationReceipts','single-v2-free-batch-'+runId));
   batchJob=batchSnap.exists?batchSnap.data():null;
   if(!batchJob||batchJob.action!=='single_v2_free_stock_batch'
     ||batchJob.actorUid!==uid||batchJob.actorRole!==actorRole
     ||batchJob.warehouseId!==warehouseId)
    reject('配貨批次已由其他操作人員接手，請重新讀取');
   const batchIntent=normalizeAutomaticFreeStockIntent({runId,productKey:batchJob.productKey,
    warehouseId:batchJob.warehouseId,maxQty:batchJob.maxQty});
   if(batchJob.intentHash!==batchIntent.hash)reject('配貨批次來源意圖不一致');
   validateAutomaticFreeStockCheckpoint(batchJob,batchIntent);
  }
  // Even a replay must check that its source order still exists.
  const orderRef=ref('orders',orderId),orderSnap=await tx.get(orderRef);
  if(!orderSnap.exists)reject('待分配訂單不存在','not-found');
  const applied=await tx.get(movementRef);
  if(applied.exists){
   const proof=applied.data();
   if(proof.action!=='single_v2_free_stock_allocation'||proof.actorUid!==uid
     ||proof.actorRole!==actorRole||proof.orderId!==orderId||proof.itemId!==itemId
     ||proof.intentHash!==intent.hash)
    reject('分配操作 ID 已用於其他交易','already-exists');
   return {...proof.result,status:'already-applied',movementId:movementRef.id};
  }
  if(batchJob){
   const pending=batchJob.pending;
   if(batchJob.status!=='active'||!pending||pending.operationId!==operationId
     ||pending.orderId!==orderId||pending.itemId!==itemId
     ||pending.syncAttemptId!==intent.syncAttemptId||pending.quantity!==intent.quantity)
    reject('配貨指令已變更，不能執行舊批次工作');
  }
  const order=orderSnap.data();
  if(order.inventoryReservationStatus!=='completed'
    ||order.inventoryReservationAttemptId!==intent.syncAttemptId
    ||!['active','normal'].includes(order.status)
    ||!['normal','active',undefined,''].includes(order.orderStatus)
    ||!order.ownerUid||!order.salesCode)
   reject('來源訂單不是可分配的有效訂單');
  const {item,itemIndex}=freeStockTargetItem(order,itemId);
  const productId=ident(item.productId,'產品'),productKey=ident(item.inventoryProductKey||productId,'庫存產品');
  if(batchJob&&batchJob.productKey!==productKey)reject('批次與目標訂單產品不一致');
  const hint=ident(item.warehouseId||order.warehouseId,'來源指定倉');
  if(item.itemId!==itemId||(item.fulfillmentType||'WAREHOUSE')!=='WAREHOUSE'
    ||String(item.productType||item.type||'').toUpperCase()==='SERVICE'
    ||item.transferPendingId||item.custodyTransferId
    ||integer(order.logisticsTransfersPending??0,'調撥途中')>0
    ||integer(item.dispatchPreparedQty??0,'待送貨')>0
    ||integer(item.warehouseShippedQty??0,'已出貨')>0
    ||integer(item.deliveredQty??0,'已送達')>0
    ||integer(item.returnedQty??0,'已退貨')>0
    ||integer(item.supplyOrderedQty??0,'已採購')>0
    ||integer(item.receivedQty??0,'已收貨')>0
    ||integer(order.deliveredQty??0,'訂單送達')>0
    ||order.isDelivered===true
    ||['warehouseShipmentRecords','deliveryRecords','returnRecords','returnHistory']
       .some(k=>!Array.isArray(order[k]??[])||(order[k]??[]).length>0))
   reject('此試點僅分配尚無採購與履約事件的實體倉缺貨訂單');
  const ordered=integer(item.qty??item.orderedQty,'訂購量');
  if(!ordered||(item.qty!==undefined&&item.orderedQty!==undefined&&item.qty!==item.orderedQty))
   reject('訂購量與品項投影不一致');
  const product=await tx.get(ref('products',productId));
  if(!product.exists||product.data().active===false
    ||String(product.data().productType||product.data().type||'').toUpperCase()==='SERVICE')
   reject('產品主檔不是有效實體商品');
  const warehouse=await tx.get(ref('warehouses',warehouseId));
  if(!warehouse.exists||!core.physicalWarehouse({...warehouse.data(),id:warehouseId}))
   reject('分配來源不是啟用中的實體倉');
  const ledgerRef=ref('inventoryReservations',orderId+'__'+itemId),ledgerSnap=await tx.get(ledgerRef);
  if(!ledgerSnap.exists)reject('缺少 v2 預留紀錄');
  const ledger=ledgerSnap.data();
  if(ledger.locationSchemaVersion!==2||ledger.warehouseId!==undefined
    ||ledger.orderId!==orderId||ledger.itemId!==itemId||ledger.productKey!==productKey
    ||ledger.ownerUid!==order.ownerUid||ledger.salesCode!==order.salesCode)
   reject('v2 預留帳來源或位置版本異常');
  const held=integer(ledger.quantity,'預留量'),shortage=integer(ledger.shortageQty,'缺口');
  if(held!==integer(item.reservedQty,'品項預留')
    ||shortage!==integer(item.shortageQty,'品項缺口')||held+shortage!==ordered
    ||ledger.status!==(held?'active':'shortage'))
   reject('訂單與 v2 預留投影不一致');
  const locations=core.reservationLocations(ledger);
  if(ledger.lifecycleWarehouseIds!==undefined&&
    (!Array.isArray(ledger.lifecycleWarehouseIds)
     ||(ledger.lifecycleWarehouseIds.length<1||ledger.lifecycleWarehouseIds.length>2)
     ||ledger.lifecycleWarehouseIds.some(w=>typeof w!=='string'||!w)))
   reject('自由庫存候選倉格式不正確');
  // The initial v2 writer only persists positive locations. Restrict this
  // pilot to the source hint and proven ledger positions, or to the two
  // persisted lifecycle candidates. Do not silently introduce a third site.
  const allowed=new Set(ledger.lifecycleWarehouseIds||[hint,...locations.map(row=>row.warehouseId)]);
  if(!allowed.has(warehouseId))
   reject('自由庫存來源倉不在原候選位置');
  if(!shortage)return {orderId,itemId,warehouseId,allocatedQty:0,status:'no-shortage'};
  // Do not trust a potentially stale order summary to imply zero supplier
  // commitments. This limited pilot refuses any recorded supply, even closed.
  const demandId=demandCore.demandIdForSource({sourceType:'SALES_ORDER',sourceId:orderId,sourceItemId:itemId});
  const supplyByOrder=await tx.get(db.collection('supplyOrders').where('orderId','==',orderId).limit(1));
  const supplyByDemand=await tx.get(db.collection('supplyOrders').where('demandId','==',demandId).limit(1));
  if(!supplyByOrder.empty||!supplyByDemand.empty)
   reject('此訂單已有供應商承諾，不能改用無採購試點重新分配');
  const demandRef=ref('procurementDemands',encodeURIComponent(demandId));
  const demandSnap=await tx.get(demandRef),existingDemand=demandSnap.exists?demandSnap.data():null;
  if(existingDemand){
   const projected=demandCore.normalizeDemand(existingDemand);
   if(existingDemand.demandId!==demandId||existingDemand.sourceType!=='SALES_ORDER'
     ||existingDemand.sourceId!==orderId||existingDemand.sourceItemId!==itemId
     ||existingDemand.productId!==productId||existingDemand.productKey!==productKey
     ||existingDemand.fulfillmentType!=='WAREHOUSE'
     ||existingDemand.warehouseId!==hint||existingDemand.ownerUid!==order.ownerUid
     ||existingDemand.salesCode!==order.salesCode||existingDemand.cancelled===true
     ||existingDemand.orderedQty!==0||existingDemand.receivedQty!==0
     ||existingDemand.requestedQty!==shortage
     ||existingDemand.status!==projected.status
     ||existingDemand.remainingToOrderQty!==projected.remainingToOrderQty
     ||existingDemand.remainingToReceiveQty!==projected.remainingToReceiveQty)
    reject('既有採購需求不符合無供應缺口，請先稽核');
  }
  const companyRef=ref('inventory',encodeURIComponent(productKey));
  const stockRef=ref('warehouseStocks',encodeURIComponent(warehouseId)+'__'+encodeURIComponent(productKey));
  const companySnap=await tx.get(companyRef),stockSnap=await tx.get(stockRef);
  if(!companySnap.exists||!stockSnap.exists
    ||companySnap.data().productKey!==productKey
    ||stockSnap.data().productKey!==productKey||stockSnap.data().warehouseId!==warehouseId)
   reject('公司或指定分倉庫存缺失');
  // The Core keeps all other v2 locations intact and limits this proposal by
  // both company and local free stock, including free stock in transit.
  const plan=core.planReservationReceipt({productKey,warehouseId,
   qty:intent.quantity,requestedReserveQty:shortage,addsStock:false,
   reservation:ledger,aggregateStock:companySnap.data(),warehouseStock:stockSnap.data(),
   itemReservedQty:item.reservedQty});
  if(!Number.isSafeInteger(plan.allocatedQty)||plan.allocatedQty<0
    ||plan.allocatedQty>intent.quantity||plan.allocatedQty>shortage)
   reject('共用預留核心回傳無效分配量');
  const delta=core.reservationStockDeltas(ledger,plan.reservation);
  if(delta.companyReservedDelta!==plan.allocatedQty
    ||delta.warehouseDeltas.length!==(plan.allocatedQty?1:0)
    ||(plan.allocatedQty>0&&(delta.warehouseDeltas[0].warehouseId!==warehouseId
      ||delta.warehouseDeltas[0].reservedDelta!==plan.allocatedQty)))
   reject('公司與分倉預留差額不守恆');
  if(!plan.allocatedQty)
   return {orderId,itemId,warehouseId,allocatedQty:0,status:'no-free-stock'};
  const now=new Date().toISOString(),nextItem={...item,
    reservedQty:plan.reservation.quantity,shortageQty:plan.reservation.shortageQty};
  const nextDemand=demandCore.demandDocument({
   ...(existingDemand||{}),...demandCore.fromSalesOrder({
    sourceType:'SALES_ORDER',sourceId:orderId,sourceItemId:itemId,fulfillmentType:'WAREHOUSE',
    shortageQty:plan.reservation.shortageQty,supplyOrderedQty:0,receivedQty:0}),
   sourceType:'SALES_ORDER',sourceId:orderId,sourceItemId:itemId,sourceItemIndex:itemIndex,
   productId,productKey,fulfillmentType:'WAREHOUSE',warehouseId:hint,
   itemCode:item.itemCode||'',itemName:item.itemName||'',brand:item.brand||'',
   ownerUid:order.ownerUid,salesCode:order.salesCode,salesName:order.salesName||''
  },{createdAt:existingDemand?.createdAt||order.createdAt||now,updatedAt:now});
  const result={orderId,itemId,warehouseId,allocatedQty:plan.allocatedQty,
    reservedQty:plan.reservation.quantity,shortageQty:plan.reservation.shortageQty,
    locations:plan.reservation.locations};
  tx.update(companyRef,{reserved:plan.aggregateStock.reserved,updatedAt:now});
  tx.update(stockRef,{reserved:plan.warehouseStock.reserved,updatedAt:now});
  tx.set(ledgerRef,{...plan.reservation,updatedAt:now});
  tx.update(orderRef,{items:order.items.map((row,index)=>index===itemIndex?nextItem:row),updatedAt:now});
  if(existingDemand)tx.update(demandRef,{
   requestedQty:nextDemand.requestedQty,remainingToOrderQty:nextDemand.remainingToOrderQty,
   remainingToReceiveQty:nextDemand.remainingToReceiveQty,
   perOrdered:nextDemand.perOrdered,perReceived:nextDemand.perReceived,
   status:nextDemand.status,sourceItemIndex:itemIndex,updatedAt:now});
  else if(nextDemand.requestedQty>0)tx.create(demandRef,nextDemand);
  tx.create(movementRef,{
   action:'single_v2_free_stock_allocation',type:'reserve_from_free_stock',
   orderId,sourceType:'order',sourceId:orderId,itemId,productKey,warehouseId,
   qty:plan.allocatedQty,actorUid:uid,actorRole,
   reservedDelta:plan.allocatedQty,intentHash:intent.hash,createdAt:now,result});
  return {...result,status:'applied',movementId:movementRef.id};
 });
}


// Bounded, resumable coordinator only: existing free-stock Service commits
// every quantity, stock movement and demand update. This never writes stock.
function normalizeAutomaticFreeStockIntent(input){
 const allowed=['productKey','warehouseId','maxQty','runId'];
 if(!input||typeof input!=='object'||Array.isArray(input)
   ||Object.keys(input).some(k=>!allowed.includes(k)))
  reject('自動分配請求含未授權欄位','invalid-argument');
 const productKey=ident(input.productKey,'庫存產品'),warehouseId=ident(input.warehouseId,'來源倉');
 const runId=ident(input.runId,'批次 ID'),maxQty=integer(input.maxQty,'批次最大數量');
 if(!/^[A-Za-z0-9_-]{12,80}$/.test(runId)||maxQty<=0||maxQty>1000)
  reject('批次識別碼或最大數量不正確','invalid-argument');
 const intent={productKey,warehouseId,maxQty,runId};
 return {...intent,hash:createHash('sha256').update(JSON.stringify(intent)).digest('hex')};
}
function automaticFreeStockOperationId(runId,step,orderId,itemId){
 return 'auto_v2_'+createHash('sha256')
  .update(runId+'|'+step+'|'+orderId+'|'+itemId).digest('hex').slice(0,42);
}
// Check every persisted checkpoint, including completed replays and each
// transaction retry, before trusting it as progress or as a stock command.
function validateAutomaticFreeStockCheckpoint(job,intent){
 const bad=()=>reject('自動分配進度異常，請先核對 checkpoint');
 const logisticsRoles=['admin','purchaser','warehouse'];
 if(typeof job.actorUid!=='string'||!job.actorUid||job.actorUid!==job.actorUid.trim()
   ||job.actorUid.includes('/')||job.actorUid.length>160||!logisticsRoles.includes(job.actorRole))bad();
 if(job.createdActorUid!==undefined||job.createdActorRole!==undefined){
  if(typeof job.createdActorUid!=='string'||!job.createdActorUid
    ||job.createdActorUid!==job.createdActorUid.trim()||job.createdActorUid.includes('/')
    ||job.createdActorUid.length>160||!logisticsRoles.includes(job.createdActorRole))bad();
 }
 if(!['active','completed'].includes(job.status)
   ||!Number.isSafeInteger(job.allocatedQty)||job.allocatedQty<0||job.allocatedQty>intent.maxQty
   ||!Number.isSafeInteger(job.processedSteps)||job.processedSteps<0||job.processedSteps>1000
   ||job.pending===undefined
   ||!Number.isSafeInteger(job.handoffCount??0)||(job.handoffCount??0)<0||(job.handoffCount??0)>1000)bad();
 if(job.status==='completed'){
  if(job.pending!==null
    ||!['quantity-reached','no-free-stock','no-eligible-demand'].includes(job.completionReason)
    ||(job.completionReason==='quantity-reached'&&job.allocatedQty!==intent.maxQty))bad();
 }
 if(job.pending!==null){
  const p=job.pending;
  if(!p||typeof p!=='object'||Array.isArray(p)
    ||Object.keys(p).sort().join(',')!=='itemId,operationId,orderId,quantity,syncAttemptId'
    ||!Number.isSafeInteger(p.quantity)||p.quantity<=0
    ||p.quantity>intent.maxQty-job.allocatedQty||job.processedSteps>=1000)bad();
  for(const field of ['orderId','itemId','syncAttemptId']){
   if(typeof p[field]!=='string'||!p[field]||p[field]!==p[field].trim()
     ||p[field].includes('/')||p[field].length>(field==='syncAttemptId'?96:160))bad();
  }
  if(p.operationId!==automaticFreeStockOperationId(intent.runId,job.processedSteps,p.orderId,p.itemId))bad();
 }
 return job;
}
function settleAutomaticFreeStockStep(job,intent,pending,applied){
 if(job.status==='completed'||!job.pending)return {};
 if(job.pending.operationId!==pending.operationId)
  reject('批次進度已前進，請重新讀取','failed-precondition');
 const newly=integer(applied.allocatedQty,'已分配數量');
 if(newly>pending.quantity||job.allocatedQty+newly>intent.maxQty)
  reject('批次實際分配量超過原定上限');
 const total=job.allocatedQty+newly,steps=job.processedSteps+1;
 const completed=total>=intent.maxQty||applied.status==='no-free-stock';
 return {allocatedQty:total,processedSteps:steps,pending:null,
  status:completed?'completed':'active',
  ...(completed?{completionReason:total>=intent.maxQty?'quantity-reached':'no-free-stock'}:{}),
  updatedAt:new Date().toISOString()};
}
// Only reconcile a prior actor's durable command after matching the immutable
// stock movement. A missing movement leaves the same pending command intact.
function verifyAutomaticFreeStockMovement(proof,job,intent){
 const p=job.pending;
 const command=normalizeFreeStockIntent({orderId:p.orderId,itemId:p.itemId,
  warehouseId:intent.warehouseId,syncAttemptId:p.syncAttemptId,
  quantity:p.quantity,operationId:p.operationId});
 if(proof.action!=='single_v2_free_stock_allocation'||proof.type!=='reserve_from_free_stock'
   ||proof.actorUid!==job.actorUid||proof.actorRole!==job.actorRole
   ||proof.intentHash!==command.hash||proof.orderId!==p.orderId||proof.sourceId!==p.orderId
   ||proof.sourceType!=='order'||proof.itemId!==p.itemId||proof.productKey!==intent.productKey
   ||proof.warehouseId!==intent.warehouseId||!Number.isSafeInteger(proof.qty)||proof.qty<=0
   ||proof.qty>p.quantity||proof.reservedDelta!==proof.qty
   ||proof.result?.allocatedQty!==proof.qty||proof.result?.orderId!==p.orderId
   ||proof.result?.itemId!==p.itemId||proof.result?.warehouseId!==intent.warehouseId)
  reject('接手配貨前的原操作扣帳憑證不一致');
 return {...proof.result,status:'already-applied'};
}
async function advanceAutomaticFreeStockAllocation(db,uid,input,productionPurpose=''){
 if(!allowFreeStockAllocationDatabase(db,process.env,productionPurpose))
  reject('自動自由庫存分配僅允許 demo-yushin Emulator');
 ident(uid,'登入者');
 const intent=normalizeAutomaticFreeStockIntent(input);
 const {productKey,warehouseId,runId}=intent;
 const jobRef=db.collection('reservationOperationReceipts').doc('single-v2-free-batch-'+runId);
 const actorRef=db.collection('users').doc(uid);
 const authorized=async tx=>{
  const snap=await tx.get(actorRef),user=snap.exists?snap.data():{};
  if(!snap.exists||user.active===false||user.disabled===true
    ||!['admin','purchaser','warehouse'].includes(user.role))
   reject('登入者沒有自由庫存分配權限','permission-denied');
  return user.role;
 };
 const readJob=async (tx,allowHandoff=false)=>{
  const role=await authorized(tx);
  const snap=await tx.get(jobRef);
  if(!snap.exists)return {role,job:null};
  const job=snap.data();
  if(job.action!=='single_v2_free_stock_batch'||job.intentHash!==intent.hash
    ||job.productKey!==productKey||job.warehouseId!==warehouseId
    ||job.maxQty!==intent.maxQty)
   reject('批次 ID 已用於不同交易或不同登入者','already-exists');
  validateAutomaticFreeStockCheckpoint(job,intent);
  if(job.actorUid===uid&&job.actorRole===role)return {role,job};
  // A completed batch is read-only for any currently authorized logistics
  // operator. It never needs a new owner or another stock movement.
  if(job.status==='completed')return {role,job};
  if(!allowHandoff)reject('配貨批次已由其他操作人員接手，請重新讀取');
  const handoffCount=(job.handoffCount??0)+1;
  if(handoffCount>1000)reject('配貨交接次數已達安全上限');
  ident(job.actorUid,'原配貨人員');
  if(!['admin','purchaser','warehouse'].includes(job.actorRole))reject('原配貨角色異常');
  let settlement={};
  if(job.pending){
   const movement=await tx.get(db.collection('inventoryMovements')
    .doc('single-v2-free-'+job.pending.operationId));
   if(movement.exists){
    const applied=verifyAutomaticFreeStockMovement(movement.data(),job,intent);
    settlement=settleAutomaticFreeStockStep(job,intent,job.pending,applied);
   }
  }
  const now=new Date().toISOString();
  const patch={...settlement,actorUid:uid,actorRole:role,handoffCount,
   createdActorUid:job.createdActorUid??job.actorUid,
   createdActorRole:job.createdActorRole??job.actorRole,updatedAt:now};
  const auditId='single-v2-free-handoff-'+createHash('sha256').update(runId).digest('hex').slice(0,40)+'-'+handoffCount;
  tx.create(db.collection('reservationOperationReceipts').doc(auditId),{
   action:'single_v2_free_stock_handoff',runId,productKey,warehouseId,
   fromActorUid:job.actorUid,fromActorRole:job.actorRole,actorUid:uid,actorRole:role,
   handoffCount,intentHash:intent.hash,
   reconciledOperationId:settlement.pending===null?job.pending.operationId:null,
   reconciledQty:(settlement.allocatedQty??job.allocatedQty)-job.allocatedQty,createdAt:now});
  tx.update(jobRef,patch);
  return {role,job:{...job,...patch}};
 };
 const present=(job,status=job.status)=>({
  status,runId,productKey,warehouseId,
  maxQty:job.maxQty,allocatedQty:job.allocatedQty,processedSteps:job.processedSteps,
  ...(job.pending?{pendingOrderId:job.pending.orderId}:{})
 });
 let state=await db.runTransaction(async tx=>{
  const {role,job}=await readJob(tx,true);
  if(job)return job;
  const now=new Date().toISOString();
  const created={action:'single_v2_free_stock_batch',actorUid:uid,actorRole:role,
   createdActorUid:uid,createdActorRole:role,handoffCount:0,
   intentHash:intent.hash,productKey,warehouseId,maxQty:intent.maxQty,
   allocatedQty:0,processedSteps:0,pending:null,status:'active',
   createdAt:now,updatedAt:now};
  tx.create(jobRef,created);
  return created;
 });
 if(state.status==='completed')return present(state);
 if(state.allocatedQty===intent.maxQty){
  state=await db.runTransaction(async tx=>{
   const {job}=await readJob(tx);
   if(job.status==='active'&&!job.pending&&job.allocatedQty===intent.maxQty)
    tx.update(jobRef,{status:'completed',completionReason:'quantity-reached',
     updatedAt:new Date().toISOString()});
   return {...job,status:job.pending?job.status:'completed'};
  });
  return present(state);
 }
 if(!state.pending){
  // Query/index contract matches the existing receiving Service. Visit every
  // candidate before declaring the oldest. Bounded by a hard read ceiling to
  // avoid surprise full-table scans or silently incorrect partial FIFO.
  const candidates=[],pageSize=50,maxScannedDocuments=500;
  let scanned=0;
  for(const status of ['active','shortage']){
   let cursor=null;
   while(true){
    let query=db.collection('inventoryReservations').where('productKey','==',productKey)
     .where('status','==',status).limit(pageSize);
    if(cursor)query=query.startAfter(cursor);
    const page=await query.get();
    scanned+=page.size;
    if(scanned>maxScannedDocuments)
     reject('單次 FIFO 缺貨候選超過 500 筆安全讀取上限，需改用索引式候選隊列');
    for(const doc of page.docs){
     const item={...doc.data(),id:doc.id};
     if(item.locationSchemaVersion!==2||item.warehouseId!==undefined
       ||item.status!==status||!Number.isSafeInteger(item.shortageQty)||item.shortageQty<=0
       ||!Number.isSafeInteger(item.quantity)||item.quantity<0
       ||!item.orderId||!item.itemId||doc.id!==item.orderId+'__'+item.itemId)
      continue;
     candidates.push(item);
    }
    if(page.size<pageSize)break;
    const last=page.docs[page.docs.length-1];
    if(!last||last.id===cursor?.id)
     reject('缺貨候選分頁游標未前進，不可繼續 FIFO 配置');
    cursor=last;
   }
  }
  candidates.sort(core.compareReservationPriority);
  let selected=null;
  for(const candidate of candidates){
   const known=new Set([...(candidate.lifecycleWarehouseIds||[]),
    ...(candidate.locations||[]).map(row=>row.warehouseId)]);
   if(known.has(warehouseId)){
    const order=await db.collection('orders').doc(candidate.orderId).get();
    if(!order.exists||!['active','normal'].includes(order.data().status))continue;
    const {item}=freeStockTargetItem(order.data(),candidate.itemId);
    if(!item||item.productId===undefined||order.data().inventoryReservationStatus!=='completed')
     continue;
    selected={candidate,order:order.data()};
    break;
   }
   // Original location hint may not be saved on a zero-hold v2 ledger.
   const order=await db.collection('orders').doc(candidate.orderId).get();
   if(!order.exists||!['active','normal'].includes(order.data().status))continue;
   const {item}=freeStockTargetItem(order.data(),candidate.itemId);
   if(!item||(item.warehouseId||order.data().warehouseId)!==warehouseId)continue;
   if(order.data().inventoryReservationStatus!=='completed')continue;
   selected={candidate,order:order.data()};
   break;
  }
  if(!selected){
   state=await db.runTransaction(async tx=>{
    const {job}=await readJob(tx);
    if(job.status!=='active'||job.pending)return job;
    tx.update(jobRef,{status:'completed',completionReason:'no-eligible-demand',
     updatedAt:new Date().toISOString()});
    return {...job,status:'completed'};
   });
   if(state.status==='completed')return present(state);
  }else{
   state=await db.runTransaction(async tx=>{
    const {job}=await readJob(tx);
    if(job.status!=='active'||job.pending)return job;
    const rowRef=db.collection('inventoryReservations').doc(selected.candidate.id);
    const orderRef=db.collection('orders').doc(selected.candidate.orderId);
    const [rowSnap,orderSnap]=await Promise.all([tx.get(rowRef),tx.get(orderRef)]);
    if(!rowSnap.exists||!orderSnap.exists)
     reject('FIFO 候選來源已變更，請使用相同批次 ID 重試');
    const row=rowSnap.data(),order=orderSnap.data();
    if(row.productKey!==productKey||row.locationSchemaVersion!==2
      ||row.status!==selected.candidate.status||row.shortageQty<=0
      ||row.orderId!==selected.candidate.orderId||row.itemId!==selected.candidate.itemId
      ||order.status!=='active'&&order.status!=='normal'
      ||order.inventoryReservationStatus!=='completed'
      ||!order.inventoryReservationAttemptId)
     reject('FIFO 候選已改變，請使用相同批次 ID 重試');
    const quantity=Math.min(intent.maxQty-job.allocatedQty,row.shortageQty);
    if(job.processedSteps>=1000)reject('自動分配已達步數上限，請先核對 checkpoint');
    const operationId=automaticFreeStockOperationId(runId,job.processedSteps,row.orderId,row.itemId);
    const pending={orderId:row.orderId,itemId:row.itemId,
     syncAttemptId:order.inventoryReservationAttemptId,quantity,operationId};
    tx.update(jobRef,{pending,updatedAt:new Date().toISOString()});
    return {...job,pending};
   });
  }
 }
 if(state.status==='completed')return present(state);
 if(!state.pending)return present(state,'retry');
 const pending=state.pending;
 const applied=await commitSingleItemFreeStockAllocation(db,uid,{
  orderId:pending.orderId,itemId:pending.itemId,warehouseId,
  syncAttemptId:pending.syncAttemptId,quantity:pending.quantity,operationId:pending.operationId},{runId},productionPurpose);
 // If the movement was committed but checkpoint update failed, this replay
 // returns its ORIGINAL quantity, which is counted exactly once below.
 state=await db.runTransaction(async tx=>{
  const {job}=await readJob(tx);
  const patch=settleAutomaticFreeStockStep(job,intent,pending,applied);
  if(Object.keys(patch).length)tx.update(jobRef,patch);
  return {...job,...patch};
 });
 return {...present(state),lastOrderId:pending.orderId,lastAllocatedQty:applied.allocatedQty};
}


// Existing movement acts as a durable source event; this only delegates to
// the current free-stock allocation coordinator after verifying its proof.
async function advanceReleasedV2FreeStock(db,uid,input,productionPurpose=''){
 if(!allowFreeStockAllocationDatabase(db,process.env,productionPurpose))
  reject('來源庫存釋放續傳僅允許 demo-yushin Emulator');
 ident(uid,'登入者');
 if(!input||typeof input!=='object'||Array.isArray(input)
   ||Object.keys(input).some(k=>k!=='movementId'))
  reject('釋放來源請求含未授權欄位','invalid-argument');
 const movementId=ident(input.movementId,'來源庫存異動 ID');
 const source=await db.runTransaction(async tx=>{
  const actor=await tx.get(db.collection('users').doc(uid));
  if(!actor.exists||actor.data().active===false||actor.data().disabled===true
    ||!['admin','purchaser','warehouse'].includes(actor.data().role))
   reject('目前登入角色不能執行自由庫存分配','permission-denied');
  const snap=await tx.get(db.collection('inventoryMovements').doc(movementId));
  if(!snap.exists)reject('找不到已提交的釋放 movement','not-found');
  const event=snap.data();
  // Receiving already commits one receipt, one physical lot and a movement
  // atomically. The receipt's v2 projection is itself the durable source;
  // never force the browser writer to mirror that business fact.
  const isV2Receipt=event.type==='receipt'&&event.sourceType==='SUPPLY_ORDER'
   &&typeof event.receiptId==='string'&&event.receiptId.length>0;
  const isMainTransfer=event.type==='warehouse_transfer_in'&&event.sourceType==='WAREHOUSE_TRANSFER';
  if(db.projectId==='yu-shing-company'&&!((productionPurpose==='MAIN_TRANSFER'&&isMainTransfer)
    ||(productionPurpose==='CANCELLED_ORDER_RELEASE'&&event.v2FreeStockSource==='CANCELLED_ORDER_RELEASE')))
   reject('正式主倉調撥分配不可接手其他庫存釋放來源');
  if(!isV2Receipt&&!isMainTransfer&&!['CANCELLED_ORDER_RELEASE','CLOSED_CUSTOMER_RETURN'].includes(event.v2FreeStockSource))
   reject('這筆 movement 不會釋放可分配的 v2 自由實貨');
  let amount=event.freeAllocationQty;
  if(!event.productKey||!event.warehouseId||!event.sourceId)
   reject('釋放憑證缺少有效的產品、倉庫或來源');
  if(!isV2Receipt&&!isMainTransfer&&(!Number.isSafeInteger(amount)||amount<=0||!event.itemId))
   reject('釋放憑證缺少有效的庫存數量或來源');
  if(isMainTransfer){
   const {readMainTransferFreeStockSource}=require('./main-transfer-free-stock-source');
   amount=await readMainTransferFreeStockSource(tx,db,movementId,event);
  }else if(event.v2FreeStockSource==='CANCELLED_ORDER_RELEASE'){
   if(!movementId.startsWith('single-v2-life-')||event.type!=='release'
     ||event.reason!=='order_cancelled'||event.qty!==-amount
     ||typeof event.reservationOperationId!=='string'
     ||!event.reservationOperationId.startsWith('single-v2-lifecycle-'))
    reject('取消釋放憑證不是原子提交的有效版本');
   const receipt=await tx.get(db.collection('reservationOperationReceipts').doc(event.reservationOperationId));
   const proof=receipt.exists?receipt.data():null;
   const whole=proof?.action==='order_v2_lifecycle';
   const itemProof=whole?proof.result?.items?.filter(row=>row.itemId===event.itemId):null;
   const result=whole?(itemProof?.length===1?itemProof[0]:null):proof?.result;
   if(!proof||!['single_v2_lifecycle','order_v2_lifecycle'].includes(proof.action)||proof.orderId!==event.sourceId
     ||(whole?(!proof.itemIds?.includes(event.itemId)||result?.productKey!==event.productKey
       ||proof.actorUid!==event.actorUid||proof.actorRole!==event.actorRole
       ||movementId!=='single-v2-life-'+event.reservationOperationId.slice('single-v2-lifecycle-'.length)
        +'-'+encodeURIComponent(event.itemId)+'-'+encodeURIComponent(event.warehouseId))
      :(proof.itemId!==event.itemId||proof.productKey!==event.productKey))
     ||proof.result?.nextStatus!=='cancelled'
     ||result?.nextStatus!=='cancelled'||!Array.isArray(result?.warehouseDeltas)
     ||!result.warehouseDeltas.some(row=>row.warehouseId===event.warehouseId
       &&row.reservedDelta===-amount))
    reject('取消釋放缺少相符的原始交易憑證');
  }else if(event.v2FreeStockSource==='CLOSED_CUSTOMER_RETURN'){
   if(!movementId.startsWith('location-return-')||event.action!=='location_customer_return'
     ||event.type!=='return'||event.qty!==amount
     ||event.returnRecord?.settlement!=='CLOSE'
     ||event.returnRecord?.qty!==amount||event.returnRecord?.movementId!==movementId
     ||event.result?.settlement!=='CLOSE'||event.result?.qty!==amount)
    reject('結案退貨釋放憑證不一致');
  }else if(isV2Receipt){
   const receiptSnap=await tx.get(db.collection('receipts').doc(event.receiptId));
   const receipt=receiptSnap.exists?receiptSnap.data():null;
   amount=receipt?.autoAllocationQty;
   if(!receipt||receipt.receiptId!==event.receiptId
     ||receipt.operationId!==event.receiptId||receipt.supplyOrderId!==event.sourceId
     ||receipt.reservationLocationSchemaVersion!==2
     ||receipt.fulfillmentType!=='WAREHOUSE'
     ||receipt.productKey!==event.productKey||receipt.warehouseId!==event.warehouseId
     ||receipt.qty!==event.qty||!Number.isSafeInteger(amount)||amount<=0||amount>event.qty
     ||!['normal','cancelled'].includes(receipt.sourceOrderStatus)
     ||(receipt.sourceOrderStatus==='cancelled'&&amount!==receipt.qty)
     ||receipt.lotNo!==event.lotNo||receipt.expiryDate!==event.expiryDate
     ||typeof receipt.lotId!=='string'||!receipt.lotId)
    reject('v2 到貨釋放與原始 receipt 憑證不一致');
   // The canonical receipt points to the exact physical lot. This verifies
   // that a source cannot be created from purchase-in-transit alone.
   const lotSnap=await tx.get(db.collection('inventoryLots').doc(receipt.lotId));
   const lot=lotSnap.exists?lotSnap.data():null;
   if(!lot||lot.sourceType!=='SUPPLY_ORDER'||lot.sourceId!==event.sourceId
     ||lot.productKey!==event.productKey||lot.warehouseId!==event.warehouseId
     ||lot.lotNo!==event.lotNo||lot.expiryDate!==event.expiryDate
     ||lot.receivedQty!==event.qty)
    reject('v2 自由庫存到貨缺少相符的實貨批次');
   // Re-read the actual supplier commitment even for normal source orders.
   // A receipt cannot borrow a lot linked to another item or another PO.
   const supplySnap=await tx.get(db.collection('supplyOrders').doc(event.sourceId));
   const supply=supplySnap.exists?supplySnap.data():null;
   if(!supply||supply.orderId!==receipt.orderId
     ||supply.itemId!==receipt.itemId
     ||supply.productKey!==event.productKey||supply.warehouseId!==event.warehouseId
     ||supply.fulfillmentType!=='WAREHOUSE'
     ||!Number.isSafeInteger(supply.receivedQty)||supply.receivedQty<event.qty
     ||!Number.isSafeInteger(supply.qty)||supply.qty<supply.receivedQty)
    reject('v2 到貨來源供應與實體收貨憑證不一致');
   if(receipt.sourceOrderStatus==='cancelled'){
    if(supply.customerCancellationDisposition!=='KEEP_STOCK'
      ||!supply.customerCancellationResolvedAt||!supply.customerCancellationResolvedBy)
     reject('取消訂單到貨沒有已確認的 KEEP_STOCK 來源');
   }
  }else reject('這筆 movement 不會釋放可分配的 v2 自由實貨');
  if(!Number.isSafeInteger(amount)||amount<=0)
   reject('釋放數量不是有效實貨');
  if(amount>1000)reject('釋放量超過試點批次 1000 件限制，需分段排程但不得遺失事件');
  return {productKey:event.productKey,warehouseId:event.warehouseId,maxQty:amount};
 });
 const runId=releasedV2FreeStockRunId(movementId);
 const result=await advanceAutomaticFreeStockAllocation(db,uid,{...source,runId},productionPurpose);
 return {...result,sourceMovementId:movementId};
}

function releasedV2FreeStockRunId(movementId){
 return 'source_v2_'+createHash('sha256').update(movementId).digest('hex').slice(0,40);
}

// Read adapter for the original logistics recovery panel. Scan at most 20
// durable cancellation sources; completed checkpoints still advance the cursor.
async function listReleasedV2FreeStock(db,uid,input,productionPurpose=''){
 if(!(process.env.FIRESTORE_EMULATOR_HOST&&db.projectId==='demo-yushin')
  &&!(productionPurpose==='CANCELLED_ORDER_RELEASE'&&allowFreeStockAllocationDatabase(db,process.env,productionPurpose)))
  reject('來源庫存釋放清單僅允許 demo-yushin Emulator');
 ident(uid,'登入者');
 if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>k!=='afterId'))
  reject('釋放來源清單請求不正確','invalid-argument');
 if(input.afterId!==undefined&&typeof input.afterId!=='string')reject('分頁 ID 不正確','invalid-argument');
 const afterId=input.afterId||'';
 if(afterId.includes('/')||Buffer.byteLength(afterId,'utf8')>1500)reject('分頁 ID 不正確','invalid-argument');
 return db.runTransaction(async tx=>{
  const actor=await tx.get(db.collection('users').doc(uid));
  if(!actor.exists||actor.data().active===false||actor.data().disabled===true
   ||!['admin','purchaser','warehouse'].includes(actor.data().role))
   reject('目前登入角色不能讀取自由庫存分配','permission-denied');
  let query=db.collection('inventoryMovements').where('v2FreeStockSource','==','CANCELLED_ORDER_RELEASE').orderBy('__name__').limit(21);
  if(afterId)query=query.startAfter(afterId);
  const page=await tx.get(query),scanned=page.docs.slice(0,20),rows=[];
  for(const snap of scanned){
   const event=snap.data(),movementId=snap.id;
   const row={movementId,productKey:typeof event.productKey==='string'?event.productKey:'',
    warehouseId:typeof event.warehouseId==='string'?event.warehouseId:'',
    quantity:Number.isSafeInteger(event.freeAllocationQty)?event.freeAllocationQty:0,allocatedQty:0,status:'pending'};
   try{
    ident(movementId,'來源異動 ID');
    if(!row.quantity||row.quantity<0||row.quantity>1000||event.type!=='release'
     ||event.reason!=='order_cancelled'||event.qty!==-row.quantity)
     reject('取消釋放來源需由管理員核對');
    const intent=normalizeAutomaticFreeStockIntent({productKey:row.productKey,warehouseId:row.warehouseId,
     maxQty:row.quantity,runId:releasedV2FreeStockRunId(movementId)});
    const checkpoint=await tx.get(db.collection('reservationOperationReceipts').doc('single-v2-free-batch-'+intent.runId));
    if(checkpoint.exists){
     const job=checkpoint.data();
     if(job.action!=='single_v2_free_stock_batch'||job.intentHash!==intent.hash||job.productKey!==intent.productKey
      ||job.warehouseId!==intent.warehouseId||job.maxQty!==intent.maxQty)reject('釋放來源與配貨進度不一致');
     validateAutomaticFreeStockCheckpoint(job,intent);
     if(job.status==='completed')continue;
     row.allocatedQty=job.allocatedQty;row.status='active';
    }
   }catch(error){row.status='blocked';row.errorMessage=error.message;}
   rows.push(row);
  }
  return {rows,hasMore:page.docs.length>20,afterId:scanned.at(-1)?.id||afterId};
 });
}

async function resumeReleasedV2FreeStock(db,uid,input,productionPurpose=''){
 if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>k!=='movementId'))
  reject('釋放來源續傳請求含未授權欄位','invalid-argument');
 return drainReleasedV2FreeStock(db,uid,{movementId:input.movementId,maxSteps:5},productionPurpose);
}


// Post-commit only. A caller may hand off its committed source movement to
// this bounded worker; each iteration revalidates source proof and current
// role, and continues the SAME durable coordinator run ID.
async function drainReleasedV2FreeStock(db,uid,input,productionPurpose=''){
 if(!input||typeof input!=='object'||Array.isArray(input)
  ||Object.keys(input).some(k=>!['movementId','maxSteps'].includes(k)))
  reject('釋放來源執行請求含未授權欄位','invalid-argument');
 const movementId=ident(input.movementId,'來源庫存異動 ID');
 const maxSteps=input.maxSteps===undefined?5:input.maxSteps;
 if(!Number.isSafeInteger(maxSteps)||maxSteps<1||maxSteps>10)
  reject('每次執行最多十個步驟','invalid-argument');
 let result=null,calls=0;const affectedOrderIds=new Set();
 while(calls<maxSteps){
  result=await advanceReleasedV2FreeStock(db,uid,{movementId},productionPurpose);
  if(result.lastOrderId)affectedOrderIds.add(result.lastOrderId);
  calls++;
  if(result.status==='completed'||result.status==='retry')break;
  if(result.status!=='active')
   reject('庫存分配批次回傳非預期狀態，必須原批次核對');
 }
 return {...result,stepsAttempted:calls,recoveryPending:result.status!=='completed',affectedOrderIds:[...affectedOrderIds]};
}
// Never throw an allocation failure as a failed cancellation/return. The
// source mutation is already committed; return an explicit durable list of
// movements that the authorized operator must resume with the same IDs.
async function continueCommittedV2FreeStock(db,uid,movementIds,maxSteps=5,productionPurpose=''){
 if(!Array.isArray(movementIds)||movementIds.length>2
    ||movementIds.some(id=>typeof id!=='string'||!id))
  reject('已提交來源憑證不正確','invalid-argument');
 const results=[];
 for(const movementId of movementIds){
  try{
   const allocation=await drainReleasedV2FreeStock(db,uid,{movementId,maxSteps},productionPurpose);
   results.push({movementId,status:allocation.status,recoveryPending:allocation.recoveryPending,
    allocatedQty:allocation.allocatedQty,stepsAttempted:allocation.stepsAttempted});
  }catch(error){
   results.push({movementId,status:'pending',recoveryPending:true,
    errorCode:typeof error.code==='string'?error.code:'failed-precondition',
    errorMessage:error.message});
  }
 }
 return {status:results.some(row=>row.recoveryPending)?'recovery-pending':'completed',sources:results};
}

module.exports={releasedV2FreeStockRunId,normalizeSingleItemIntent,normalizeCommitIntent,normalizeOrderCommitIntent,planSingleItemTwoWarehouse,commitSingleItemTwoWarehouse,commitOrderTwoWarehouse,normalizeFreeStockIntent,commitSingleItemFreeStockAllocation,normalizeAutomaticFreeStockIntent,validateAutomaticFreeStockCheckpoint,advanceAutomaticFreeStockAllocation,advanceReleasedV2FreeStock,drainReleasedV2FreeStock,continueCommittedV2FreeStock,listReleasedV2FreeStock,resumeReleasedV2FreeStock};
