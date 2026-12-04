// 一起做遊戲：伺服器（Cloudflare Worker）
// 負責 Google 登入、收意見、按讚。遊戲畫面本身是 game/ 裡的靜態檔案。
// 這個檔案 AI 不能改。
import textcheck from '../tools/textcheck.js';
import limits from '../tools/limits.json' with { type: 'json' };

const checkText = textcheck.makeChecker(limits.blockedWords);
const tidy = textcheck.tidy;

const IDEA_MAX = 30;                 // 意見最多 30 字
const NICK_MAX = limits.text.nicknameMax;
const LIKE_WAIT_DAYS = 3;            // 新帳號滿 3 天才能按讚
const IP_ACCOUNTS_PER_DAY = 3;       // 同一個 IP 一天最多 3 個帳號的讚會被計入
const SESSION_DAYS = 30;
const IP_KEEP_DAYS = 30;             // IP 雜湊保存 30 天
const LIST_MAX = 200;
const BODY_MAX = 8192;
const PROPOSAL_MAX = 256 * 1024;      // 提案（含整份設定檔）最多 256KB
const EXPORT_MAX = 200;               // 每晚最多交 200 則給 AI
const COOKIE = '__Host-sid';         // __Host- 開頭：只能由這個網站自己設定，子網域改不了
const DAY_MS = 86400000;
const GOOGLE_ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];
const GOOGLE_JWKS = 'https://www.googleapis.com/oauth2/v3/certs';

// ---------- 小工具 ----------
const now = () => Date.now();
// 台灣日期 YYYY-MM-DD（改版以台灣午夜為準）
const taipeiDay = (t) => new Date((t ?? now()) + 8 * 3600000).toISOString().slice(0, 10);
// 台灣時間「12/07 14:32」
const taipeiTime = (t) => { const s = new Date(t + 8 * 3600000).toISOString(); return `${s.slice(5, 7)}/${s.slice(8, 10)} ${s.slice(11, 16)}`; };

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...extra,
    },
  });
}
const fail = (status, error) => json({ error }, status);

