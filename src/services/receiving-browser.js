// Browser transport only. The shared receipt accounting source is built into
// Functions by build-receiving-runtime.cjs and must never ship in app.js.
async function receiveSupplyOrderRecord(supplyId,qty,lotNo='',expiryDate='',operationId='',options={}) {
    if(typeof receiveV2SupplyEmulator!=='function')
        throw Error('收貨後端尚未載入，已保留原操作 ID，禁止改用舊入庫交易。');
    return receiveV2SupplyEmulator(supplyId,qty,lotNo,expiryDate,operationId,options);
}

// Older non-production task panels can retain this symbol. Fail before any
// source read or ledger write; recovery must use the original backend proof.
async function allocateFreeReceiptStockToShortages() {
    throw Error('瀏覽器直接配貨已停用，請保留原異動憑證並使用後端續傳。');
}
