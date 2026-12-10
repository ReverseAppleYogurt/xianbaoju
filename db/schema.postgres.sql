-- 线报局 · PostgreSQL 18 结构（迁移目标，运行时尚未切换）
-- 与 SQLite 版的差异：SERIAL/BIGSERIAL、TIMESTAMPTZ、BOOLEAN、NUMERIC、TEXT[]
-- 与 SQLite 的完整列差异待 PG 迁移立项统一对齐。

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE IF NOT EXISTS channels (
  id          BIGSERIAL PRIMARY KEY,
  slug        TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  prefix      TEXT NOT NULL,
  color       TEXT NOT NULL,
  grp         TEXT NOT NULL DEFAULT '其他线报',
  sort        INTEGER NOT NULL DEFAULT 0,
  is_active   BOOLEAN NOT NULL DEFAULT TRUE,
  description TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS sources (
  id           BIGSERIAL PRIMARY KEY,
  name         TEXT NOT NULL,
  type         TEXT NOT NULL DEFAULT 'demo',
  channel_id   BIGINT NOT NULL REFERENCES channels(id),
  url          TEXT NOT NULL DEFAULT '',
  config       JSONB NOT NULL DEFAULT '{}'::jsonb,
  platform     TEXT NOT NULL DEFAULT '',
  interval_min INTEGER NOT NULL DEFAULT 30,
  is_active    BOOLEAN NOT NULL DEFAULT TRUE,
  last_run_at  TIMESTAMPTZ,
  total_runs   INTEGER NOT NULL DEFAULT 0,
  ok_runs      INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS posts (
  id            BIGSERIAL PRIMARY KEY,
  channel_id    BIGINT NOT NULL REFERENCES channels(id),
  title         TEXT NOT NULL,
  content       TEXT NOT NULL DEFAULT '',
  source_name   TEXT NOT NULL DEFAULT '',
  source_url    TEXT NOT NULL DEFAULT '',
  platform      TEXT NOT NULL DEFAULT '',
  price         NUMERIC(10, 2),
  coupon        TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'published',
  is_pinned     BOOLEAN NOT NULL DEFAULT FALSE,
  is_ad         BOOLEAN NOT NULL DEFAULT FALSE,
  hot           INTEGER NOT NULL DEFAULT 0,
  pv            INTEGER NOT NULL DEFAULT 0,
  published_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  fingerprint   TEXT UNIQUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_posts_status_time  ON posts (status, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_posts_channel_time ON posts (channel_id, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_posts_title_trgm   ON posts USING gin (title gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_posts_search       ON posts
  USING gin (to_tsvector('simple', title || ' ' || content));

CREATE TABLE IF NOT EXISTS post_links (
  id          BIGSERIAL PRIMARY KEY,
  post_id     BIGINT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  raw_url     TEXT NOT NULL,
  target_url  TEXT NOT NULL,
  label       TEXT NOT NULL DEFAULT '直达链接',
  clicks      INTEGER NOT NULL DEFAULT 0,
  is_broken   BOOLEAN NOT NULL DEFAULT FALSE,
  checked_at  TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_links_post ON post_links (post_id);

CREATE TABLE IF NOT EXISTS link_clicks (
  id         BIGSERIAL PRIMARY KEY,
  post_id    BIGINT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  link_id    BIGINT NOT NULL REFERENCES post_links(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_clicks_post_time ON link_clicks (post_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_clicks_time      ON link_clicks (created_at DESC);

CREATE TABLE IF NOT EXISTS comments (
  id         BIGSERIAL PRIMARY KEY,
  post_id    BIGINT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  author     TEXT NOT NULL,
  content    TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'published',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_comments_post   ON comments (post_id, created_at);
CREATE INDEX IF NOT EXISTS idx_comments_status ON comments (post_id, status);

CREATE TABLE IF NOT EXISTS source_runs (
  id          BIGSERIAL PRIMARY KEY,
  source_id   BIGINT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  started_at  TIMESTAMPTZ NOT NULL,
  finished_at TIMESTAMPTZ NOT NULL,
  fetched     INTEGER NOT NULL DEFAULT 0,
  added       INTEGER NOT NULL DEFAULT 0,
  skipped     INTEGER NOT NULL DEFAULT 0,
  error       TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_runs_source_time ON source_runs (source_id, started_at DESC);

CREATE TABLE IF NOT EXISTS users (
  id         BIGSERIAL PRIMARY KEY,
  email      TEXT NOT NULL UNIQUE,
  nickname   TEXT NOT NULL DEFAULT '',
  role       TEXT NOT NULL DEFAULT 'user',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS login_codes (
  id         BIGSERIAL PRIMARY KEY,
  email      TEXT NOT NULL,
  code       TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used       BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_login_codes_email ON login_codes (email, created_at DESC);

CREATE TABLE IF NOT EXISTS favorites (
  user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  post_id    BIGINT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, post_id)
);

CREATE TABLE IF NOT EXISTS read_marks (
  user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  post_id    BIGINT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, post_id)
);

CREATE TABLE IF NOT EXISTS push_channels (
  id         BIGSERIAL PRIMARY KEY,
  user_id    BIGINT NOT NULL DEFAULT 0,
  name       TEXT NOT NULL,
  type       TEXT NOT NULL,
  config     JSONB NOT NULL DEFAULT '{}'::jsonb,
  enabled    BOOLEAN NOT NULL DEFAULT TRUE,
  fail_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS push_logs (
  id         BIGSERIAL PRIMARY KEY,
  channel_id BIGINT NOT NULL,
  post_id    BIGINT NOT NULL DEFAULT 0,
  type       TEXT NOT NULL,
  status     TEXT NOT NULL,
  detail     TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_push_logs_time ON push_logs (created_at DESC);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id         BIGSERIAL PRIMARY KEY,
  user_id    BIGINT NOT NULL DEFAULT 0,
  endpoint   TEXT NOT NULL UNIQUE,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS activities (
  id         BIGSERIAL PRIMARY KEY,
  key        TEXT NOT NULL UNIQUE,
  title      TEXT NOT NULL,
  platform   TEXT NOT NULL DEFAULT '',
  url        TEXT NOT NULL DEFAULT '',
  color      TEXT NOT NULL DEFAULT '#1677ff',
  start_at   TIMESTAMPTZ NOT NULL,
  end_at     TIMESTAMPTZ NOT NULL,
  is_active  BOOLEAN NOT NULL DEFAULT TRUE,
  -- 与 SQLite v6（content/code）和 v41（official）对齐：长图文正文、一键复制口令、官方标记
  content    TEXT NOT NULL DEFAULT '',
  code       TEXT NOT NULL DEFAULT '',
  official   BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE IF NOT EXISTS ad_slots (
  id          BIGSERIAL PRIMARY KEY,
  title       TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  url         TEXT NOT NULL DEFAULT '',
  position    INTEGER NOT NULL DEFAULT 8,
  start_at    TIMESTAMPTZ NOT NULL,
  end_at      TIMESTAMPTZ NOT NULL,
  is_active   BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS channels_meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

-- 后续可选：语义去重
-- CREATE EXTENSION IF NOT EXISTS vector;
-- ALTER TABLE posts ADD COLUMN embedding vector(1024);
-- CREATE INDEX ON posts USING hnsw (embedding vector_cosine_ops);
