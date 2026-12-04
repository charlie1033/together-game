// 每晚流程：AI 寫出來的東西，一律由這支程式檢查、套用。AI 只產生資料（JSON），不寫程式。
//
//   node nightly/nightly.js check-review <工作資料夾>   檢查第一層（審核員）的輸出格式
//   node nightly/nightly.js build <工作資料夾>          套用第二層（工程師）的修改、逐一檢查，產生提案
//
// 工作資料夾裡要有：
//   ideas.json   從網站拿到的意見（rank、text、likes、nickname）
//   review.json  審核員的判斷
//   plan.json    工程師的修改（build 才需要）
// build 會寫出 proposal.json（要送回網站的提案）和 newtexts.json（新出現的文字，要再給審核員看一次）
'use strict';
const fs = require('fs');
const path = require('path');
const { validate, validateChangelog, validateWishlist, checkText, WISHLIST_MAX } = require('../tools/validate.js');

const ROOT = path.join(__dirname, '..');
const MAX_CHANGES = 3;              // 每晚最多 3 個改動
const MAX_WISHES = 3;               // 每晚最多加 3 則到許願池
const VERDICTS = ['ok', 'violation', 'engine', 'unclear'];
const CATEGORIES = ['新增怪物', '調整怪物', '新增道具', '調整道具', '新增機關', '調整機關', '調整主角', '調整魔王', '調整地圖', '改文字', '其他'];
const TARGET = /^(player|player\.levelUp|floors|boss|texts|(monsters|items|traps)\/[a-z][a-z0-9_]{1,19})$/;
const FIELD = /^[a-zA-Z]{1,20}$/;
const FORBIDDEN_FIELDS = ['__proto__', 'constructor', 'prototype', 'levelUp'];

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const clone = (o) => JSON.parse(JSON.stringify(o));
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nextDay = (d) => { const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + 1); return t.toISOString().slice(0, 10); };

function loadIdeas(dir) {
  const data = readJson(path.join(dir, 'ideas.json'));
  if (!isObj(data) || !/^\d{4}-\d{2}-\d{2}$/.test(data.day) || !Array.isArray(data.ideas)) throw new Error('ideas.json 格式不對');
  return data;
}

// ---------- 第一層：審核員的輸出 ----------
function checkReview(dir) {
  const { ideas } = loadIdeas(dir);
  const ranks = new Set(ideas.map(i => i.rank));
  const raw = readJson(path.join(dir, 'review.json'));
  const errors = [], ok = [];
  if (!isObj(raw) || !Array.isArray(raw.ideas)) return { errors: ['review.json 要是 { "ideas": [...] }'], ok };
  const seen = new Set();
  for (const r of raw.ideas) {
    const label = `第 ${isObj(r) ? r.rank : '?'} 則`;
    if (!isObj(r)) { errors.push('有一項不是物件'); continue; }
    const extra = Object.keys(r).filter(k => !['rank', 'verdict', 'category', 'summary', 'reason'].includes(k));
    if (extra.length) { errors.push(`${label} 有不允許的欄位：${extra.join('、')}`); continue; }
    if (!ranks.has(r.rank) || seen.has(r.rank)) { errors.push(`${label} rank 不存在或重複`); continue; }
    if (!VERDICTS.includes(r.verdict)) { errors.push(`${label} verdict 只能是 ${VERDICTS.join('/')}`); continue; }
    if (!CATEGORIES.includes(r.category)) { errors.push(`${label} category 只能從清單選`); continue; }
    const s = checkText(r.summary, 30); if (s) { errors.push(`${label} summary ${s}`); continue; }
    const t = checkText(r.reason, 60); if (t) { errors.push(`${label} reason ${t}`); continue; }
    seen.add(r.rank); ok.push(r);
  }
  return { errors, ok };
}