const b64urlToBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const b64urlToJson = (s) => JSON.parse(new TextDecoder().decode(b64urlToBytes(s)));
function randomHex(bytes) {
  const a = crypto.getRandomValues(new Uint8Array(bytes));
  return [...a].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function sha256Hex(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// ---------- Google 登入：驗證 ID token ----------
let jwksCache = null;
async function getJwks(env, refresh) {
  if (env.TEST_JWKS && env.ALLOW_TEST_KEYS === 'yes') return env.TEST_JWKS;   // 只有本機測試會用到，兩個都要設才有效
  if (jwksCache && jwksCache.exp > now() && !(refresh && now() - jwksCache.at > 60000)) return jwksCache.keys;
  const res = await fetch(GOOGLE_JWKS);
  if (!res.ok) throw new Error('jwks');
  const body = await res.json();
  const m = /max-age=(\d+)/.exec(res.headers.get('cache-control') || '');
  jwksCache = { keys: body.keys, at: now(), exp: now() + Math.min(Number(m && m[1]) || 3600, 86400) * 1000 };
  return body.keys;
}

async function verifyGoogleToken(token, env) {
  if (typeof token !== 'string' || token.length > 4096) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let header, payload;
  try { header = b64urlToJson(parts[0]); payload = b64urlToJson(parts[1]); } catch { return null; }
  const isObj = (o) => o && typeof o === 'object' && !Array.isArray(o);
  if (!isObj(header) || !isObj(payload)) return null;
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') return null;
  let jwk = (await getJwks(env)).find(k => k.kid === header.kid);
  if (!jwk) jwk = (await getJwks(env, true)).find(k => k.kid === header.kid);   // Google 換金鑰時重新抓一次
  if (!jwk || jwk.kty !== 'RSA') return null;
  try {
    const key = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlToBytes(parts[2]),
      new TextEncoder().encode(parts[0] + '.' + parts[1]));
    if (!ok) return null;
  } catch { return null; }
  const t = Math.floor(now() / 1000);
  if (!GOOGLE_ISSUERS.includes(payload.iss)) return null;
  if (payload.aud !== env.GOOGLE_CLIENT_ID) return null;
  if (typeof payload.exp !== 'number' || payload.exp < t - 60) return null;
  if (typeof payload.iat !== 'number' || payload.iat > t + 300) return null;
  if (typeof payload.sub !== 'string' || !/^\d{1,64}$/.test(payload.sub)) return null;
  return payload;
}

// ---------- 工作階段 ----------
function readCookie(request, name) {
  const raw = request.headers.get('cookie') || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}
const sessionCookie = (token, maxAge) =>
  `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

async function currentUser(request, env) {
  const token = readCookie(request, COOKIE);
  if (!token || !/^[0-9a-f]{64}$/.test(token)) return null;
  const row = await env.DB.prepare(
    `SELECT u.id, u.nickname, u.created_at, u.banned FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`).bind(await sha256Hex(token), now()).first();
  return row || null;
}

// ---------- IP 雜湊（每天換鹽，隔天鹽刪掉就還原不回來） ----------
// IPv6 一個人通常就有一整段（/64）位址，所以只看前 64 位元，不然換個位址就是新的 IP
function ipKey(raw) {
  let ip = String(raw).trim().toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (mapped) return mapped[1];
  if (!ip.includes(':')) return ip;
  ip = ip.split('%')[0];
  let groups;
  if (ip.includes('::')) {
    const [h, t] = ip.split('::');
    const head = h ? h.split(':') : [], tail = t ? t.split(':') : [];
    groups = [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail];
  } else groups = ip.split(':');
  return groups.slice(0, 4).map(g => g.padStart(4, '0')).join(':') + '::/64';
}
async function ipHash(request, env) {
  const raw = request.headers.get('cf-connecting-ip');
  if (!raw) return null;
  const ip = ipKey(raw);
  const day = taipeiDay();
  let row = await env.DB.prepare('SELECT salt FROM salts WHERE day = ?').bind(day).first();
  if (!row) {
    await env.DB.prepare('INSERT OR IGNORE INTO salts (day, salt) VALUES (?, ?)').bind(day, randomHex(32)).run();
    row = await env.DB.prepare('SELECT salt FROM salts WHERE day = ?').bind(day).first();
  }
  return sha256Hex(row.salt + '|' + ip);
}

// ---------- API ----------
function meView(user, postedToday) {
  if (!user) return { loggedIn: false, day: taipeiDay() };
  const likeFrom = user.created_at + LIKE_WAIT_DAYS * DAY_MS;
  return {
    loggedIn: true, day: taipeiDay(), nickname: user.nickname, banned: !!user.banned,
    canLike: !user.banned && now() >= likeFrom, canLikeFrom: taipeiTime(likeFrom), postedToday,
  };
}
async function postedToday(env, user) {
  if (!user) return false;
  return !!(await env.DB.prepare('SELECT 1 FROM ideas WHERE user_id = ? AND day = ?').bind(user.id, taipeiDay()).first());
}
async function readJson(request, max = BODY_MAX) {
  if (!(request.headers.get('content-type') || '').includes('application/json')) return null;
  if (Number(request.headers.get('content-length') || 0) > max) return null;
  if (!request.body) return null;
  // 邊讀邊算，超過上限就停，不會先把整包讀進記憶體
  const reader = request.body.getReader(); const chunks = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { try { await reader.cancel(); } catch { } return null; }
    chunks.push(value);
  }
  const buf = new Uint8Array(size); let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  const text = new TextDecoder().decode(buf);
  try { const v = JSON.parse(text); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; }
}

async function login(request, env) {
  const body = await readJson(request);
  const payload = body && await verifyGoogleToken(body.credential, env);
  if (!payload) return fail(401, 'Google 登入驗證失敗，請再試一次。');
  let user = await env.DB.prepare('SELECT id, nickname, created_at, banned FROM users WHERE google_sub = ?').bind(payload.sub).first();
  // 新帳號：給一個沒人用過的預設暱稱（撞名就換一個再試）
  for (let i = 0; !user && i < 8; i++) {
    const nickname = '冒險者' + String(Math.floor(10000 + Math.random() * 90000));
    await env.DB.prepare('INSERT OR IGNORE INTO users (google_sub, nickname, created_at) VALUES (?, ?, ?)').bind(payload.sub, nickname, now()).run();
    user = await env.DB.prepare('SELECT id, nickname, created_at, banned FROM users WHERE google_sub = ?').bind(payload.sub).first();
  }
  if (!user) return fail(503, '登入人太多了，請再試一次。');
  // 同一個帳號同時只能在一個地方登入：新登入會把舊的登出
  const token = randomHex(32);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id),
    env.DB.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .bind(await sha256Hex(token), user.id, now(), now() + SESSION_DAYS * DAY_MS),
  ]);
  return json(meView(user, await postedToday(env, user)), 200, { 'set-cookie': sessionCookie(token, SESSION_DAYS * 86400) });
}

async function logout(request, env) {
  const token = readCookie(request, COOKIE);
  if (token && /^[0-9a-f]{64}$/.test(token)) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256Hex(token)).run();
  return json({ loggedIn: false }, 200, { 'set-cookie': sessionCookie('', 0) });
}

// 會讓人以為是別人或是官方的暱稱
const NICK_RESERVED = /^冒險者\s*\d+$|[（(]\s*你\s*[)）]|營運|管理|官方|客服|系統|版主|admin|staff|\bgm\b|\bmod\b|claude|\bai\b/i;

async function setNickname(request, env, user) {
  if (user.banned) return fail(403, '這個帳號已被停權。');
  const body = await readJson(request);
  const nick = body && typeof body.nickname === 'string' ? tidy(body.nickname) : '';
  if (nick === user.nickname) return json(meView(user, await postedToday(env, user)));
  const problem = checkText(nick, NICK_MAX);
  if (problem) return fail(400, `暱稱${problem}`);
  if (NICK_RESERVED.test(nick.normalize('NFKC'))) return fail(400, '這個暱稱容易讓人誤會是別人或官方，換一個吧。');
  const res = await env.DB.prepare('UPDATE OR IGNORE users SET nickname = ? WHERE id = ?').bind(nick, user.id).run();
  if (!res.meta.changes) return fail(409, '這個暱稱已經有人用了。');
  return json(meView({ ...user, nickname: nick }, await postedToday(env, user)));
}

async function deleteAccount(env, user) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM likes WHERE user_id = ?').bind(user.id),
    env.DB.prepare('DELETE FROM likes WHERE idea_id IN (SELECT id FROM ideas WHERE user_id = ?)').bind(user.id),
    env.DB.prepare('DELETE FROM ideas WHERE user_id = ?').bind(user.id),
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id),
    env.DB.prepare('DELETE FROM users WHERE id = ?').bind(user.id),
  ]);
  return json({ loggedIn: false, deleted: true }, 200, { 'set-cookie': sessionCookie('', 0) });
}

// 哪些讚計票：每次都重新算，不在按讚當下決定（避免同時按讚鑽漏洞，收回讚也會讓出名額）
// 同一個 IP（雜湊）當天最早按讚的 3 個帳號才計票；停權帳號的讚不計；沒有 IP 的不計
const COUNTED = `
  WITH firsts AS (
    SELECT l.user_id, l.ip_hash, MIN(l.created_at) AS t
    FROM likes l JOIN ideas i ON i.id = l.idea_id JOIN users lu ON lu.id = l.user_id
    WHERE i.day = ? AND l.ip_hash IS NOT NULL AND lu.banned = 0
    GROUP BY l.user_id, l.ip_hash),
  ok AS (
    SELECT user_id, ip_hash FROM (
      SELECT user_id, ip_hash, ROW_NUMBER() OVER (PARTITION BY ip_hash ORDER BY t, user_id) AS rn FROM firsts)
    WHERE rn <= ${IP_ACCOUNTS_PER_DAY})`;

async function listIdeas(env, user) {
  const day = taipeiDay(), me = user ? user.id : -1;
  const { results } = await env.DB.prepare(
    `${COUNTED}
     SELECT i.id, i.text, u.nickname, i.user_id,
            (SELECT COUNT(*) FROM likes l JOIN ok ON ok.user_id = l.user_id AND ok.ip_hash = l.ip_hash WHERE l.idea_id = i.id) AS likes,
            EXISTS (SELECT 1 FROM likes l WHERE l.idea_id = i.id AND l.user_id = ?) AS liked,
            EXISTS (SELECT 1 FROM likes l JOIN ok ON ok.user_id = l.user_id AND ok.ip_hash = l.ip_hash
                    WHERE l.idea_id = i.id AND l.user_id = ?) AS liked_counted
     FROM ideas i JOIN users u ON u.id = i.user_id
     WHERE i.day = ? AND u.banned = 0
     ORDER BY likes DESC, i.created_at ASC LIMIT ?`).bind(day, me, me, day, LIST_MAX).all();
  return json({
    day,
    ideas: results.map(r => ({ id: r.id, text: r.text, nickname: r.nickname, likes: r.likes, liked: !!r.liked,
      likedCounted: !!r.liked_counted, mine: !!user && r.user_id === user.id })),
  });
}

async function postIdea(request, env, user) {
  if (user.banned) return fail(403, '這個帳號已被停權。');
  const body = await readJson(request);
  const text = body && typeof body.text === 'string' ? tidy(body.text) : '';
  const problem = checkText(text, IDEA_MAX);
  if (problem) return fail(400, `意見${problem}`);
  // 帳號剛好同時被刪掉的話，不會留下沒有主人的意見
  const res = await env.DB.prepare(
    `INSERT OR IGNORE INTO ideas (user_id, day, text, created_at, ip_hash)
     SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM users WHERE id = ? AND banned = 0)`)
    .bind(user.id, taipeiDay(), text, now(), await ipHash(request, env), user.id).run();
  if (!res.meta.changes) return fail(409, '你今天已經提過意見了，明天再來！');
  return json({ ok: true });
}

async function like(request, env, user, ideaId, on) {
  if (user.banned) return fail(403, '這個帳號已被停權。');
  const idea = await env.DB.prepare(
    'SELECT i.id, i.user_id, i.day FROM ideas i JOIN users u ON u.id = i.user_id WHERE i.id = ? AND u.banned = 0').bind(ideaId).first();
  if (!idea || idea.day !== taipeiDay()) return fail(404, '找不到這則意見（只能對今天的意見按讚）。');
  if (!on) {
    await env.DB.prepare('DELETE FROM likes WHERE idea_id = ? AND user_id = ?').bind(ideaId, user.id).run();
    return json({ ok: true });
  }
  if (now() < user.created_at + LIKE_WAIT_DAYS * DAY_MS) return fail(403, `新帳號要等到 ${taipeiTime(user.created_at + LIKE_WAIT_DAYS * DAY_MS)}（台灣時間）才能按讚。`);
  if (idea.user_id === user.id) return fail(400, '不能幫自己的意見按讚。');
  // 讚一律收下；計不計票在列表和每晚統計時才算（見 COUNTED）
  await env.DB.prepare(
    `INSERT OR IGNORE INTO likes (idea_id, user_id, created_at, ip_hash)
     SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM ideas WHERE id = ?) AND EXISTS (SELECT 1 FROM users WHERE id = ?)`)
    .bind(ideaId, user.id, now(), await ipHash(request, env), ideaId, user.id).run();
  return json({ ok: true });
}

// ---------- 每晚流程用的管理 API（用密鑰，不用登入） ----------
async function adminRole(request, env) {
  const m = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.get('authorization') || '');
  if (!m) return null;
  const row = await env.DB.prepare('SELECT role FROM admin_tokens WHERE token_hash = ?').bind(await sha256Hex(m[1])).first();
  return row ? row.role : null;
}
const isDay = (d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);
const daysAgo = (n) => taipeiDay(now() - n * DAY_MS);

async function handleAdmin(request, env, url) {
  const role = await adminRole(request, env);
  if (!role) return fail(401, '密鑰不對。');
  const day = url.searchParams.get('day');
  const path = url.pathname, method = request.method;

  // AI：拿某一天（已經結束的那天）讚數前 200 的意見。只有文字、讚數、暱稱，沒有帳號代號和 IP
  if (path === '/api/admin/ideas' && method === 'GET' && role === 'ai') {
    if (!isDay(day) || day >= taipeiDay() || day < daysAgo(7)) return fail(400, '只能拿過去 7 天內、已經結束的那一天。');
    const { results } = await env.DB.prepare(
      `${COUNTED}
       SELECT i.text, u.nickname,
              (SELECT COUNT(*) FROM likes l JOIN ok ON ok.user_id = l.user_id AND ok.ip_hash = l.ip_hash WHERE l.idea_id = i.id) AS likes
       FROM ideas i JOIN users u ON u.id = i.user_id
       WHERE i.day = ? AND u.banned = 0
       ORDER BY likes DESC, i.created_at ASC LIMIT ?`).bind(day, day, EXPORT_MAX).all();
    return json({ day, ideas: results.map((r, i) => ({ rank: i + 1, text: r.text, likes: r.likes, nickname: r.nickname })) });
  }

  // AI：送提案。這裡只檢查大小和格式，真正的檢查在 GitHub 上用 main 的程式跑
  if (path === '/api/admin/proposal' && method === 'POST' && role === 'ai') {
    const body = await readJson(request, PROPOSAL_MAX);
    if (!body || !isDay(body.day) || body.day >= taipeiDay() || body.day < daysAgo(2)) return fail(400, '提案格式不對（day 要是昨天或前天）。');
    if (!body.config || typeof body.config !== 'object' || !Array.isArray(body.changes) || !Array.isArray(body.wishlist)) return fail(400, '提案缺少 config、changes 或 wishlist。');
    await env.DB.prepare('INSERT OR REPLACE INTO proposals (day, body, created_at) VALUES (?, ?, ?)').bind(body.day, JSON.stringify(body), now()).run();
    return json({ ok: true, day: body.day });
  }

  // GitHub 機器人：讀提案
  if (path === '/api/admin/proposal' && method === 'GET' && role === 'bot') {
    if (!isDay(day)) return fail(400, '要指定 day。');
    const row = await env.DB.prepare('SELECT body FROM proposals WHERE day = ?').bind(day).first();
    if (!row) return fail(404, '這天沒有提案。');
    return new Response(row.body, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
  }
  return fail(403, '這把密鑰不能做這件事。');
}

async function handleApi(request, env) {
  const url = new URL(request.url);
  const method = request.method;
  // 管理 API 不用 cookie，用密鑰，所以不受跨站請求影響，也不檢查來源
  if (url.pathname.startsWith('/api/admin/')) return handleAdmin(request, env, url);
  // 擋跨站請求：會改資料的請求，一定要從自己的網站送出
  if (method !== 'GET') {
    const origin = request.headers.get('origin');
    if (!origin || origin !== url.origin) return fail(403, '不允許的來源。');
  }
  const path = url.pathname;
  if (path === '/api/login' && method === 'POST') return login(request, env);
  if (path === '/api/logout' && method === 'POST') return logout(request, env);

  const user = await currentUser(request, env);
  if (path === '/api/me' && method === 'GET') return json(meView(user, await postedToday(env, user)));
  if (path === '/api/ideas' && method === 'GET') return listIdeas(env, user);

  const m = /^\/api\/ideas\/(\d{1,12})\/like$/.exec(path);
  const route =
    path === '/api/me' && method === 'PUT' ? 'nickname' :
    path === '/api/me' && method === 'DELETE' ? 'delete' :
    path === '/api/ideas' && method === 'POST' ? 'idea' :
    m && (method === 'POST' || method === 'DELETE') ? 'like' : null;
  if (!route) return fail(404, '找不到這個功能。');
  if (!user) return fail(401, '請先登入。');
  if (route === 'nickname') return setNickname(request, env, user);
  if (route === 'delete') return deleteAccount(env, user);
  if (route === 'idea') return postIdea(request, env, user);
  return like(request, env, user, Number(m[1]), method === 'POST');
}

// 每天清理（台灣時間 00:05）：過期的登入、昨天以前的鹽、30 天前的 IP 雜湊
async function cleanup(env) {
  const t = now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(t),
    env.DB.prepare('DELETE FROM salts WHERE day < ?').bind(taipeiDay(t)),
    env.DB.prepare('UPDATE ideas SET ip_hash = NULL WHERE ip_hash IS NOT NULL AND created_at < ?').bind(t - IP_KEEP_DAYS * DAY_MS),
    env.DB.prepare('UPDATE likes SET ip_hash = NULL WHERE ip_hash IS NOT NULL AND created_at < ?').bind(t - IP_KEEP_DAYS * DAY_MS),
    env.DB.prepare('DELETE FROM proposals WHERE created_at < ?').bind(t - 30 * DAY_MS),
  ]);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      return await handleApi(request, env);
    } catch (e) {
      console.error(e && e.stack || e);
      return fail(500, '伺服器出了點問題，請稍後再試。');
    }
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(cleanup(env));
  },
};

// 給本機測試用
export { taipeiDay, cleanup, ipKey, COUNTED };
