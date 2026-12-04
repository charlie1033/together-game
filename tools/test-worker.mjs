// 伺服器測試：用記憶體裡的 SQLite 假裝 D1、用自己產生的金鑰假裝 Google，
// 測試登入、意見、按讚的規則，以及各種偽造與攻擊。
// 用法：node tools/test-worker.mjs
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker, { cleanup, taipeiDay, ipKey } from '../worker/index.js';

const SCHEMA = readFileSync(new URL('../worker/schema.sql', import.meta.url), 'utf8');
const ORIGIN = 'https://game.test';
const CLIENT_ID = 'test-client.apps.googleusercontent.com';

// ---------- 假 D1 ----------
function makeD1() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');   // D1 預設會檢查外鍵
  db.exec(SCHEMA);
  const prepare = (sql) => {
    let params = [];
    const s = {
      bind(...p) { params = p; return s; },
      async first() { return db.prepare(sql).get(...params) ?? null; },
      async all() { return { results: db.prepare(sql).all(...params) }; },
      async run() { const r = db.prepare(sql).run(...params); return { meta: { changes: Number(r.changes) } }; },
    };
    return s;
  };
  return {
    raw: db,
    prepare,
    async batch(list) {
      db.exec('BEGIN');
      try { const out = []; for (const s of list) out.push(await s.run()); db.exec('COMMIT'); return out; }
      catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  };
}

// ---------- 假 Google ----------
const b64url = (bytes) => Buffer.from(bytes).toString('base64url');
async function makeKey(kid) {
  const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return { kid, privateKey: pair.privateKey, jwk: { kty: jwk.kty, n: jwk.n, e: jwk.e, kid, alg: 'RS256', use: 'sig' } };
}
async function sign(key, payload, headerOverride) {
  const header = { alg: 'RS256', kid: key.kid, typ: 'JWT', ...headerOverride };
  const h = b64url(JSON.stringify(header)), p = b64url(JSON.stringify(payload));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key.privateKey, new TextEncoder().encode(h + '.' + p));
  return `${h}.${p}.${b64url(new Uint8Array(sig))}`;
}
const t = () => Math.floor(Date.now() / 1000);
const goodPayload = (sub, extra) => ({ iss: 'https://accounts.google.com', aud: CLIENT_ID, sub, iat: t(), exp: t() + 3600, ...extra });

// ---------- 呼叫伺服器 ----------
const assetsHits = [];
function makeEnv(db, jwks) {
  return {
    DB: db, GOOGLE_CLIENT_ID: CLIENT_ID, TEST_JWKS: jwks, ALLOW_TEST_KEYS: 'yes',
    ASSETS: { fetch: async (req) => { assetsHits.push(new URL(req.url).pathname); return new Response('asset'); } },
  };
}
async function call(env, method, path, { body, cookie, origin = ORIGIN, ip = '1.2.3.4', contentType = 'application/json', auth } = {}) {
  const headers = {};
  if (auth) headers.authorization = 'Bearer ' + auth;
  if (ip) headers['cf-connecting-ip'] = ip;
  if (origin) headers.origin = origin;
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = contentType;
  const res = await worker.fetch(new Request(ORIGIN + path, { method, headers, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) }), env);
  const setCookie = res.headers.get('set-cookie');
  const sid = setCookie && /__Host-sid=([^;]*)/.exec(setCookie)[1];
  let data = null; try { data = await res.json(); } catch { }
  return { status: res.status, data, sid, setCookie, headers: res.headers };
}

// ---------- 測試 ----------
let pass = 0, fail = 0;
function check(label, cond, detail) {
  cond ? pass++ : fail++;
  console.log(`${cond ? '✅' : '❌'} ${label}${!cond && detail !== undefined ? '　→ ' + JSON.stringify(detail) : ''}`);
}

const key = await makeKey('k1');
const evilKey = await makeKey('k1');     // 同一個 kid，不同金鑰（偽造簽章）
const db = makeD1();
const env = makeEnv(db, [key.jwk]);
const loginAs = async (sub, opts) => (await call(env, 'POST', '/api/login', { body: { credential: await sign(key, goodPayload(sub)) }, ...opts }));
const ageAccount = (sub, days) => db.raw.prepare('UPDATE users SET created_at = ? WHERE google_sub = ?').run(Date.now() - days * 86400000, sub);

