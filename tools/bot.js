// 自動玩家：用來模擬幾百局，檢查改動後的遊戲還能不能玩。
// 它會偷看整張地圖（比真人厲害一點），所以勝率只拿來比較「改之前 vs 改之後」。
'use strict';
const Engine = require('../game/engine.js');

function firstStep(s, targets) {
  const map = s.map, p = s.player;
  const w = map.w, start = Engine.idx(map, p.x, p.y);
  const parent = new Int32Array(w * map.h).fill(-2);
  parent[start] = -1;
  const queue = [start];
  const targetSet = new Set(targets.map(t => Engine.idx(map, t.x, t.y)));
  let found = -1;
  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head];
    if (cur !== start && targetSet.has(cur)) { found = cur; break; }
    const cx = cur % w, cy = (cur - cx) / w;
    for (const [dx, dy] of Engine.DIRS) {
      const nx = cx + dx, ny = cy + dy;
      if (!Engine.isFloor(map, nx, ny)) continue;
      const ni = Engine.idx(map, nx, ny);
      if (parent[ni] !== -2) continue;
      parent[ni] = cur;
      queue.push(ni);
    }
  }
  if (found < 0) return null;
  let cur = found, steps = 1;
  while (parent[cur] !== start) { cur = parent[cur]; steps++; }
  const x = cur % w, y = (cur - x) / w;
  return { type: 'move', dx: x - p.x, dy: y - p.y, steps };
}

function botAction(s) {
  const p = s.player, inv = p.inv;
  const find = (fn) => inv.findIndex(t => fn(t.effects || {}));
  const use = (i) => ({ type: 'use', index: i });

  const heal = find(e => e.heal >= 5);
  if (p.hp <= p.maxHp * 0.4 && heal >= 0) return use(heal);
  if (p.poison > 0 && p.hp <= p.maxHp * 0.6) { const c = find(e => e.cure); if (c >= 0) return use(c); }
  const stat = find(e => !e.heal && !e.bomb && !e.teleport && (e.atk || e.def || e.maxHp || e.xp));
  if (stat >= 0) return use(stat);
  const bomb = find(e => e.bomb);
  if (bomb >= 0) {
    const near = s.monsters.filter(m => Engine.chebyshev(m, p) <= 2);
    if (near.length >= 2 || near.some(m => m.boss)) return use(bomb);
  }

  const adj = s.monsters.filter(m => Engine.manhattan(m, p) === 1).sort((a, b) => a.hp - b.hp);
  if (adj.length) return { type: 'move', dx: adj[0].x - p.x, dy: adj[0].y - p.y };

  // 用「走路距離」判斷要不要繞去撿東西（用直線距離會在門檻兩邊來回抖）
  const wanted = s.items.filter(it => !(it.t.use === 'carry' && inv.length >= s.cfg.player.invSize));
  if (wanted.length) { const step = firstStep(s, wanted); if (step && step.steps <= 10) return step; }

  const goal = s.stairs ? [s.stairs] : s.monsters.filter(m => m.boss);
  if (goal.length) { const step = firstStep(s, goal); if (step) return step; }
  return { type: 'wait' };
}

function simulate(cfg, runs, turnLimit, seedBase) {
  const out = { runs, wins: 0, crashes: [], stuck: 0, floors: [], turns: [], killers: {} };
  for (let i = 0; i < runs; i++) {
    const seed = (seedBase || 1000) + i;
    try {
      const s = Engine.newGame(cfg, seed);
      while (!s.over && s.turn < turnLimit) {
        if (!Engine.act(s, botAction(s))) Engine.act(s, { type: 'wait' });
      }
      if (!s.over) out.stuck++;
      else if (s.won) out.wins++;
      else out.killers[s.deathBy] = (out.killers[s.deathBy] || 0) + 1;
      out.floors.push(s.floor);
      out.turns.push(s.turn);
    } catch (e) {
      out.crashes.push({ seed, error: String(e && e.stack || e).split('\n').slice(0, 3).join(' | ') });
    }
  }
  const avg = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;
  out.winRate = out.wins / runs;
  out.stuckRate = out.stuck / runs;
  out.avgFloor = avg(out.floors);
  out.avgTurns = avg(out.turns);
  delete out.floors; delete out.turns;
  return out;
}

module.exports = { botAction, simulate };

if (require.main === module) {
  const fs = require('fs');
  const file = process.argv[2] || require('path').join(__dirname, '../game/config/game.json');
  const runs = Number(process.argv[3]) || 200;
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  const t0 = Date.now();
  console.log(JSON.stringify(simulate(cfg, runs, 4000), null, 2));
  console.log(`(${Date.now() - t0} ms)`);
}
