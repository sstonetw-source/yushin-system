/* Personal suggestions and drafts stay on this browser. Master and history reads retain their existing roles. */
function salesFormScope() {
    return currentUser?.uid ? JSON.stringify([currentUser.uid, currentUserRole]) : '';
}

function salesFormRead(key, fallback = null, personal = false) {
    const scope = personal ? currentUser?.uid : salesFormScope();
    if (!scope) return fallback;
    try { return JSON.parse(localStorage.getItem('sales-form:' + scope + ':' + key)) ?? fallback; }
    catch (_) { return fallback; }
}

function salesFormWrite(key, value, personal = false) {
    const scope = personal ? currentUser?.uid : salesFormScope();
    if (!scope) return;
    try { localStorage.setItem('sales-form:' + scope + ':' + key, JSON.stringify(value)); }
    catch (_) { /* Storage may be unavailable in private browsing. */ }
}

const salesFormQueries = new Map();
function salesFormQuery(key, load) {
    const scoped = JSON.stringify([salesFormScope(), key]);
    const cached = salesFormQueries.get(scoped);
    if (cached && Date.now() - cached.at < 120000) return cached.request;
    const entry = {at: Date.now(), request: Promise.resolve().then(load)};
    salesFormQueries.set(scoped, entry);
    if (salesFormQueries.size > 100) salesFormQueries.delete(salesFormQueries.keys().next().value);
    entry.request.catch(() => { if (salesFormQueries.get(scoped) === entry) salesFormQueries.delete(scoped); });
    return entry.request;
}

function readSalesFormCustomer(customerId) {
    return salesFormQuery(['customer', customerId], async () => {
        const snap = await firestoreReadWithTimeout(db.collection('customers').doc(customerId).get(), '客戶主檔');
        const data = snap.exists ? snap.data() : {};
        return data?.active === false ? {} : data || {};
    });
}
window.readSalesFormCustomer = readSalesFormCustomer;

function rememberSalesFormProducts(items) {
    const recent = salesFormRead('products', [], true);
    const pairs = items.filter(item => item.productId && (item.model || item.itemCode)).map(item => ({
        id: item.productId, code: item.model || item.itemCode, brand: item.brand
    }));
    const products = new Map();
    for (const item of [...pairs, ...recent]) if (!products.has(item.id)) products.set(item.id, item);
    salesFormWrite('products', [...products.values()].slice(0, 20), true);
}

let salesFormPicker;
let salesFormPickerRequest = 0;
function closeSalesFormPicker() {
    salesFormPickerRequest++;
    salesFormPicker?.remove();
    salesFormPicker = null;
}

function renderSalesFormPicker(input, choices, choose) {
    salesFormPicker?.remove();
    if (!choices.length) return;
    const picker = document.createElement('div');
    picker.className = 'sales-form-picker no-print';
    picker.setAttribute('role', 'group');
    picker.setAttribute('aria-label', '輸入建議');
    choices.slice(0, 20).forEach(([label, value]) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn-secondary';
        button.textContent = label;
        button.onpointerdown = event => {
            if (event.pointerType === 'mouse') event.preventDefault();
        };
        button.onclick = () => { closeSalesFormPicker(); choose(value); };
        picker.append(button);
    });
    input.parentElement.append(picker);
    salesFormPicker = picker;
}

const salesFormCustomerFields = ['ordererName', 'orderCustomer'];
const salesFormCompany = () => salesFormRead('company', 'yushin');
const salesFormValidDays = () => salesFormRead('valid-days', '90');
const salesFormCustomerName = mode => document.getElementById(mode === 'quote' ? 'ordererName' : 'orderCustomer')?.value.trim() || '';