// 登入
let r = await call(env, 'GET', '/api/me');
check('沒登入：顯示未登入', r.status === 200 && r.data.loggedIn === false, r);
r = await call(env, 'POST', '/api/login', { body: { credential: await sign(key, goodPayload('111')) }, origin: 'https://evil.test' });
check('從別的網站送登入請求 → 擋下', r.status === 403, r);
r = await call(env, 'POST', '/api/login', { body: { credential: await sign(key, goodPayload('111')) }, origin: null });
check('沒有來源的登入請求 → 擋下', r.status === 403, r);
r = await call(env, 'POST', '/api/login', { body: { credential: await sign(evilKey, goodPayload('111')) } });
check('偽造簽章 → 擋下', r.status === 401, r);
r = await call(env, 'POST', '/api/login', { body: { credential: await sign(key, goodPayload('111', { aud: 'other-app' })) } });
check('別的 App 的登入憑證 → 擋下', r.status === 401, r);
r = await call(env, 'POST', '/api/login', { body: { credential: await sign(key, goodPayload('111', { iss: 'https://evil.test' })) } });
check('不是 Google 發的憑證 → 擋下', r.status === 401, r);
r = await call(env, 'POST', '/api/login', { body: { credential: await sign(key, goodPayload('111', { exp: t() - 3600 })) } });
check('過期憑證 → 擋下', r.status === 401, r);
{
  const p = goodPayload('111');
  const forged = b64url(JSON.stringify({ alg: 'none', kid: 'k1' })) + '.' + b64url(JSON.stringify(p)) + '.';
  r = await call(env, 'POST', '/api/login', { body: { credential: forged } });
  check('不簽章的憑證（alg: none）→ 擋下', r.status === 401, r);
}
r = await call(env, 'POST', '/api/login', { body: { credential: await sign(key, goodPayload('111'), { kid: 'nope' }) } });
check('不認識的金鑰 → 擋下', r.status === 401, r);
r = await call(env, 'POST', '/api/login', { body: { credential: 'x'.repeat(5000) } });
check('超長垃圾憑證 → 擋下', r.status === 401, r);
r = await call(env, 'POST', '/api/login', { body: '{bad json' });
check('壞掉的 JSON → 擋下', r.status === 401, r);

const a = await loginAs('111');
check('正常登入成功', a.status === 200 && a.data.loggedIn && /^[0-9a-f]{64}$/.test(a.sid), a);
check('登入 cookie 是 HttpOnly、Secure、SameSite', /HttpOnly/.test(a.setCookie) && /Secure/.test(a.setCookie) && /SameSite=Lax/.test(a.setCookie), a.setCookie);
check('預設暱稱不是真名', /^冒險者\d{5}$/.test(a.data.nickname), a.data);
check('登入 cookie 用 __Host- 開頭', /^__Host-sid=/.test(a.setCookie), a.setCookie);
{
  const row = db.raw.prepare('SELECT * FROM users').get();
  check('資料庫沒有存 Email、名字', !JSON.stringify(row).includes('@') && Object.keys(row).join() === 'id,google_sub,nickname,created_at,banned', row);
  const ses = db.raw.prepare('SELECT token_hash FROM sessions').get();
  check('資料庫只存登入憑證的雜湊，不存原值', ses.token_hash !== a.sid, ses);
}
const A = `__Host-sid=${a.sid}`;
r = await call(env, 'GET', '/api/me', { cookie: A });
check('帶 cookie 會認得是誰', r.data.loggedIn && r.data.canLike === false, r.data);
r = await call(env, 'GET', '/api/me', { cookie: '__Host-sid=' + 'f'.repeat(64) });
check('亂猜的 cookie → 當作沒登入', r.data.loggedIn === false, r.data);
r = await call(env, 'GET', '/api/me', { cookie: "__Host-sid=' OR 1=1 --" });
check('cookie 塞 SQL → 當作沒登入', r.data.loggedIn === false, r.data);

const a2 = await loginAs('111');
r = await call(env, 'GET', '/api/me', { cookie: A });
check('同帳號在別處登入 → 舊的自動登出', r.data.loggedIn === false, r.data);
const A2 = `__Host-sid=${a2.sid}`;

