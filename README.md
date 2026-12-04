# 一起做遊戲

玩家提意見 → 每晚 AI 整理 → 程式檢查 → 營運者核准 → 地下城改版。

## 資料夾

| 路徑 | 是什麼 | AI 能改嗎 |
|---|---|---|
| `game/index.html`、`game/app.js` | 網頁畫面 | 不能 |
| `game/engine.js` | 遊戲規則 | 不能 |
| `game/config/game.json` | 怪物、道具、陷阱、數值 | **只有這個能改** |
| `game/changelog.json` | 更新記錄 | 由流程寫入，要過檢查 |
| `tools/limits.json` | 硬限制、圖示白名單、禁用詞 | 不能 |
| `tools/validate.js` | 第三關：程式檢查 | 不能 |
| `tools/bot.js` | 自動玩家（模擬用） | 不能 |
| `tools/test-validate.js` | 攻擊測試 | 不能 |
| `docs/` | 設計規格書 | 不能 |

## 常用指令

檢查今晚的新設定檔（要附昨天的版本）：

```bash
node tools/validate.js 新的game.json game/config/game.json --changelog game/changelog.json
```

跑攻擊測試：

```bash
node tools/test-validate.js
```

本機開來玩（要用網頁伺服器，直接雙擊 index.html 讀不到設定檔）：

```bash
cd game && python3 -m http.server 8000
```

## 上線前還要做

- 主機上加安全標頭：`Content-Security-Policy: frame-ancestors 'none'`
- Google 登入、意見、按讚的伺服器
- 晚上 12 點的自動流程
- 隱私權政策