function installSalesFormSuggestions() {
    document.addEventListener('click', event => {
        if (!event.target.closest('.sales-form-picker, #ordererName, #orderCustomer, #orderItemCode, #quoteRemarks, #orderRemarks, .item-model')) closeSalesFormPicker();
    });
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape') closeSalesFormPicker();
        if (event.key === 'ArrowDown' && salesFormPicker?.parentElement.contains(event.target)) {
            event.preventDefault();
            salesFormPicker.querySelector('button')?.focus();
        }
    });
    document.addEventListener('focusout', () => setTimeout(() => {
        if (salesFormPicker && !salesFormPicker.parentElement.contains(document.activeElement)) {
            // Touch can move focus before the button's click is dispatched.
            if (!salesFormPicker.matches(':hover')) closeSalesFormPicker();
        }
    }, 180));
    for (const eventName of ['focusin', 'input']) document.addEventListener(eventName, event => {
        const input = event.target;
        const customer = salesFormCustomerFields.includes(input.id);
        const order = input.id === 'orderItemCode';
        if (!customer && !order && !input.matches('.item-model')) return;
        closeSalesFormPicker();
        const request = salesFormPickerRequest;
        const scope = salesFormScope(), generation = sessionDataGeneration;
        if (!scope) return;
        const value = input.value.trim();
        const isCurrent = () => request === salesFormPickerRequest && scope === salesFormScope()
            && generation === sessionDataGeneration && input.isConnected && document.activeElement === input;
        if (customer) {
            const recent = getRecentCustomerNames().filter(name => normalizeCustomerKey(name).includes(normalizeCustomerKey(value)));
            const select = names => renderSalesFormPicker(input,
                [...new Set(names)].filter(name => name !== value).map(name => [name, name]), name => {
                    input.value = name;
                    input.dispatchEvent(new Event('input', {bubbles: true}));
                    input.dispatchEvent(new Event('change', {bubbles: true}));
                    closeSalesFormPicker();
                });
            select(recent);
            if (value) setTimeout(async () => {
                if (!isCurrent()) return;
                try {
                    const names = await readCustomerSuggestions(value);
                    if (isCurrent()) select([...recent, ...names]);
                } catch (_) { /* Free text and recent customers remain available. */ }
            }, 180);
        } else {
            const recent = salesFormRead('products', [], true);
            const frequent = [...productFrequentCache.values()].flatMap(state => [...state.rows.values()])
                .filter(item => item.active !== false && item.status !== 'INACTIVE')
                .map(item => ({id: item.productId || item.id, code: item.manufacturerPartNo || item.sku, brand: item.brandName || item.brand}));
            const show = items => renderSalesFormPicker(input, [...new Map(items.filter(item => item.code && item.id)
                .map(item => [item.id, item])).values()].map(item => [[item.code, item.brand].filter(Boolean).join('｜'), item]), item => {
                input.value = item.code;
                const mode = order ? 'order' : 'quote';
                clearChangedProductDetails(input, mode);
                const brand = order ? document.getElementById('orderBrand') : input.closest('tr')?.querySelector('.item-brand');
                selectBrandInDropdown(brand, item.brand);
                delete input.dataset.autofillBrand;
                if (order) { onOrderBrandSelectChange(); onOrderItemCodeChange(input); }
                else { onQuoteBrandSelectChange(brand); onItemModelChange(input); }
            });
            const matching = [...recent, ...frequent].filter(item => !value
                || normalizeItemCodeLoose(item.code).startsWith(normalizeItemCodeLoose(value)));
            show(matching);
            if (value && normalizeItemCodeLoose(value).length >= 2) {
                setTimeout(async () => {
                    if (!isCurrent()) return;
                    if (input.dataset.productCheckStatus === 'matched' || input.dataset.autofillStatus === 'matched') return;
                    const prefix = normalizeItemCodeLoose(value);
                    try {
                        const items = await salesFormQuery(['product-prefix', prefix], async () => {
                            const snap = await firestoreReadWithTimeout(db.collection('products').orderBy('normalizedPartNo')
                                .startAt(prefix).endAt(prefix + '\uf8ff').limit(20).get(), '貨號建議');
                            return snap.docs.map(productMasterDocToPriceItem).filter(item => item.active)
                                .map(item => ({id:item.productId, code:item.model, brand:item.brand}));
                        });
                        if (isCurrent() && input.dataset.productCheckStatus !== 'matched' && input.dataset.autofillStatus !== 'matched')
                            show([...matching, ...items]);
                    } catch (_) { /* Exact lookup remains available. */ }
                }, 300);
            } else if (!value && recent.length + frequent.length < 20) {
                salesFormQuery('frequent-products', async () => {
                    const snap = await firestoreReadWithTimeout(db.collection('products')
                        .where('isFrequentlySold', '==', true).limit(20).get(), '常賣品項');
                    return snap.docs.map(productMasterDocToPriceItem)
                        .filter(item => item.active).map(item => ({id:item.productId, code:item.model, brand:item.brand}));
                }).then(items => { if (isCurrent()) show([...recent, ...frequent, ...items]); }).catch(() => {});
            }
        }
    });
}