// 意見
r = await call(env, 'POST', '/api/ideas', { body: { text: '蝙蝠太煩了' } });
check('沒登入不能提意見', r.status === 401, r);
r = await call(env, 'POST', '/api/ideas', { body: { text: '蝙蝠太煩了' }, cookie: A2, origin: 'https://evil.test' });
check('從別的網站代送意見（CSRF）→ 擋下', r.status === 403, r);
r = await call(env, 'POST', '/api/ideas', { body: { text: '一'.repeat(31) }, cookie: A2 });
check('31 字 → 擋下', r.status === 400, r);
for (const [label, text] of [['網址', '快去 abc.com 看'], ['電話', '0912 345 678'], ['LINE', '加賴abc'], ['HTML', '<b>蝙蝠</b>'], ['侵權', '加皮卡丘'], ['零寬字元', '蝙​蝠'], ['空白', '   ']]) {
  r = await call(env, 'POST', '/api/ideas', { body: { text }, cookie: A2 });
  check(`意見含${label} → 擋下`, r.status === 400, r);
}
r = await call(env, 'POST', '/api/ideas', { body: { text: 5 }, cookie: A2 });
check('意見不是文字 → 擋下', r.status === 400, r);
r = await call(env, 'POST', '/api/ideas', { body: { text: '蝙蝠太煩了' }, cookie: A2, contentType: 'text/plain' });
check('不是 JSON 格式送來 → 擋下', r.status === 400, r);
r = await call(env, 'POST', '/api/ideas', { body: { text: '蝙蝠太煩了，讓牠慢一點' }, cookie: A2 });
check('正常意見 → 收下', r.status === 200, r);
r = await call(env, 'POST', '/api/ideas', { body: { text: '再一則' }, cookie: A2 });
check('同一天第二則 → 擋下', r.status === 409, r);
{
  const row = db.raw.prepare('SELECT ip_hash FROM ideas').get();
  check('IP 只存雜湊', row.ip_hash && !row.ip_hash.includes('1.2.3.4') && /^[0-9a-f]{64}$/.test(row.ip_hash), row);
}

// 按讚
const b = await loginAs('222'); const B = `__Host-sid=${b.sid}`;
const ideaId = (await call(env, 'GET', '/api/ideas', { cookie: B })).data.ideas[0].id;
r = await call(env, 'POST', `/api/ideas/${ideaId}/like`, { cookie: B });
check('新帳號不能按讚', r.status === 403, r);
ageAccount('222', 4);
r = await call(env, 'POST', `/api/ideas/${ideaId}/like`, { cookie: B, origin: 'https://evil.test' });
check('從別的網站代按讚（CSRF）→ 擋下', r.status === 403, r);
r = await call(env, 'POST', `/api/ideas/${ideaId}/like`, { cookie: B });
check('滿 3 天可以按讚', r.status === 200, r);
r = await call(env, 'POST', `/api/ideas/${ideaId}/like`, { cookie: B });
r = await call(env, 'GET', '/api/ideas', { cookie: B });
check('重複按讚只算一次', r.data.ideas[0].likes === 1 && r.data.ideas[0].liked === true, r.data);
ageAccount('111', 4);
r = await call(env, 'POST', `/api/ideas/${ideaId}/like`, { cookie: A2 });
check('不能幫自己按讚', r.status === 400, r);
r = await call(env, 'DELETE', `/api/ideas/${ideaId}/like`, { cookie: B });
r = await call(env, 'GET', '/api/ideas');
check('收回讚', r.data.ideas[0].likes === 0, r.data);
check('列表不會洩漏帳號編號', !('user_id' in r.data.ideas[0]) && r.data.ideas[0].mine === false, r.data.ideas[0]);
r = await call(env, 'POST', '/api/ideas/999/like', { cookie: B });
check('不存在的意見 → 404', r.status === 404, r);
r = await call(env, 'POST', '/api/ideas/abc/like', { cookie: B });
check('意見編號亂打 → 404', r.status === 404, r);

