-- 一起做遊戲：資料庫結構（Cloudflare D1）
-- 刻意不存 Email、不存真實姓名、不存原始 IP。
-- 編號用 AUTOINCREMENT：刪掉的帳號編號不會被下一個人拿到。
-- 外鍵 ON DELETE CASCADE：刪帳號時，登入、意見、讚一定跟著消失（D1 預設會檢查外鍵）。

CREATE TABLE IF NOT EXISTS users (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  google_sub  TEXT    NOT NULL UNIQUE,      -- Google 給的帳號代號（一串數字），不是 Email
  nickname    TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  banned      INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS users_nickname ON users(nickname COLLATE NOCASE);  -- 暱稱不能撞名

CREATE TABLE IF NOT EXISTS sessions (
  token_hash  TEXT    PRIMARY KEY,          -- 只存登入憑證的雜湊
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS ideas (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day         TEXT    NOT NULL,             -- 台灣日期 YYYY-MM-DD
  text        TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  ip_hash     TEXT,                         -- 30 天後清空
  UNIQUE (user_id, day)                     -- 每人每天 1 則
);
CREATE INDEX IF NOT EXISTS ideas_day ON ideas(day);

-- 讚是否計票不存在這裡，每次都重新算：同一個 IP 當天最早按讚的 3 個帳號才計票
CREATE TABLE IF NOT EXISTS likes (
  idea_id     INTEGER NOT NULL REFERENCES ideas(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  ip_hash     TEXT,                         -- 30 天後清空
  PRIMARY KEY (idea_id, user_id)
);
CREATE INDEX IF NOT EXISTS likes_ip ON likes(ip_hash, created_at);
CREATE INDEX IF NOT EXISTS likes_user ON likes(user_id);

CREATE TABLE IF NOT EXISTS salts (
  day         TEXT    PRIMARY KEY,          -- 每天一個新的鹽，隔天就刪除
  salt        TEXT    NOT NULL
);

-- 每晚流程用的密鑰（只存雜湊）。role = 'ai'：拿意見、送提案；role = 'bot'：GitHub 機器人讀提案
CREATE TABLE IF NOT EXISTS admin_tokens (
  role        TEXT    PRIMARY KEY,
  token_hash  TEXT    NOT NULL,
  created_at  INTEGER NOT NULL
);

-- 每晚 AI 送來的提案，等 GitHub 機器人來拿
CREATE TABLE IF NOT EXISTS proposals (
  day         TEXT    PRIMARY KEY,          -- 意見的日期（台灣）
  body        TEXT    NOT NULL,
  created_at  INTEGER NOT NULL
);