// ---------- 第二層：工程師的修改（只能是資料，不能是程式） ----------
function applyOps(cfg, ops) {
  if (!Array.isArray(ops) || !ops.length || ops.length > 6) throw new Error('ops 要有 1～6 個步驟');
  for (const op of ops) {
    if (!isObj(op)) throw new Error('步驟必須是物件');
    if (op.op === 'set') {
      if (!TARGET.test(op.target)) throw new Error(`不能改「${op.target}」`);
      if (!FIELD.test(op.field) || FORBIDDEN_FIELDS.includes(op.field)) throw new Error(`不能改欄位「${op.field}」`);
      let obj;
      if (op.target.includes('/')) {
        const [list, id] = op.target.split('/');
        obj = cfg[list].find(e => e.id === id);
        if (!obj) throw new Error(`找不到 ${op.target}`);
      } else obj = op.target === 'player.levelUp' ? cfg.player.levelUp : cfg[op.target];
      if (op.field === 'id') throw new Error('不能改 id');
      if (!Object.prototype.hasOwnProperty.call(obj, op.field)) throw new Error(`「${op.target}」沒有欄位「${op.field}」`);
      obj[op.field] = clone(op.value);
    } else if (op.op === 'add') {
      if (!['monsters', 'items', 'traps'].includes(op.list) || !isObj(op.value)) throw new Error('add 只能加到 monsters、items、traps');
      if (cfg[op.list].some(e => e.id === op.value.id)) throw new Error(`id「${op.value.id}」已經有了`);
      cfg[op.list].push(clone(op.value));
    } else if (op.op === 'remove') {
      if (!['monsters', 'items', 'traps'].includes(op.list)) throw new Error('remove 只能刪 monsters、items、traps');
      const before = cfg[op.list].length;
      cfg[op.list] = cfg[op.list].filter(e => e.id !== op.id);
      if (cfg[op.list].length === before) throw new Error(`找不到 ${op.list}/${op.id}`);
    } else throw new Error(`不認識的步驟「${op.op}」`);
  }
}

// 新出現、或被改掉的文字（名字、說明、台詞），要再給審核員看一次
function newTexts(oldCfg, newCfg) {
  const out = [];
  const walk = (a, b, where) => {
    if (typeof b === 'string') { if (a !== b && !/icon$|\.id$|behavior$|use$|effect$/.test(where)) out.push({ where, text: b }); return; }
    if (Array.isArray(b)) { for (const e of b) walk(Array.isArray(a) ? a.find(x => x && x.id === e.id) : undefined, e, `${where}/${e.id}`); return; }
    if (isObj(b)) for (const k of Object.keys(b)) walk(isObj(a) ? a[k] : undefined, b[k], `${where}.${k}`);
  };
  walk(oldCfg, newCfg, 'game');
  return out;
}

