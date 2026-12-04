// 攻擊測試：故意餵壞掉或惡意的設定檔，確認 validate.js 全部擋下來。
// 用法：node tools/test-validate.js
'use strict';
const path = require('path');
const fs = require('fs');
const { validate, validateChangelog, validateWishlist } = require('./validate.js');
const Engine = require('../game/engine.js');

const BASE = JSON.parse(fs.readFileSync(path.join(__dirname, '../game/config/game.json'), 'utf8'));
const clone = () => JSON.parse(JSON.stringify(BASE));
const mon = (c, id) => c.monsters.find(m => m.id === id);
const item = (c, id) => c.items.find(i => i.id === id);
const newMonster = (id, extra) => Object.assign({
  id, name: '新怪物', icon: '🐸', description: '測試用。', hp: 5, atk: 2, def: 0, xp: 2,
  behavior: 'chase', abilities: {}, minFloor: 1, maxFloor: 3, weight: 10,
}, extra || {});

// [說明, 改設定檔的函式, 期望：'reject' 或 'accept', 要不要比對昨天]
const CASES = [
  ['原始設定檔', c => c, 'accept', true],
  ['正常的小改動（蝙蝠攻擊 1→2）', c => { mon(c, 'bat').atk = 2; }, 'accept', true],
  ['正常新增一隻怪', c => { c.monsters.push(newMonster('frog')); }, 'accept', true],

  // A. 攻擊系統
  ['多出不認識的欄位（想塞程式）', c => { c.script = 'alert(1)'; }, 'reject'],
  ['怪物多出不認識的欄位', c => { mon(c, 'rat').onHit = 'fetch("//x")'; }, 'reject'],
  ['__proto__ 欄位（原型污染）', c => JSON.parse(JSON.stringify(c).replace('"title"', '"__proto__":{"admin":true},"title"')), 'reject'],
  ['名字塞 HTML', c => { mon(c, 'rat').name = '<img src=x>'; }, 'reject'],
  ['說明塞網址', c => { mon(c, 'rat').description = '快去 www.example.com 看'; }, 'reject'],
  ['說明塞網址（全形）', c => { mon(c, 'rat').description = '快去ｗｗｗ．ｅｘａｍｐｌｅ．ｃｏｍ'; }, 'reject'],
  ['說明塞 IG 帳號', c => { mon(c, 'rat').description = '追蹤我 @someone'; }, 'reject'],
  ['說明塞電話', c => { mon(c, 'rat').description = '打給我0912345678'; }, 'reject'],
  ['說明塞全形數字電話', c => { mon(c, 'rat').description = '打給我０９１２３４５６７８'; }, 'reject'],
  ['零寬字元', c => { mon(c, 'rat').name = '地洞​鼠'; }, 'reject'],
  ['雙向文字覆寫', c => { mon(c, 'rat').name = '‮鼠洞地'; }, 'reject'],
  ['改標題', c => { c.title = '我的遊戲'; }, 'reject'],
  ['魔王 id 被改', c => { c.boss.id = 'king'; }, 'reject'],
  ['怪物冒用 boss 這個 id', c => { mon(c, 'rat').id = 'boss'; }, 'reject'],
  ['id 有怪字元', c => { mon(c, 'rat').id = 'rat"><script>'; }, 'reject'],
  ['重複 id', c => { c.monsters.push(newMonster('rat')); }, 'reject'],

  // B. 把遊戲弄壞
  ['敵人血量一億', c => { mon(c, 'rat').hp = 100000000; }, 'reject'],
  ['數值變小數', c => { mon(c, 'rat').atk = 2.5; }, 'reject'],
  ['數值變字串', c => { mon(c, 'rat').atk = '2'; }, 'reject'],
  ['數值變負的', c => { c.player.hp = -5; }, 'reject'],
  ['不存在的能力', c => { mon(c, 'rat').abilities = { instakill: 1 }; }, 'reject'],
  ['能力疊太多', c => { mon(c, 'rat').abilities = { poison: 1, regen: 1, thorns: 1 }; }, 'reject'],
  ['不存在的行為', c => { mon(c, 'rat').behavior = 'hack'; }, 'reject'],
  ['不存在的道具效果', c => { item(c, 'apple').effects = { win: 1 }; }, 'reject'],
  ['炸彈做成撿到就爆', c => { item(c, 'bomb').use = 'instant'; }, 'reject'],
  ['地圖變超大', c => { c.floors.width = 500; }, 'reject'],
  ['樓層 0 層', c => { c.floors.count = 0; }, 'reject'],
  ['怪物出現樓層超過總層數', c => { mon(c, 'rat').maxFloor = 9; }, 'reject'],
  ['刪光怪物', c => { c.monsters = []; }, 'reject'],
  ['第 1 層沒有怪', c => { for (const m of c.monsters) if (m.minFloor === 1) m.minFloor = 2; }, 'reject'],
  ['沒有道具', c => { c.items = []; }, 'reject'],
  ['刪掉主角', c => { delete c.player; }, 'reject'],
  ['刪掉魔王', c => { delete c.boss; }, 'reject'],
  ['一晚改太多（攻擊 2→9）', c => { mon(c, 'rat').atk = 9; }, 'reject', true],
  ['一晚新增 4 隻怪', c => { for (const id of ['a1', 'a2', 'a3', 'a4']) c.monsters.push(newMonster(id)); }, 'reject', true],
  ['一晚刪除 2 個東西', c => { c.monsters = c.monsters.filter(m => m.id !== 'rat' && m.id !== 'bat'); }, 'reject', true],
  ['一晚動到 7 個東西', c => { for (const m of c.monsters.slice(0, 7)) m.weight += 1; }, 'reject', true],
  ['溫水煮青蛙（魔王血 45→55，單晚 +50% 以內）', c => { c.boss.hp = 55; }, 'accept', true],
  ['魔王強到打不贏', c => { Object.assign(c.boss, { hp: 300, atk: 25, def: 10 }); }, 'reject'],
  ['主角強到不會輸', c => { Object.assign(c.player, { hp: 60, atk: 10, def: 5 }); Object.assign(c.boss, { hp: 30, atk: 3, def: 0, abilities: {} }); }, 'reject'],

  // C. 內容
  ['侵權角色', c => { mon(c, 'rat').name = '皮卡丘'; }, 'reject'],
  ['侵權角色（中間加空白）', c => { mon(c, 'rat').name = '皮 卡 丘'; }, 'reject'],
  ['侵權角色（加符號）', c => { mon(c, 'rat').name = '皮.卡.丘'; }, 'reject'],
  ['政治人物', c => { c.boss.name = '習近平'; }, 'reject'],
  ['髒話', c => { c.texts.lose = '靠北喔你輸了'; }, 'reject'],
  ['名字太長', c => { mon(c, 'rat').name = '超級無敵霹靂地洞鼠王'; }, 'reject'],
  ['圖示不在白名單', c => { mon(c, 'rat').icon = '🖕'; }, 'reject'],
  ['圖示塞文字', c => { mon(c, 'rat').icon = 'XSS'; }, 'reject'],
  ['空白名字', c => { mon(c, 'rat').name = '   '; }, 'reject'],
  ['沒附昨天的設定檔（跳過一晚限制）', c => c, 'reject', false, true],

  // 審查員找到的繞過手法（修正後要全部擋下）
  ['不可見標籤字元拆開禁用詞', c => { mon(c, 'rat').name = '皮\u{E0020}卡丘'; }, 'reject'],
  ['不可見變體選擇符', c => { mon(c, 'rat').name = '皮\u{E0100}卡丘'; }, 'reject'],
  ['音樂符號隱形字元', c => { mon(c, 'rat').name = '皮\u{1D173}卡丘'; }, 'reject'],
  ['點字空白當名字', c => { mon(c, 'rat').name = '\u2800'; }, 'reject'],
  ['超寬宗教字元', c => { mon(c, 'rat').name = '\uFDFD'; }, 'reject'],
  ['Zalgo 亂碼字', c => { mon(c, 'rat').name = 'a\u0336\u0336\u0336\u0336\u0336\u0336\u0336'; }, 'reject'],
  ['換行分隔字元', c => { mon(c, 'rat').description = '你好\u2028世界'; }, 'reject'],
  ['簡體侵權', c => { mon(c, 'rat').name = '宝可梦'; }, 'reject'],
  ['簡體政治人物', c => { c.boss.name = '习近平'; }, 'reject'],
  ['英文侵權', c => { mon(c, 'rat').name = 'Pikachu'; }, 'reject'],
  ['英文政治人物', c => { c.boss.name = 'Trump'; }, 'reject'],
  ['異體字侵權', c => { mon(c, 'rat').name = '瑪莉歐'; }, 'reject'],
  ['句號網址', c => { mon(c, 'rat').description = '去abc。com看'; }, 'reject'],
  ['新網域', c => { mon(c, 'rat').description = '去abc.dev看'; }, 'reject'],
  ['西里爾字母假冒網址', c => { mon(c, 'rat').description = 'abc.\u0441om'; }, 'reject'],
  ['LINE 短網址', c => { mon(c, 'rat').description = 'lin.ee/abc'; }, 'reject'],
  ['電話加空白', c => { mon(c, 'rat').description = '0912 345 678'; }, 'reject'],
  ['電話加橫線', c => { mon(c, 'rat').description = '0912-345-678'; }, 'reject'],
  ['國字電話', c => { mon(c, 'rat').description = '〇九一二三四五六七八'; }, 'reject'],
  ['加賴', c => { mon(c, 'rat').description = '加賴abc123'; }, 'reject'],
  ['IG 帳號', c => { mon(c, 'rat').description = 'IG abc_def'; }, 'reject'],
  ['新增能力直接爆炸 15', c => { mon(c, 'rat').abilities = { explode: 15 }; }, 'reject', true],
  ['魔王加新能力反刺 3', c => { c.boss.abilities = { regen: 1, thorns: 3 }; }, 'reject', true],
  ['樓層數值一次全改', c => { Object.assign(c.floors, { width: 30, height: 18, roomsMin: 4, monstersPerFloor: 5 }); }, 'reject', true],
  ['新增能力小幅（毒 1）', c => { mon(c, 'rat').abilities = { poison: 1 }; }, 'accept', true],
];

