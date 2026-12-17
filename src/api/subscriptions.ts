import { createFeed, discover, refreshFeed, safeURL } from '../feeds/service';
import {
  body,
  booleans,
  empty,
  fail,
  flag,
  id,
  json,
  markRead,
  missing,
  one,
  owned,
  required,
  rows,
  update,
  type Context,
  type Row,
} from './common';

const switches =
  'disabled no_media_player ignore_http_cache allow_self_signed_certificates fetch_via_proxy hide_globally disable_http2 crawler ignore_entry_updates';
const fields =
  'feed_url site_url title description scraper_rules rewrite_rules blocklist_rules keeplist_rules block_filter_entry_rules keep_filter_entry_rules urlrewrite_rules user_agent cookie username password proxy_url';
export async function feedList(db: D1Database, uid: number, where = '1', ...args: unknown[]): Promise<Row[]> {
  const feeds = await rows(
    db,
    `SELECT f.*, c.title category_title,c.hide_globally category_hidden,i.external_id external_icon_id FROM feeds f JOIN categories c ON f.category_id=c.id AND c.user_id=f.user_id LEFT JOIN icons i ON f.icon_id=i.id WHERE f.user_id=? AND ${where} ORDER BY f.title COLLATE NOCASE,f.id`,
    uid,
    ...args,
  );
  return feeds.map(
    ({ category_id, category_title, category_hidden, icon_id, external_icon_id, ...feed }) => ({
      ...booleans(feed, switches + ' pushover_enabled ntfy_enabled'),
      category: { id: category_id, title: category_title, user_id: uid, hide_globally: !!category_hidden },
      icon: icon_id ? { feed_id: feed.id, icon_id, external_icon_id } : null,
    }),
  );
}
export async function enqueueRefresh(env: Context['env'], ids: number[]) {
  for (let i = 0; i < ids.length; i += 100) {
    await env.REFRESH.createBatch(ids.slice(i, i + 100).map((feedId) => ({ params: { feedId } })));
  }
}
async function refreshMany(c: Context, category?: number) {
  const list = await rows(
    c.db,
    `SELECT id FROM feeds WHERE user_id=? AND disabled=0 ${category ? 'AND category_id=?' : ''}`,
    c.user.id,
    ...(category ? [category] : []),
  );
  await enqueueRefresh(
    c.env,
    list.map((f) => f.id),
  );
}
export async function categories(c: Context, key?: string, action?: string) {
  const { db, user, request, url } = c,
    uid = user.id;
  const cid = key ? id(key, 'category') : 0;
  if (cid) required(await owned(db, uid, 'categories', cid));
  if (action === 'feeds') return json(await feedList(db, uid, 'f.category_id=?', cid));
  if (action === 'refresh') {
    c.ctx.waitUntil(refreshMany(c, cid));
    return empty();
  }
  if (action === 'mark-all-as-read') {
    await markRead(db, uid, 'category', cid, new Date().toISOString());
    return empty();
  }
  if (request.method === 'GET') {
    const counts = flag(url.searchParams.get('counts'));
    const byCount = counts && user.categories_sorting_order === 'unread_count';
    const list = await rows(
      db,
      `SELECT c.* ${counts ? `,count(distinct f.id) feed_count,count(e.id) total_unread` : ''} FROM categories c
      ${counts ? `LEFT JOIN feeds f ON f.category_id=c.id AND f.user_id=c.user_id LEFT JOIN entries e ON e.feed_id=f.id AND e.status='unread'` : ''}
      WHERE c.user_id=? GROUP BY c.id ORDER BY ${byCount ? 'total_unread DESC,' : ''} c.title COLLATE NOCASE`,
      uid,
    );
    return json(list.map((r) => booleans(r, 'hide_globally')));
  }
  if (request.method === 'DELETE') {
    await db.prepare('DELETE FROM categories WHERE user_id=? AND id=?').bind(uid, cid).run();
    return empty();
  }
  const data = await body(request, 'title', 'hide_globally');
  if (data.title === '' || (!cid && !data.title)) fail('The title is mandatory.');
  if (
    data.title &&
    (await one(
      db,
      'SELECT id FROM categories WHERE user_id=? AND title=? COLLATE NOCASE AND id<>?',
      uid,
      data.title,
      cid,
    ))
  )
    fail('This category already exists.');
  let result;
  if (!cid)
    result = await one(
      db,
      'INSERT INTO categories(user_id,title,hide_globally) VALUES(?,?,?) RETURNING *',
      uid,
      data.title,
      Number(!!data.hide_globally),
    );
  else {
    if (Object.keys(data).length) await update(db, 'categories', data, 'user_id=? AND id=?', uid, cid).run();
    result = await owned(db, uid, 'categories', cid);
  }
  return json(booleans(required(result), 'hide_globally'), 201);
}

