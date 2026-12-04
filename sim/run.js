// 跑 7 個晚上的模擬：真的文字檢查 + 真的 validate.js（含 200 局自動玩家）
const fs = require('fs'), path = require('path');
const { validate, validateChangelog, checkText } = require('../tools/validate.js');
const { P, days } = require('./days.js');
const ROOT = path.join(__dirname, '..');
const OUT = path.join(__dirname, 'out');
fs.mkdirSync(path.join(OUT, 'config'), { recursive: true });
const clone = (o) => JSON.parse(JSON.stringify(o));
let cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'game/config/game.json'), 'utf8'));
let log = JSON.parse(fs.readFileSync(path.join(ROOT, 'game/changelog.json'), 'utf8'));
const first = validate(cfg, null, { firstDay: true });
fs.writeFileSync(path.join(OUT, 'config/day1.json'), JSON.stringify(cfg, null, 2));
const report = { players: P, days: [{ day: 1, date: '2026-12-04', winRate: first.sim.winRate, avgFloor: first.sim.avgFloor, ideas: [], applied: [], changelog: log[0].changes }] };

// 逐欄位比較，給人看的差異
function diff(a, b, pre = '') {
  const out = [];
  if (Array.isArray(a) && Array.isArray(b) && a.every(x => x && x.id) && b.every(x => x && x.id)) {
    const A = new Map(a.map(x => [x.id, x])), B = new Map(b.map(x => [x.id, x]));
    for (const [id, x] of B) if (!A.has(id)) out.push({ path: `${pre}${x.name}`, kind: 'add', after: x });
    for (const [id, x] of A) if (!B.has(id)) out.push({ path: `${pre}${x.name}`, kind: 'remove', before: x });
    for (const [id, x] of B) if (A.has(id)) out.push(...diff(A.get(id), x, `${pre}${x.name}.`));
    return out;
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) out.push(...diff(a[k], b[k], `${pre}${k}` + (typeof (b[k] ?? a[k]) === 'object' && !Array.isArray(b[k] ?? a[k]) ? '.' : '')));
    return out;
  }
  if (JSON.stringify(a) !== JSON.stringify(b)) out.push({ path: pre.replace(/\.$/, ''), kind: 'change', before: a, after: b });
  return out;
}

days.forEach((d, i) => {
  const dayNo = i + 2;
  const old = clone(cfg);
  const ideas = d.ideas.map(it => ({ ...it, by: P[it.who], filter: checkText(it.text, 30), likeCount: it.likes.length }));
  // 送出時就被擋的不會進到 AI；剩下的依讚數排序，取前 3
  const candidates = ideas.filter(it => !it.filter && it.review && it.review.ok).sort((a, b) => b.likeCount - a.likeCount).slice(0, 3);
  let next = clone(old);
  const applied = [], logEntries = [];
  for (const it of candidates) {
    const trial = clone(next);
    it.change.apply(trial);
    const r = validate(trial, old);
    if (r.ok) { next = trial; it.result = { ok: true }; applied.push(it.text); logEntries.push({ text: it.change.log, by: it.by }); }
    else it.result = { ok: false, errors: r.errors.slice(0, 4) };
  }
  const final = validate(next, old);
  if (logEntries.length) log.push({ day: dayNo, date: addDay(d.date), changes: logEntries });
  const lr = validateChangelog(log);
  if (!final.ok || !lr.ok) throw new Error(`第 ${dayNo} 天最終檢查沒過：${[...final.errors, ...lr.errors].join('；')}`);
  cfg = next;
  fs.writeFileSync(path.join(OUT, `config/day${dayNo}.json`), JSON.stringify(cfg, null, 2));
  report.days.push({ day: dayNo, date: addDay(d.date), ideasDate: d.date,
    ideas: ideas.map(({ who, by, text, filter, likes, likeCount, review, change, result }) =>
      ({ who, by, text, filter, likedBy: likes.map(w => P[w]), likeCount, review, plan: change ? change.log : null, result })),
    applied, changelog: logEntries, diff: diff(old, cfg),
    winRate: final.sim.winRate, prevWinRate: final.sim.previousWinRate, avgFloor: final.sim.avgFloor, warnings: final.warnings });
  console.log(`第 ${dayNo} 天：採用 ${applied.length} 則，勝率 ${(final.sim.winRate * 100).toFixed(1)}%` + (final.warnings.length ? `  ⚠ ${final.warnings.join('；')}` : ''));
  for (const it of ideas) console.log(`   ${it.by}「${it.text}」→ ${it.filter ? '送出時擋下：' + it.filter : !it.review || !it.review.ok ? '審核退回：' + (it.review ? it.review.note : '') : it.result && it.result.ok ? '✅ 上線' : '❌ 檢查沒過：' + (it.result ? it.result.errors.join('；') : '')}`);
});
fs.writeFileSync(path.join(OUT, 'changelog.json'), JSON.stringify(log, null, 2));
fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
function addDay(s) { const t = new Date(s + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + 1); return t.toISOString().slice(0, 10); }
