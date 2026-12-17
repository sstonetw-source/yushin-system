'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs');
const source=fs.readFileSync('src/services/formal-purchase-order.js','utf8');
const clone=value=>JSON.parse(JSON.stringify(value));
function fixture(){
 const docs=new Map(),writes=[];
 const normalize=v=>String(v||'').normalize('NFKC').toLowerCase().replace(/[\s-]+/g,'');
 let fail=false,loseReply=false;
 const c=vm.createContext({currentUser:{uid:'BUY'},currentUserRole:'purchaser',
  canCreatePurchaseOrderCapability:()=>c.currentUserRole==='purchaser',canAccessPage:()=>true,
  normalizeBrandLookupKey:normalize,normalizeItemCodeLoose:normalize,resolveBrandName:v=>v,
  brandIdForName:()=>'',stableMasterId:(p,v)=>p+':'+normalize(v),stableProductId:p=>'prd:'+normalize(p.brand)+':'+normalize(p.model),
  readCollectionInBatches:async collection=>[...docs].filter(([key])=>key.startsWith(collection+'/')).map(([key,v])=>({...clone(v),id:key.split('/')[1]})),
  findDuplicateProductMaster:async(brand,code)=>{
   const row=[...docs].find(([key,v])=>key.startsWith('products/')&&normalize(v.brandName)===normalize(brand)&&normalize(v.manufacturerPartNo)===normalize(code));
   return row?{id:row[0].split('/')[1],data:()=>clone(row[1])}:null;
  },firestoreReadWithTimeout:promise=>promise,
  db:{collection:collection=>({doc:id=>({path:collection+'/'+id,get:async()=>({exists:docs.has(collection+'/'+id),data:()=>clone(docs.get(collection+'/'+id))})})})},
  runRoleTransaction:async callback=>{
   const pending=[];
   await callback({get:async ref=>({exists:docs.has(ref.path),data:()=>clone(docs.get(ref.path))}),
    set:(ref,value)=>pending.push([ref.path,clone(value)])});
   if(fail)throw Error('commit failed');
   for(const [key,value] of pending){docs.set(key,value);writes.push(key);}
   if(loseReply){loseReply=false;throw Error('reply lost');}
  }});
 vm.runInContext(source,c);
 const items=[{itemCode:'IB3012',brand:'Omics',itemName:'磷酸鹽緩衝生理食鹽水',qty:10,unitPrice:1220,warehouseId:'W'}];
 const check=()=>{if(c.currentUserRole!=='purchaser')throw Error('role changed');};
 const prepare=()=>c.prepareDirectPurchaseMasters(clone(items),'盟基生物科技',check);
 const save=async(plan,poNo='PO1')=>c.saveFormalPurchaseDocument({poNo,vendorName:'盟基生物科技',items:plan.items},{masterPlan:plan});
 return {c,docs,writes,items,prepare,save,setFail:v=>fail=v,setLost:v=>loseReply=v};
}
test('new product and supplier commit atomically with the PO draft, never stock or purchase costs',async()=>{
 const f=fixture(),plan=await f.prepare();assert.equal(f.docs.size,0);
 const result=await f.save(plan);
 assert.equal(result.status,'DRAFT');assert.equal(result.items[0].productId,plan.items[0].productId);
 assert.deepEqual(f.writes.sort(),['products/'+plan.items[0].productId,'purchaseOrders/PO1','suppliers/'+plan.supplier.id].sort());
 const product=f.docs.get('products/'+plan.items[0].productId);
 assert.equal(product.productName,'磷酸鹽緩衝生理食鹽水');assert.equal(product.nameEn,'');
 assert.equal(product.listPrice,0);assert.equal(product.standardCost,undefined);
});
test('failed commit leaves no partial masters or draft; lost reply reuses IDs without duplicate creates',async()=>{
 const f=fixture(),plan=await f.prepare();f.setFail(true);
 await assert.rejects(f.save(plan),/commit failed/);assert.equal(f.docs.size,0);
 f.setFail(false);f.setLost(true);await assert.rejects(f.save(plan),/reply lost/);
 const before=clone([...f.docs]);await f.save(await f.prepare());
 assert.deepEqual(clone([...f.docs]),before);assert.equal(f.writes.length,3);
});
test('another purchaser creating identical masters after lookup is reused without overwriting them',async()=>{
 const f=fixture(),plan=await f.prepare();
 for(const entry of plan.entries)f.docs.set(entry.collection+'/'+entry.id,{...clone(entry.record),note:'created by other buyer'});
 const masters=clone([...f.docs]);await f.save(plan);
 for(const [key,value] of masters)assert.deepEqual(f.docs.get(key),value);
 assert.deepEqual(f.writes,['purchaseOrders/PO1']);
});
test('disabled or conflicting master rejects the entire draft instead of reactivating or overwriting',async()=>{
 for(const mode of ['disabled','collision','service']){
  const f=fixture(),plan=await f.prepare(),entry=plan.entries.find(e=>e.collection==='products');
  f.docs.set('products/'+entry.id,{...clone(entry.record),...(mode==='disabled'?{active:false}:mode==='collision'?{manufacturerPartNo:'OTHER'}:{productType:'Service'})});
  const before=clone([...f.docs]);await assert.rejects(f.save(plan),/主檔已變更/);
  assert.deepEqual(clone([...f.docs]),before);assert.equal(f.writes.length,0);
 }
});
test('existing inactive suppliers and products are not duplicated; account role changes reject saves',async()=>{
 const f=fixture(),plan=await f.prepare();
 f.docs.set('suppliers/'+plan.supplier.id,{...clone(plan.supplier),active:false});
 await assert.rejects(f.prepare(),/供應商已停用/);
 f.docs.clear();f.c.currentUserRole='sales';await assert.rejects(f.save(plan),/採購權限/);assert.equal(f.docs.size,0);
});
test('removing an existing master after lookup cannot recreate it from an old draft',async()=>{
 const f=fixture(),plan=await f.prepare();await f.save(plan);
 const next=await f.prepare();f.docs.delete('products/'+plan.items[0].productId);
 const before=clone([...f.docs]);await assert.rejects(f.save(next,'PO2'),/既有採購主檔已不存在/);
 assert.deepEqual(clone([...f.docs]),before);
});
