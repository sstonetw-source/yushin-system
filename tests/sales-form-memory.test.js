'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const memory = fs.readFileSync('src/shared/sales-form-memory.js', 'utf8');

function fixture() {
    const data = new Map();
    const context = vm.createContext({
        window: {}, currentUser: {uid:'luke'}, currentUserRole:'sales', sessionDataGeneration:1,
        normalizeBrandLookupKey: value => String(value || '').toLowerCase(),
        localStorage: {getItem:key => data.get(key), setItem:(key,value) => data.set(key,value)}
    });
    vm.runInContext(memory, context);
    return context;
}

test('local preferences follow UID while a draft also follows the effective role', () => {
    const app = fixture();
    app.salesFormWrite('customers', ['臺大醫院'], true);
    app.salesFormWrite('valid-days', '45', true);
    app.salesFormWrite('order-draft', {customerName:'臺大醫院'});
    app.currentUserRole = 'admin';
    assert.equal(app.salesFormRead('order-draft'), null);
    assert.equal(app.salesFormRead('valid-days', '90', true), '45');
    app.currentUser = {uid:'other'};
    assert.equal(app.salesFormRead('customers', null, true), null);
    assert.equal(app.salesFormRead('valid-days', '90', true), '90');
    app.currentUser = {uid:'luke'};
    app.currentUserRole = 'sales';
    assert.equal(app.salesFormRead('order-draft').customerName, '臺大醫院');
});

test('price history requires the same product, brand, unit and package snapshot', () => {
    const app = fixture();
    const product = {productId:'P', brand:'Roche', unit:'kit', spec:'96 reactions'};
    assert.equal(app.salesFormHistoryItem({}, product, product), true);
    for (const difference of [{brand:'QIAGEN'}, {unit:'each'}, {spec:'48 reactions'}, {productId:'another'}]) {
        assert.equal(app.salesFormHistoryItem({}, {...product, ...difference}, product), false);
    }
    for (const status of ['cancelled','voided','invalid','draft']) {
        assert.equal(app.salesFormHistoryRecordValid({status}), false);
    }
    assert.equal(app.salesFormHistoryRecordValid({status:'completed'}), true);
});

test('a shared read is reused within one session context and isolated between accounts', async () => {
    const app = fixture();
    let reads = 0;
    const load = () => ++reads;
    const [first, second] = await Promise.all([app.salesFormQuery('customer',load),app.salesFormQuery('customer',load)]);
    assert.equal(first, 1);
    assert.equal(second, 1);
    app.currentUser = {uid:'other'};
    assert.equal(await app.salesFormQuery('customer',load), 2);
});
