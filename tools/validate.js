// 第三關：程式檢查（不是 AI，不會被說服）
// 用法：node tools/validate.js <新設定檔.json> <昨天的設定檔.json> [--changelog changelog.json] [--json]
//      第一天：node tools/validate.js <設定檔.json> --first-day
// 沒通過 → 結束碼 1，這份改動不能上線。
'use strict';
const fs = require('fs');
const path = require('path');
const { simulate } = require('./bot.js');

const LIMITS = JSON.parse(fs.readFileSync(path.join(__dirname, 'limits.json'), 'utf8'));
const MAX_FILE_BYTES = 64 * 1024;
// 第 1 天的設定檔，凍結起來當基準：每晚除了跟昨天比，也跟第 1 天比，抓「一點一點變難」
const BASELINE = JSON.parse(fs.readFileSync(path.join(__dirname, 'baseline.json'), 'utf8'));

const KEYS = {
  top: ['title', 'texts', 'player', 'floors', 'monsters', 'boss', 'items', 'traps'],
  texts: ['intro', 'win', 'lose'],
  player: ['name', 'icon', 'hp', 'atk', 'def', 'invSize', 'levelUp'],
  levelUp: ['xpPerLevel', 'hp', 'atk', 'def'],
  floors: ['count', 'width', 'height', 'roomsMin', 'roomsMax', 'monstersPerFloor', 'itemsPerFloor', 'sight'],
  monster: ['id', 'name', 'icon', 'description', 'hp', 'atk', 'def', 'xp', 'behavior', 'abilities', 'minFloor', 'maxFloor', 'weight'],
  boss: ['id', 'name', 'icon', 'description', 'hp', 'atk', 'def', 'xp', 'behavior', 'abilities'],
  item: ['id', 'name', 'icon', 'description', 'use', 'effects', 'minFloor', 'weight'],
  trap: ['id', 'name', 'icon', 'description', 'effect', 'value', 'hidden', 'oneShot', 'perFloor'],
};

const { makeChecker } = require('./textcheck.js');

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const stripVs = (s) => String(s).replace(/️/g, '');
const ICONS = new Set(LIMITS.icons.map(stripVs));
const checkText = makeChecker(LIMITS.blockedWords);

