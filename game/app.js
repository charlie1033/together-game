'use strict';
(function () {
  const VIEW_W = 15, VIEW_H = 11;
  const $ = (id) => document.getElementById(id);
  const cv = $('cv'), ctx = cv.getContext('2d');
  let CFG = null, CHANGELOG = [], WISHLIST = [], S = null, tile = 32;

  // 所有來自設定檔的文字一律用 textContent 放進畫面，不用 innerHTML
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  const ABILITY = { poison: '有毒', lifesteal: '吸血', regen: '會回血', thorns: '身上有刺', explode: '死掉會爆炸', split: '會分裂', fast: '動作很快' };
  const BEHAVIOR = { chase: '會追人', wander: '亂晃', sleeper: '睡著，靠近會醒', coward: '受傷會逃跑', guard: '守在原地' };
  const EFFECT = { heal: (v) => `回血 ${v}`, maxHp: (v) => `血量上限 +${v}`, atk: (v) => `攻擊 +${v}`, def: (v) => `防禦 +${v}`,
    xp: (v) => `經驗 +${v}`, cure: () => '解毒', bomb: (v) => `周圍爆炸 ${v}`, teleport: () => '傳送' };
  const TRAP = { damage: '扣血', heal: '回血', poison: '中毒', teleport: '傳送' };

  async function boot() {
    try {
      const [c, l, w] = await Promise.all([
        fetch('config/game.json', { cache: 'no-cache' }).then(r => { if (!r.ok) throw new Error(r.status); return r.json(); }),
        fetch('changelog.json', { cache: 'no-cache' }).then(r => r.ok ? r.json() : []).catch(() => []),
        fetch('wishlist.json', { cache: 'no-cache' }).then(r => r.ok ? r.json() : []).catch(() => []),
      ]);
      WISHLIST = (Array.isArray(w) ? w : []).filter(x => x && typeof x === 'object');
      CFG = c;
      CHANGELOG = (Array.isArray(l) ? l : []).filter(d => d && typeof d === 'object' && Array.isArray(d.changes));
    } catch (e) {
      $('log').textContent = '讀不到遊戲設定檔。請用網頁伺服器開啟這個資料夾（直接雙擊 index.html 讀不到）。';
      return;
    }
    document.title = CFG.title;
    $('title').textContent = CFG.title;
    const lastDay = CHANGELOG.length ? CHANGELOG[CHANGELOG.length - 1].day : 1;
    $('day').textContent = `第 ${Number(lastDay) || 1} 天`;
    buildChangelog(); buildCodex(); bindUi();
    newRun();
    tickCountdown(); setInterval(tickCountdown, 1000);
  }

  function newRun() {
    S = Engine.newGame(CFG, (Math.random() * 2 ** 31) >>> 0);
    closeAll();
    resize();
  }

  function doAction(a) {
    if (!S || S.over || document.querySelector('.modal.open')) return;
    if (Engine.act(S, a)) { render(); if (S.over) setTimeout(showOver, 350); }
  }

  // ---------- 畫面 ----------
  function resize() {
    const w = cv.parentElement.clientWidth;
    tile = w / VIEW_W;
    const dpr = window.devicePixelRatio || 1;
    cv.style.height = (tile * VIEW_H) + 'px';
    cv.width = Math.round(w * dpr); cv.height = Math.round(tile * VIEW_H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    render();
  }

  function glyph(icon, px, py, scale) {
    ctx.font = `${Math.floor(tile * (scale || 0.78))}px ${getComputedStyle(document.documentElement).getPropertyValue('--emoji')}`;
    ctx.fillText(icon, px + tile / 2, py + tile / 2 + tile * 0.04);
  }

  function render() {
    if (!S) return;
    const map = S.map, p = S.player;
    const ox = p.x - (VIEW_W >> 1), oy = p.y - (VIEW_H >> 1);
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, tile * VIEW_W, tile * VIEW_H);
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    for (let vy = 0; vy < VIEW_H; vy++) for (let vx = 0; vx < VIEW_W; vx++) {
      const x = ox + vx, y = oy + vy;
      if (x < 0 || y < 0 || x >= map.w || y >= map.h) continue;
      if (!S.explored[Engine.idx(map, x, y)]) continue;
      const vis = Engine.isVisible(S, x, y), px = vx * tile, py = vy * tile;
      if (map.tiles[Engine.idx(map, x, y)] === Engine.FLOOR) {
        ctx.fillStyle = vis ? '#2c241e' : '#16120f';
        ctx.fillRect(px, py, tile, tile);
        ctx.fillStyle = vis ? '#3b3028' : '#1d1814';
        ctx.fillRect(px + 1, py + 1, tile - 2, tile - 2);
      } else {
        // 牆：亮一點的石塊，上緣反光、下緣陰影
        ctx.fillStyle = vis ? '#8b7359' : '#4b3f33';
        ctx.fillRect(px, py, tile, tile);
        ctx.fillStyle = vis ? '#a88d70' : '#5a4c3e';
        ctx.fillRect(px, py, tile, Math.max(2, tile * 0.12));
        ctx.fillStyle = vis ? '#5e4d3c' : '#33291f';
        ctx.fillRect(px, py + tile - Math.max(2, tile * 0.12), tile, Math.max(2, tile * 0.12));
      }
      ctx.globalAlpha = vis ? 1 : 0.45;
      if (Engine.isStairs(S, x, y)) glyph('🕳️', px, py);
      const tr = Engine.trapAt(S, x, y);
      if (tr && tr.revealed) glyph(tr.t.icon, px, py, 0.6);
      const it = Engine.itemAt(S, x, y);
      if (it) glyph(it.t.icon, px, py, 0.66);
      ctx.globalAlpha = 1;
      if (vis) {
        const m = Engine.monsterAt(S, x, y);
        if (m) {
          glyph(m.t.icon, px, py, m.boss ? 0.95 : 0.78);
          if (m.hp < m.maxHp) {
            ctx.fillStyle = '#000'; ctx.fillRect(px + 3, py + tile - 5, tile - 6, 3);
            ctx.fillStyle = '#d9574f'; ctx.fillRect(px + 3, py + tile - 5, (tile - 6) * Math.max(0, m.hp) / m.maxHp, 3);
          }
          if (!m.awake) glyph('💤', px + tile * 0.28, py - tile * 0.28, 0.32);
        }
      }
    }
    const ppx = (VIEW_W >> 1) * tile, ppy = (VIEW_H >> 1) * tile;
    glyph(CFG.player.icon, ppx, ppy);
    renderHud();
  }

  function renderHud() {
    const p = S.player, L = CFG.player.levelUp;
    $('hpbar').style.width = (100 * Math.max(0, p.hp) / p.maxHp) + '%';
    $('hptext').textContent = `❤️ ${p.hp} / ${p.maxHp}`;
    $('xpbar').style.width = (100 * p.xp / (p.level * L.xpPerLevel)) + '%';
    $('lvtext').textContent = `⭐ Lv ${p.level}`;
    const nums = $('nums'); nums.textContent = '';
    nums.append(el('span', '', `⚔️ ${p.atk}`), el('span', '', `🛡️ ${p.def}`),
      el('span', '', `🏚️ 第 ${S.floor} / ${CFG.floors.count} 層`), el('span', '', `☠️ 打倒 ${S.kills}`));
    if (p.poison > 0) nums.append(el('span', 'poisoned', `🤢 中毒 ${p.poison}`));

    const inv = $('inv'); inv.textContent = '';
    for (let i = 0; i < CFG.player.invSize; i++) {
      const t = p.inv[i];
      const b = el('button', 'slot', t ? t.icon : '');
      b.prepend(el('small', '', String(i + 1)));
      if (t) { b.title = `${t.name}：${t.description}`; b.setAttribute('aria-label', `使用${t.name}`); b.onclick = () => doAction({ type: 'use', index: i }); }
      else b.disabled = true;
      inv.append(b);
    }
    const log = $('log'); log.textContent = '';
    for (const line of S.log.slice(-5)) log.append(el('div', '', line));
  }

  function showOver() {
    const p = S.player;
    $('overIcon').textContent = S.won ? '🏆' : '💀';
    $('overTitle').textContent = S.won ? CFG.texts.win : CFG.texts.lose;
    const ul = $('overStats'); ul.textContent = '';
    ul.append(el('li', '', `到達第 ${S.floor} 層・等級 ${p.level}`), el('li', '', `打倒 ${S.kills} 隻・走了 ${S.turn} 回合`));
    if (!S.won && S.deathBy) ul.append(el('li', '', `被「${S.deathBy}」打倒`));
    $('m-over').classList.add('open');
  }

  // ---------- 彈出視窗 ----------
  function buildChangelog() {
    const box = $('changelog'); box.textContent = '';
    for (const d of CHANGELOG.slice().reverse()) {
      const b = el('div', 'day-block');
      b.append(el('b', '', `第 ${Number(d.day) || '?'} 天・${String(d.date || '')}`));
      const ul = el('ul');
      for (const c of d.changes.filter(c => c && typeof c === 'object')) ul.append(el('li', '', `${String(c.text || '')}（提議：${String(c.by || '匿名')}）`));
      b.append(ul); box.append(b);
    }
    const wbox = $('wishlist'); wbox.textContent = '';
    if (!WISHLIST.length) { wbox.append(el('p', 'meta', '目前沒有。')); return; }
    const ul = el('ul');
    for (const x of WISHLIST.slice().reverse())
      ul.append(el('li', '', `「${String(x.text || '')}」👍 ${Number(x.likes) || 0}　${String(x.reason || '')}（${String(x.date || '')}）`));
    wbox.append(ul);
  }

  function entry(icon, title, meta, desc) {
    const e = el('div', 'entry');
    e.append(el('div', 'ic', icon), el('div', '', title));
    const sub = el('div'); sub.append(el('span', 'meta', meta)); if (desc) sub.append(el('div', '', desc));
    e.append(sub);
    return e;
  }
  function abilityText(ab) { return Object.keys(ab || {}).map(k => ABILITY[k] || k).join('、'); }

  function buildCodex() {
    const box = $('codex'); box.textContent = '';
    box.append(el('h3', '', '怪物'));
    for (const m of CFG.monsters) {
      const ab = abilityText(m.abilities);
      box.append(entry(m.icon, m.name, `❤️${m.hp} ⚔️${m.atk} 🛡️${m.def}・第 ${m.minFloor}～${m.maxFloor} 層・${BEHAVIOR[m.behavior] || ''}${ab ? '・' + ab : ''}`, m.description));
    }
    box.append(el('h3', '', '魔王'));
    const B = CFG.boss;
    box.append(entry(B.icon, B.name, `❤️${B.hp} ⚔️${B.atk} 🛡️${B.def}・最後一層・${BEHAVIOR[B.behavior] || ''}${abilityText(B.abilities) ? '・' + abilityText(B.abilities) : ''}`, B.description));
    box.append(el('h3', '', '道具'));
    for (const it of CFG.items) {
      const eff = Object.entries(it.effects || {}).map(([k, v]) => EFFECT[k] ? EFFECT[k](v) : k).join('、');
      box.append(entry(it.icon, it.name, `${it.use === 'carry' ? '放背包' : '撿到馬上生效'}・第 ${it.minFloor} 層起・${eff}`, it.description));
    }
    box.append(el('h3', '', '陷阱與機關'));
    for (const t of CFG.traps) box.append(entry(t.icon, t.name, `${t.hidden ? '看不見' : '看得見'}・${TRAP[t.effect] || ''} ${t.value}・每層 ${t.perFloor} 個`, t.description));
  }

  function closeAll() { document.querySelectorAll('.modal.open').forEach(m => m.classList.remove('open')); }

  // 改版時間是台灣時間午夜，不管玩家人在哪個時區
  const TPE = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  function tickCountdown() {
    const [hh, mm, ss] = TPE.format(new Date()).split(':').map(Number);
    let s = 86400 - (hh * 3600 + mm * 60 + ss);
    const h = Math.floor(s / 3600); s %= 3600;
    const m = Math.floor(s / 60); s %= 60;
    $('countdown').textContent = `距離改版（台灣時間 0:00）${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  // ---------- 操作 ----------
  function bindUi() {
    document.querySelectorAll('[data-open]').forEach(b => b.onclick = () => $(b.dataset.open).classList.add('open'));
    document.querySelectorAll('[data-close]').forEach(b => b.onclick = closeAll);
    document.querySelectorAll('.modal').forEach(m => m.addEventListener('click', (e) => { if (e.target === m && m.id !== 'm-over') closeAll(); }));
    $('again').onclick = newRun;
    document.querySelectorAll('[data-dir]').forEach(b => b.onclick = () => {
      const [dx, dy] = b.dataset.dir.split(',').map(Number); doAction({ type: 'move', dx, dy });
    });
    document.querySelector('[data-wait]').onclick = () => doAction({ type: 'wait' });

    const KEYMAP = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0], w: [0, -1], s: [0, 1], a: [-1, 0], d: [1, 0] };
    window.addEventListener('keydown', (e) => {
      if (e.target && /^(TEXTAREA|INPUT)$/.test(e.target.tagName)) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;   // 不搶瀏覽器快捷鍵
      const overOpen = $('m-over').classList.contains('open');
      if (e.key === 'Escape') { if (!overOpen) closeAll(); return; }
      if (overOpen) { if (e.key === 'Enter') { e.preventDefault(); newRun(); } return; }
      if (document.querySelector('.modal.open')) return;   // 視窗開著時讓方向鍵捲動視窗
      const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      if (KEYMAP[k]) { e.preventDefault(); doAction({ type: 'move', dx: KEYMAP[k][0], dy: KEYMAP[k][1] }); }
      else if (k === ' ' || k === '.') { e.preventDefault(); doAction({ type: 'wait' }); }
      else if (/^[1-8]$/.test(k)) doAction({ type: 'use', index: Number(k) - 1 });
    });

    // 在畫面上滑動也能移動
    let start = null;
    cv.addEventListener('pointerdown', (e) => { start = { x: e.clientX, y: e.clientY }; cv.setPointerCapture(e.pointerId); });
    cv.addEventListener('pointercancel', () => { start = null; });
    cv.addEventListener('pointerup', (e) => {
      if (!start) return;
      const dx = e.clientX - start.x, dy = e.clientY - start.y; start = null;
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 24) return;
      if (Math.abs(dx) > Math.abs(dy)) doAction({ type: 'move', dx: Math.sign(dx), dy: 0 });
      else doAction({ type: 'move', dx: 0, dy: Math.sign(dy) });
    });
    window.addEventListener('resize', resize);
  }

  boot();
})();