function build(dir) {
  const { day, ideas } = loadIdeas(dir);
  const byRank = new Map(ideas.map(i => [i.rank, i]));
  const { errors: reviewErrors, ok: reviews } = checkReview(dir);
  const review = new Map(reviews.map(r => [r.rank, r]));
  const plan = readJson(path.join(dir, 'plan.json'));
  if (!isObj(plan) || !Array.isArray(plan.changes)) throw new Error('plan.json 要是 { "changes": [...] }');

  const old = readJson(path.join(ROOT, 'game/config/game.json'));
  const changelog = readJson(path.join(ROOT, 'game/changelog.json'));
  const wishlist = readJson(path.join(ROOT, 'game/wishlist.json'));
  const result = new Map();   // rank → 結果說明

  // 讚數高的先試；只試審核員說 ok 的；同一則只試一次
  const tried = new Set();
  const candidates = plan.changes
    .filter(c => isObj(c) && review.get(c.rank) && review.get(c.rank).verdict === 'ok' && !c.drop && !tried.has(c.rank) && tried.add(c.rank))
    .sort((a, b) => byRank.get(b.rank).likes - byRank.get(a.rank).likes || a.rank - b.rank);

  let next = clone(old);
  const changes = [];
  let lastSim = null, lastWarnings = [];
  for (const c of candidates) {
    if (changes.length >= MAX_CHANGES) { result.set(c.rank, '今晚已經 3 個改動，排不上'); continue; }
    const idea = byRank.get(c.rank);
    const logErr = checkText(c.log, 60);
    if (logErr) { result.set(c.rank, `更新記錄的文字${logErr}`); continue; }
    const trial = clone(next);
    try { applyOps(trial, c.ops); } catch (e) { result.set(c.rank, `修改格式不對：${e.message}`); continue; }
    const v = validate(trial, old);
    if (!v.ok) { result.set(c.rank, '沒通過檢查：' + v.errors.slice(0, 3).join('；')); continue; }
    next = trial; lastSim = v.sim; lastWarnings = v.warnings;
    const by = checkText(idea.nickname, 12) ? '匿名玩家' : idea.nickname;
    changes.push({ text: c.log, by });
    result.set(c.rank, '✅ 採用');
  }

  // 許願池：審核員判斷「要改程式才做得到」、而且有人按讚的
  const wishes = reviews.filter(r => r.verdict === 'engine' && byRank.get(r.rank).likes > 0)
    .sort((a, b) => byRank.get(b.rank).likes - byRank.get(a.rank).likes).slice(0, MAX_WISHES)
    .filter(r => !wishlist.some(w => w.text === byRank.get(r.rank).text))
    .map(r => ({ date: day, text: byRank.get(r.rank).text, likes: byRank.get(r.rank).likes, reason: r.reason }));
  for (const w of wishes) result.set(ideas.find(i => i.text === w.text).rank, '🌠 放進許願池');

  // 整包再檢查一次，跟 GitHub 上的檢查一樣
  const lastDay = changelog.length ? changelog[changelog.length - 1].day : 1;
  const newLog = changes.length ? [...changelog, { day: lastDay + 1, date: nextDay(day), changes }] : changelog;
  const final = changes.length ? validate(next, old) : null;
  const lr = validateChangelog(newLog), wr = validateWishlist([...wishlist, ...wishes].slice(-WISHLIST_MAX));
  const problems = [...(final && !final.ok ? final.errors : []), ...lr.errors, ...wr.errors];

  const report = ideas.slice(0, 30).map(i => {
    const r = review.get(i.rank);
    return { rank: i.rank, text: i.text, likes: i.likes, nickname: i.nickname,
      verdict: r ? r.verdict : 'invalid', reason: r ? r.reason : '審核結果格式不對，略過',
      result: result.get(i.rank) || (r && r.verdict === 'ok' ? '工程師沒有提出修改' : '—') };
  });
  const proposal = { day, config: next, changes, wishlist: wishes, report,
    sim: final ? { winRate: final.sim.winRate, previousWinRate: final.sim.previousWinRate, baselineWinRate: final.sim.baselineWinRate, runs: final.sim.runs } : null,
    warnings: final ? final.warnings : [] };
  fs.writeFileSync(path.join(dir, 'proposal.json'), JSON.stringify(proposal, null, 2));
  fs.writeFileSync(path.join(dir, 'newtexts.json'), JSON.stringify(newTexts(old, next), null, 2));
  return { ok: problems.length === 0, problems, reviewErrors, changes, wishes, report, sim: proposal.sim, warnings: proposal.warnings };
}

module.exports = { checkReview, applyOps, build, newTexts, CATEGORIES, VERDICTS };

if (require.main === module) {
  const [cmd, dir] = process.argv.slice(2);
  if (!dir || !['check-review', 'build'].includes(cmd)) {
    console.error('用法：node nightly/nightly.js check-review|build <工作資料夾>');
    process.exit(2);
  }
  if (cmd === 'check-review') {
    const r = checkReview(dir);
    console.log(`格式正確 ${r.ok.length} 則` + (r.errors.length ? `，有問題 ${r.errors.length} 則（會被略過）：` : ''));
    for (const e of r.errors) console.log('  ✗ ' + e);
    process.exit(0);
  }
  const r = build(dir);
  for (const e of r.reviewErrors) console.log('  審核結果略過：' + e);
  for (const x of r.report.filter(x => x.result !== '—')) console.log(`  #${x.rank}「${x.text}」👍${x.likes} → ${x.result}`);
  if (r.sim) console.log(`  勝率 ${(r.sim.winRate * 100).toFixed(1)}%（昨天 ${(r.sim.previousWinRate * 100).toFixed(1)}%，第 1 天 ${(r.sim.baselineWinRate * 100).toFixed(1)}%）`);
  for (const w of r.warnings) console.log('  ⚠ ' + w);
  console.log(r.ok ? `✅ 提案寫好了：${r.changes.length} 個改動、${r.wishes.length} 則進許願池` : '❌ 整包檢查沒過：\n  ' + r.problems.join('\n  '));
  process.exit(r.ok ? 0 : 1);
}