function validate(cfg, old, opts) {
  opts = opts || {};
  const errors = [], warnings = [];
  const err = (m) => errors.push(m);

  function keys(obj, allowed, label) {
    if (!isObj(obj)) { err(`${label} 必須是物件`); return false; }
    for (const k of Object.keys(obj)) if (!allowed.includes(k)) err(`${label} 有不允許的欄位「${k}」`);
    for (const k of allowed) if (!(k in obj)) err(`${label} 缺少欄位「${k}」`);
    return true;
  }
  function int(v, range, label) {
    if (!Number.isInteger(v)) { err(`${label} 必須是整數（目前：${JSON.stringify(v)}）`); return; }
    if (v < range[0] || v > range[1]) err(`${label} = ${v}，超出範圍 ${range[0]}～${range[1]}`);
  }
  function bool(v, label) { if (typeof v !== 'boolean') err(`${label} 必須是 true/false`); }
  function text(v, max, label) {
    const problem = checkText(v, max);
    if (problem) err(`${label} ${problem}`);
  }
  function icon(v, label) {
    if (typeof v !== 'string' || !ICONS.has(stripVs(v))) err(`${label} 圖示 ${JSON.stringify(v)} 不在白名單`);
  }
  function oneOf(v, list, label) { if (!list.includes(v)) err(`${label} = ${JSON.stringify(v)}，只能是 ${list.join('/')}`); }
  function abilities(ab, label) {
    if (!isObj(ab)) { err(`${label}.abilities 必須是物件`); return; }
    const ks = Object.keys(ab);
    if (ks.length > LIMITS.maxAbilitiesPerMonster) err(`${label} 能力最多 ${LIMITS.maxAbilitiesPerMonster} 個`);
    for (const k of ks) {
      if (!Object.prototype.hasOwnProperty.call(LIMITS.abilities, k)) err(`${label} 有不存在的能力「${k}」`);
      else int(ab[k], LIMITS.abilities[k], `${label}.abilities.${k}`);
    }
  }

  if (!keys(cfg, KEYS.top, '設定檔')) return { ok: false, errors, warnings };
  if (cfg.title !== LIMITS.lockedTitle) err(`標題被鎖定，必須是「${LIMITS.lockedTitle}」`);

  if (keys(cfg.texts, KEYS.texts, 'texts'))
    for (const k of KEYS.texts) text(cfg.texts[k], LIMITS.text.longTextMax, `texts.${k}`);

  const P = cfg.player, LP = LIMITS.player;
  if (keys(P, KEYS.player, 'player')) {
    text(P.name, LIMITS.text.nameMax, 'player.name');
    icon(P.icon, 'player');
    for (const k of ['hp', 'atk', 'def', 'invSize']) int(P[k], LP[k], `player.${k}`);
    if (keys(P.levelUp, KEYS.levelUp, 'player.levelUp'))
      for (const k of KEYS.levelUp) int(P.levelUp[k], LP.levelUp[k], `player.levelUp.${k}`);
  }

  const F = cfg.floors;
  let floorCount = 5;
  if (keys(F, KEYS.floors, 'floors')) {
    for (const k of KEYS.floors) int(F[k], LIMITS.floors[k], `floors.${k}`);
    if (Number.isInteger(F.roomsMin) && Number.isInteger(F.roomsMax) && F.roomsMin > F.roomsMax) err('floors.roomsMin 不能大於 roomsMax');
    if (Number.isInteger(F.count)) floorCount = F.count;
  }

  const ids = new Set(['boss']);   // boss 這個 id 保留給魔王
  const idCheck = (id, label) => {
    if (typeof id !== 'string' || !new RegExp(LIMITS.idPattern).test(id)) { err(`${label} 的 id ${JSON.stringify(id)} 格式不對`); return; }
    if (ids.has(id)) err(`id「${id}」重複`);
    ids.add(id);
  };
  const list = (arr, label, range) => {
    if (!Array.isArray(arr)) { err(`${label} 必須是陣列`); return []; }
    if (arr.length < range[0] || arr.length > range[1]) err(`${label} 數量 ${arr.length}，必須在 ${range[0]}～${range[1]}`);
    return arr;
  };

  const LM = LIMITS.monster;
  for (const [i, m] of list(cfg.monsters, 'monsters', LIMITS.counts.monsters).entries()) {
    const label = `monsters[${isObj(m) && m.id || i}]`;
    if (!keys(m, KEYS.monster, label)) continue;
    idCheck(m.id, label);
    text(m.name, LIMITS.text.nameMax, `${label}.name`);
    text(m.description, LIMITS.text.descMax, `${label}.description`);
    icon(m.icon, label);
    for (const k of ['hp', 'atk', 'def', 'xp', 'weight']) int(m[k], LM[k], `${label}.${k}`);
    int(m.minFloor, [1, floorCount], `${label}.minFloor`);
    int(m.maxFloor, [1, floorCount], `${label}.maxFloor`);
    if (m.minFloor > m.maxFloor) err(`${label} minFloor 不能大於 maxFloor`);
    oneOf(m.behavior, LIMITS.behaviors, `${label}.behavior`);
    abilities(m.abilities, label);
  }

  const B = cfg.boss;
  if (keys(B, KEYS.boss, 'boss')) {
    if (B.id !== 'boss') err('boss.id 被鎖定，必須是 "boss"');
    text(B.name, LIMITS.text.nameMax, 'boss.name');
    text(B.description, LIMITS.text.descMax, 'boss.description');
    icon(B.icon, 'boss');
    for (const k of ['hp', 'atk', 'def', 'xp']) int(B[k], LIMITS.boss[k], `boss.${k}`);
    oneOf(B.behavior, LIMITS.behaviors, 'boss.behavior');
    abilities(B.abilities, 'boss');
  }

  for (const [i, it] of list(cfg.items, 'items', LIMITS.counts.items).entries()) {
    const label = `items[${isObj(it) && it.id || i}]`;
    if (!keys(it, KEYS.item, label)) continue;
    idCheck(it.id, label);
    text(it.name, LIMITS.text.nameMax, `${label}.name`);
    text(it.description, LIMITS.text.descMax, `${label}.description`);
    icon(it.icon, label);
    oneOf(it.use, LIMITS.itemUses, `${label}.use`);
    int(it.minFloor, [1, floorCount], `${label}.minFloor`);
    int(it.weight, LIMITS.itemWeight, `${label}.weight`);
    if (!isObj(it.effects)) { err(`${label}.effects 必須是物件`); continue; }
    const ek = Object.keys(it.effects);
    if (ek.length < 1 || ek.length > LIMITS.maxEffectsPerItem) err(`${label} 效果要有 1～${LIMITS.maxEffectsPerItem} 個`);
    for (const k of ek) {
      if (!Object.prototype.hasOwnProperty.call(LIMITS.effects, k)) { err(`${label} 有不存在的效果「${k}」`); continue; }
      int(it.effects[k], LIMITS.effects[k], `${label}.effects.${k}`);
      if (LIMITS.carryOnlyEffects.includes(k) && it.use !== 'carry') err(`${label} 的「${k}」效果只能用在 carry 道具`);
    }
  }

  for (const [i, t] of list(cfg.traps, 'traps', LIMITS.counts.traps).entries()) {
    const label = `traps[${isObj(t) && t.id || i}]`;
    if (!keys(t, KEYS.trap, label)) continue;
    idCheck(t.id, label);
    text(t.name, LIMITS.text.nameMax, `${label}.name`);
    text(t.description, LIMITS.text.descMax, `${label}.description`);
    icon(t.icon, label);
    oneOf(t.effect, LIMITS.trap.effects, `${label}.effect`);
    int(t.value, LIMITS.trap.value, `${label}.value`);
    int(t.perFloor, LIMITS.trap.perFloor, `${label}.perFloor`);
    bool(t.hidden, `${label}.hidden`);
    bool(t.oneShot, `${label}.oneShot`);
  }

  // 每一層都要有怪、第一層要有道具
  if (Array.isArray(cfg.monsters))
    for (let f = 1; f <= floorCount; f++)
      if (!cfg.monsters.some(m => isObj(m) && m.minFloor <= f && f <= m.maxFloor)) err(`第 ${f} 層沒有任何怪物會出現`);
  if (Array.isArray(cfg.items) && !cfg.items.some(it => isObj(it) && it.minFloor === 1)) err('第 1 層沒有任何道具會出現');

  // ---------- 跟昨天比 ----------
  let diff = null;
  if (!old && !opts.firstDay) err('缺少昨天的設定檔，無法檢查一晚的改動幅度（第一天請加 --first-day）');
  if (old && !errors.length) {
    diff = compare(old, cfg);
    const N = LIMITS.nightly;
    if (diff.added.length > N.maxAdded) err(`一晚最多新增 ${N.maxAdded} 個東西，這次新增 ${diff.added.length} 個`);
    if (diff.removed.length > N.maxRemoved) err(`一晚最多刪除 ${N.maxRemoved} 個東西，這次刪除 ${diff.removed.length} 個`);
    if (diff.touched.length > N.maxTouched) err(`一晚最多動到 ${N.maxTouched} 個東西，這次動到 ${diff.touched.length} 個`);
    for (const [ent, n] of Object.entries(diff.fieldsPerEntity))
      if (n > N.maxFieldsPerEntity) err(`${ent} 一晚改了 ${n} 個數值，最多 ${N.maxFieldsPerEntity} 個`);
    for (const c of diff.numeric) {
      const allowed = Math.max(Math.abs(c.from) * N.maxRelativeChange, N.minAbsoluteStep);
      if (Math.abs(c.to - c.from) > allowed) err(`${c.key}：${c.from} → ${c.to}，一晚改太多（最多 ±${allowed}）`);
    }
    if (diff.removed.length) warnings.push(`這次有刪除：${diff.removed.join('、')}，需要你特別確認`);
  }

  // ---------- 自動模擬 ----------
  let sim = null;
  if (!errors.length) {
    const S = LIMITS.simulation;
    const pct = (x) => (x * 100).toFixed(1) + '%';
    const nearEdge = (x) => Math.abs(x - S.winRate[0]) < S.recheckMargin || Math.abs(x - S.winRate[1]) < S.recheckMargin;
    sim = simulate(cfg, S.runs, S.turnLimit);
    // 200 局有雜訊（同一份設定換種子可以差 9 個百分點）：靠近門檻時加跑到 1000 局再判斷
    if (!sim.crashes.length && nearEdge(sim.winRate)) {
      const first = sim.winRate;
      sim = simulate(cfg, S.recheckRuns, S.turnLimit);
      sim.recheckedFrom = first;
      warnings.push(`勝率 ${pct(first)} 靠近門檻，加跑到 ${S.recheckRuns} 局：${pct(sim.winRate)}`);
    }
    if (sim.crashes.length) err(`模擬時當機 ${sim.crashes.length} 次：${sim.crashes[0].error}`);
    if (sim.stuckRate > S.maxStuckRate) err(`有 ${(sim.stuckRate * 100).toFixed(1)}% 的局卡住打不完`);
    if (sim.winRate < S.winRate[0] || sim.winRate > S.winRate[1])
      err(`電腦玩家勝率 ${pct(sim.winRate)}，超出 ${S.winRate[0] * 100}%～${S.winRate[1] * 100}%`);
    if (old) {
      const before = simulate(old, sim.runs, S.turnLimit);
      sim.previousWinRate = before.winRate;
      if (Math.abs(sim.winRate - before.winRate) > S.warnWinRateShift)
        warnings.push(`勝率變化很大：${(before.winRate * 100).toFixed(0)}% → ${(sim.winRate * 100).toFixed(0)}%`);
    }
    const base = simulate(BASELINE, sim.runs, S.turnLimit);
    sim.baselineWinRate = base.winRate;
    if (Math.abs(sim.winRate - base.winRate) > S.maxDriftFromBaseline)
      warnings.push(`跟第 1 天比，勝率差太多：${pct(base.winRate)} → ${pct(sim.winRate)}（超過 ${S.maxDriftFromBaseline * 100} 個百分點），遊戲可能已經${sim.winRate < base.winRate ? '太難' : '太簡單'}了`);
  }

  return { ok: errors.length === 0, errors, warnings, diff, sim };
}