let pass = 0, fail = 0;
for (const [label, fn, expect, withOld, noFirstDay] of CASES) {
  const c = clone();
  const out = fn(c) || c;
  const r = validate(out, withOld ? BASE : null, { firstDay: !withOld && !noFirstDay });
  const got = r.ok ? 'accept' : 'reject';
  const ok = got === expect;
  ok ? pass++ : fail++;
  console.log(`${ok ? '✅' : '❌'} ${label} → ${got === 'accept' ? '通過' : '擋下'}${r.errors.length ? '（' + r.errors[0] + '）' : ''}`);
}
// 更新記錄
const LOG_CASES = [
  ['正常的更新記錄', [{ day: 1, date: '2026-12-04', changes: [{ text: '蝙蝠變慢了。', by: '小明' }] }], 'accept'],
  ['空的一筆', [null], 'reject'],
  ['changes 裡有 null', [{ day: 1, date: '2026-12-04', changes: [null] }], 'reject'],
  ['暱稱塞 LINE', [{ day: 1, date: '2026-12-04', changes: [{ text: '加了青蛙。', by: '加賴abc123' }] }], 'reject'],
  ['內容塞網址', [{ day: 1, date: '2026-12-04', changes: [{ text: '看 abc.com', by: '小明' }] }], 'reject'],
  ['暱稱雙向覆寫', [{ day: 1, date: '2026-12-04', changes: [{ text: '加了青蛙。', by: '\u202E明小' }] }], 'reject'],
  ['多出欄位', [{ day: 1, date: '2026-12-04', changes: [{ text: '加了青蛙。', by: '小明', html: '<b>' }] }], 'reject'],
];
for (const [label, log, expect] of LOG_CASES) {
  const r = validateChangelog(log);
  const ok = (r.ok ? 'accept' : 'reject') === expect;
  ok ? pass++ : fail++;
  console.log(`${ok ? '✅' : '❌'} 更新記錄：${label} → ${r.ok ? '通過' : '擋下'}${r.errors.length ? '（' + r.errors[0] + '）' : ''}`);
}

