# 94AiUsageDashboard 專案指引

跨專案共用規範與技能登記以 `superafat/Darli-DevOS`（`AGENTS.md` 與 `packages/control/docs/policies/github-first-owner-handoff.md`）為準；日常開發使用 Codex、AGY、Claude Code，所有工作須完成適用驗證、核對本機與遠端狀態，並將結果／證據／未完事項與下一步交接至本倉 GitHub Issue／PR 且回讀確認才算完成。這裡只記錄本專案特有、無法從程式碼直接看出的限制。`tests/docs.test.mjs` 會檢查本檔必須含下列英文關鍵詞，改寫時保留：read-only、DevControl、allocation、reset credits、credentials、Keychain、invented balances、estimates、Reset Credit R2、explicit user confirmation、paired Mac、Journal、automatic reset ... forbidden、device-wide、兩個環境變數名與 `r3_authorization_required`。

## 產品定位

- 只讀遙測（read-only telemetry）：帳號範圍的額度、用量歷史與重置時間；唯一受限的寫入是下方的 Reset Credit R2。
- 不是控制器：不派工（work allocation 屬 `superafat/Darli-DevOS` 等 DevControl 控管中樞）、不啟動代理、不買額度或超額、不集中管理 provider credentials、不自動重置 reset credits、遙測不可用時不阻擋開發。
- 同步以帳號為範圍、裝置隔離；未知、過期或共用池的觀測不可變成 invented balances 或額外獨立額度。
- 版本狀態：`v0.1.4` 開發中，最新正式公開 release 仍是 `v0.1.3`（`tests/version-release.test.mjs` 會核對）。

## Reset Credit R2 契約

- R2 指令只能在 Web/PWA 取得 explicit user confirmation 後中繼，且只送到已配對、以固定公鑰驗證簽章 inventory 與回執的 paired Mac。
- 傳輸與真實消耗分開：Mac companion 需 `AI_USAGE_RESET_COMMANDS_ENABLED=1` 才開 R2 傳輸（預設關），真實 provider 消耗另需 `AI_USAGE_RESET_REAL_CONSUME_ENABLED=1`。缺任一旗標時新指令在任何執行回執、inventory 刪除或 provider 呼叫前即以 `code = 'r3_authorization_required'` 失敗；已記錄終局結果的重播不受影響。
- R3 在正式環境未授權、未啟用，真實消耗維持 0；任何 R3 真實 voucher 接受都需 Owner 逐筆核准。不要教一般使用者開 R3 旗標。
- 裝置級（device-wide）未決互鎖：發佈可操作 inventory 或啟動 provider 變更前，Mac 掃描同一 `backendId + userId + deviceId` 的所有帳號 Journal；任一 Journal 有未決工作（`executing`、`reconcileRequired=true`、`state=unknown`、`code=reconcile_required`）時，該裝置所有帳號的 provider 變更都阻擋，可操作 inventory 失效，指令回簽章的 `reconcile_required` 終局回執。
- 禁止：automatic reset 與 automatic retry are forbidden；靜默替換 voucher、瀏覽器端 provider credentials、未驗證的金鑰輪替也禁止。開發授權不取代上述逐筆確認。

## 隱私與憑證邊界

- Provider credentials（token、session cookie、API key）只留在使用者 Mac 的 macOS Keychain。
- Local Companion 只同步已授權、去敏的額度快照與每日 token／費用彙總到使用者自己的 Firebase；不得同步、記錄或上傳原始 prompt、模型回應、聊天紀錄、session 原文、原始碼或本機路徑。
- 顯示費用是本機計數與目錄費率的 API 等值 estimates，不是帳單。到達重置時間只代表等待重新取得，不代表已補回。
- Provider adapter 不得把 provider 私有格式漏進 React UI；缺資料顯示無資料或省略，不猜 `0` 或 `100`。

## 工具鏈與驗證

- Node 22（`>=22 <23`）、npm workspaces。Firebase Emulator 測試需 Java 21+；`test:rules`、`test:acceptance` 透過 emulator 跑 vitest，`test:e2e` 用 Playwright。
- 完整本機閘門：`npm run lint`、`npm run typecheck`、`npm test`、`npm run test:rules`、`npm run test:acceptance`、`npm run build`、`npm run test:e2e`、`npm run verify:public-release`。
- 對安全、授權、金流／資料完整性、簽章指令、額度變更或正式環境的改動，需非作者的獨立審查。
- 預設分支只經 PR 合併，不直接推、不 force push。

## 發佈與費用邊界

- 工程 repo 維持私有；公開發行只經去敏驗證匯出到 `superafat/94AiUsageDashboard-Public`。商店版（App Store／Google Play）尚未發佈，不是現有能力。
- GitHub 零費用預設：託管 CI 與可能計費的 GitHub 功能預設關閉，以本機 Mac 驗證為正常閘門。Workflow 不得由 push 或 pull request 觸發；僅保留 `workflow_dispatch` 的休眠手動流程，且需 Owner 針對該次用途明確核准才可執行。