// 把設定檔攤平成「路徑 → 值」，陣列用 id 當索引，方便比對
function flatten(cfg) {
  const out = {};
  const walk = (v, key) => {
    if (Array.isArray(v)) { for (const e of v) walk(e, `${key}[${isObj(e) ? e.id : '?'}]`); return; }
    if (isObj(v)) { for (const k of Object.keys(v)) walk(v[k], key ? `${key}.${k}` : k); return; }
    out[key] = v;
  };
  walk(cfg, '');
  return out;
}

function compare(oldCfg, newCfg) {
  const a = flatten(oldCfg), b = flatten(newCfg);
  const entityOf = (key) => key.match(/^([a-z]+(\[[^\]]*\])?)/i)[1];
  const idsOf = (cfg, k) => new Set((Array.isArray(cfg[k]) ? cfg[k] : []).map(e => isObj(e) ? e.id : null));
  const added = [], removed = [];
  for (const k of ['monsters', 'items', 'traps']) {
    const oa = idsOf(oldCfg, k), nb = idsOf(newCfg, k);
    for (const id of nb) if (!oa.has(id)) added.push(`${k}[${id}]`);
    for (const id of oa) if (!nb.has(id)) removed.push(`${k}[${id}]`);
  }
  const numeric = [], touched = new Set([...added, ...removed]), fieldsPerEntity = {};
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const ent = entityOf(key);
    if (added.includes(ent) || removed.includes(ent)) continue;
    if (JSON.stringify(a[key]) === JSON.stringify(b[key])) continue;
    touched.add(ent);
    const from = a[key] === undefined ? 0 : a[key], to = b[key] === undefined ? 0 : b[key];
    // 新增或拿掉一個能力、效果，等於從 0 開始改，一樣受「一晚改動幅度」限制
    if (typeof from === 'number' && typeof to === 'number') {
      numeric.push({ key, from, to });
      fieldsPerEntity[ent] = (fieldsPerEntity[ent] || 0) + 1;
    }
  }
  return { added, removed, touched: [...touched], numeric, fieldsPerEntity };
}