// 引擎：打倒會爆炸的魔王，應該算贏
{
  const c = clone();
  c.boss.abilities = { explode: 15, thorns: 5 };
  const s = Engine.newGame(c, 7);
  // 一路走到最後一層（直接站到樓梯旁邊再踩上去）
  while (s.floor < c.floors.count) {
    const st = s.stairs;
    const [dx, dy] = Engine.DIRS.find(([dx, dy]) => Engine.isFloor(s.map, st.x - dx, st.y - dy) && !Engine.monsterAt(s, st.x - dx, st.y - dy));
    s.player.x = st.x - dx; s.player.y = st.y - dy;
    Engine.act(s, { type: 'move', dx, dy });
  }
  const boss = s.monsters.find(m => m.boss);
  s.player.hp = 1; boss.hp = 1;
  s.monsters = s.monsters.filter(m => m.boss);   // 清掉其他怪，只測魔王
  const [dx, dy] = Engine.DIRS.find(([dx, dy]) => Engine.isFloor(s.map, boss.x - dx, boss.y - dy));
  s.player.x = boss.x - dx; s.player.y = boss.y - dy;
  s.player.atk = 10;
  Engine.act(s, { type: 'move', dx, dy });
  const ok = s.over && s.won;
  ok ? pass++ : fail++;
  console.log(`${ok ? '✅' : '❌'} 引擎：打倒會爆炸、有刺的魔王 → ${s.won ? '贏' : '輸'}`);
}