function salesFormHistoryRecordValid(record) {
    const invalid = ['cancelled', 'canceled', 'voided', 'void', 'invalid', 'draft', 'deleted'];
    return !record.deletedAt && !record.cancelledAt && !record.voidedAt && record.isCancelled !== true
        && ![record.status, record.orderStatus].some(status => invalid.includes(String(status || '').toLowerCase()));
}

function salesFormHistory(type, customer, match = null) {
    const token = fullHistoryQueryToken(type, customer);
    if (!token) return Promise.resolve([]);
    const collection = type === 'quote' ? 'quotes' : 'orders';
    if (match?.productId) {
        const company = match.company;
        return salesFormQuery([collection, customerIdForName(customer), match.productId, company], async () => {
            let query = db.collection(collection).where('customerId', '==', customerIdForName(customer))
                .where('company', '==', company).where('productIds', 'array-contains', match.productId);
            if (!canViewAllData(collection)) {
                if (currentUserCode) query = query.where('salesCode', '==', currentUserCode);
                else query = query.where('ownerUid', '==', currentUser.uid);
            }
            try {
                const snapshot = await firestoreReadWithTimeout(query.orderBy(type === 'quote' ? 'quoteDate' : 'orderDate', 'desc')
                    .orderBy('createdAt', 'desc').limit(24).get(), '客戶產品價格');
                return snapshot.docs.map(doc => ({...doc.data(), id: doc.id})).filter(salesFormHistoryRecordValid);
            } catch (error) {
                if (error?.code !== 'failed-precondition') throw error;
                return salesFormHistory(type, customer);
            }
        });
    }
    return salesFormQuery([collection, token], async () => {
        const snapshot = await firestoreReadWithTimeout(scopedHistorySearchQuery(collection, token).limit(24).get(), '近期交易參考');
        return snapshot.docs.map(doc => ({...doc.data(), id: doc.id}));
    }).then(rows => {
        const local = type === 'quote' ? myQuotesCache.slice(0, 24).filter(canUseQuote) : [];
        const merged = new Map([...local, ...rows].map(record => [record.id || record.quoteNo, record]));
        return [...merged.values()].filter(record => salesFormHistoryRecordValid(record) && normalizeCustomerKey(
            type === 'quote' ? record.ordererName : record.customerName) === normalizeCustomerKey(customer));
    });
}

function salesFormHistoryItem(record, item, match) {
    if (item.productId !== match.productId || normalizeBrandLookupKey(item.brand || record.brand) !== normalizeBrandLookupKey(match.brand)) return false;
    const normal = value => String(value || '').normalize('NFKC').trim().toLowerCase();
    return normal(item.spec || item.specification) === normal(match.spec)
        && (!match.unit || normal(item.unit) === normal(match.unit));
}

