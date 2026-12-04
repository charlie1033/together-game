// 一起做遊戲：伺服器（Cloudflare Worker）
// 負責 Google 登入、收意見、按讚。遊戲畫面本身是 game/ 裡的靜態檔案。
// 這個檔案 AI 不能改。
import textcheck from '../tools/textcheck.js';
import limits from '../tools/limits.json' with { type: 'json' };

const checkText = textcheck.makeChecker(limits.blockedWords);

const IDEA_MAX = 30;                 // 意見最多 30 字
const NICK_MAX = limits.text.nicknameMax;
const LIKE_WAIT_DAYS = 3;            // 新帳號滿 3 天才能按讚
const IP_ACCOUNTS_PER_DAY = 3;       // 同一個 IP 一天最多 3 個帳號的讚會被計入
const SESSION_DAYS = 30;
const IP_KEEP_DAYS = 30;             // IP 雜湊保存 30 天
const SALT_KEEP_DAYS = 2;            // 每天換一次的鹽，2 天後刪掉，之後雜湊就還原不回 IP
const LIST_MAX = 200;
const DAY_MS = 86400000;
const GOOGLE_ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];
const GOOGLE_JWKS = 'https://www.googleapis.com/oauth2/v3/certs';

// ---------- 小工具 ----------
const now = () => Date.now();
// 台灣日期 YYYY-MM-DD（改版以台灣午夜為準）
const taipeiDay = (t) => new Date((t ?? now()) + 8 * 3600000).toISOString().slice(0, 10);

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
async function getJwks(env) {
  if (env.TEST_JWKS) return env.TEST_JWKS;                 // 只有本機測試會用到
  if (jwksCache && jwksCache.exp > now()) return jwksCache.keys;
  const res = await fetch(GOOGLE_JWKS);
  if (!res.ok) throw new Error('jwks');
  const body = await res.json();
  const m = /max-age=(\d+)/.exec(res.headers.get('cache-control') || '');
  jwksCache = { keys: body.keys, exp: now() + Math.min(Number(m && m[1]) || 3600, 86400) * 1000 };
  return body.keys;
}

