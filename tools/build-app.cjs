#!/usr/bin/env node
'use strict';
// Single source of truth: edit src/*, then run 'node tools/build-app.cjs'.
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const parts = [
  "src/infrastructure/firebase.js",
  "src/app/bootstrap.js",
  "src/infrastructure/stock-transaction.js",
  "src/infrastructure/production-transaction.js",
  "src/infrastructure/inventory-lot-read.js",
  "src/app/role-capabilities.js",
  "src/app/navigation.js",
  "src/features/products/product-management.js",
  "src/features/products/frequent-products.js",
  "src/features/forecasts/forecast-head.js",
  "src/shared/action-feedback.js",
  "src/shared/number-wheel.js",
  "src/shared/workspace-display.js",
  "src/shared/workspace-interactions.js",
  "src/shared/sales-form-memory.js",
  "src/services/order-creation.js",
  "src/features/forecasts/forecast-workspace.js",
  "src/features/quotations/quotation-workspace.js",
  "src/features/inventory/inventory-workspace.js",
  "src/features/inventory/inventory-lot-view.js",
  "src/services/inventory-count.js",
  "src/services/manual-inventory.js",
  "src/services/manual-stock-transport.js",
  "src/services/inventory-planning.js",
  "src/services/grouped-reservation.js",
  "src/services/order-reservation.js",
  "src/services/service-cases.js",
  "src/features/orders/service-order-actions.js",
  "src/services/dispatch-preparation.js",
  "src/services/self-order-supply.js",
  "src/features/orders/order-workspace.js",
  "src/features/purchasing/purchasing-workspace.js",
  "src/services/quick-purchase.js",
  "src/services/supply-cancellation-transport.js",
  "src/services/supply-order.js",
  "src/features/purchasing/purchase-cancellation-workspace.js",
  "src/services/formal-purchase-order.js",
  "src/services/receiving-transport.js",
  "src/services/receiving.js",
  "src/features/purchasing/receiving-workspace.js",
  "src/features/purchasing/purchase-order-editor.js",
  "src/features/purchasing/formal-purchase-recovery.js",
  "src/features/quotations/next-quotation.js",
  "src/services/order-billing.js",
  "src/features/orders/order-status.js",
  "src/features/orders/order-progress.js",
  "src/services/order-lifecycle-reservation.js",
  "src/services/order-lifecycle.js",
  "src/features/orders/lifecycle-workspace.js",
  "src/services/delivery-stock.js",
  "src/services/delivery-correction.js",
  "src/services/delivery-records.js",
  "src/services/customer-return.js",
  "src/services/customer-return-transport.js",
  "src/services/customer-return-request-transport.js",
  "src/services/cancelled-purchase-transport.js",
  "src/features/inventory/customer-return-receiving.js",
  "src/services/warehouse-shipment.js",
  "src/services/custody-shipment.js",
  "src/services/custody-return.js",
  "src/services/warehouse-transfer.js",
  "src/services/main-transfer-request.js",
  "src/services/main-transfer-request-transport.js",
  "src/services/main-transfer-physical-transport.js",
  "src/services/order-transfer-transport.js",
  "src/services/main-transfer-allocation-transport.js",
  "src/features/orders/delivery-actions.js",
  "src/features/orders/order-creation.js",
  "src/features/equipment/equipment-workspace.js",
  "src/features/administration/brand-settings.js",
  "src/features/analytics/sales-reports.js",
  "src/features/administration/user-and-system-settings.js",
  "src/features/products/product-master-import.js"
];
const actual = parts.map(file => fs.readFileSync(path.join(root, file), 'utf8')).join('');
const output = path.join(root, 'app.js');
if (process.argv.includes('--check')) {
  const committed = fs.readFileSync(output, 'utf8');
  if (committed !== actual) {
    console.error('app.js 與 src 原始碼不一致，請執行 node tools/build-app.cjs 並提交 app.js。');
    process.exitCode = 1;
  } else console.log('app.js 與 src 原始碼完全一致。');
} else {
  fs.writeFileSync(output, actual, 'utf8');
  console.log('已由', parts.length, '個來源檔產生 app.js。');
}