// 同一個 IP 開很多帳號刷讚
for (let i = 0; i < 5; i++) {
  const s = await loginAs('9' + i, { ip: '5.5.5.5' }); ageAccount('9' + i, 4);
  await call(env, 'POST', `/api/ideas/${ideaId}/like`, { cookie: `__Host-sid=${s.sid}`, ip: '5.5.5.5' });
}
r = await call(env, 'GET', '/api/ideas');
check('同一 IP 5 個帳號按讚 → 只算 3 個', r.data.ideas[0].likes === 3, r.data.ideas[0]);
check('不計票的讚也有留下記錄給營運者看', db.raw.prepare('SELECT COUNT(*) AS n FROM likes WHERE idea_id = ?').get(ideaId).n === 5);
{
  const late = await loginAs('94', { ip: '5.5.5.5' });   // 第 5 個帳號
  r = await call(env, 'GET', '/api/ideas', { cookie: `__Host-sid=${late.sid}` });
  check('沒計票的人會知道自己的讚沒計入', r.data.ideas[0].liked === true && r.data.ideas[0].likedCounted === false, r.data.ideas[0]);
  const first = await loginAs('90', { ip: '5.5.5.5' });
  await call(env, 'DELETE', `/api/ideas/${ideaId}/like`, { cookie: `__Host-sid=${first.sid}`, ip: '5.5.5.5' });
  r = await call(env, 'GET', '/api/ideas');
  check('前面的人收回讚 → 名額讓出來，還是算 3 個', r.data.ideas[0].likes === 3, r.data.ideas[0]);
}

// 第二則意見，測 IPv6、同時按讚、沒有 IP
const c = await loginAs('333'); ageAccount('333', 4);
await call(env, 'POST', '/api/ideas', { body: { text: '想要會飛的蘑菇' }, cookie: `__Host-sid=${c.sid}` });
const idea2 = (await call(env, 'GET', '/api/ideas')).data.ideas.find(i => i.text === '想要會飛的蘑菇').id;
for (let i = 1; i <= 6; i++) {
  const s = await loginAs('6' + i, { ip: `2001:db8:1:2::${i}` }); ageAccount('6' + i, 4);
  await call(env, 'POST', `/api/ideas/${idea2}/like`, { cookie: `__Host-sid=${s.sid}`, ip: `2001:db8:1:2::${i}` });
}
r = await call(env, 'GET', '/api/ideas');
check('IPv6 同一段（/64）換 6 個位址按讚 → 只算 3 個', r.data.ideas.find(i => i.id === idea2).likes === 3, r.data.ideas);
{
  const subs = ['71', '72', '73', '74', '75', '76'];
  const ss = [];
  for (const sub of subs) { ss.push(await loginAs(sub, { ip: '7.7.7.7' })); ageAccount(sub, 4); }
  await Promise.all(ss.map(x => call(env, 'POST', `/api/ideas/${idea2}/like`, { cookie: `__Host-sid=${x.sid}`, ip: '7.7.7.7' })));
  r = await call(env, 'GET', '/api/ideas');
  check('同一 IP 6 個帳號「同時」按讚 → 還是只算 3 個', r.data.ideas.find(i => i.id === idea2).likes === 6, r.data.ideas);
  const n = await loginAs('77', { ip: null }); ageAccount('77', 4);
  await call(env, 'POST', `/api/ideas/${idea2}/like`, { cookie: `__Host-sid=${n.sid}`, ip: null });
  r = await call(env, 'GET', '/api/ideas');
  check('沒有 IP 的讚 → 不計票', r.data.ideas.find(i => i.id === idea2).likes === 6, r.data.ideas);
}
check('IPv6 只看前 64 位元', ipKey('2001:db8:1:2::1') === ipKey('2001:0db8:0001:0002:ffff:1:2:3') && ipKey('2001:db8:1:3::1') !== ipKey('2001:db8:1:2::1'));
check('IPv4 原樣、IPv4 對應的 IPv6 當 IPv4', ipKey('1.2.3.4') === '1.2.3.4' && ipKey('::ffff:1.2.3.4') === '1.2.3.4');

// 昨天的意見不能再按讚
db.raw.prepare("INSERT INTO ideas (user_id, day, text, created_at) VALUES (1, '2000-01-01', '舊意見', 0)").run();
const oldId = db.raw.prepare("SELECT id FROM ideas WHERE day = '2000-01-01'").get().id;
r = await call(env, 'POST', `/api/ideas/${oldId}/like`, { cookie: B });
check('昨天的意見不能按讚', r.status === 404, r);
r = await call(env, 'GET', '/api/ideas');
check('列表只顯示今天的意見', r.data.ideas.every(i => i.text !== '舊意見'), r.data);