const salesFormPriceRequests = new WeakMap();
async function showSalesFormPrices(mode, match, priceField) {
    if (!priceField) return;
    const request = {};
    salesFormPriceRequests.set(priceField, request);
    priceField.parentElement.querySelector('.sales-form-prices')?.remove();
    const customer = salesFormCustomerName(mode);
    if (!customer || !match?.productId || !currentUser || salesFormCustomerConfirmed[mode] !== customer) return;
    const order = mode === 'order';
    const company = order ? orderEntryCompany() : currentCompany;
    const scope = salesFormScope(), generation = sessionDataGeneration;
    const isCurrent = () => salesFormPriceRequests.get(priceField) === request && priceField.isConnected
        && scope === salesFormScope() && generation === sessionDataGeneration
        && (!order || document.getElementById('orderModalOverlay')?.classList.contains('active'))
        && customer === salesFormCustomerName(mode) && company === (order ? orderEntryCompany() : currentCompany)
        && (order ? window._orderModalProductId : priceField.closest('tr')?.querySelector('.item-product-id')?.value) === match.productId;
    const history = await Promise.allSettled(['quote','order'].map(type => salesFormHistory(type, customer, {...match, company})));
    if (!isCurrent()) return;
    const references = history.flatMap((result, index) => {
        const quote = index === 0;
        const dateKey = quote ? 'quoteDate' : 'orderDate';
        const records = (result.value || []).filter(record => record.company === company
            && record.priceIncludesTax !== false && (!record.currency || record.currency === DEFAULT_CURRENCY));
        records.sort((a, b) => String(b[dateKey] || '').replace(/\//g,'-').localeCompare(String(a[dateKey] || '').replace(/\//g,'-'))
            || String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        for (const record of records) {
            const items = (record.items?.length ? record.items : [record]).filter(item => salesFormHistoryItem(record, item, match)
                && item.priceIncludesTax !== false && !item.cancelledAt);
            const prices = [...new Set(items.map(item => String(quote ? item.price ?? '' : item.unitPrice ?? '').trim()).filter(price => price !== ''))];
            if (prices.length !== 1 || !record[dateKey]) continue;
            const price = Number(prices[0].replace(/,/g, ''));
            if (Number.isFinite(price) && price >= 0) return [[quote ? '近期估價' : '近期成交', price, record[dateKey]]];
        }
        return [];
    });
    if (match.priceListActive !== false && match.price != null && match.price !== '') references.push(['主檔售價', match.price, '']);
    if (!references.length) return;
    const box = document.createElement('div');
    box.className = 'sales-form-prices no-print';
    for (const [label, amount, date] of references) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn-secondary';
        button.textContent = `${label} ${date} NT$ ${Number(amount).toLocaleString()}（含稅）｜套用`.replace(/ {2}/g, ' ');
        button.disabled = Boolean(priceField.readOnly || priceField.disabled);
        button.onclick = () => {
            if (!isCurrent() || priceField.readOnly || priceField.disabled) return;
            priceField.value = amount;
            priceField.dispatchEvent(new Event('input', {bubbles: true}));
        };
        box.append(button);
    }
    priceField.after(box);
}

function refreshSalesFormPrices(mode) {
    const order = mode === 'order';
    const fields = document.querySelectorAll(order ? '#orderUnitPrice' : '#quoteItems .inc-price');
    for (const price of fields) {
        const id = order ? window._orderModalProductId : price.closest('tr')?.querySelector('.item-product-id')?.value;
        const match = id && priceList.find(item => item.productId === id);
        showSalesFormPrices(mode, match, price);
    }
}

function clearSalesFormPrices(field) {
    if (!field) return;
    salesFormPriceRequests.delete(field);
    field.parentElement.querySelector('.sales-form-prices')?.remove();
}
window.clearSalesFormPrices = clearSalesFormPrices;
window.showSalesFormPrices = showSalesFormPrices;

const salesFormFieldEdits = new WeakMap();
function captureSalesFormEdits(selectors, host = document) {
    const generation = sessionDataGeneration;
    const fields = selectors.map(selector => {
        const field = host?.querySelector(selector);
        return [selector.startsWith('#') ? selector.slice(1) : selector, field, field?.value, salesFormFieldEdits.get(field)];
    });
    return {
        current: () => generation === sessionDataGeneration,
        changes: () => Object.fromEntries(fields.map(([key, field, value, revision]) => [
            key, field?.value !== value || salesFormFieldEdits.get(field) !== revision
        ]))
    };
}
window.captureSalesFormEdits = captureSalesFormEdits;

const salesFormCustomerRequests = {quote: 0, order: 0};
const salesFormCustomerConfirmed = {quote: '', order: ''};
function clearSalesFormCustomer(mode) {
    salesFormCustomerRequests[mode]++;
    salesFormCustomerConfirmed[mode] = '';
    const quote = mode === 'quote';
    const title = document.getElementById(quote ? 'clientName' : 'orderInvoiceTitle');
    title.value = '';
    document.getElementById(quote ? 'quoteTitleChoices' : 'invoiceTitleChoices')?.replaceChildren();
    const codes = document.querySelectorAll(quote ? '#quoteItems .item-hospital-code' : '#orderHospitalItemCode');
    codes.forEach(field => { field.value = ''; });
    if (quote) {
        activeQuoteOptionalFields = new Set();
        document.querySelectorAll('#quoteItems .quote-extra-fields').forEach(details => {
            if (!Array.from(details.querySelectorAll('input')).some(field => field.value)) details.open = false;
        });
    }
    else {
        newOrderDraftItems.forEach(item => { delete item.hospitalItemCode; });
        window.orderDeliveryCustomerTyping?.();
    }
    document.querySelectorAll(quote ? '#quoteItems .inc-price' : '#orderUnitPrice').forEach(clearSalesFormPrices);
}

function renderSalesFormTitleChoices(mode, field, titles) {
    const host = document.getElementById(mode === 'quote' ? 'quoteTitleChoices' : 'invoiceTitleChoices');
    if (!host) return;
    host.replaceChildren();
    const alternatives = [...new Set(titles.map(value => String(value || '').trim()).filter(Boolean))].slice(0, 8);
    if (!alternatives.length || (alternatives.length === 1 && alternatives[0] === field.value)) return;
    const select = document.createElement('select');
    select.disabled = field.disabled;
    select.setAttribute('aria-label', mode === 'quote' ? '常用估價抬頭' : '客戶發票抬頭');
    select.add(new Option(mode === 'quote' ? '選擇常用估價抬頭' : '選擇客戶發票抬頭', ''));
    alternatives.forEach(value => select.add(new Option(value, value)));
    select.onchange = () => {
        if (select.value) {
            field.value = select.value;
            field.dispatchEvent(new Event('input', {bubbles: true}));
        }
    };
    host.append(select);
}

async function confirmSalesFormCustomer(mode, {preserve = false} = {}) {
    const name = salesFormCustomerName(mode), id = customerIdForName(name);
    const generation = sessionDataGeneration, request = ++salesFormCustomerRequests[mode];
    const quote = mode === 'quote';
    const field = document.getElementById(quote ? 'clientName' : 'orderInvoiceTitle');
    const opening = orderModalOpenGeneration;
    if (!id || !currentUser || !field) return;
    const before = field.value, revision = salesFormFieldEdits.get(field);
    const current = () => request === salesFormCustomerRequests[mode] && generation === sessionDataGeneration
        && (quote || opening === orderModalOpenGeneration) && name === salesFormCustomerName(mode);
    salesFormCustomerConfirmed[mode] = name;
    const master = readSalesFormCustomer(id);
    if (quote) applyCustomerQuotePreferences(name);
    const delivery = quote ? null : window.loadOrderCustomerAddresses?.({applyMode: !preserve, master});
    refreshSalesFormPrices(mode);
    try {
        const data = await master;
        if (!current()) return;
        const primary = quote ? data.defaultQuoteTitle || data.quoteTitle : data.defaultInvoiceTitle || data.invoiceTitle;
        const raw = quote ? data.quoteTitles : data.invoiceTitles;
        if (!quote && data.quoteOptionalFields?.includes('hospitalItemCode')) {
            const details = document.getElementById('orderProductDetails');
            if (details) details.open = true;
        }
        const options = [primary, ...(Array.isArray(raw) ? raw.filter(x => typeof x === 'string') : [])];
        if (!preserve && primary && !before && !field.value && salesFormFieldEdits.get(field) === revision) field.value = primary;
        renderSalesFormTitleChoices(mode, field, options);
        if (quote && options.filter(Boolean).length <= 1) {
            const records = await salesFormHistory('quote', name);
            if (!current()) return;
            records.sort((a,b) => String(b.quoteDate || '').localeCompare(String(a.quoteDate || '')));
            renderSalesFormTitleChoices(mode, field, [...options, ...records.map(record => record.clientName)]);
        }
    } catch (_) { /* Manual entry is available when the master is offline. */ }
    await delivery;
    if (!current()) return;
    if (quote) {
        document.querySelectorAll('#quoteItems tr').forEach(row => {
            const productId = row.querySelector('.item-product-id')?.value;
            applySalesFormHospitalCode(mode, priceList.find(item => item.productId === productId), row);
        });
        saveQuoteDraft();
    } else {
        applySalesFormHospitalCode(mode, priceList.find(item => item.productId === window._orderModalProductId));
        newOrderDraftItems.forEach(item => {
            if (!item.productId || item.hospitalItemCode) return;
            salesFormHospitalCodeFor(name, item).then(code => {
                if (current() && !item.hospitalItemCode && newOrderDraftItems.includes(item)) {
                    item.hospitalItemCode = code;
                    saveOrderDraft();
                }
            });
        });
        saveOrderDraft();
    }
}
window.confirmSalesFormCustomer = confirmSalesFormCustomer;

async function applySalesFormHospitalCode(mode, match, row) {
    const quote = mode === 'quote';
    const field = quote ? row?.querySelector('.item-hospital-code') : document.getElementById('orderHospitalItemCode');
    const name = salesFormCustomerName(mode);
    if (!field || field.value || !match?.productId || !name || !currentUser || salesFormCustomerConfirmed[mode] !== name) return;
    const revision = salesFormFieldEdits.get(field), request = salesFormCustomerRequests[mode];
    const generation = sessionDataGeneration, opening = orderModalOpenGeneration;
    const isCurrent = () => field.isConnected && !field.value && revision === salesFormFieldEdits.get(field)
        && generation === sessionDataGeneration && name === salesFormCustomerName(mode) && request === salesFormCustomerRequests[mode]
        && (quote ? row.querySelector('.item-product-id')?.value === match.productId
            : opening === orderModalOpenGeneration && window._orderModalProductId === match.productId);
    try {
        const value = await salesFormHospitalCodeFor(name, match);
        if (!isCurrent()) return;
        field.value = value;
        if (field.value) {
            if (quote) saveQuoteDraft();
            else saveOrderDraft();
        }
    } catch (_) { /* The optional field remains editable. */ }
}
async function salesFormHospitalCodeFor(name, match) {
    const [master, quotes, orders] = await Promise.allSettled([
        readSalesFormCustomer(customerIdForName(name)), salesFormHistory('quote', name), salesFormHistory('order', name)
    ]);
    const records = [...(quotes.value || []), ...(orders.value || [])].sort((a,b) =>
        String(b.orderDate || b.quoteDate || '').replace(/\//g,'-').localeCompare(String(a.orderDate || a.quoteDate || '').replace(/\//g,'-')));
    const historical = records.flatMap(record => (record.items || [record]).filter(item =>
        salesFormHistoryItem(record, item, match))).find(item => item.hospitalItemCode)?.hospitalItemCode;
    return master.value?.hospitalItemCodes?.[match.productId] || historical || '';
}
window.applySalesFormHospitalCode = applySalesFormHospitalCode;

let pendingQuoteDraftChoice = null;
function showQuoteDraftChoice(draft) {
    pendingQuoteDraftChoice = draft;
    const banner = document.getElementById('quoteDraftChoice');
    banner.hidden = !draft;
    document.getElementById('printableQuote').inert = !!draft;
    for (const selector of ['#quoteCreatePanel .quote-primary-actions', '#quoteCreatePanel .company-sub-nav']) {
        const element = document.querySelector(selector);
        if (element) element.inert = !!draft;
    }
    if (draft) document.getElementById('quoteDraftMessage').textContent = salesFormDraftMessage(draft);
}

function salesFormDraftMessage(draft) {
    const date = new Date(draft.savedAt);
    return '有一張未完成的草稿' + (Number.isFinite(date.getTime()) ? '，最後儲存於 ' + date.toLocaleString('zh-TW', {hour12:false}) : '') + '。';
}

window.chooseQuoteDraft = function(resume) {
    const draft = pendingQuoteDraftChoice;
    showQuoteDraftChoice(null);
    if (resume && draft) {
        quoteNoGeneration++;
        restoreQuoteDraft(draft);
        populateSalesDropdown(false);
        confirmSalesFormCustomer('quote', {preserve:true});
    } else {
        localStorage.removeItem(quoteDraftStorageKey());
        populateSalesDropdown(true);
    }
};

function resetSalesFormMemory() {
    closeSalesFormPicker();
    salesFormQueries.clear();
    salesFormCustomerRequests.quote++;
    salesFormCustomerRequests.order++;
    salesFormCustomerConfirmed.quote = salesFormCustomerConfirmed.order = '';
    activeQuoteOptionalFields = new Set();
    showQuoteDraftChoice(null);
    for (const id of ['quoteTitleChoices','invoiceTitleChoices']) document.getElementById(id)?.replaceChildren();
    document.querySelectorAll('.sales-form-prices').forEach(element => element.remove());
}

function installSalesFormMemory() {
    installSalesFormSuggestions();
    document.addEventListener('input', event => {
        const field = event.target;
        salesFormFieldEdits.set(field, {});
        if (field.id === 'ordererName') clearSalesFormCustomer('quote');
        if (field.id === 'orderCustomer') clearSalesFormCustomer('order');
        if (field.id === 'orderCompany') {
            salesFormWrite('company', orderEntryCompany());
            refreshSalesFormPrices('order');
        }
        if (field.closest('#orderModalOverlay')) saveOrderDraft();
    });
    document.addEventListener('focusin', async event => {
        const field = event.target;
        if (!['orderRemarks','quoteRemarks'].includes(field.id)) return;
        const mode = field.id === 'orderRemarks' ? 'order' : 'quote';
        const name = salesFormCustomerName(mode), generation = sessionDataGeneration;
        if (!name || !currentUser) return;
        try {
            const records = await salesFormHistory(mode, name);
            if (document.activeElement !== field || generation !== sessionDataGeneration || name !== salesFormCustomerName(mode)) return;
            const remarks = [...new Set(records.map(record => record.remarks).filter(Boolean))].slice(0, 5);
            renderSalesFormPicker(field, remarks.map(value => [value, value]), value => {
                field.value = value;
                field.dispatchEvent(new Event('input', {bubbles:true}));
            });
        } catch (_) { /* The remarks field remains editable. */ }
    });
    document.addEventListener('change', event => {
        if (event.target.closest('#orderModalOverlay')) saveOrderDraft();
    });
    window.addEventListener('pagehide', () => {
        if (quoteFormInitialized) saveQuoteDraft();
        saveOrderDraft();
    });
}

window.invalidateSalesFormCustomer = customerId => {
    salesFormQueries.delete(JSON.stringify([salesFormScope(), ['customer', customerId]]));
};

function recordSalesFormSuccess(customer, items) {
    salesFormQueries.clear();
    rememberRecentCustomerName(customer);
    rememberSalesFormProducts(items || []);
}
window.recordSalesFormSuccess = recordSalesFormSuccess;

window.finishQuoteDraftSave = quote => {
    if (document.getElementById('quoteNo').value !== quote.quoteNo) return;
    const current = collectCurrentQuoteRecord();
    const fields = ['company','clientName','ordererName','ownerUid','discountRate','validDays','remarks','items'];
    const clean = fields.every(key => JSON.stringify(quote[key]) === JSON.stringify(current[key]));
    if (!editingQuoteNo) {
        setQuoteEditingContext(quote.quoteNo);
        setQuoteOwnerSelection(quote, true);
    }
    if (!clean) { saveQuoteDraft(); return; }
    saveQuoteDraft();
    const draft = loadQuoteDraft();
    if (draft) {
        const {savedAt, ...content} = draft;
        savedQuoteFormContent = JSON.stringify(content);
        localStorage.removeItem(quoteDraftStorageKey());
    }
};

window.saveSalesFormCustomerDefault = async function(button, kind) {
    const quote = kind === 'quote';
    const delivery = kind === 'delivery';
    const mode = quote ? 'quote' : 'order';
    const customer = salesFormCustomerName(mode);
    if (!customer || salesFormCustomerConfirmed[mode] !== customer) {
        showActionFeedback('請先選擇客戶。', 'warning');
        return;
    }
    const title = document.getElementById(quote ? 'clientName' : 'orderInvoiceTitle');
    const value = delivery ? window.orderShippingInstructions?.()?.mode : title?.value.trim();
    if (delivery ? !['PICKUP','SALES_SHIP','CUSTOMER_SHIP'].includes(value) : (!value || title.disabled)) {
        showActionFeedback(delivery ? '請先選擇交付方式。' : '請先填寫抬頭。', 'warning');
        return;
    }
    const customerId = customerIdForName(customer);
    const session = sessionDataGeneration;
    const state = beginActionButton(button, '儲存中…');
    if (!state) return;
    try {
        await runRoleTransaction(async transaction => {
            const ref = db.collection('customers').doc(customerId);
            const snapshot = await transaction.get(ref);
            if (session !== sessionDataGeneration) throw new Error('登入身分已變更。');
            const data = snapshot.exists ? snapshot.data() : {};
            if (data.active === false) throw new Error('此客戶已停用。');
            const patch = snapshot.exists ? {} : {customerId,name:customer,active:true};
            if (delivery) patch.defaultDeliveryMode = value;
            else {
                const defaultKey = quote ? 'defaultQuoteTitle' : 'defaultInvoiceTitle';
                const choicesKey = quote ? 'quoteTitles' : 'invoiceTitles';
                const choices = Array.isArray(data[choicesKey]) ? data[choicesKey] : [];
                patch[defaultKey] = value;
                patch[choicesKey] = [...new Set([value,data[defaultKey],...choices].filter(title => typeof title === 'string' && title))].slice(0,8);
            }
            transaction.set(ref, {...patch, updatedAt:new Date().toISOString()}, {merge:true});
        });
        if (session === sessionDataGeneration) {
            window.invalidateSalesFormCustomer(customerId);
            showActionFeedback('已更新客戶預設值。');
        }
    } catch (error) {
        if (session === sessionDataGeneration) showActionFeedback('客戶預設值未儲存：' + error.message, 'warning');
    } finally {
        endActionButton(button, state);
    }
};
