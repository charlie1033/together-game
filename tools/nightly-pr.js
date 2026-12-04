// GitHub 機器人：把網站上的提案開成 PR。在 GitHub Actions 上、用 main 的程式跑。
// 提案只當資料讀，不會執行裡面的任何東西。
//
// 需要的環境變數：
//   SITE            網站網址
//   PROPOSAL_TOKEN  機器人的密鑰（只能讀提案）
//   GH_TOKEN        GitHub 給的權杖（開 PR 用）
//   DAY             （選填）指定哪一天的意見，預設是台灣時間的昨天
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { validate, validateChangelog, validateWishlist, checkText, WISHLIST_MAX } = require('./validate.js');

const ROOT = path.join(__dirname, '..');
const FILES = { config: 'game/config/game.json', changelog: 'game/changelog.json', wishlist: 'game/wishlist.json' };
const read = (f) => JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8'));
const write = (f, v) => fs.writeFileSync(path.join(ROOT, f), JSON.stringify(v, null, 2) + '\n');
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const taipeiDay = (t) => new Date(t + 8 * 3600000).toISOString().slice(0, 10);
const nextDay = (d) => { const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + 1); return t.toISOString().slice(0, 10); };
const sh = (cmd, args, opts) => execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...opts }).trim();
const gh = (...args) => sh('gh', args);
const pct = (x) => x == null ? '—' : (x * 100).toFixed(1) + '%';
// 放進 PR 說明的文字：玩家原文已經過白名單（沒有 < > @ 網址），這裡再保險一次
const safe = (s, max) => (typeof s === 'string' && !checkText(s, max)) ? s : '（略）';

// 檢查提案；回傳要寫進檔案的內容，或錯誤清單
function checkProposal(p) {
  const errors = [];
  if (!isObj(p) || !isObj(p.config) || !Array.isArray(p.changes) || !Array.isArray(p.wishlist)) return { errors: ['提案格式不對'] };
  const old = read(FILES.config), changelog = read(FILES.changelog), wishlist = read(FILES.wishlist);
  const changed = JSON.stringify(old) !== JSON.stringify(p.config);
  if (changed && !p.changes.length) errors.push('設定檔有改，但沒有更新記錄');
  if (!changed && p.changes.length) errors.push('有更新記錄，但設定檔沒改');
  if (p.changes.length > 3) errors.push('一晚最多 3 個改動');
  let v = null;
  if (changed) { v = validate(p.config, old); errors.push(...v.errors); }
  const lastDay = changelog.length ? changelog[changelog.length - 1].day : 1;
  const newLog = p.changes.length ? [...changelog, { day: lastDay + 1, date: nextDay(p.day), changes: p.changes }] : changelog;
  errors.push(...validateChangelog(newLog).errors);
  const newWish = [...wishlist, ...p.wishlist].slice(-WISHLIST_MAX);
  errors.push(...validateWishlist(newWish).errors);
  return { errors, v, changed, newLog, newWish, dayNo: lastDay + 1 };
}

function prBody(p, c) {
  const L = [];
  L.push(`每晚 AI 整理 ${p.day} 的意見，產生的提案。**你按 merge 才會上線**；24 小時內沒 merge，明晚會自動關掉。`, '');
  if (p.changes.length) {
    L.push('## 改了什麼', '');
    for (const x of p.changes) L.push(`- ${safe(x.text, 60)}（提議：${safe(x.by, 12)}）`);
    L.push('');
  }
  if (p.wishlist.length) {
    L.push('## 放進許願池（要改程式才做得到）', '');
    for (const x of p.wishlist) L.push(`- 「${safe(x.text, 30)}」👍 ${Number(x.likes) || 0}：${safe(x.reason, 60)}`);
    L.push('');
  }
  if (c.v) {
    const s = c.v.sim;
    L.push('## 檢查（用 main 上的程式重跑）', '',
      `- 電腦玩家勝率：**${pct(s.winRate)}**（${s.runs} 局；昨天 ${pct(s.previousWinRate)}、第 1 天 ${pct(s.baselineWinRate)}）`,
      `- 動到：${c.v.diff.touched.join('、') || '無'}`);
    for (const w of c.v.warnings) L.push(`- ⚠️ ${w}`);
    L.push('');
  }
  if (Array.isArray(p.report) && p.report.length) {
    L.push('## 讚數前幾名的意見怎麼處理', '', '| # | 意見 | 👍 | 審核 | 結果 |', '|---|---|---|---|---|');
    const V = { ok: '可做', violation: '違規', engine: '要改程式', unclear: '看不懂', invalid: '格式錯' };
    for (const x of p.report.slice(0, 30)) {
      if (!isObj(x)) continue;
      L.push(`| ${Number(x.rank) || ''} | ${safe(x.text, 30)} | ${Number(x.likes) || 0} | ${V[x.verdict] || '—'}：${safe(x.reason, 60)} | ${safe(String(x.result || '').replace(/[✅🌠]/gu, '').trim(), 60)} |`);
    }
    L.push('');
  }
  L.push('---', '這個 PR 由 GitHub Actions 機器人開，AI 沒有 GitHub 權限。看到奇怪的東西就直接關掉，遊戲會維持原狀。');
  return L.join('\n');
}