// 暱稱
r = await call(env, 'PUT', '/api/me', { body: { nickname: '皮卡丘' }, cookie: B });
check('暱稱含禁用詞 → 擋下', r.status === 400, r);
r = await call(env, 'PUT', '/api/me', { body: { nickname: '超級無敵長的暱稱名字好長' + '喔' }, cookie: B });
check('暱稱超過 12 字 → 擋下', r.status === 400, r);
r = await call(env, 'PUT', '/api/me', { body: { nickname: '小飛俠' }, cookie: B });
check('正常暱稱 → 改好', r.status === 200 && r.data.nickname === '小飛俠', r);
for (const nick of ['營運者', '管理員小明', '冒險者12345', '小明（你）', 'Admin']) {
  r = await call(env, 'PUT', '/api/me', { body: { nickname: nick }, cookie: `__Host-sid=${c.sid}` });
  check(`冒充用的暱稱「${nick}」→ 擋下`, r.status === 400, r);
}
r = await call(env, 'PUT', '/api/me', { body: { nickname: '小飛俠' }, cookie: `__Host-sid=${c.sid}` });
check('跟別人一樣的暱稱 → 擋下', r.status === 409, r);
await call(env, 'PUT', '/api/me', { body: { nickname: 'Bob' }, cookie: `__Host-sid=${c.sid}` });
r = await call(env, 'PUT', '/api/me', { body: { nickname: 'bob' }, cookie: B });
check('只差大小寫的暱稱 → 也算撞名', r.status === 409, r);

// 停權
db.raw.prepare("UPDATE users SET banned = 1 WHERE google_sub = '222'").run();
r = await call(env, 'POST', `/api/ideas/${ideaId}/like`, { cookie: B });
check('停權帳號不能按讚', r.status === 403, r);
r = await call(env, 'POST', '/api/ideas', { body: { text: '我要提意見' }, cookie: B });
check('停權帳號不能提意見', r.status === 403, r);
r = await call(env, 'PUT', '/api/me', { body: { nickname: '改名逃走' }, cookie: B });
check('停權帳號不能改暱稱', r.status === 403, r);
{
  const bIdea = db.raw.prepare("INSERT INTO ideas (user_id, day, text, created_at) SELECT id, ?, '停權的人的意見', 0 FROM users WHERE google_sub = '222'").run(taipeiDay());
  r = await call(env, 'GET', '/api/ideas');
  check('停權帳號的意見不會出現在列表', r.data.ideas.every(i => i.text !== '停權的人的意見'), r.data);
  r = await call(env, 'POST', `/api/ideas/${bIdea.lastInsertRowid}/like`, { cookie: `__Host-sid=${c.sid}` });
  check('停權帳號的意見不能按讚', r.status === 404, r);
}

// 文字：全形英數字自動換成一般的；看起來像一般字的特殊字元擋掉
{
  const d = await loginAs('444');
  r = await call(env, 'POST', '/api/ideas', { body: { text: '①號蝙蝠' }, cookie: `__Host-sid=${d.sid}` });
  check('意見含 ① 這種特殊字元 → 擋下', r.status === 400, r);
  r = await call(env, 'POST', '/api/ideas', { body: { text: '㍿'.repeat(30) }, cookie: `__Host-sid=${d.sid}` });
  check('會被展開成好幾個字的字元 → 擋下', r.status === 400, r);
  r = await call(env, 'POST', '/api/ideas', { body: { text: '０９１２/３４５/６７８' }, cookie: `__Host-sid=${d.sid}` });
  check('全形數字電話用斜線隔開 → 擋下', r.status === 400, r);
  r = await call(env, 'POST', '/api/ideas', { body: { text: '　ｈｐ加５　' }, cookie: `__Host-sid=${d.sid}` });
  const stored = db.raw.prepare("SELECT text FROM ideas WHERE user_id = (SELECT id FROM users WHERE google_sub = '444')").get();
  check('全形英數字和全形空白 → 換成一般的再存', r.status === 200 && stored && stored.text === 'hp加5', stored);
}

