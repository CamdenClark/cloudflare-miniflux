import type { Env } from '../types';
import { digest } from '../auth';
import { integer, json, markRead, one, rows, type Row } from './common';
import { saveURL, sendEntry } from './integrations';

export async function fever(env: Env, ctx: ExecutionContext, q: URLSearchParams, form: URLSearchParams) {
  const db = env.DB,
    token = form.get('api_key')?.toLowerCase();
  const uid =
    token &&
    (
      await one(
        db,
        'SELECT user_id FROM integrations WHERE fever_enabled=1 AND fever_token=?',
        await digest(token),
      )
    )?.user_id;
  if (!uid) return json({ api_version: 3, auth: 0, last_refreshed_on_time: 0 });
  await db.prepare('UPDATE users SET last_login_at=? WHERE id=?').bind(new Date().toISOString(), uid).run();
  const result: Row = { api_version: 3, auth: 1, last_refreshed_on_time: Math.floor(Date.now() / 1000) };
  if (q.has('groups') || q.has('feeds')) {
    result.feeds_groups = await rows(
      db,
      'SELECT category_id group_id,group_concat(id) feed_ids FROM feeds WHERE user_id=? GROUP BY category_id',
      uid,
    );
    if (q.has('groups'))
      result.groups = await rows(db, 'SELECT id,title FROM categories WHERE user_id=? ORDER BY title', uid);
    else
      result.feeds = await rows(
        db,
        'SELECT id,title,feed_url url,site_url,0 is_spark,coalesce(icon_id,0) favicon_id,unixepoch(checked_at) last_updated_on_time FROM feeds WHERE user_id=? ORDER BY title',
        uid,
      );
  } else if (q.has('favicons')) {
    result.favicons = await rows(
      db,
      `SELECT id,mime_type||';base64,'||content data FROM icons WHERE id IN (SELECT icon_id FROM feeds WHERE user_id=?)`,
      uid,
    );
  } else if (q.has('unread_item_ids') || q.has('saved_item_ids')) {
    const unread = q.has('unread_item_ids');
    result[unread ? 'unread_item_ids' : 'saved_item_ids'] =
      (
        await one(
          db,
          `SELECT group_concat(id) ids FROM entries WHERE user_id=? AND ${unread ? "status='unread'" : 'starred'}`,
          uid,
        )
      )?.ids || '';
  } else if (q.has('items')) {
    const since = q.has('since_id'),
      max = !since && q.has('max_id');
    const bound = integer(q.get(since ? 'since_id' : 'max_id'));
    let filter = '';
    const args: unknown[] = [uid];
    if (since || max) {
      if (bound > 0) {
        filter = max ? 'AND id<?' : 'AND id>?';
        args.push(bound);
      }
    } else if (q.has('with_ids')) {
      const ids = q
        .get('with_ids')!
        .split(',')
        .map((s) => integer(s.trim()))
        .filter((n) => n > 0);
      filter = 'AND id IN (SELECT value FROM json_each(?))';
      args.push(JSON.stringify(ids));
    }
    result.items = await rows(
      db,
      `SELECT id,feed_id,title,author,content html,url,starred is_saved,status='read' is_read,unixepoch(published_at) created_on_time FROM entries WHERE user_id=? ${filter} ORDER BY id ${max ? 'DESC' : 'ASC'} LIMIT 50`,
      ...args,
    );
    result.total_items = (await one(db, 'SELECT count(*) n FROM entries WHERE user_id=?', uid))!.n;
  } else {
    const mark = form.get('mark'),
      as = form.get('as'),
      key = integer(form.get('id'), -1);
    if (mark === 'item' && key > 0) {
      const now = new Date().toISOString();
      if (as === 'read' || as === 'unread')
        await db
          .prepare('UPDATE entries SET status=?,changed_at=? WHERE user_id=? AND id=?')
          .bind(as, now, uid, key)
          .run();
      if (as === 'saved' || as === 'unsaved') {
        const saved = Number(as === 'saved');
        const entry = await one(
          db,
          'UPDATE entries SET starred=?,changed_at=? WHERE user_id=? AND id=? AND starred<>? RETURNING *',
          saved,
          now,
          uid,
          key,
          saved,
        );
        if (entry && saved) {
          const endpoint = await saveURL(db, uid);
          if (endpoint) ctx.waitUntil(sendEntry(env, endpoint, entry));
        }
      }
    } else if ((mark === 'group' && key >= 0) || (mark === 'feed' && key > 0)) {
      const seconds = integer(form.get('before'));
      const before = new Date(seconds * 1000);
      if (Number.isFinite(before.getTime()))
        await markRead(
          db,
          uid,
          !key ? 'all' : mark === 'group' ? 'category' : 'feed',
          key,
          !key && seconds <= 0 ? undefined : before.toISOString(),
        );
    }
  }
  return json(result);
}
