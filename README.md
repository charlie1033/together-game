# 一起做遊戲

玩家提意見 → 每晚 AI 整理 → 程式檢查 → 營運者核准 → 地下城改版。

## 資料夾

| 路徑 | 是什麼 | AI 能改嗎 |
|---|---|---|
| `game/index.html`、`game/app.js` | 網頁畫面 | 不能 |
| `game/ideas.js` | 提意見：Google 登入、送出、按讚 | 不能 |
| `game/privacy.html` | 隱私說明 | 不能 |
| `game/_headers` | 安全標頭（CSP 等） | 不能 |
| `game/engine.js` | 遊戲規則 | 不能 |
| `game/config/game.json` | 怪物、道具、陷阱、數值 | **只有這個能改** |
| `game/changelog.json` | 更新記錄 | 由流程寫入，要過檢查 |
| `game/wishlist.json` | 許願池：要改程式才做得到的意見 | 由流程寫入，要過檢查 |
| `tools/limits.json` | 硬限制、圖示白名單、禁用詞 | 不能 |
| `tools/textcheck.js` | 文字檢查（意見、暱稱、設定檔共用） | 不能 |
| `worker/index.js` | 伺服器：登入、意見、按讚 | 不能 |
| `worker/schema.sql` | 資料庫結構 | 不能 |
| `wrangler.jsonc` | Cloudflare 設定 | 不能 |
| `tools/validate.js` | 第三關：程式檢查 | 不能 |
| `tools/bot.js` | 自動玩家（模擬用） | 不能 |
| `tools/test-validate.js` | 設定檔攻擊測試 | 不能 |
| `tools/test-worker.mjs` | 伺服器攻擊測試 | 不能 |
| `tools/baseline.json` | 凍結的第 1 天設定檔（勝率基準） | 不能 |
| `tools/nightly-pr.js` | GitHub 機器人：把提案開成 PR | 不能 |
| `nightly/PROMPT.md` | 每晚排程任務照著做的說明 | 不能 |
| `nightly/nightly.js` | 檢查、套用 AI 的輸出 | 不能 |
| `nightly/test-nightly.js` | 每晚流程測試 | 不能 |
| `.github/workflows/` | 每晚開 PR、每個 PR 跑測試 | 不能 |
| `docs/` | 設計規格書 | 不能 |

## 常用指令

檢查今晚的新設定檔（要附昨天的版本）：

```bash
node tools/validate.js 新的game.json game/config/game.json --changelog game/changelog.json --wishlist game/wishlist.json
```

跑攻擊測試：

```bash
node tools/test-validate.js
```

```bash
node --no-warnings tools/test-worker.mjs
```

```bash
node nightly/test-nightly.js
```

本機開來玩（含伺服器，用本機的假資料庫）：

```bash
npx wrangler dev
```

第一次要先建本機資料庫：

```bash
npx wrangler d1 execute together-game --local --file worker/schema.sql
```

## 還沒做

- 停權的管理介面
- 流量限制（上線後看量再開）

## 模擬

假裝 3 個玩家連續 7 個晚上提意見，用真的檢查程式跑一遍：

```bash
node sim/run.js && node sim/build.js
```

結果在 `sim/site/`（`index.html` 是每天的變化，`play/` 可以玩每一天的版本）。