// 壞掉的憑證要回 401，不是 500
{
  const nullHeader = b64url('null') + '.' + b64url(JSON.stringify(goodPayload('1'))) + '.x';
  r = await call(env, 'POST', '/api/login', { body: { credential: nullHeader } });
  check('憑證標頭是 null → 401', r.status === 401, r);
  const ecEnv = makeEnv(db, [{ kty: 'EC', kid: 'k1', crv: 'P-256', x: 'x', y: 'y' }]);
  r = await call(ecEnv, 'POST', '/api/login', { body: { credential: await sign(key, goodPayload('1')) } });
  check('不是 RSA 的金鑰 → 401', r.status === 401, r);
  r = await call(env, 'POST', '/api/login', { body: JSON.stringify({ credential: 'a', pad: 'x'.repeat(9000) }) });
  check('超過 8KB 的請求 → 不處理', r.status === 401, r);
  const noFlag = makeEnv(db, [key.jwk]); delete noFlag.ALLOW_TEST_KEYS;
  const origFetch = globalThis.fetch; let fetched = false;
  globalThis.fetch = async () => { fetched = true; return new Response(JSON.stringify({ keys: [] }), { headers: { 'cache-control': 'max-age=60' } }); };
  r = await call(noFlag, 'POST', '/api/login', { body: { credential: await sign(key, goodPayload('1')) } });
  globalThis.fetch = origFetch;
  check('沒有開測試旗標時，測試金鑰無效（改去問 Google）', r.status === 401 && fetched, r);
}

