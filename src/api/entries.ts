import { randomBytes } from 'node:crypto';
import { fetchContent, sha256 } from '../feeds/service';
import { processContent } from '../feeds/content';
import {
  body,
  changeEntries,
  empty,
  fail,
  flag,
  id,
  json,
  missing,
  one,
  owned,
  required,
  update,
  type Context,
  type Row,
} from './common';
import { checkStatus, expand, listEntries } from './query';
import { saveURL, sendEntry } from './integrations';

function article(html: string, url: string, user: Context['user']) {
  const { content, reading_time } = processContent(html, url, {
    default_reading_speed: user.default_reading_speed,
    cjk_reading_speed: user.cjk_reading_speed,
  });
  return { content, reading_time: user.show_reading_time ? reading_time : 0 };
}

async function importEntry({ db, user, request }: Context, feed: number) {
  if (!(await owned(db, user.id, 'feeds', feed))) fail('feed does not exist');
  const data = await request.json<Row>().catch(() => fail('invalid JSON'));
  if (!data?.url || typeof data.url !== 'string') fail('url is required');
  for (const field of ['title', 'content', 'author', 'comments_url', 'external_id', 'status'])
    if (data[field] != null && typeof data[field] !== 'string') fail(`invalid ${field}`);
  if (
    data.tags != null &&
    (!Array.isArray(data.tags) || data.tags.some((t: unknown) => typeof t !== 'string'))
  )
    fail('invalid tags');
  if (data.starred != null && typeof data.starred !== 'boolean') fail('invalid starred');
  if (
    data.published_at != null &&
    (!Number.isSafeInteger(data.published_at) || data.published_at > 253402300799)
  )
    fail('invalid published_at');
  const status = data.status || 'read';
  checkStatus(status);
  const { content, reading_time } = article(data.content || '', data.url, user);
  const hash = await sha256(data.external_id || data.url);
  const published = new Date(data.published_at > 0 ? data.published_at * 1000 : Date.now()).toISOString();
  const [insert, existing] = await db.batch<Row>([
    db
      .prepare(
        `INSERT INTO entries(user_id,feed_id,hash,url,title,content,author,comments_url,published_at,status,starred,tags,reading_time)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM entry_tombstones WHERE feed_id=? AND hash=?)
      ON CONFLICT(feed_id,hash) DO NOTHING RETURNING id`,
      )
      .bind(
        user.id,
        feed,
        hash,
        data.url,
        data.title || data.url,
        content,
        data.author || '',
        data.comments_url || '',
        published,
        status,
        Number(!!data.starred),
        JSON.stringify(data.tags || []),
        reading_time,
        feed,
        hash,
      ),
    db
      .prepare(
        `UPDATE entries SET status=?,starred=starred OR ?,changed_at=? WHERE user_id=? AND feed_id=? AND hash=? RETURNING id`,
      )
      .bind(status, Number(!!data.starred), new Date().toISOString(), user.id, feed, hash),
  ]);
  if (!existing.results.length) fail('entry has been removed');
  return json(existing.results[0], insert.results.length ? 201 : 200);
}
async function bulk({ request, db, user }: Context) {
  const data = await request.json<Row>().catch(() => fail('invalid JSON'));
  if (
    !Array.isArray(data?.entry_ids) ||
    !data.entry_ids.length ||
    !data.entry_ids.every(Number.isSafeInteger)
  )
    fail('the list of entries cannot be empty');
  const changes: Row = {};
  if (data.status != null && data.status !== '') {
    checkStatus(data.status);
    changes.status = data.status;
  }
  if (data.starred != null) {
    if (typeof data.starred !== 'boolean') fail('invalid starred');
    changes.starred = data.starred;
  }
  if (!Object.keys(changes).length) fail('either the status or the starred field must be specified');
  await changeEntries(db, user.id, data.entry_ids, changes);
  return empty();
}
export async function flush({ db, user }: Context) {
  const where = "user_id=? AND status='read' AND NOT starred AND share_code=''";
  await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO entry_tombstones(feed_id,hash) SELECT feed_id,hash FROM entries WHERE ${where} AND hash<>''`,
      )
      .bind(user.id),
    db.prepare(`DELETE FROM entries WHERE ${where}`).bind(user.id),
  ]);
  return empty(202);
}
export async function enclosure({ db, user, request }: Context, key: string) {
  const eid = id(key, 'enclosure');
  if (request.method === 'GET') return json(required(await owned(db, user.id, 'enclosures', eid)));
  const { media_progression = 0 } = await body(request, '', '', 'media_progression');
  if (media_progression < 0) fail('media progression must be a non-negative integer');
  if (
    !(await update(db, 'enclosures', { media_progression }, 'id=? AND user_id=?', eid, user.id).run()).meta
      .changes
  )
    missing();
  return empty();
}
export async function entries(c: Context, [resource, key, action, child]: string[]) {
  const { request, db, user, env, url, ctx } = c,
    uid = user.id;
  const feed = resource === 'feeds' ? id(key, 'feed') : 0,
    category = resource === 'categories' ? id(key, 'category') : 0;
  if (feed || category) {
    key = child;
    action = '';
  }
  if (feed && key === 'import') return importEntry(c, feed);
  if (!key && request.method === 'PUT') return bulk(c);
  if (!key || (key === 'ids' && !category && !feed)) return listEntries(c, key === 'ids', feed, category);
  const eid = id(key, 'entry'),
    now = new Date().toISOString();
  if (action === 'star' || action === 'bookmark') {
    await db
      .prepare('UPDATE entries SET starred=NOT starred,changed_at=? WHERE user_id=? AND id=?')
      .bind(now, uid, eid)
      .run();
    return empty();
  }
  if (action === 'share') {
    const remove = request.method === 'DELETE';
    const code = remove ? '' : randomBytes(20).toString('hex');
    const row = required(
      await one(
        db,
        `UPDATE entries SET changed_at=CASE WHEN share_code ${remove ? '<>' : '='} '' THEN ? ELSE changed_at END,
      share_code=${remove ? '?' : "coalesce(nullif(share_code,''),?)"} WHERE user_id=? AND id=? RETURNING share_code`,
        now,
        code,
        uid,
        eid,
      ),
    );
    return remove ? empty() : json(row, row.share_code === code ? 201 : 200);
  }
  if (action === 'save') {
    const endpoint = await saveURL(db, uid);
    if (!endpoint) fail('no third-party integration enabled');
    const entry = required(await owned(db, uid, 'entries', eid));
    ctx.waitUntil(sendEntry(env, endpoint, entry));
    return empty(202);
  }
  const entry = required(await owned(db, uid, 'entries', eid));
  if (feed && entry.feed_id !== feed) missing();
  if (category && (await owned(db, uid, 'feeds', entry.feed_id))?.category_id !== category) missing();
  if (action === 'fetch-content') {
    const source = required(await owned(db, uid, 'feeds', entry.feed_id));
    const { content, reading_time, title } = await fetchContent(env, entry.url, {
      ...source,
      title: entry.title,
      default_reading_speed: user.default_reading_speed,
      cjk_reading_speed: user.cjk_reading_speed,
    });
    if (flag(url.searchParams.get('update_content')))
      await changeEntries(db, uid, [eid], { content, reading_time, title });
    return json({ content, reading_time });
  }
  if (request.method === 'PUT') {
    const data = await body(request, 'title content');
    for (const field of ['title', 'content'])
      if (data[field] === '') fail(`the entry ${field} cannot be empty`);
    if (data.content) Object.assign(data, article(data.content, entry.url, user));
    await update(db, 'entries', { ...data, changed_at: now }, 'user_id=? AND id=?', uid, eid).run();
    Object.assign(entry, data, { changed_at: now });
  }
  return json((await expand(db, uid, [entry]))[0], request.method === 'PUT' ? 201 : 200);
}
