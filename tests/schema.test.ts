import assert from 'node:assert/strict';
import test from 'node:test';
import { testDB } from './db';

test('D1 enforces ownership and cascades subscription deletion', async (t) => {
  const db = await testDB(t);
  await db.batch([
    db.prepare("INSERT INTO users (username,password_hash) VALUES ('a','!'),('b','!')"),
    db.prepare("INSERT INTO categories (user_id,title) VALUES (1,'All'),(2,'All')"),
    db.prepare("INSERT INTO feeds (user_id,category_id,feed_url) VALUES (1,1,'https://example.org')"),
    db.prepare("INSERT INTO entries (user_id,feed_id,hash) VALUES (1,1,'abc')"),
    db.prepare("INSERT INTO enclosures (user_id,entry_id,url) VALUES (1,1,'https://example.org/audio')"),
  ]);
  await assert.rejects(db.prepare('UPDATE feeds SET category_id=2').run(), /FOREIGN KEY/);
  await assert.rejects(db.prepare('UPDATE entries SET user_id=2').run(), /FOREIGN KEY/);
  await db.prepare('DELETE FROM users WHERE id=1').run();
  assert.equal(await db.prepare('SELECT count(*) FROM enclosures').first('count(*)'), 0);
  assert.equal(await db.prepare('SELECT user_id FROM categories').first('user_id'), 2);
});