async function verifyGoogleToken(token, env) {
  if (typeof token !== 'string' || token.length > 4096) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let header, payload;
  try { header = b64urlToJson(parts[0]); payload = b64urlToJson(parts[1]); } catch { return null; }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') return null;
  const jwk = (await getJwks(env)).find(k => k.kid === header.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlToBytes(parts[2]),
    new TextEncoder().encode(parts[0] + '.' + parts[1]));
  if (!ok) return null;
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
  `sid=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

async function currentUser(request, env) {
  const token = readCookie(request, 'sid');
  if (!token || !/^[0-9a-f]{64}$/.test(token)) return null;
  const row = await env.DB.prepare(
    `SELECT u.id, u.nickname, u.created_at, u.banned FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`).bind(await sha256Hex(token), now()).first();
  return row || null;
}

// ---------- IP 雜湊（每天換鹽，2 天後鹽刪掉就還原不回來） ----------
async function ipHash(request, env) {
  const ip = request.headers.get('cf-connecting-ip');
  if (!ip) return null;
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
    canLike: !user.banned && now() >= likeFrom, canLikeFrom: taipeiDay(likeFrom), postedToday,
  };
}
async function postedToday(env, user) {
  if (!user) return false;
  return !!(await env.DB.prepare('SELECT 1 FROM ideas WHERE user_id = ? AND day = ?').bind(user.id, taipeiDay()).first());
}
async function readJson(request) {
  if (!(request.headers.get('content-type') || '').includes('application/json')) return null;
  const text = await request.text();
  if (text.length > 8192) return null;
  try { const v = JSON.parse(text); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; }
}

async function login(request, env) {
  const body = await readJson(request);
  const payload = body && await verifyGoogleToken(body.credential, env);
  if (!payload) return fail(401, 'Google 登入驗證失敗，請再試一次。');
  let user = await env.DB.prepare('SELECT id, nickname, created_at, banned FROM users WHERE google_sub = ?').bind(payload.sub).first();
  if (!user) {
    const nickname = '冒險者' + String(Math.floor(1000 + Math.random() * 9000));
    await env.DB.prepare('INSERT OR IGNORE INTO users (google_sub, nickname, created_at) VALUES (?, ?, ?)').bind(payload.sub, nickname, now()).run();
    user = await env.DB.prepare('SELECT id, nickname, created_at, banned FROM users WHERE google_sub = ?').bind(payload.sub).first();
  }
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
  const token = readCookie(request, 'sid');
  if (token && /^[0-9a-f]{64}$/.test(token)) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256Hex(token)).run();
  return json({ loggedIn: false }, 200, { 'set-cookie': sessionCookie('', 0) });
}

async function setNickname(request, env, user) {
  const body = await readJson(request);
  const nick = body && typeof body.nickname === 'string' ? body.nickname.trim() : '';
  const problem = checkText(nick, NICK_MAX);
  if (problem) return fail(400, `暱稱${problem}`);
  await env.DB.prepare('UPDATE users SET nickname = ? WHERE id = ?').bind(nick, user.id).run();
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

async function listIdeas(env, user) {
  const { results } = await env.DB.prepare(
    `SELECT i.id, i.text, u.nickname, i.user_id,
            (SELECT COUNT(*) FROM likes l WHERE l.idea_id = i.id AND l.counted = 1) AS likes,
            EXISTS (SELECT 1 FROM likes l WHERE l.idea_id = i.id AND l.user_id = ?) AS liked
     FROM ideas i JOIN users u ON u.id = i.user_id
     WHERE i.day = ? ORDER BY likes DESC, i.created_at ASC LIMIT ?`).bind(user ? user.id : -1, taipeiDay(), LIST_MAX).all();
  return json({
    day: taipeiDay(),
    ideas: results.map(r => ({ id: r.id, text: r.text, nickname: r.nickname, likes: r.likes, liked: !!r.liked, mine: !!user && r.user_id === user.id })),
  });
}

async function postIdea(request, env, user) {
  if (user.banned) return fail(403, '這個帳號已被停權。');
  const body = await readJson(request);
  const text = body && typeof body.text === 'string' ? body.text.trim() : '';
  const problem = checkText(text, IDEA_MAX);
  if (problem) return fail(400, `意見${problem}`);
  const res = await env.DB.prepare('INSERT OR IGNORE INTO ideas (user_id, day, text, created_at, ip_hash) VALUES (?, ?, ?, ?, ?)')
    .bind(user.id, taipeiDay(), text, now(), await ipHash(request, env)).run();
  if (!res.meta.changes) return fail(409, '你今天已經提過意見了，明天再來！');
  return json({ ok: true });
}

async function like(request, env, user, ideaId, on) {
  if (user.banned) return fail(403, '這個帳號已被停權。');
  const idea = await env.DB.prepare('SELECT id, user_id, day FROM ideas WHERE id = ?').bind(ideaId).first();
  if (!idea || idea.day !== taipeiDay()) return fail(404, '找不到這則意見（只能對今天的意見按讚）。');
  if (!on) {
    await env.DB.prepare('DELETE FROM likes WHERE idea_id = ? AND user_id = ?').bind(ideaId, user.id).run();
    return json({ ok: true });
  }
  if (now() < user.created_at + LIKE_WAIT_DAYS * DAY_MS) return fail(403, `新帳號要等到 ${taipeiDay(user.created_at + LIKE_WAIT_DAYS * DAY_MS)} 才能按讚。`);
  if (idea.user_id === user.id) return fail(400, '不能幫自己的意見按讚。');
  // 同一個 IP 今天已經有 3 個「其他」帳號按過讚 → 這個讚照收，但不計票，留給營運者看
  const ip = await ipHash(request, env);
  let counted = 1;
  if (ip) {
    const since = now() - DAY_MS;
    const row = await env.DB.prepare(
      'SELECT COUNT(DISTINCT user_id) AS n FROM likes WHERE ip_hash = ? AND created_at > ? AND user_id != ?').bind(ip, since, user.id).first();
    if (row.n >= IP_ACCOUNTS_PER_DAY) counted = 0;
  }
  await env.DB.prepare('INSERT OR IGNORE INTO likes (idea_id, user_id, created_at, ip_hash, counted) VALUES (?, ?, ?, ?, ?)')
    .bind(ideaId, user.id, now(), ip, counted).run();
  return json({ ok: true });
}

async function handleApi(request, env) {
  const url = new URL(request.url);
  const method = request.method;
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

// 每天清理：過期的登入、2 天前的鹽、30 天前的 IP 雜湊
async function cleanup(env) {
  const t = now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(t),
    env.DB.prepare('DELETE FROM salts WHERE day < ?').bind(taipeiDay(t - SALT_KEEP_DAYS * DAY_MS)),
    env.DB.prepare('UPDATE ideas SET ip_hash = NULL WHERE ip_hash IS NOT NULL AND created_at < ?').bind(t - IP_KEEP_DAYS * DAY_MS),
    env.DB.prepare('UPDATE likes SET ip_hash = NULL WHERE ip_hash IS NOT NULL AND created_at < ?').bind(t - IP_KEEP_DAYS * DAY_MS),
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
export { taipeiDay, cleanup };
