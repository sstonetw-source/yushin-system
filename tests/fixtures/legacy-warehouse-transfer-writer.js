// Archived client for old-client Rules and accounting regression only. Never build into app.js.
// Transfer dispatch and receipt are separate physical events, not customer deliveries.
async function commitWarehouseTransfer({id,inventoryId='',fromWarehouseId='',toWarehouseId='',qty,orderId='',itemId='',handoff=false,expectedWarehouseId='',expectedPlan=null,requestId=''}){
  if(orderId&&(!handoff&&expectedPlan?.mode==='PICKUP'
    ||typeof orderTransferBackendRequired==='function'&&orderTransferBackendRequired(handoff?'HANDOFF':'DISPATCH',id,orderId,itemId))){
    const action=handoff?'HANDOFF':'DISPATCH';
    if(typeof pendingOrderTransferOperations!=='function'||typeof commitOrderTransferBackend!=='function')
      throw Error('訂單調回主倉後端未載入，禁止改用舊交易。');
    // Never retry an unresolved HANDOFF into a production backend that may
    // predate the server-side Custody safety guard. Keep its exact ID frozen.
    const pending=pendingOrderTransferOperations().some(p=>p.action===action&&p.id===id);
    if(handoff&&typeof APP_ENVIRONMENT!=='undefined'&&APP_ENVIRONMENT==='production'
      &&!['V3_CUSTODY_LIFECYCLE','V3_CUSTODY_SHIPMENT','V3_CUSTODY_DELIVERY','V3_CUSTODY_RETURN']
        .every(kind=>typeof productionTransactionBackendEnabled==='function'
          &&productionTransactionBackendEnabled(kind)))
      throw Error(pending
        ?'前次業務交接結果尚未確認，已保留原操作 ID 並暫停重送；請待可信任後端完成切換後核對。'
        :'業務保管出貨、送達與退貨尚未完整開放，已停止新的業務交接。');
    if(pending)return commitOrderTransferBackend(action,id);
    let physicalSource=expectedWarehouseId||fromWarehouseId;
    if(handoff){
      const uid=currentUser?.uid,role=currentUserRole;
      const snap=await db.collection('orders').doc(orderId).get({source:'server'});
      if(uid!==currentUser?.uid||role!==currentUserRole)throw Error('核對交接期間登入身分已變更。');
      const owner=snap.exists?snap.data().ownerUid:'';
      if(typeof owner!=='string'||!owner||owner.includes('/'))throw Error('無法核對目前負責業務。');
      toWarehouseId='custody-'+owner;
      const item=snap.data().items?.find(row=>row.itemId===itemId);
      if(!item||expectedWarehouseId&&item.warehouseId!==expectedWarehouseId)
        throw Error('原交接品項或來源倉庫已變更。');
      const ledgerSnap=await db.collection('inventoryReservations').doc(orderId+'__'+itemId).get({source:'server'});
      if(uid!==currentUser?.uid||role!==currentUserRole)throw Error('核對保管預留期間登入身分已變更。');
      if(ledgerSnap.exists&&ledgerSnap.data().locationSchemaVersion===2){
        const plan=YushinReservation.planCustodyHandoffLedger({reservation:ledgerSnap.data(),item,orderId,itemId,
          productKey:String(item.inventoryProductKey||item.productId||''),qty,ownerUid:owner,transferId:id});
        physicalSource=plan.plan.moveLegs[0].warehouseId;
      }
    }else{
      const uid=currentUser?.uid,role=currentUserRole;
      const orderSnap=await db.collection('orders').doc(orderId).get({source:'server'});
      if(uid!==currentUser?.uid||role!==currentUserRole)throw Error('核對來源期間登入身分已變更。');
      const item=orderSnap.exists?orderSnap.data().items?.find(row=>row.itemId===itemId):null;
      if(!item||expectedWarehouseId&&item.warehouseId!==expectedWarehouseId)throw Error('原訂單來源倉庫已變更。');
      const ledgerSnap=await db.collection('inventoryReservations').doc(orderId+'__'+itemId).get({source:'server'});
      if(uid!==currentUser?.uid||role!==currentUserRole)throw Error('核對多倉預留期間登入身分已變更。');
      if(ledgerSnap.exists&&ledgerSnap.data().locationSchemaVersion===2){
        const plan=YushinReservation.planOrderTransferTarget({reservation:ledgerSnap.data(),item,orderId,itemId,
          productKey:String(item.inventoryProductKey||item.productId||''),qty,toWarehouseId,action:'DISPATCH'});
        if(plan.moveLegs.length!==1)throw Error('多倉來源須由後端逐倉處理。');
        physicalSource=plan.moveLegs[0].warehouseId;
      }
    }
    return commitOrderTransferBackend(action,id,{id,orderId,itemId,fromWarehouseId:physicalSource,toWarehouseId,qty,expectedPlan});
  }
  if(requestId&&typeof pendingMainTransferOperation==='function'&&pendingMainTransferOperation(requestId))
    throw Error('原主倉需求結果尚未確認，請先確認原操作再寄出。');
  // A main-warehouse request must never dispatch through the browser writer,
  // even while its production backend switch is deliberately still disabled.
  if(requestId){
    if(typeof commitMainTransferPhysicalBackend!=='function')throw Error('主倉實貨調撥後端尚未載入，禁止舊交易寄出。');
    return commitMainTransferPhysicalBackend('DISPATCH',id,{id,requestId});
  }
  // There is not yet an authoritative standalone-transfer Callable. A new
  // production browser must not mutate inventory/warehouseStocks directly.
  // Keep this lane closed until it is migrated without adding a fallback.
  if(typeof APP_ENVIRONMENT!=='undefined'&&APP_ENVIRONMENT==='production')
    throw Error('一般庫存調撥尚無正式後端，已阻止瀏覽器直接異動庫存；請保留原資料等待受控切換。');
  if(!canReceiveInventoryCapability()||!canAccessPage('inventory'))throw Error('無調撥權限。');
  if(!id||!Number.isFinite(qty)||qty<=0)throw Error('調撥資料不正確。');
  const actorUid=currentUser.uid,actorRole=currentUserRole,now=new Date().toISOString(),who=deliveryActor();let saved;
  await runRoleTransaction(async tx=>{
    const transferRef=db.collection('stockTransfers').doc(id),prior=await tx.get(transferRef);
    if(prior.exists){
      saved=prior.data();
      if(saved.dispatchIntentHash||saved.orderTransferIntentHash)throw Error('此調撥由後端處理，禁止改用舊交易，請回原環境核對。');
      // A committed operation may be retried after its response is lost, but
      // the same ID must never confirm a different dispatch or request.
      const sameSource=orderId
        ? (!expectedWarehouseId||saved.fromWarehouseId===expectedWarehouseId)
        : saved.inventoryId===inventoryId&&saved.fromWarehouseId===fromWarehouseId;
      const sameDestination=orderId&&handoff
        ? saved.toWarehouseId==='custody-'+saved.ownerUid
        : saved.toWarehouseId===toWarehouseId;
      const samePlan=!expectedPlan||JSON.stringify(saved.deliveryPlan||{})===JSON.stringify(expectedPlan);
      if(saved.orderId!==orderId||saved.itemId!==itemId||Number(saved.qty)!==qty
        ||(saved.kind||'TRANSFER')!==(handoff?'HANDOFF':'TRANSFER')
        ||(saved.requestId||'')!==requestId||!sameSource||!sameDestination||!samePlan)
        throw Error('調撥操作識別碼衝突，原操作已提交或內容不同，請核對調撥紀錄。');
      return;
    }
    let order=null,item=null,index=-1,orderRef=null,reservationRef=null,reservation=null;
    if(orderId){
      orderRef=db.collection('orders').doc(orderId);const orderSnap=await tx.get(orderRef);if(!orderSnap.exists)throw Error('訂單不存在。');order=orderSnap.data();
      if(normalizedOrderStatus(order)!=='normal'||orderInventorySyncIncomplete(order))throw Error('訂單不可出貨。');
      index=order.items.findIndex(i=>i.itemId===itemId);item=normalizedOrderItems(order)[index];
      if(!item||(item.fulfillmentType||'WAREHOUSE')==='DIRECT_SHIP'||item.transferPendingId)throw Error('品項不可調撥。');
      const delivery=globalThis.YushinFulfillment.deliveryQuantities(item);
      const remaining=Math.max(0,Number(item.qty||item.orderedQty||0)-delivery.effectiveDeliveredQty);
      if(qty!==remaining||qty!==Number(item.reservedQty)||qty>itemDispatchState(order,item).shippable)throw Error('轉倉或交付負責業務須等此品項剩餘數量全部到貨、預留並完成打單，再一次交付，避免後續到貨混到不同倉庫。');
      fromWarehouseId=item.warehouseId||order.warehouseId||defaultWarehouse()?.id||'';inventoryId=inventoryRefFor(item)?.id||'';
      if(handoff){const p=YushinWarehouseLogistics.validatePlan(item.deliveryPlan||order.shippingInstructions||{},false);if(!['PICKUP','SALES_SHIP'].includes(p.mode))throw Error('請先設定交付負責業務的方式。');if(p.mode==='SALES_SHIP')YushinWarehouseLogistics.validatePlan(p,true);if(!order.ownerUid)throw Error('訂單缺少負責業務。');toWarehouseId='custody-'+order.ownerUid;}
      else{const p=YushinWarehouseLogistics.plan(item.deliveryPlan||order.shippingInstructions||{}),target=p.warehouseId||(p.mode==='PICKUP'?defaultWarehouse()?.id:'');if(p.mode==='PICKUP')throw Error('主倉自領調回必須使用受控後端，禁止舊版庫存交易。');if(!target||target!==toWarehouseId)throw Error('請先儲存正確的轉倉設定。');if(p.mode==='TRANSFER')YushinWarehouseLogistics.validatePlan(p,true);}
      if(expectedWarehouseId&&fromWarehouseId!==expectedWarehouseId)throw Error('出貨倉庫已變更，請重新核對。');
      if(expectedPlan&&JSON.stringify(YushinWarehouseLogistics.plan(item.deliveryPlan||order.shippingInstructions||{}))!==JSON.stringify(expectedPlan))throw Error('寄送資訊已變更，請重新核對。');
      reservationRef=db.collection('inventoryReservations').doc(orderId+'__'+itemId);const rs=await tx.get(reservationRef);if(!rs.exists)throw Error('找不到訂單預留。');reservation=rs.data();
      const source=YushinReservation.orderTransferReservationSource({reservation,item,orderId,itemId,productKey:String(item.inventoryProductKey||item.productId||''),warehouseId:fromWarehouseId,qty});
      if(source.schemaVersion===2)throw Error('此訂單使用多倉預留，調撥與交接須由受控後端處理，禁止以舊交易覆寫。');
    }else if(handoff)throw Error('業務交付必須有來源訂單。');
    if(!inventoryId||!fromWarehouseId||!toWarehouseId||fromWarehouseId===toWarehouseId)throw Error('請選擇不同的來源與目的倉庫。');
    const invRef=db.collection('inventory').doc(inventoryId),invSnap=await tx.get(invRef);if(!invSnap.exists)throw Error('找不到庫存。');const inv=invSnap.data(),key=String(inv.productKey||inv.productId||'');if(!key)throw Error('庫存缺少產品識別。');
    const sourceWhRef=db.collection('warehouses').doc(fromWarehouseId),destWhRef=db.collection('warehouses').doc(toWarehouseId);
    const sourceWh=await tx.get(sourceWhRef),destWh=await tx.get(destWhRef);if(!sourceWh.exists||sourceWh.data().active===false)throw Error('來源倉庫已停用。');
    if(handoff&&destWh.exists&&(destWh.data().active===false||!destWh.data().systemCustody||destWh.data().ownerUid!==order.ownerUid))throw Error('負責業務保管位置已停用或不正確。');
    if(!handoff&&(!destWh.exists||destWh.data().active===false||destWh.data().systemCustody))throw Error('目的倉庫不存在或已停用。');
    const fromRef=db.collection('warehouseStocks').doc(warehouseStockDocId(fromWarehouseId,key)),toRef=db.collection('warehouseStocks').doc(warehouseStockDocId(toWarehouseId,key));
    const fromSnap=await tx.get(fromRef),toSnap=handoff?await tx.get(toRef):null;if(!fromSnap.exists)throw Error('來源倉庫無此庫存。');
    const from=fromSnap.data(),reservedQty=orderId?qty:0;
    const physicalPlan=handoff?null:YushinWarehouseLogistics.planTransferDispatch({aggregateStock:inv,warehouseStock:from,qty,reservedQty});
    if(handoff)YushinWarehouseLogistics.transferable(from,qty,reservedQty);
    const lotQuery=await firestoreReadWithTimeout(db.collection('inventoryLots').where('productKey','==',key).where('warehouseId','==',fromWarehouseId).limit(201).get(),'調撥批次');
    if(lotQuery.size>200)throw Error('批次超過安全處理上限。');
    const lotSnaps=await Promise.all(lotQuery.docs.map(d=>tx.get(d.ref))),trackedLots=lotSnaps.filter(d=>d.exists).map(d=>({...d.data(),id:d.id}));
    if(trackedLots.some(lot=>lot.productKey!==key||lot.warehouseId!==fromWarehouseId))
      throw Error('調撥批次的產品或來源倉庫已變更，請重新核對。');
    const unbatchedRef=db.collection('inventoryLots').doc(id+'-unbatched-source');
    const unbatchedSnap=orderId?null:await tx.get(unbatchedRef);
    if(unbatchedSnap?.exists)throw Error('未分批庫存識別碼衝突。');
    const reconciled=orderId?{lots:trackedLots,unbatched:null}:YushinInventory.reconcileStockLots(trackedLots,Number(from.onHand),unbatchedRef.id);
    const lots=reconciled.lots;
    const allocation=YushinInventory.allocateLots(lots,qty);
    if(actorUid!==currentUser.uid||actorRole!==currentUserRole)throw Error('登入身分已變更。');
    const allocations=allocation.allocations.map((a,n)=>({...a,targetLotId:id+'-'+n,...(lots.find(l=>l.id===a.lotId)?.unbatched?{unbatched:true}:{}),costLotId:lots.find(l=>l.id===a.lotId)?.costLotId||a.lotId}));
    saved={id,inventoryId,productKey:key,productId:inv.productId||key,itemCode:inv.itemCode||item?.itemCode||'',itemName:inv.itemName||item?.itemName||'',brand:inv.brand||'',brandId:inv.brandId||'',fromWarehouseId,toWarehouseId,fromStockId:fromRef.id,toStockId:toRef.id,qty,reservedQty,status:handoff?'RECEIVED':'IN_TRANSIT',kind:handoff?'HANDOFF':'TRANSFER',orderId,itemId,itemIndex:index,orderNo:order?.orderNo||order?.quoteNo||'',salesName:order?.salesName||'',ownerUid:order?.ownerUid||'',salesCode:order?.salesCode||'',allocations,createdAt:now,createdBy:who,createdByUid:actorUid,...(handoff?{receivedAt:now,receivedByUid:actorUid}:{}),deliveryPlan:order?YushinWarehouseLogistics.plan(item.deliveryPlan||order.shippingInstructions||{}):{}};
    tx.set(transferRef,saved);
    tx.update(fromRef,{...(physicalPlan?physicalPlan.source:{onHand:Number(from.onHand)-qty,reserved:Number(from.reserved||0)-reservedQty}),updatedAt:now});
    if(reconciled.unbatched){
      const lot=reconciled.unbatched,issued=allocations.find(a=>a.lotId===lot.id)?.qty||0;
      tx.set(unbatchedRef,{productKey:key,productId:inv.productId||key,warehouseId:fromWarehouseId,lotNo:'',expiryDate:'',receivedQty:lot.receivedQty,remainingQty:lot.remainingQty-issued,unbatched:true,sourceType:'MANUAL_STOCK_BALANCE',sourceId:id,receivedAt:now,createdBy:who});
    }
    for(const a of allocations){if(a.lotId===reconciled.unbatched?.id)continue;const lot=lots.find(l=>l.id===a.lotId);tx.update(db.collection('inventoryLots').doc(a.lotId),{remainingQty:Number(lot.remainingQty??lot.qty)-a.qty,updatedAt:now});}
    if(handoff){
      if(!destWh.exists)tx.set(destWhRef,{warehouseName:'負責業務保管｜'+(order.salesName||order.ownerUid),active:true,isDefault:false,warehouseType:'CUSTODY',systemCustody:true,ownerUid:order.ownerUid,sourceTransferId:id});
      const target=toSnap?.exists?toSnap.data():{};
      tx.set(toRef,{productKey:key,productId:inv.productId||key,itemCode:inv.itemCode||'',itemName:inv.itemName||'',brand:inv.brand||'',brandId:inv.brandId||'',warehouseId:toWarehouseId,onHand:Number(target.onHand||0)+qty,reserved:Number(target.reserved||0)+reservedQty,incoming:Number(target.incoming||0),updatedAt:now},{merge:true});
      writeTransferLots(tx,saved,inv,now);
      tx.update(reservationRef,{warehouseId:toWarehouseId,updatedAt:now});
    }else tx.update(invRef,{...physicalPlan.aggregate,updatedAt:now});
    tx.set(db.collection('inventoryMovements').doc(id+'-out'),{type:'warehouse_transfer_out',qty:-qty,productKey:key,warehouseId:fromWarehouseId,fromWarehouseId,toWarehouseId,sourceType:'WAREHOUSE_TRANSFER',sourceId:id,transferId:id,orderId,itemId,createdAt:now,createdBy:who,actorUid});
    if(handoff)tx.set(db.collection('inventoryMovements').doc(id+'-in'),{type:'warehouse_transfer_in',qty,productKey:key,warehouseId:toWarehouseId,fromWarehouseId,toWarehouseId,sourceType:'WAREHOUSE_TRANSFER',sourceId:id,transferId:id,orderId,itemId,createdAt:now,createdBy:who,actorUid});
    if(order){
      const items=order.items.map((i,n)=>n===index?{...i,...(handoff?{warehouseId:toWarehouseId,custodyTransferId:id}:{transferPendingId:id})}:i);
      const next={...order,items};tx.update(orderRef,{items,warehouseLogisticsId:id,warehouseLogisticsEventId:id+'-out',logisticsTransfersPending:Number(order.logisticsTransfersPending||0)+(handoff?0:1),logisticsHistory:firebase.firestore.FieldValue.arrayUnion({id,action:handoff?'倉庫交付業務':'倉庫調撥寄出',itemId,by:who,at:now,detail:fromWarehouseId+' → '+toWarehouseId+' × '+qty}),...orderWorkIndexFields(next),updatedAt:now});
    }
  });return saved;
}
function writeTransferLots(tx,transfer,inventory,now){
  for(const row of YushinWarehouseLogistics.transferDestinationLots(transfer,inventory,now)){
    tx.set(db.collection('inventoryLots').doc(row.lotId),row.lot);
    tx.set(db.collection('inventoryLotCosts').doc(row.lotId),row.cost);
  }
}
async function commitWarehouseTransferReceipt(id,{onStockCommitted=null}={}){
  if(typeof orderTransferBackendRequired==='function'&&orderTransferBackendRequired('RECEIVE',id)){
    const uid=currentUser?.uid,role=currentUserRole;
    const original=await db.collection('stockTransfers').doc(id).get({source:'server'});
    if(uid!==currentUser?.uid||role!==currentUserRole)throw Error('核對調撥期間登入身分已變更。');
    if(original.exists&&original.data().orderTransferIntentHash)return commitOrderTransferBackend('RECEIVE',id);
    if(original.exists&&original.data().orderId)throw Error('原訂單調撥沒有受控後端憑證，禁止回退舊收貨交易。');
  }
  if(typeof mainTransferPhysicalRequired==='function'&&mainTransferPhysicalRequired('RECEIVE',id))
    return commitMainTransferPhysicalBackend('RECEIVE',id);
  // Older browsers can retain a main-return receipt while the release flag
  // is off. Resolve its existing identity before any legacy stock mutation.
  const receiptActorUid=currentUser?.uid,receiptActorRole=currentUserRole;
  const existing=await db.collection('stockTransfers').doc(id).get({source:'server'});
  if(currentUser?.uid!==receiptActorUid||currentUserRole!==receiptActorRole)
    throw Error('核對主倉調回期間登入身分已變更。');
  if(existing.exists&&existing.data().requestId){
    if(typeof commitMainTransferPhysicalBackend!=='function')throw Error('主倉實貨調撥後端尚未載入，禁止舊交易收貨。');
    return commitMainTransferPhysicalBackend('RECEIVE',id);
  }
  if(typeof APP_ENVIRONMENT!=='undefined'&&APP_ENVIRONMENT==='production')
    throw Error('一般庫存調撥收貨尚無正式後端，已阻止瀏覽器直接入庫；請保留原調撥憑證。');
  if(!canReceiveInventoryCapability()||!canAccessPage('inventory'))throw Error('無調撥收貨權限。');let saved;
  const actorUid=currentUser.uid,actorRole=currentUserRole,actor=deliveryActor(),now=new Date().toISOString();
  const assertActor=()=>{if(actorUid!==currentUser?.uid||actorRole!==currentUserRole)throw Error('登入身分已變更，請重新開啟調撥收貨。');};
  await runRoleTransaction(async tx=>{
    const ref=db.collection('stockTransfers').doc(id),snap=await tx.get(ref);if(!snap.exists)throw Error('調撥不存在。');const t={...snap.data(),id};
    if(t.dispatchIntentHash||t.orderTransferIntentHash)throw Error('此調撥實貨由後端處理，禁止使用舊收貨或缺貨分配交易。');
    saved=t;if(t.status==='RECEIVED')return;if(t.status!=='IN_TRANSIT')throw Error('調撥狀態不可收貨。');
    const invRef=db.collection('inventory').doc(t.inventoryId),whRef=db.collection('warehouseStocks').doc(t.toStockId),invSnap=await tx.get(invRef),whSnap=await tx.get(whRef),destWh=await tx.get(db.collection('warehouses').doc(t.toWarehouseId));
    if(!invSnap.exists||!destWh.exists||destWh.data().active===false)throw Error('目的倉庫或庫存不存在。');const inv=invSnap.data(),wh=whSnap.exists?whSnap.data():{};
    const physicalPlan=YushinWarehouseLogistics.planTransferReceipt({aggregateStock:inv,warehouseStock:wh,qty:t.qty,reservedQty:t.reservedQty});
    let order=null,orderRef=null,resRef=null;
    if(t.orderId){orderRef=db.collection('orders').doc(t.orderId);const os=await tx.get(orderRef);if(!os.exists)throw Error('來源訂單不存在。');order=os.data();const item=order.items[t.itemIndex];if(!item||item.itemId!==t.itemId||item.transferPendingId!==id||normalizedOrderStatus(order)!=='normal')throw Error('來源訂單或調撥關聯已變更。');resRef=db.collection('inventoryReservations').doc(t.orderId+'__'+t.itemId);const rs=await tx.get(resRef);if(!rs.exists||Number(rs.data().quantity)!==t.reservedQty)throw Error('來源訂單預留不一致。');}
    assertActor();
    const allocation={autoAllocationQty:t.orderId?0:Math.max(0,t.qty-t.reservedQty),autoAllocatedQty:0,allocationCompleted:!!t.orderId||t.qty===t.reservedQty};
    tx.update(ref,{status:'RECEIVED',receivedAt:now,receivedByUid:actorUid,...allocation});saved={...t,status:'RECEIVED',...allocation};
    tx.update(invRef,{...physicalPlan.aggregate,updatedAt:now});
    tx.set(whRef,{productKey:t.productKey,productId:t.productId,warehouseId:t.toWarehouseId,itemCode:t.itemCode,itemName:t.itemName,brand:t.brand||'',brandId:t.brandId||'',...physicalPlan.target,updatedAt:now},{merge:true});writeTransferLots(tx,t,inv,now);
    tx.set(db.collection('inventoryMovements').doc(id+'-in'),{type:'warehouse_transfer_in',qty:t.qty,productKey:t.productKey,warehouseId:t.toWarehouseId,fromWarehouseId:t.fromWarehouseId,toWarehouseId:t.toWarehouseId,sourceType:'WAREHOUSE_TRANSFER',sourceId:id,transferId:id,orderId:t.orderId,itemId:t.itemId,createdAt:now,createdBy:actor,actorUid});
    if(order){const items=order.items.map((i,n)=>n===t.itemIndex?{...i,warehouseId:t.toWarehouseId,transferPendingId:''}:i);tx.update(resRef,{warehouseId:t.toWarehouseId,updatedAt:now});tx.update(orderRef,{items,warehouseLogisticsId:id,warehouseLogisticsEventId:id+'-received',logisticsTransfersPending:Math.max(0,Number(order.logisticsTransfersPending||0)-1),logisticsHistory:firebase.firestore.FieldValue.arrayUnion({id:id+'-received',action:'倉庫調撥收貨',itemId:t.itemId,by:actor,at:now,detail:t.toWarehouseId+' × '+t.qty}),...orderWorkIndexFields({...order,items}),updatedAt:now});}
  });
  if(!saved.orderId&&saved.status==='RECEIVED'&&saved.allocationCompleted===false){
    try{
      assertActor();
      const result=await allocateFreeReceiptStockToShortages(saved.productKey,saved.toWarehouseId,Math.max(0,Number(saved.autoAllocationQty||0)-Number(saved.autoAllocatedQty||0)),actor,'',id,'stockTransfers',assertActor,onStockCommitted);
      assertActor();
      await runRoleTransaction(async tx=>{assertActor();const ref=db.collection('stockTransfers').doc(id);const snapshot=await tx.get(ref);if(!snapshot.exists||snapshot.data().status!=='RECEIVED')throw Error('調撥分配進度已變更。');tx.update(ref,{allocationCompleted:true,allocationUpdatedAt:new Date().toISOString()});});
      saved.affectedOrderIds=result.affectedOrderIds;
    }catch(err){throw Object.assign(Error('調撥已入庫，但缺貨訂單分配未完成；請在調撥收貨按「重試庫存分配」，不會重複入庫：'+err.message),{transferCommitted:true});}
  }
  return saved;
}
if(typeof globalThis!=='undefined'){globalThis.commitWarehouseTransfer=commitWarehouseTransfer;globalThis.commitWarehouseTransferReceipt=commitWarehouseTransferReceipt;}

