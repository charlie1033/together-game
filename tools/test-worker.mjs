// 伺服器測試：用記憶體裡的 SQLite 假裝 D1、用自己產生的金鑰假裝 Google，
// 測試登入、意見、按讚的規則，以及各種偽造與攻擊。
// 用法：node tools/test-worker.mjs
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker, { cleanup, taipeiDay } from '../worker/index.js';

const SCHEMA = readFileSync(new URL('../worker/schema.sql', import.meta.url), 'utf8');
const ORIGIN = 'https://game.test';
const CLIENT_ID = 'test-client.apps.googleusercontent.com';

// ---------- 假 D1 ----------
function makeD1() {
  const db = new DatabaseSync(':memory:');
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
    DB: db, GOOGLE_CLIENT_ID: CLIENT_ID, TEST_JWKS: jwks,
    ASSETS: { fetch: async (req) => { assetsHits.push(new URL(req.url).pathname); return new Response('asset'); } },
  };
}
async function call(env, method, path, { body, cookie, origin = ORIGIN, ip = '1.2.3.4', contentType = 'application/json' } = {}) {
  const headers = { 'cf-connecting-ip': ip };
  if (origin) headers.origin = origin;
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = contentType;
  const res = await worker.fetch(new Request(ORIGIN + path, { method, headers, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) }), env);
  const setCookie = res.headers.get('set-cookie');
  const sid = setCookie && /sid=([^;]*)/.exec(setCookie)[1];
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
check('預設暱稱不是真名', /^冒險者\d{4}$/.test(a.data.nickname), a.data);
{
  const row = db.raw.prepare('SELECT * FROM users').get();
  check('資料庫沒有存 Email、名字', !JSON.stringify(row).includes('@') && Object.keys(row).join() === 'id,google_sub,nickname,created_at,banned', row);
  const ses = db.raw.prepare('SELECT token_hash FROM sessions').get();
  check('資料庫只存登入憑證的雜湊，不存原值', ses.token_hash !== a.sid, ses);
}
const A = `sid=${a.sid}`;
r = await call(env, 'GET', '/api/me', { cookie: A });
check('帶 cookie 會認得是誰', r.data.loggedIn && r.data.canLike === false, r.data);
r = await call(env, 'GET', '/api/me', { cookie: 'sid=' + 'f'.repeat(64) });
check('亂猜的 cookie → 當作沒登入', r.data.loggedIn === false, r.data);
r = await call(env, 'GET', '/api/me', { cookie: "sid=' OR 1=1 --" });
check('cookie 塞 SQL → 當作沒登入', r.data.loggedIn === false, r.data);

const a2 = await loginAs('111');
r = await call(env, 'GET', '/api/me', { cookie: A });
check('同帳號在別處登入 → 舊的自動登出', r.data.loggedIn === false, r.data);
const A2 = `sid=${a2.sid}`;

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
const b = await loginAs('222'); const B = `sid=${b.sid}`;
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
  await call(env, 'POST', `/api/ideas/${ideaId}/like`, { cookie: `sid=${s.sid}`, ip: '5.5.5.5' });
}
r = await call(env, 'GET', '/api/ideas');
check('同一 IP 5 個帳號按讚 → 只算 3 個', r.data.ideas[0].likes === 3, r.data.ideas[0]);
check('不計票的讚有留下記錄給營運者看', db.raw.prepare('SELECT COUNT(*) AS n FROM likes WHERE counted = 0').get().n === 2);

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

// 停權
db.raw.prepare("UPDATE users SET banned = 1 WHERE google_sub = '222'").run();
r = await call(env, 'POST', `/api/ideas/${ideaId}/like`, { cookie: B });
check('停權帳號不能按讚', r.status === 403, r);
r = await call(env, 'POST', '/api/ideas', { body: { text: '我要提意見' }, cookie: B });
check('停權帳號不能提意見', r.status === 403, r);

// 刪除帳號
r = await call(env, 'DELETE', '/api/me', { cookie: A2, origin: 'https://evil.test' });
check('從別的網站代刪帳號（CSRF）→ 擋下', r.status === 403, r);
r = await call(env, 'DELETE', '/api/me', { cookie: A2 });
check('刪除帳號', r.status === 200 && r.data.deleted, r);
check('帳號、意見、讚、登入記錄全部刪掉',
  db.raw.prepare("SELECT COUNT(*) AS n FROM users WHERE google_sub = '111'").get().n === 0 &&
  db.raw.prepare('SELECT COUNT(*) AS n FROM ideas WHERE user_id = 1').get().n === 0 &&
  db.raw.prepare('SELECT COUNT(*) AS n FROM likes WHERE idea_id = ?').get(ideaId).n === 0 &&
  db.raw.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = 1').get().n === 0);

// 清理
db.raw.prepare("INSERT INTO salts (day, salt) VALUES ('2000-01-01', 'old')").run();
db.raw.prepare("INSERT INTO ideas (user_id, day, text, created_at, ip_hash) VALUES (2, '2000-01-02', '很舊', 0, 'abc')").run();
await cleanup(env);
check('每天清理：舊的鹽刪掉', !db.raw.prepare("SELECT 1 FROM salts WHERE day = '2000-01-01'").get());
check('每天清理：30 天前的 IP 雜湊清空', db.raw.prepare("SELECT ip_hash FROM ideas WHERE day = '2000-01-02'").get().ip_hash === null);
check('每天清理：今天的鹽還在', !!db.raw.prepare('SELECT 1 FROM salts WHERE day = ?').get(taipeiDay()));

// 其他
r = await call(env, 'GET', '/api/nothing');
check('不存在的 API → 404', r.status === 404, r);
r = await call(env, 'GET', '/api/me');
check('API 回應不會被快取', r.headers.get('cache-control') === 'no-store');
await call(env, 'GET', '/index.html');
check('非 API 的網址交給靜態檔案', assetsHits.includes('/index.html'), assetsHits);

console.log(`\n${pass} 項符合預期，${fail} 項不符合`);
process.exit(fail ? 1 : 0);