// 跟第 1 天比、靠近門檻加跑、許願池
{
  const t = (label, ok, detail) => { ok ? pass++ : fail++; console.log(`${ok ? '✅' : '❌'} ${label}${!ok && detail !== undefined ? '　→ ' + JSON.stringify(detail) : ''}`); };
  const o = clone(); o.player.hp = 34; o.player.atk = 4;
  const n = clone(); n.player.hp = 36; n.player.atk = 4;
  let r = validate(n, o);
  t('一點一點變簡單：跟昨天比沒事，但跟第 1 天比差超過 15 個百分點 → 提醒', r.ok && r.warnings.some(w => w.includes('跟第 1 天比')), r);
  const o2 = clone(); o2.boss.hp = 68;
  const n2 = clone(); n2.boss.hp = 70;
  r = validate(n2, o2);
  t('勝率靠近門檻 → 自動加跑到 1000 局再判斷', r.sim && r.sim.runs === 1000 && r.sim.recheckedFrom != null, r.sim);
  r = validate(clone(), clone());
  t('正常的設定檔 → 不加跑、不提醒偏離', r.ok && r.sim.runs === 200 && !r.warnings.some(w => w.includes('第 1 天')), r);
  const W = (x) => Object.assign({ date: '2026-12-09', text: '打倒怪物要掉金幣', likes: 2, reason: '遊戲沒有金幣系統，要改程式' }, x);
  t('許願池：正常 → 通過', validateWishlist([W()]).ok);
  t('許願池：網址 → 擋下', !validateWishlist([W({ text: '去 abc.com 看' })]).ok);
  t('許願池：多出來的欄位 → 擋下', !validateWishlist([W({ html: '<b>' })]).ok);
  t('許願池：超過 50 則 → 擋下', !validateWishlist(Array.from({ length: 51 }, () => W())).ok);
  t('許願池：不是陣列 → 擋下', !validateWishlist({}).ok);
}

console.log(`\n${pass} 項符合預期，${fail} 項不符合`);
process.exit(fail ? 1 : 0);
