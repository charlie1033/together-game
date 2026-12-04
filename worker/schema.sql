-- 一起做遊戲：資料庫結構（Cloudflare D1）
-- 刻意不存 Email、不存真實姓名、不存原始 IP。

CREATE TABLE IF NOT EXISTS users (
  id          INTEGER PRIMARY KEY,
  google_sub  TEXT    NOT NULL UNIQUE,      -- Google 給的帳號代號（一串數字），不是 Email
  nickname    TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  banned      INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash  TEXT    PRIMARY KEY,          -- 只存登入憑證的雜湊
  user_id     INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS ideas (
  id          INTEGER PRIMARY KEY,
  user_id     INTEGER NOT NULL,
  day         TEXT    NOT NULL,             -- 台灣日期 YYYY-MM-DD
  text        TEXT    NOT NULL,
  created_at  INTEGER NOT NULL,
  ip_hash     TEXT,                         -- 30 天後清空
  UNIQUE (user_id, day)                     -- 每人每天 1 則
);
CREATE INDEX IF NOT EXISTS ideas_day ON ideas(day);

CREATE TABLE IF NOT EXISTS likes (
  idea_id     INTEGER NOT NULL,
  user_id     INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  ip_hash     TEXT,                         -- 30 天後清空
  counted     INTEGER NOT NULL DEFAULT 1,   -- 0 = 同一 IP 帳號太多，不計票
  PRIMARY KEY (idea_id, user_id)
);
CREATE INDEX IF NOT EXISTS likes_ip ON likes(ip_hash, created_at);
CREATE INDEX IF NOT EXISTS likes_user ON likes(user_id);

CREATE TABLE IF NOT EXISTS salts (
  day         TEXT    PRIMARY KEY,          -- 每天一個新的鹽，2 天後刪除
  salt        TEXT    NOT NULL
);