// 刪除帳號
r = await call(env, 'DELETE', '/api/me', { cookie: A2, origin: 'https://evil.test' });
check('從別的網站代刪帳號（CSRF）→ 擋下', r.status === 403, r);
r = await call(env, 'DELETE', '/api/me', { cookie: A2 });
check('刪除帳號', r.status === 200 && r.data.deleted, r);
const deletedId = db.raw.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'users'").get().seq;
check('帳號、意見、讚、登入記錄全部刪掉',
  db.raw.prepare("SELECT COUNT(*) AS n FROM users WHERE google_sub = '111'").get().n === 0 &&
  db.raw.prepare('SELECT COUNT(*) AS n FROM ideas WHERE user_id = 1').get().n === 0 &&
  db.raw.prepare('SELECT COUNT(*) AS n FROM likes WHERE idea_id = ?').get(ideaId).n === 0 &&
  db.raw.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = 1').get().n === 0);
{
  const n = await loginAs('555');
  const id = db.raw.prepare("SELECT id FROM users WHERE google_sub = '555'").get().id;
  check('新帳號不會拿到被刪掉帳號的編號', id > deletedId && id !== 1, { id, deletedId });
  db.raw.prepare("INSERT INTO ideas (user_id, day, text, created_at) VALUES (?, '2000-01-03', '孤兒測試', 0)").run(id);
  db.raw.prepare('DELETE FROM users WHERE id = ?').run(id);
  check('直接刪帳號 → 資料庫也會連帶刪掉意見和登入', !db.raw.prepare("SELECT 1 FROM ideas WHERE text = '孤兒測試'").get() && !db.raw.prepare('SELECT 1 FROM sessions WHERE user_id = ?').get(id));
}

// 清理
db.raw.prepare("INSERT INTO salts (day, salt) VALUES ('2000-01-01', 'old')").run();
db.raw.prepare('INSERT OR IGNORE INTO salts (day, salt) VALUES (?, ?)').run(taipeiDay(Date.now() - 86400000), 'yesterday');
db.raw.prepare("INSERT INTO ideas (user_id, day, text, created_at, ip_hash) VALUES (2, '2000-01-02', '很舊', 0, 'abc')").run();
await cleanup(env);
check('每天清理：舊的鹽刪掉', !db.raw.prepare("SELECT 1 FROM salts WHERE day = '2000-01-01'").get());
check('每天清理：昨天的鹽也刪掉（只留今天的）', !db.raw.prepare('SELECT 1 FROM salts WHERE day = ?').get(taipeiDay(Date.now() - 86400000)));
check('每天清理：30 天前的 IP 雜湊清空', db.raw.prepare("SELECT ip_hash FROM ideas WHERE day = '2000-01-02'").get().ip_hash === null);
check('每天清理：今天的鹽還在', !!db.raw.prepare('SELECT 1 FROM salts WHERE day = ?').get(taipeiDay()));

// 每晚流程的管理 API
{
  const hex = () => [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join('');
  const sha = async (x) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(x)))].map(b => b.toString(16).padStart(2, '0')).join('');
  const AI = hex(), BOT = hex();
  db.raw.prepare("INSERT INTO admin_tokens (role, token_hash, created_at) VALUES ('ai', ?, 0), ('bot', ?, 0)").run(await sha(AI), await sha(BOT));
  const y = taipeiDay(Date.now() - 86400000), today = taipeiDay();
  const u = db.raw.prepare("SELECT id FROM users WHERE google_sub = '333'").get().id;
  const ins = db.raw.prepare('INSERT INTO ideas (user_id, day, text, created_at, ip_hash) VALUES (?, ?, ?, 0, NULL) RETURNING id');
  const yIdea = ins.get(u, y, '昨天的意見').id;
  for (const sub of ['71', '72', '73', '74']) {
    const uid = db.raw.prepare('SELECT id FROM users WHERE google_sub = ?').get(sub).id;
    db.raw.prepare("INSERT INTO likes (idea_id, user_id, created_at, ip_hash) VALUES (?, ?, ?, 'samenet')").run(yIdea, uid, Date.now() - 86400000 + Number(sub));
  }
  r = await call(env, 'GET', `/api/admin/ideas?day=${y}`, { origin: null });
  check('管理 API：沒有密鑰 → 擋下', r.status === 401, r);
  r = await call(env, 'GET', `/api/admin/ideas?day=${y}`, { origin: null, auth: 'f'.repeat(64) });
  check('管理 API：亂猜的密鑰 → 擋下', r.status === 401, r);
  r = await call(env, 'GET', `/api/admin/ideas?day=${y}`, { origin: null, cookie: `__Host-sid=${c.sid}` });
  check('管理 API：一般玩家登入 cookie 沒用', r.status === 401, r);
  r = await call(env, 'GET', `/api/admin/ideas?day=${y}`, { origin: null, auth: AI });
  const yi = r.data && r.data.ideas.find(i => i.text === '昨天的意見');
  check('AI 拿得到昨天的意見，讚數一樣只算同網路前 3 個', r.status === 200 && yi && yi.likes === 3 && yi.rank >= 1, r.data);
  check('AI 拿到的資料沒有帳號代號、IP', r.data && Object.keys(r.data.ideas[0]).sort().join() === 'likes,nickname,rank,text', r.data && r.data.ideas[0]);
  check('AI 拿到的不含停權帳號的意見', r.data && r.data.ideas.every(i => i.text !== '停權的人的意見'));
  r = await call(env, 'GET', `/api/admin/ideas?day=${today}`, { origin: null, auth: AI });
  check('AI 不能拿今天（還在投票）的意見', r.status === 400, r);
  r = await call(env, 'GET', `/api/admin/ideas?day=${y}`, { origin: null, auth: BOT });
  check('機器人的密鑰不能拿意見', r.status === 403, r);
  const proposal = { day: y, config: { a: 1 }, changes: [], wishlist: [], report: [] };
  r = await call(env, 'POST', '/api/admin/proposal', { origin: null, auth: BOT, body: proposal });
  check('機器人的密鑰不能送提案', r.status === 403, r);
  r = await call(env, 'POST', '/api/admin/proposal', { origin: null, auth: AI, body: { ...proposal, day: today } });
  check('提案日期不能是今天', r.status === 400, r);
  r = await call(env, 'POST', '/api/admin/proposal', { origin: null, auth: AI, body: { ...proposal, pad: 'x'.repeat(300 * 1024) } });
  check('超過 256KB 的提案 → 擋下', r.status === 400, r);
  r = await call(env, 'POST', '/api/admin/proposal', { origin: null, auth: AI, body: proposal });
  check('AI 送提案', r.status === 200, r);
  r = await call(env, 'GET', `/api/admin/proposal?day=${y}`, { origin: null, auth: AI });
  check('AI 的密鑰不能讀提案', r.status === 403, r);
  r = await call(env, 'GET', `/api/admin/proposal?day=${y}`, { origin: null, auth: BOT });
  check('機器人讀得到提案', r.status === 200 && r.data && r.data.day === y, r);
  r = await call(env, 'GET', '/api/admin/proposal?day=2000-01-01', { origin: null, auth: BOT });
  check('沒有提案的那天 → 404', r.status === 404, r);
}

// 其他
r = await call(env, 'GET', '/api/nothing');
check('不存在的 API → 404', r.status === 404, r);
r = await call(env, 'GET', '/api/me');
check('API 回應不會被快取', r.headers.get('cache-control') === 'no-store');
await call(env, 'GET', '/index.html');
check('非 API 的網址交給靜態檔案', assetsHits.includes('/index.html'), assetsHits);

console.log(`\n${pass} 項符合預期，${fail} 項不符合`);
process.exit(fail ? 1 : 0);
