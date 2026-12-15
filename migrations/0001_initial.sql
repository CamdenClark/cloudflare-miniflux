-- Adapted from Miniflux 2.3.6 internal/database/migrations.go and internal/model
-- Copyright The Miniflux Authors, Apache-2.0. Dates use ISO 8601 UTC throughout.
CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL COLLATE NOCASE UNIQUE,
  password_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  last_login_at TEXT,
  theme TEXT NOT NULL DEFAULT 'light_serif',
  language TEXT NOT NULL DEFAULT 'en_US',
  timezone TEXT NOT NULL DEFAULT 'UTC',
  entry_sorting_direction TEXT NOT NULL DEFAULT 'asc',
  entry_sorting_order TEXT NOT NULL DEFAULT 'published_at',
  stylesheet TEXT NOT NULL DEFAULT '',
  custom_js TEXT NOT NULL DEFAULT '',
  external_font_hosts TEXT NOT NULL DEFAULT '',
  google_id TEXT NOT NULL DEFAULT '',
  openid_connect_id TEXT NOT NULL DEFAULT '',
  entries_per_page INTEGER NOT NULL DEFAULT 100,
  gesture_nav TEXT NOT NULL DEFAULT 'tap',
  display_mode TEXT NOT NULL DEFAULT 'standalone',
  default_reading_speed INTEGER NOT NULL DEFAULT 265,
  cjk_reading_speed INTEGER NOT NULL DEFAULT 500,
  default_home_page TEXT NOT NULL DEFAULT 'unread',
  categories_sorting_order TEXT NOT NULL DEFAULT 'unread_count',
  media_playback_rate REAL NOT NULL DEFAULT 1,
  block_filter_entry_rules TEXT NOT NULL DEFAULT '',
  keep_filter_entry_rules TEXT NOT NULL DEFAULT '',
  mark_read_on_view INTEGER NOT NULL DEFAULT 1,
  mark_read_on_media_player_completion INTEGER NOT NULL DEFAULT 0,
  always_open_external_links INTEGER NOT NULL DEFAULT 0,
  open_external_links_in_new_tab INTEGER NOT NULL DEFAULT 1,
  keyboard_shortcuts INTEGER NOT NULL DEFAULT 1,
  show_reading_time INTEGER NOT NULL DEFAULT 1,
  entry_swipe INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  user_agent TEXT NOT NULL DEFAULT ''
);
CREATE INDEX sessions_user ON sessions(user_id);
CREATE INDEX sessions_expiry ON sessions(expires_at);

CREATE TABLE api_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL,
  last_used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(user_id, description)
);

CREATE TABLE integrations (
  user_id INTEGER PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  fever_enabled INTEGER NOT NULL DEFAULT 0,
  fever_username TEXT NOT NULL DEFAULT '',
  fever_token TEXT,
  googlereader_enabled INTEGER NOT NULL DEFAULT 0,
  googlereader_username TEXT COLLATE NOCASE UNIQUE,
  googlereader_password_hash TEXT,
  settings TEXT NOT NULL DEFAULT '{}'
);
CREATE UNIQUE INDEX fever_credentials ON integrations(fever_token) WHERE fever_token <> '';

CREATE TABLE categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users ON DELETE CASCADE,
  title TEXT NOT NULL COLLATE NOCASE,
  hide_globally INTEGER NOT NULL DEFAULT 0,
  UNIQUE(user_id, title), UNIQUE(user_id, id)
);

CREATE TABLE icons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hash TEXT NOT NULL UNIQUE,
  content TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  external_id TEXT NOT NULL DEFAULT ''
);

