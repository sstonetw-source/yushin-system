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
  throw Error('一般庫存調撥尚無正式後端，已阻止瀏覽器直接異動庫存；請保留原資料等待受控切換。');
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
  throw Error('一般庫存調撥收貨尚無正式後端，已阻止瀏覽器直接入庫；請保留原調撥憑證。');
}
