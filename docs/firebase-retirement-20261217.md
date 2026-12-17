# 舊供應商寄信端點退役

## 已完成的依賴核對

- 前端、Functions、測試及腳本沒有呼叫 `sendPurchaseOrderEmail`。
- 原匯出僅回覆「供應商 email 功能已取消」，不再寄信。
- Luke 於 2026-12-17 確認沒有外部程式、排程或其他網站呼叫，只使用又鑫系統網頁。
- 本次移除該匯出；正式 Firebase 的刪除需另取得 B 類核准，原先三支重新配貨 Functions 的核准不涵蓋此項。

## 完整 B 類差異

| 項目 | 內容 |
| --- | --- |
| 專案 | `yu-shing-company` |
| 唯一正式變更 | 刪除 `sendPurchaseOrderEmail`，地區 `asia-east1` |
| Functions 新增／更新 | 無 |
| Rules／Indexes／Secrets／功能旗標 | 無變更 |
| Firestore 資料 | 不刪除、不轉換 |
| Firebase Hosting | 禁止部署 |

收貨與一般調撥的前端清理只經 GitHub Pages 發布。`receiveV2Supply` 共用的 `functions/shared/receiving-runtime.js` 保持逐位元相同，SHA-256 為 `902bd09e9529dee7e86c665e91675f7b401e369032808f7fbce84cb80c1a933e`，不需要重部署。

## 核准後的執行順序

1. 確認 PR 必要 CI、合併與 Pages 發布完成。
2. 唯讀確認指定 Function 的專案、地區及狀態。
3. 只刪除該指定 Function。
4. 回讀確認該名稱不存在；保留重新配貨、收貨與調撥 Functions。

唯讀確認：

```bash
gcloud functions describe sendPurchaseOrderEmail \
  --gen2 --project=yu-shing-company --region=asia-east1 \
  --format='yaml(name,state,updateTime,buildConfig.runtime)'
```

以下命令必須取得本項 B 類核准後才執行：

```bash
npx --yes firebase-tools@15 functions:delete sendPurchaseOrderEmail \
  --region asia-east1 --project yu-shing-company
```

不使用整包 `firebase deploy --only functions`。若唯讀確認顯示不存在，直接記錄已退役，不重複執行刪除。

## 執行結果

2026-12-17，Luke 已獨立核准上述唯一 B 類差異。透過已登入的正式 Firebase 控制台確認專案與地區後刪除 `sendPurchaseOrderEmail`。刪除後每頁顯示 50 項，完整清單共 42 項，沒有該端點；重新載入後總數仍為 42（刪除前 43）。重新配貨、收貨、訂單調撥及主倉調撥函式仍在。沒有重部署其他 Functions，沒有修改 Rules、Indexes、Secrets、旗標或正式資料。

控制台：https://console.firebase.google.com/project/yu-shing-company/functions

## 尚未完成

- 正式庫存流程與庫存帳驗收。
- Luke 已確認需要檢驗合格後轉回可用庫存；待檢退貨後端處理尚待補齊。