CREATE TABLE feeds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  category_id INTEGER NOT NULL,
  icon_id INTEGER REFERENCES icons ON DELETE SET NULL,
  feed_url TEXT NOT NULL,
  site_url TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  language TEXT NOT NULL DEFAULT '',
  checked_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  next_check_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  etag_header TEXT NOT NULL DEFAULT '',
  last_modified_header TEXT NOT NULL DEFAULT '',
  parsing_error_message TEXT NOT NULL DEFAULT '',
  parsing_error_count INTEGER NOT NULL DEFAULT 0,
  scraper_rules TEXT NOT NULL DEFAULT '',
  rewrite_rules TEXT NOT NULL DEFAULT '',
  blocklist_rules TEXT NOT NULL DEFAULT '',
  keeplist_rules TEXT NOT NULL DEFAULT '',
  block_filter_entry_rules TEXT NOT NULL DEFAULT '',
  keep_filter_entry_rules TEXT NOT NULL DEFAULT '',
  urlrewrite_rules TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  cookie TEXT NOT NULL DEFAULT '',
  username TEXT NOT NULL DEFAULT '',
  password TEXT NOT NULL DEFAULT '',
  disabled INTEGER NOT NULL DEFAULT 0,
  no_media_player INTEGER NOT NULL DEFAULT 0,
  ignore_http_cache INTEGER NOT NULL DEFAULT 0,
  allow_self_signed_certificates INTEGER NOT NULL DEFAULT 0,
  fetch_via_proxy INTEGER NOT NULL DEFAULT 0,
  hide_globally INTEGER NOT NULL DEFAULT 0,
  disable_http2 INTEGER NOT NULL DEFAULT 0,
  pushover_enabled INTEGER NOT NULL DEFAULT 0,
  ntfy_enabled INTEGER NOT NULL DEFAULT 0,
  crawler INTEGER NOT NULL DEFAULT 0,
  ignore_entry_updates INTEGER NOT NULL DEFAULT 0,
  apprise_service_urls TEXT NOT NULL DEFAULT '',
  webhook_url TEXT NOT NULL DEFAULT '',
  ntfy_priority INTEGER NOT NULL DEFAULT 3,
  ntfy_topic TEXT NOT NULL DEFAULT '',
  pushover_priority INTEGER NOT NULL DEFAULT 0,
  proxy_url TEXT NOT NULL DEFAULT '',
  FOREIGN KEY(user_id, category_id) REFERENCES categories(user_id, id) ON DELETE CASCADE,
  UNIQUE(user_id, feed_url), UNIQUE(user_id, id)
);
CREATE INDEX feeds_category ON feeds(user_id, category_id);
CREATE INDEX feeds_due ON feeds(disabled, next_check_at);
CREATE INDEX feeds_icon ON feeds(icon_id);

CREATE TABLE entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  feed_id INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'unread' CHECK(status IN ('read','unread','removed')),
  hash TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  comments_url TEXT NOT NULL DEFAULT '',
  language TEXT NOT NULL DEFAULT '',
  published_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  changed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  content TEXT NOT NULL DEFAULT '',
  author TEXT NOT NULL DEFAULT '',
  share_code TEXT NOT NULL DEFAULT '',
  starred INTEGER NOT NULL DEFAULT 0,
  reading_time INTEGER NOT NULL DEFAULT 0,
  tags TEXT NOT NULL DEFAULT '[]',
  FOREIGN KEY(user_id, feed_id) REFERENCES feeds(user_id, id) ON DELETE CASCADE,
  UNIQUE(feed_id, hash), UNIQUE(user_id, id)
);
CREATE INDEX entries_feed ON entries(user_id, feed_id, status);
CREATE INDEX entries_recent ON entries(user_id, published_at, id);
CREATE INDEX entries_status ON entries(user_id, status, published_at, id);
CREATE INDEX entries_sync ON entries(user_id, changed_at);
CREATE INDEX entries_cleanup ON entries(status, created_at, id) WHERE starred=0 AND share_code='';
CREATE UNIQUE INDEX entries_shared ON entries(share_code) WHERE share_code <> '';

CREATE TABLE entry_tombstones (
  feed_id INTEGER NOT NULL REFERENCES feeds ON DELETE CASCADE,
  hash TEXT NOT NULL,
  deleted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY(feed_id, hash)
);
CREATE INDEX tombstones_deleted ON entry_tombstones(deleted_at);

CREATE TABLE enclosures (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  entry_id INTEGER NOT NULL,
  url TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT '',
  size INTEGER NOT NULL DEFAULT 0,
  media_progression INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY(user_id, entry_id) REFERENCES entries(user_id, id) ON DELETE CASCADE,
  UNIQUE(entry_id, url)
);