function validateRules(data: Row) {
  try {
    for (const field of ['blocklist_rules', 'keeplist_rules']) if (data[field]) new RegExp(data[field]);
    for (const key of ['rewrite_rules', 'urlrewrite_rules', 'scraper_rules']) {
      const rules = data[key] || '';
      if (/:has\(\s*[>+~]/.test(rules)) fail('Invalid selector');
      for (const match of rules.matchAll(/(?:replace|rewrite)\(("(?:[^"\\]|\\.)*")\|/g))
        new RegExp(JSON.parse(match[1]));
    }
  } catch {
    fail('Invalid feed rule');
  }
}
export async function subscriptions(c: Context, resource: string, key?: string, action?: string) {
  const { db, user, env, request, url } = c,
    uid = user.id;
  if (resource === 'discover') {
    const data = await body(
      request,
      'url user_agent cookie username password proxy_url',
      'fetch_via_proxy allow_self_signed_certificates disable_http2',
    );
    try {
      safeURL(env, data.url);
    } catch {
      fail('Invalid URL');
    }
    const list = await discover(env, data.url, data);
    return list.length ? json(list) : missing();
  }
  if (resource === 'feeds' && !action && key === 'counters') {
    const reads: Row = {},
      unreads: Row = {};
    for (const r of await rows(
      db,
      `SELECT f.id,count(e.id) total,count(e.id) FILTER (WHERE e.status='read') reads FROM feeds f LEFT JOIN entries e ON f.id=e.feed_id WHERE f.user_id=? GROUP BY f.id`,
      uid,
    )) {
      reads[r.id] = r.reads;
      unreads[r.id] = r.total - r.reads;
    }
    return json({ reads, unreads });
  }
  if (resource === 'feeds' && !action && key === 'refresh') {
    c.ctx.waitUntil(refreshMany(c));
    return empty();
  }
  const fid = key ? id(key, resource === 'icons' ? 'icon' : 'feed') : 0;
  if (resource === 'icons' || action === 'icon')
    return json(
      required(
        await one(
          db,
          `SELECT i.id,i.mime_type,i.mime_type||';base64,'||i.content data FROM icons i JOIN feeds f ON f.icon_id=i.id WHERE f.user_id=? AND ${action ? 'f' : 'i'}.id=?`,
          uid,
          fid,
        ),
      ),
    );
  if (request.method === 'GET')
    return json(fid ? required((await feedList(db, uid, 'f.id=?', fid))[0]) : await feedList(db, uid));
  if (fid) required(await owned(db, uid, 'feeds', fid));
  if (action === 'refresh') {
    await refreshFeed(env, fid, flag(url.searchParams.get('force')));
    return empty();
  }
  if (action === 'mark-all-as-read') {
    await markRead(db, uid, 'feed', fid, new Date().toISOString());
    return empty();
  }
  if (request.method === 'DELETE') {
    await db.prepare('DELETE FROM feeds WHERE id=? AND user_id=?').bind(fid, uid).run();
    return empty();
  }
  const data = await body(request, fields, switches, 'category_id');
  if (!fid && !data.category_id)
    data.category_id = (
      await one(db, 'SELECT id FROM categories WHERE user_id=? ORDER BY title LIMIT 1', uid)
    )?.id;
  if (
    (!fid || data.category_id != null) &&
    (!data.category_id || !(await owned(db, uid, 'categories', data.category_id)))
  )
    fail('This category does not exist or does not belong to this user.');
  if (data.title === '') fail('The feed title cannot be empty.');
  if (!fid || data.feed_url != null) {
    if (!data.feed_url)
      fail(fid ? 'The feed URL cannot be empty.' : 'The URL and the category are mandatory.');
    try {
      safeURL(env, data.feed_url);
    } catch {
      fail('Invalid feed URL.');
    }
    if (
      await one(db, 'SELECT id FROM feeds WHERE user_id=? AND feed_url=? AND id<>?', uid, data.feed_url, fid)
    )
      fail('This feed already exists.');
  }
  if (data.site_url != null && (!URL.canParse(data.site_url) || !/^https?:\/\//i.test(data.site_url)))
    fail('Invalid site URL.');
  validateRules(data);
  if (!fid) return json({ feed_id: await createFeed(env, uid, data) }, 201);
  const page = await one(db, 'SELECT source FROM webpage_feeds WHERE feed_id=?', fid);
  if (
    page &&
    ((data.feed_url != null && data.feed_url !== page.source) ||
      data.crawler ||
      data.cookie ||
      data.username ||
      data.password)
  )
    fail('Webpage feeds require the original public URL without credentials or crawling.');
  if (Object.keys(data).length) await update(db, 'feeds', data, 'user_id=? AND id=?', uid, fid).run();
  return json(required((await feedList(db, uid, 'f.id=?', fid))[0]), 201);
}