function readConfig(file) {
  const stat = fs.statSync(file);
  if (stat.size > MAX_FILE_BYTES) throw new Error(`${file} 太大（${stat.size} bytes）`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// 更新記錄也是公開顯示的文字，一樣要檢查
function validateChangelog(log) {
  const errors = [];
  if (!Array.isArray(log)) return { ok: false, errors: ['更新記錄必須是陣列'] };
  log.forEach((d, i) => {
    const label = `第 ${i + 1} 筆`;
    if (!isObj(d)) { errors.push(`${label} 必須是物件`); return; }
    for (const k of Object.keys(d)) if (!['day', 'date', 'changes'].includes(k)) errors.push(`${label} 有不允許的欄位「${k}」`);
    if (!Number.isInteger(d.day) || d.day < 1) errors.push(`${label} day 必須是正整數`);
    if (typeof d.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d.date)) errors.push(`${label} date 格式必須是 YYYY-MM-DD`);
    if (!Array.isArray(d.changes) || d.changes.length < 1 || d.changes.length > 5) { errors.push(`${label} changes 要有 1～5 項`); return; }
    d.changes.forEach((c, j) => {
      if (!isObj(c)) { errors.push(`${label} 第 ${j + 1} 項必須是物件`); return; }
      for (const k of Object.keys(c)) if (!['text', 'by'].includes(k)) errors.push(`${label} 第 ${j + 1} 項有不允許的欄位「${k}」`);
      const t = checkText(c.text, LIMITS.text.changelogMax); if (t) errors.push(`${label} 第 ${j + 1} 項 text ${t}`);
      const b = checkText(c.by, LIMITS.text.nicknameMax); if (b) errors.push(`${label} 第 ${j + 1} 項 by ${b}`);
    });
  });
  return { ok: errors.length === 0, errors };
}

// 許願池：玩家想要、但要改遊戲程式才做得到的意見（AI 不能改程式，留給營運者）
const WISHLIST_MAX = 50;
function validateWishlist(list) {
  const errors = [];
  if (!Array.isArray(list)) return { ok: false, errors: ['許願池必須是陣列'] };
  if (list.length > WISHLIST_MAX) errors.push(`許願池最多 ${WISHLIST_MAX} 則，現在 ${list.length} 則`);
  list.forEach((w, i) => {
    const label = `許願池第 ${i + 1} 則`;
    if (!isObj(w)) { errors.push(`${label} 必須是物件`); return; }
    for (const k of Object.keys(w)) if (!['date', 'text', 'likes', 'reason'].includes(k)) errors.push(`${label} 有不允許的欄位「${k}」`);
    if (typeof w.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(w.date)) errors.push(`${label} date 格式必須是 YYYY-MM-DD`);
    if (!Number.isInteger(w.likes) || w.likes < 0 || w.likes > 100000) errors.push(`${label} likes 必須是 0 以上的整數`);
    const t = checkText(w.text, 30); if (t) errors.push(`${label} text ${t}`);
    const r = checkText(w.reason, LIMITS.text.longTextMax); if (r) errors.push(`${label} reason ${r}`);
  });
  return { ok: errors.length === 0, errors };
}

module.exports = { validate, validateChangelog, validateWishlist, compare, checkText, readConfig, WISHLIST_MAX };

if (require.main === module) {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const firstDay = args.includes('--first-day');
  const logIdx = args.indexOf('--changelog');
  const logFile = logIdx >= 0 ? args[logIdx + 1] : null;
  const wishIdx = args.indexOf('--wishlist');
  const files = args.filter((a, i) => !a.startsWith('--') && !(logIdx >= 0 && i === logIdx + 1) && !(wishIdx >= 0 && i === wishIdx + 1));
  if (!files.length) {
    console.error('用法：node tools/validate.js <新設定檔.json> <昨天的設定檔.json> [--changelog changelog.json] [--json]');
    console.error('      第一天沒有昨天的版本：node tools/validate.js <設定檔.json> --first-day');
    process.exit(2);
  }
  let result;
  try {
    result = validate(readConfig(files[0]), files[1] ? readConfig(files[1]) : null, { firstDay });
    const wIdx = args.indexOf('--wishlist');
    if (wIdx >= 0) {
      const wr = validateWishlist(readConfig(args[wIdx + 1]));
      result.errors.push(...wr.errors);
      result.ok = result.ok && wr.ok;
    }
    if (logFile) {
      const lr = validateChangelog(readConfig(logFile));
      result.errors.push(...lr.errors.map(e => '更新記錄：' + e));
      result.ok = result.ok && lr.ok;
    }
  } catch (e) {
    result = { ok: false, errors: [`讀不到或解析失敗：${e.message}`], warnings: [] };
  }
  if (asJson) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(result.ok ? '✅ 通過' : '❌ 沒通過');
    for (const e of result.errors) console.log('  ✗ ' + e);
    for (const w of result.warnings) console.log('  ⚠ ' + w);
    if (result.diff) console.log(`  改動：新增 ${result.diff.added.length}、刪除 ${result.diff.removed.length}、動到 ${result.diff.touched.join('、') || '無'}`);
    if (result.sim) console.log(`  模擬 ${result.sim.runs} 局：電腦勝率 ${(result.sim.winRate * 100).toFixed(1)}%` +
      (result.sim.previousWinRate != null ? `（昨天 ${(result.sim.previousWinRate * 100).toFixed(1)}%，第 1 天 ${(result.sim.baselineWinRate * 100).toFixed(1)}%）` : '') +
      `、平均到第 ${result.sim.avgFloor.toFixed(1)} 層、卡住 ${result.sim.stuck} 局、當機 ${result.sim.crashes.length} 次`);
  }
  process.exit(result.ok ? 0 : 1);
}
