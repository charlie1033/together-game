// 一起做遊戲：遊戲規則引擎
// 這個檔案是「程式碼」，AI 不能改。AI 只能改 config/game.json。
// 同一份引擎同時給瀏覽器（玩家）和 Node（自動模擬檢查）使用。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Engine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const WALL = 0, FLOOR = 1;
  const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const CHASE_RANGE = 8;   // 怪物會追多遠（走路距離）
  const WAKE_RANGE = 3;    // 睡著的怪在多近會醒
  const GUARD_RANGE = 4;   // 守衛型怪物離開原地的距離
  const POISON_TURNS = 3;
  const LOG_MAX = 50;

  // ---------- 亂數（固定種子，模擬結果可重現） ----------
  function makeRng(seed) {
    let s = (seed >>> 0) || 1;
    const r = {
      next() {
        s = (s + 0x6D2B79F5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      },
      int(a, b) { return a + Math.floor(r.next() * (b - a + 1)); },
      pick(arr) { return arr[Math.floor(r.next() * arr.length)]; },
      weighted(arr) {
        let total = 0;
        for (const x of arr) total += x.weight;
        let v = r.next() * total;
        for (const x of arr) { v -= x.weight; if (v < 0) return x; }
        return arr[arr.length - 1];
      },
    };
    return r;
  }

  // ---------- 地圖 ----------
  const idx = (map, x, y) => y * map.w + x;
  const inBounds = (map, x, y) => x >= 0 && y >= 0 && x < map.w && y < map.h;
  const isFloor = (map, x, y) => inBounds(map, x, y) && map.tiles[idx(map, x, y)] === FLOOR;
  const manhattan = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
  const chebyshev = (a, b) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
  const center = (r) => ({ x: r.x + Math.floor(r.w / 2), y: r.y + Math.floor(r.h / 2) });

  function genMap(cfg, rng) {
    const F = cfg.floors, w = F.width, h = F.height;
    const map = { w, h, tiles: new Array(w * h).fill(WALL), rooms: [] };
    const target = rng.int(F.roomsMin, Math.max(F.roomsMin, F.roomsMax));
    for (let tries = 0; tries < 500 && map.rooms.length < target; tries++) {
      const rw = rng.int(4, 8), rh = rng.int(3, 6);
      const x = rng.int(1, w - rw - 1), y = rng.int(1, h - rh - 1);
      const overlap = map.rooms.some(o =>
        x < o.x + o.w + 1 && x + rw + 1 > o.x && y < o.y + o.h + 1 && y + rh + 1 > o.y);
      if (!overlap) map.rooms.push({ x, y, w: rw, h: rh });
    }
    if (map.rooms.length < 2) {
      map.rooms = [{ x: 1, y: 1, w: 4, h: 3 }, { x: w - 6, y: h - 5, w: 4, h: 3 }];
    }
    map.rooms.sort((a, b) => a.x - b.x);
    const carve = (x, y) => { map.tiles[idx(map, x, y)] = FLOOR; };
    for (const r of map.rooms)
      for (let yy = r.y; yy < r.y + r.h; yy++)
        for (let xx = r.x; xx < r.x + r.w; xx++) carve(xx, yy);
    const hLine = (x1, x2, y) => { for (let x = Math.min(x1, x2); x <= Math.max(x1, x2); x++) carve(x, y); };
    const vLine = (y1, y2, x) => { for (let y = Math.min(y1, y2); y <= Math.max(y1, y2); y++) carve(x, y); };
    for (let i = 1; i < map.rooms.length; i++) {
      const a = center(map.rooms[i - 1]), b = center(map.rooms[i]);
      if (rng.next() < 0.5) { hLine(a.x, b.x, a.y); vLine(a.y, b.y, b.x); }
      else { vLine(a.y, b.y, a.x); hLine(a.x, b.x, b.y); }
    }
    return map;
  }

  // 從 (sx,sy) 出發，每一格要走幾步（牆壁 = -1）
  function distanceField(map, sx, sy) {
    const dist = new Int32Array(map.w * map.h).fill(-1);
    const queue = new Int32Array(map.w * map.h);
    let head = 0, tail = 0;
    dist[idx(map, sx, sy)] = 0;
    queue[tail++] = idx(map, sx, sy);
    while (head < tail) {
      const cur = queue[head++];
      const cx = cur % map.w, cy = (cur - cx) / map.w;
      for (const [dx, dy] of DIRS) {
        const nx = cx + dx, ny = cy + dy;
        if (!isFloor(map, nx, ny)) continue;
        const ni = idx(map, nx, ny);
        if (dist[ni] !== -1) continue;
        dist[ni] = dist[cur] + 1;
        queue[tail++] = ni;
      }
    }
    return dist;
  }

  // ---------- 查詢 ----------
  const monsterAt = (s, x, y) => s.monsters.find(m => m.x === x && m.y === y) || null;
  const itemAt = (s, x, y) => s.items.find(i => i.x === x && i.y === y) || null;
  const trapAt = (s, x, y) => s.traps.find(t => t.x === x && t.y === y) || null;
  const isStairs = (s, x, y) => !!s.stairs && s.stairs.x === x && s.stairs.y === y;
  function occupied(s, x, y) {
    return (s.player.x === x && s.player.y === y) || !!monsterAt(s, x, y) ||
      !!itemAt(s, x, y) || !!trapAt(s, x, y) || isStairs(s, x, y);
  }
  function isVisible(s, x, y) {
    const r = s.cfg.floors.sight, dx = x - s.player.x, dy = y - s.player.y;
    return dx * dx + dy * dy <= r * r;
  }

  function msg(s, text) {
    s.log.push(text);
    if (s.log.length > LOG_MAX) s.log.shift();
  }

  // ---------- 開局、換樓層 ----------
  function newGame(cfg, seed) {
    const P = cfg.player;
    const s = {
      cfg, seed, rng: makeRng(seed),
      turn: 0, kills: 0, nextUid: 1, log: [], seen: new Set(),
      over: false, won: false, deathBy: null, skipMonsters: false, distCache: null,
      player: {
        x: 0, y: 0, hp: P.hp, maxHp: P.hp, atk: P.atk, def: P.def,
        xp: 0, level: 1, poison: 0, poisonDmg: 0, inv: [],
      },
    };
    msg(s, cfg.texts.intro);
    enterFloor(s, 1);
    return s;
  }

  function spawnMonster(s, t, x, y, opt) {
    opt = opt || {};
    const hp = opt.child ? Math.max(1, Math.ceil(t.hp / 2)) : t.hp;
    const m = {
      uid: s.nextUid++, t, x, y, hp, maxHp: hp, atk: t.atk, def: t.def,
      awake: t.behavior !== 'sleeper', boss: !!opt.boss, child: !!opt.child,
      home: { x, y },
    };
    s.monsters.push(m);
    return m;
  }

  function freeSpot(s) {
    const rooms = s.map.rooms, rng = s.rng;
    for (let t = 0; t < 300; t++) {
      const r = rooms[rng.int(1, rooms.length - 1)];   // 不放在起始房間
      const x = rng.int(r.x, r.x + r.w - 1), y = rng.int(r.y, r.y + r.h - 1);
      if (!occupied(s, x, y)) return { x, y };
    }
    return null;
  }

  function enterFloor(s, n) {
    const cfg = s.cfg, rng = s.rng;
    s.floor = n;
    s.map = genMap(cfg, rng);
    s.explored = new Uint8Array(s.map.w * s.map.h);
    s.monsters = []; s.items = []; s.traps = [];
    s.distCache = null;
    const rooms = s.map.rooms, last = rooms[rooms.length - 1];
    const start = center(rooms[0]);
    s.player.x = start.x; s.player.y = start.y;

    if (n < cfg.floors.count) {
      s.stairs = center(last);
    } else {
      s.stairs = null;
      const c = center(last);
      spawnMonster(s, cfg.boss, c.x, c.y, { boss: true });
    }

    const monsterPool = cfg.monsters.filter(m => m.minFloor <= n && n <= m.maxFloor);
    const pool = monsterPool.length ? monsterPool : cfg.monsters;
    const mCount = cfg.floors.monstersPerFloor + (n - 1);
    for (let i = 0; i < mCount && pool.length; i++) {
      const spot = freeSpot(s);
      if (spot) spawnMonster(s, rng.weighted(pool), spot.x, spot.y);
    }

    const itemPool = cfg.items.filter(it => it.minFloor <= n);
    for (let i = 0; i < cfg.floors.itemsPerFloor && itemPool.length; i++) {
      const spot = freeSpot(s);
      if (spot) s.items.push({ x: spot.x, y: spot.y, t: rng.weighted(itemPool) });
    }

    for (const t of cfg.traps) {
      for (let i = 0; i < t.perFloor; i++) {
        const spot = freeSpot(s);
        if (spot) s.traps.push({ x: spot.x, y: spot.y, t, revealed: !t.hidden });
      }
    }

    msg(s, n === cfg.floors.count ? `🏚️ 第 ${n} 層，最後一層。有很大的東西在呼吸。` : `🏚️ 你來到第 ${n} 層。`);
    reveal(s);
  }

  function reveal(s) {
    const r = s.cfg.floors.sight, p = s.player, map = s.map;
    for (let dy = -r; dy <= r; dy++)
      for (let dx = -r; dx <= r; dx++) {
        const x = p.x + dx, y = p.y + dy;
        if (dx * dx + dy * dy <= r * r && inBounds(map, x, y)) s.explored[idx(map, x, y)] = 1;
      }
    for (const m of s.monsters) {
      if (!s.seen.has(m.t.id) && isVisible(s, m.x, m.y)) {
        s.seen.add(m.t.id);
        msg(s, `👀 ${m.t.icon} ${m.t.name}：${m.t.description}`);
      }
    }
  }

  // ---------- 戰鬥 ----------
  function hurtPlayer(s, dmg, source) {
    const p = s.player;
    p.hp -= dmg;
    if (p.hp <= 0 && !s.over) {
      p.hp = 0;
      s.over = true; s.won = false; s.deathBy = source;
      msg(s, `💀 ${s.cfg.texts.lose}`);
    }
  }

  function gainXp(s, amount) {
    const p = s.player, L = s.cfg.player.levelUp;
    p.xp += amount;
    while (p.xp >= p.level * L.xpPerLevel) {
      p.xp -= p.level * L.xpPerLevel;
      p.level++;
      p.maxHp += L.hp; p.hp += L.hp; p.atk += L.atk; p.def += L.def;
      msg(s, `⭐ 升到 ${p.level} 級！`);
    }
  }

  function killMonster(s, m) {
    s.monsters = s.monsters.filter(x => x !== m);
    s.kills++;
    msg(s, `${m.t.icon} ${m.t.name}倒下了。`);
    // 先判定打倒魔王：魔王倒下就贏，不會再被它的爆炸、反刺反殺
    if (m.boss && !s.over) {
      s.over = true; s.won = true;
      msg(s, `🏆 ${s.cfg.texts.win}`);
      return;
    }
    gainXp(s, m.child ? Math.floor((m.t.xp || 0) / 2) : (m.t.xp || 0));
    const ab = m.t.abilities || {};
    if (ab.explode && chebyshev(m, s.player) <= 1) {
      msg(s, `💥 ${m.t.name}炸開了！-${ab.explode}`);
      hurtPlayer(s, ab.explode, `${m.t.name}的爆炸`);
    }
    if (ab.split && !m.child) {
      let n = 0;
      for (const [dx, dy] of DIRS) {
        if (n >= ab.split) break;
        const x = m.x + dx, y = m.y + dy;
        if (isFloor(s.map, x, y) && !monsterAt(s, x, y) && !(s.player.x === x && s.player.y === y)) {
          spawnMonster(s, m.t, x, y, { child: true }); n++;
        }
      }
      if (n) msg(s, `${m.t.icon} ${m.t.name}分裂成 ${n} 隻！`);
    }
  }

  function playerAttack(s, m) {
    const p = s.player;
    const dmg = Math.max(1, p.atk + s.rng.int(0, 2) - m.def);
    m.hp -= dmg;
    m.awake = true;
    msg(s, `⚔️ 你打${m.t.name} ${dmg} 點。`);
    const ab = m.t.abilities || {};
    if (ab.thorns && !(m.boss && m.hp <= 0)) {
      msg(s, `🌵 被${m.t.name}的刺扎到 -${ab.thorns}`);
      hurtPlayer(s, ab.thorns, `${m.t.name}的刺`);
    }
    if (m.hp <= 0 && !s.over) killMonster(s, m);
  }

  function monsterAttack(s, m) {
    const p = s.player, ab = m.t.abilities || {};
    if (m.atk <= 0) { msg(s, `${m.t.icon} ${m.t.name}蹭了你一下，不痛。`); return; }
    const dmg = Math.max(1, m.atk + s.rng.int(0, 1) - p.def);
    msg(s, `${m.t.icon} ${m.t.name}打你 ${dmg} 點。`);
    if (ab.poison) poisonPlayer(s, ab.poison);
    if (ab.lifesteal) m.hp = Math.min(m.maxHp, m.hp + Math.ceil(dmg * ab.lifesteal / 100));
    hurtPlayer(s, dmg, m.t.name);
  }

  // 中毒：重新計時，傷害取比較強的那個
  function poisonPlayer(s, dmg) {
    const p = s.player;
    p.poisonDmg = p.poison > 0 ? Math.max(p.poisonDmg, dmg) : dmg;
    p.poison = POISON_TURNS;
  }

  // ---------- 物品、陷阱 ----------
  function teleportPlayer(s) {
    const map = s.map, p = s.player;
    for (let t = 0; t < 500; t++) {
      const x = s.rng.int(0, map.w - 1), y = s.rng.int(0, map.h - 1);
      if (isFloor(map, x, y) && !monsterAt(s, x, y) && !trapAt(s, x, y) && !isStairs(s, x, y)) {
        p.x = x; p.y = y; s.distCache = null;
        msg(s, '🌀 咻——你被傳送走了。');
        return;
      }
    }
  }

  function applyEffects(s, t) {
    const p = s.player, e = t.effects || {};
    if (e.maxHp) { p.maxHp += e.maxHp; p.hp += e.maxHp; }
    if (e.heal) p.hp = Math.min(p.maxHp, p.hp + e.heal);
    if (e.atk) p.atk += e.atk;
    if (e.def) p.def += e.def;
    if (e.cure) { p.poison = 0; }
    if (e.xp) gainXp(s, e.xp);
    if (e.bomb) {
      msg(s, '💥 轟！');
      for (const m of s.monsters.slice()) {
        if (chebyshev(m, p) <= 2) {
          m.hp -= e.bomb; m.awake = true;
          if (m.hp <= 0) killMonster(s, m);
        }
      }
    }
    if (e.teleport) teleportPlayer(s);
  }

  function pickUp(s, it) {
    const p = s.player, t = it.t;
    if (t.use === 'carry') {
      if (p.inv.length >= s.cfg.player.invSize) { msg(s, `🎒 背包滿了，${t.icon}${t.name}留在地上。`); return; }
      p.inv.push(t);
      s.items = s.items.filter(x => x !== it);
      msg(s, `🎒 撿到 ${t.icon}${t.name}：${t.description}`);
    } else {
      s.items = s.items.filter(x => x !== it);
      msg(s, `✨ ${t.icon}${t.name}：${t.description}`);
      applyEffects(s, t);
    }
  }

  function useItem(s, i) {
    const p = s.player, t = p.inv[i];
    if (!t) return false;
    p.inv.splice(i, 1);
    msg(s, `🎒 使用 ${t.icon}${t.name}。`);
    applyEffects(s, t);
    return true;
  }

  function triggerTrap(s, tr) {
    const p = s.player, t = tr.t;
    tr.revealed = true;
    msg(s, `${t.icon} ${t.name}！${t.description}`);
    if (t.effect === 'damage') hurtPlayer(s, t.value, t.name);
    else if (t.effect === 'heal') p.hp = Math.min(p.maxHp, p.hp + t.value);
    else if (t.effect === 'poison') poisonPlayer(s, t.value);
    else if (t.effect === 'teleport') teleportPlayer(s);
    if (t.oneShot) s.traps = s.traps.filter(x => x !== tr);
  }

  // ---------- 怪物 AI ----------
  function canMonsterGo(s, x, y) {
    return isFloor(s.map, x, y) && !monsterAt(s, x, y) && !(s.player.x === x && s.player.y === y);
  }
  function playerDist(s) {
    if (!s.distCache) s.distCache = distanceField(s.map, s.player.x, s.player.y);
    return s.distCache;
  }
  function stepByField(s, m, away) {
    const dist = playerDist(s), here = dist[idx(s.map, m.x, m.y)];
    let best = null, bestD = here;
    for (const [dx, dy] of DIRS) {
      const x = m.x + dx, y = m.y + dy;
      if (!canMonsterGo(s, x, y)) continue;
      const d = dist[idx(s.map, x, y)];
      if (d < 0) continue;
      if (away ? d > bestD : d < bestD) { best = { x, y }; bestD = d; }
    }
    if (best) { m.x = best.x; m.y = best.y; }
  }
  function stepHome(s, m) {
    if (m.x === m.home.x && m.y === m.home.y) return;
    const here = manhattan(m, m.home);
    for (const [dx, dy] of DIRS) {
      const x = m.x + dx, y = m.y + dy;
      if (canMonsterGo(s, x, y) && Math.abs(x - m.home.x) + Math.abs(y - m.home.y) < here) { m.x = x; m.y = y; return; }
    }
  }
  function randomStep(s, m) {
    const opts = DIRS.map(([dx, dy]) => ({ x: m.x + dx, y: m.y + dy })).filter(o => canMonsterGo(s, o.x, o.y));
    if (opts.length) { const o = s.rng.pick(opts); m.x = o.x; m.y = o.y; }
  }

  function monsterStep(s, m) {
    const p = s.player, b = m.t.behavior;
    const d = manhattan(m, p);
    if (!m.awake) {
      if (d <= WAKE_RANGE) { m.awake = true; if (isVisible(s, m.x, m.y)) msg(s, `${m.t.icon} ${m.t.name}醒了！`); }
      return;
    }
    const scared = b === 'coward' && m.hp < m.maxHp * 0.3;
    if (d === 1 && !scared) { monsterAttack(s, m); return; }
    if (scared) { stepByField(s, m, true); return; }
    if (b === 'wander') { if (s.rng.next() < 0.6) randomStep(s, m); return; }
    const walk = playerDist(s)[idx(s.map, m.x, m.y)];
    if (b === 'guard') {
      if (walk >= 0 && walk <= GUARD_RANGE) stepByField(s, m, false);
      else stepHome(s, m);
      return;
    }
    if (walk >= 0 && walk <= CHASE_RANGE) stepByField(s, m, false);
    else if (s.rng.next() < 0.3) randomStep(s, m);
  }

  function monstersAct(s) {
    for (const m of s.monsters.slice()) {
      if (s.over) return;
      if (!s.monsters.includes(m)) continue;
      const ab = m.t.abilities || {};
      if (ab.regen && m.hp < m.maxHp) m.hp = Math.min(m.maxHp, m.hp + ab.regen);
      const times = ab.fast ? 2 : 1;
      for (let k = 0; k < times && !s.over; k++) monsterStep(s, m);
    }
  }

  // ---------- 一回合 ----------
  function playerMove(s, dx, dy) {
    const p = s.player, nx = p.x + dx, ny = p.y + dy;
    const m = monsterAt(s, nx, ny);
    if (m) { playerAttack(s, m); return true; }
    if (!isFloor(s.map, nx, ny)) return false;
    p.x = nx; p.y = ny; s.distCache = null;
    const it = itemAt(s, nx, ny);
    if (it) pickUp(s, it);
    const tr = trapAt(s, p.x, p.y);
    if (tr && !s.over) triggerTrap(s, tr);
    if (!s.over && isStairs(s, p.x, p.y)) {
      msg(s, '🕳️ 你往下爬……');
      enterFloor(s, s.floor + 1);
      s.skipMonsters = true;
    }
    return true;
  }

  function endTurn(s) {
    s.turn++;
    if (!s.skipMonsters) monstersAct(s);
    s.skipMonsters = false;
    if (s.over) return;
    const p = s.player;
    if (p.poison > 0) {
      p.poison--;
      msg(s, `☠️ 毒發 -${p.poisonDmg}`);
      hurtPlayer(s, p.poisonDmg, '中毒');
    }
    if (!s.over) reveal(s);
  }

  // action: {type:'move',dx,dy} | {type:'wait'} | {type:'use',index}
  // 回傳 true 代表這一步有算一回合
  function act(s, a) {
    if (s.over || !a) return false;
    let used = false;
    if (a.type === 'move' && Math.abs(a.dx) + Math.abs(a.dy) === 1) used = playerMove(s, a.dx, a.dy);
    else if (a.type === 'wait') used = true;
    else if (a.type === 'use') used = useItem(s, a.index);
    if (!used) return false;
    if (!s.over) endTurn(s);
    else s.turn++;
    return true;
  }

  return {
    WALL, FLOOR, DIRS, makeRng, newGame, act, distanceField,
    isFloor, isVisible, monsterAt, itemAt, trapAt, isStairs, idx, manhattan, chebyshev,
  };
});