async function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  const day = process.env.DAY || taipeiDay(Date.now() - 86400000);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('DAY 格式不對');
  const branch = `nightly/${day}`;

  // 這天已經開過 PR 就不再開
  const existing = JSON.parse(gh('pr', 'list', '--repo', repo, '--state', 'all', '--head', branch, '--json', 'number'));
  if (existing.length) { console.log(`${day} 已經開過 PR #${existing[0].number}`); return; }

  const res = await fetch(`${process.env.SITE}/api/admin/proposal?day=${day}`, { headers: { authorization: `Bearer ${process.env.PROPOSAL_TOKEN}` } });
  if (res.status === 404) { console.log(`${day} 還沒有提案`); return; }
  if (!res.ok) throw new Error(`讀提案失敗：HTTP ${res.status}`);
  const p = await res.json();
  if (!isObj(p) || p.day !== day) throw new Error('提案的日期不對');

  // 超過 24 小時沒 merge 的舊提案，自動關掉
  for (const pr of JSON.parse(gh('pr', 'list', '--repo', repo, '--state', 'open', '--json', 'number,headRefName'))) {
    if (pr.headRefName.startsWith('nightly/') && pr.headRefName !== branch) {
      gh('pr', 'close', String(pr.number), '--repo', repo, '--delete-branch', '--comment', '超過 24 小時沒有 merge，自動作廢。遊戲維持原狀。');
      console.log(`關掉舊的 PR #${pr.number}`);
    }
  }

  const c = checkProposal(p);
  if (c.errors.length) {
    const body = [`${day} 的提案沒通過 main 上的檢查，所以沒有開 PR，遊戲維持原狀。`, '', ...c.errors.slice(0, 20).map(e => `- ${String(e).replace(/[<>@`\[\]]/g, '')}`)].join('\n');
    gh('issue', 'create', '--repo', repo, '--title', `每晚提案沒過檢查：${day}`, '--body', body);
    console.log('檢查沒過，開了 issue');
    process.exitCode = 1;
    return;
  }
  if (!c.changed && !p.wishlist.length) { console.log('今晚沒有改動，也沒有新的許願'); return; }

  if (c.changed) write(FILES.config, p.config);
  if (p.changes.length) write(FILES.changelog, c.newLog);
  if (p.wishlist.length) write(FILES.wishlist, c.newWish);

  sh('git', ['config', 'user.name', 'github-actions[bot]']);
  sh('git', ['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com']);
  sh('git', ['checkout', '-b', branch]);
  sh('git', ['add', FILES.config, FILES.changelog, FILES.wishlist]);
  sh('git', ['commit', '-m', `第 ${c.dayNo} 天：每晚提案（${day} 的意見）`]);
  sh('git', ['push', 'origin', branch]);
  const title = `${c.v && c.v.warnings.some(w => w.includes('第 1 天')) ? '⚠️ ' : ''}第 ${c.dayNo} 天：${p.changes.length} 個改動` + (p.wishlist.length ? `、${p.wishlist.length} 則許願` : '');
  const bodyFile = path.join(require('os').tmpdir(), 'pr-body.md');
  fs.writeFileSync(bodyFile, prBody(p, c));
  console.log(gh('pr', 'create', '--repo', repo, '--base', 'main', '--head', branch, '--title', title, '--body-file', bodyFile));
}

module.exports = { checkProposal, prBody };
if (require.main === module) main().catch(e => { console.error(e.message); process.exit(1); });
