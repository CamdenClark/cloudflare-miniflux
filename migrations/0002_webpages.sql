CREATE TABLE webpage_feeds (
  feed_id INTEGER PRIMARY KEY REFERENCES feeds(id) ON DELETE CASCADE,
  source TEXT NOT NULL
);

CREATE TABLE webpage_previews (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  token TEXT NOT NULL,
  snapshot TEXT NOT NULL,
  expires INTEGER NOT NULL,
  day TEXT NOT NULL DEFAULT '',
  attempts INTEGER NOT NULL DEFAULT 0,
  selected TEXT
);
