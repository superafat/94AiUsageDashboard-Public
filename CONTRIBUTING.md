# Contributing

感謝協助改善 94AiUsageDashboard。

## 開發環境

- Node.js 22 LTS
- npm
- Java 21+
- Firebase CLI
- Chromium（Playwright 會管理測試版本）

以下是可用的本機指令，依修改選擇；發佈候選需依既有發佈契約完整驗證，不要求每次文件或小範圍修改全部重跑。

```bash
npm ci
npm run lint
npm run typecheck
npm test
npm run test:rules
npm run build
npm run test:e2e
npm run verify:public-ready
```

## 開發原則

1. 新功能與修正驗證受影響行為；重現問題時可先寫回歸測試，不固定 TDD 順序或 commit 數。依依賴與風險選擇平行工作、工具與審查，保護 WIP 並協調共用檔案／Git 狀態。
2. Provider adapter 不得把 provider 私有格式滲漏到 React UI。
3. 不得用 mock 冒充 Firestore Rules / Browser 真實流程。
4. 缺資料要顯示無資料或省略，不得猜 0 / 100。
5. 產品以 read-only 為主；Reset Credit 僅依 AGENTS.md 的 R2／R3 契約處理，每筆真實消耗都需明確確認，開發授權不代表可消耗額度。
6. 不得提交秘密、正式客戶資料、prompt、response 或本機 session log。

## Pull Request

PR 請包含：目的、修改範圍、測試證據、是否涉及 auth / Firestore Rules / privacy boundary，以及未完成事項。

修改 Provider 支援時，涵蓋受影響的正常、缺欄位、stale 與錯誤情境。

## 公開準備規則

- UI／視覺修改必須附實際 browser screenshot evidence，不接受概念圖冒充成品。
- Issue／PR 不得附 `.env.local`、Keychain 值、Provider auth/login 檔、Cookie、token 或私人完整 log。
- 影響 Provider、history、device health、Firebase Rules 或 BackendProfile 時，PR 必須說明 privacy/security impact。
- 不直接 push 生產環境；release candidate 必須通過 `npm run verify:public-ready` 及適用的公開發佈驗證，結果綁定實際候選。依零費用規則使用本機驗證，不為取得 hosted CI 綠燈啟用付費工作。
