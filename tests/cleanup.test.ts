import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanup } from '../src/cleanup';
import { testDB } from './db';

test('retention uses ingestion time, preserves stars and shares, and remembers expired entries', async (t) => {
  const DB = await testDB(t);
  await DB.batch([
    DB.prepare("INSERT INTO users(username,password_hash) VALUES('reader','!')"),
    DB.prepare("INSERT INTO categories(user_id,title) VALUES(1,'All')"),
    DB.prepare("INSERT INTO feeds(user_id,category_id,feed_url) VALUES(1,1,'https://example.org/rss')"),
    DB.prepare(`INSERT INTO entries(user_id,feed_id,hash,created_at,status,starred,share_code) VALUES
      (1,1,'read','2024-12-31T23:59:59.999Z','read',0,''),
      (1,1,'boundary','2025-01-01T00:00:00.000Z','read',0,''),
      (1,1,'unread','2024-12-31T23:59:59.999Z','unread',0,''),
      (1,1,'old','2024-01-01T00:00:00.000Z','unread',0,''),
      (1,1,'star','2024-01-01T00:00:00.000Z','read',1,''),
      (1,1,'shared','2024-01-01T00:00:00.000Z','read',0,'public')`),
  ]);
  const now = Date.parse('2025-03-02T00:00:00Z');
  await cleanup({ DB, CLEANUP_ARCHIVE_UNREAD_DAYS: '-1' }, now);
  assert.deepEqual((await DB.prepare('SELECT hash FROM entry_tombstones').all()).results, [{ hash: 'read' }]);
  await cleanup({ DB }, now);
  assert.deepEqual(
    (await DB.prepare('SELECT hash FROM entries ORDER BY id').all()).results.map((row) => row.hash),
    ['boundary', 'unread', 'star', 'shared'],
  );
  assert.deepEqual(
    (await DB.prepare('SELECT hash FROM entry_tombstones ORDER BY hash').all()).results.map(
      (row) => row.hash,
    ),
    ['old', 'read'],
  );
});
