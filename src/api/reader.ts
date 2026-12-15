import { createHmac, timingSafeEqual } from 'node:crypto';
import { verifyPassword } from '../auth';
import { createFeed, discover, safeURL } from '../feeds/service';
import type { Env } from '../types';
import {
  changeEntries,
  fail,
  id,
  integer,
  json,
  markRead,
  missing,
  one,
  owned,
  required,
  rows,
  update,
  type Row,
} from './common';
import { categoryFor } from './opml';
import { expand } from './query';
import { feedList } from './subscriptions';
import { saveURL, sendEntry } from './integrations';

const longID = 'tag:google.com,2005:reader/item/';
const ok = () => new Response('OK');
function authToken(account: Row) {
  const name = account.googlereader_username;
  return name + '/' + createHmac('sha256', name + account.googlereader_password_hash).digest('hex');
}
async function login(db: D1Database, form: URLSearchParams) {
  const username = form.get('Email'),
    password = form.get('Passwd');
  if (!username || !password || password.length > 4096) fail('access unauthorized', 401);
  const config = await one(
    db,
    'SELECT * FROM integrations WHERE googlereader_username=? AND googlereader_enabled=1',
    username,
  );
  // Do the same PBKDF2 work even for an unknown account.
  const dummy = `pbkdf2-sha256$100000$${'0'.repeat(64)}$${'0'.repeat(64)}`;
  if (!(await verifyPassword(password, config?.googlereader_password_hash ?? dummy)) || !config)
    fail('access unauthorized', 401);
  const token = authToken(config);
  return form.get('output') === 'json'
    ? json({ SID: token, LSID: token, Auth: token })
    : new Response(`SID=${token}\nLSID=${token}\nAuth=${token}\n`);
}
function itemIDs(form: URLSearchParams) {
  if (!form.has('i')) fail('googlereader: no items requested');
  return form.getAll('i').map((value) => {
    const hex = value.startsWith(longID) || value.length === 16;
    const digits = value.startsWith(longID) ? value.slice(longID.length) : value;
    if (!(hex ? /^[\da-f]+$/i : /^\d+$/).test(digits)) fail('googlereader: invalid item ID');
    const n = parseInt(digits, hex ? 16 : 10);
    if (n <= 0 || !Number.isSafeInteger(n)) fail('googlereader: invalid item ID');
    return n;
  });
}
function stream(value: string | null, uid: number) {
  if (value?.startsWith('feed/')) return { kind: 'feed', name: value.slice(5) };
  const m = value?.match(/^user\/(-|\d+)\/(label|state\/com\.google)\/(.*)$/);
  if (!m || (m[1] !== '-' && m[1] !== String(uid))) fail('googlereader: invalid stream');
  if (m[2] === 'label') return { kind: 'label', name: m[3] };
  if (
    !['read', 'starred', 'reading-list', 'kept-unread', 'broadcast', 'broadcast-friends', 'like'].includes(
      m[3],
    )
  )
    fail('googlereader: unknown stream');
  return { kind: m[3], name: '' };
}
function feedID(value: string) {
  if (!value.startsWith('feed/')) fail('googlereader: invalid feed stream');
  return id(value.slice(5), 'feed');
}
function label(value: string | null, uid: number) {
  const s = stream(value, uid);
  if (s.kind !== 'label' || !s.name) fail('googlereader: only labels supported');
  return s.name;
}
async function items(db: D1Database, user: Row, url: URL, form: URLSearchParams, contents: boolean) {
  const uid = user.id,
    q = url.searchParams,
    dir = q.get('r') === 'o' ? 'ASC' : 'DESC';
  const filters = ['user_id=?'],
    args: unknown[] = [uid];
  for (const key of ['it', 'xt', 's']) {
    for (const raw of q.getAll(key)) {
      const { kind, name } = stream(raw, uid);
      if (kind === 'read') filters.push(key === 'xt' ? "status='unread'" : "status='read'");
      else if (kind === 'starred') filters.push(key === 'xt' ? 'NOT starred' : 'starred');
      else if (key === 's' && !contents) {
        if (kind === 'feed') {
          filters.push('feed_id=?');
          args.push(id(name, 'feed'));
        } else if (kind !== 'reading-list') fail('googlereader: unsupported stream');
      }
    }
  }
  if (contents) {
    const records = await rows(
      db,
      `SELECT * FROM entries WHERE user_id=? AND id IN (SELECT value FROM json_each(?)) ORDER BY published_at ${dir},id ${dir}`,
      uid,
      JSON.stringify(itemIDs(form)),
    );
    const entries = await expand(db, uid, records);
    const state = `user/${uid}/state/com.google/`;
    const items = entries.map((entry: Row) => {
      const categories = [state + 'reading-list', `user/${uid}/label/${entry.feed.category.title}`];
      if (entry.status === 'read') categories.push(state + 'read');
      if (entry.starred) categories.push(state + 'starred');
      const content = { direction: 'ltr', content: entry.content };
      return {
        id: longID + entry.id.toString(16).padStart(16, '0'),
        categories,
        title: entry.title,
        author: entry.author,
        timestampUsec: String(Date.parse(entry.published_at) * 1000),
        crawlTimeMsec: String(Date.parse(entry.created_at)),
        published: Math.floor(Date.parse(entry.published_at) / 1000),
        updated: Math.floor(Date.parse(entry.changed_at) / 1000),
        canonical: [{ href: entry.url }],
        alternate: [{ href: entry.url, type: 'text/html' }],
        content,
        summary: content,
        origin: { streamId: `feed/${entry.feed_id}`, title: entry.feed.title, htmlUrl: entry.feed.site_url },
        enclosure: entry.enclosures.map((e: Row) => ({ url: e.url, type: e.mime_type })),
      };
    });
    return json({
      direction: 'ltr',
      id: 'user/-/state/com.google/reading-list',
      title: 'Reading List',
      updated: Math.floor(Date.now() / 1000),
      self: [{ href: url.origin + url.pathname }],
      author: user.username,
      items,
    });
  }
  if (q.getAll('s').length !== 1) fail('googlereader: only one stream type expected');
  for (const key of ['ot', 'nt']) {
    const time = integer(q.get(key));
    if (time > 0) {
      filters.push(`unixepoch(published_at,'subsec') ${key === 'ot' ? '>' : '<'} ?`);
      args.push(time);
    }
  }
  const count = integer(q.get('n')),
    limit = count > 0 ? Math.min(count, 10000) : 10000,
    offset = Math.max(0, integer(q.get('c')));
  const result = await rows(
    db,
    `SELECT id FROM entries WHERE ${filters.join(' AND ')} ORDER BY published_at ${dir},id ${dir} LIMIT ? OFFSET ?`,
    ...args,
    limit + 1,
    offset,
  );
  return json({
    itemRefs: result.slice(0, limit).map((r) => ({ id: String(r.id) })),
    continuation: result.length > limit ? String(offset + limit) : undefined,
  });
}
async function editTags(env: Env, ctx: ExecutionContext, uid: number, form: URLSearchParams) {
  const ids = itemIDs(form),
    changes: Row = {};
  if (!form.has('a') && !form.has('r')) fail('googlereader: add or remove tags required');
  for (const key of ['a', 'r'])
    for (const value of form.getAll(key)) {
      const { kind } = stream(value, uid);
      if (kind === 'broadcast' || kind === 'like') continue;
      if (!['read', 'kept-unread', 'starred'].includes(kind)) fail('googlereader: unsupported tag type');
      const field = kind === 'starred' ? 'starred' : 'status';
      const next =
        field === 'starred' ? key === 'a' : (key === 'a') === (kind === 'read') ? 'read' : 'unread';
      if (field in changes && changes[field] !== next) fail('googlereader: conflicting tags');
      changes[field] = next;
    }
  if (Object.keys(changes).length) await changeEntries(env.DB, uid, ids, changes);
  if (changes.starred) {
    const endpoint = await saveURL(env.DB, uid);
    if (endpoint)
      for (const entry of await rows(
        env.DB,
        'SELECT * FROM entries WHERE user_id=? AND id IN (SELECT value FROM json_each(?))',
        uid,
        JSON.stringify(ids),
      ))
        ctx.waitUntil(sendEntry(env, endpoint, entry));
  }
  return ok();
}
async function editSubscription(env: Env, uid: number, form: URLSearchParams, quick: boolean) {
  const db = env.DB,
    action = quick ? 'subscribe' : form.get('ac'),
    streams = form.getAll('s'),
    title = form.get('t');
  const folder = form.has('a') ? label(form.get('a'), uid) : undefined;
  if (!quick && !streams.length) fail('googlereader: no valid stream IDs provided');
  if (action === 'subscribe') {
    if (!quick && !streams[0].startsWith('feed/')) fail('googlereader: invalid subscription');
    let url = quick ? form.get('quickadd') || '' : streams[0].slice(5);
    try {
      safeURL(env, url);
    } catch {
      fail('googlereader: invalid URL');
    }
    if (quick) {
      const found = await discover(env, url);
      if (!found.length) return json({ numResults: 0 });
      url = found[0].url;
    }
    if (await one(db, 'SELECT id FROM feeds WHERE user_id=? AND feed_url=?', uid, url))
      fail('googlereader: invalid subscription');
    const fid = await createFeed(env, uid, {
      feed_url: url,
      category_id: await categoryFor(db, uid, folder),
    });
    if (quick) {
      const feed = required(await owned(db, uid, 'feeds', fid));
      return json({ numResults: 1, query: feed.feed_url, streamId: `feed/${fid}`, streamName: feed.title });
    }
    if (title) await update(db, 'feeds', { title }, 'user_id=? AND id=?', uid, fid).run();
  } else if (action === 'unsubscribe') {
    await db
      .prepare('DELETE FROM feeds WHERE user_id=? AND id IN (SELECT value FROM json_each(?))')
      .bind(uid, JSON.stringify(streams.map(feedID)))
      .run();
  } else if (action === 'edit') {
    const fid = feedID(streams[0]);
    if (!(await owned(db, uid, 'feeds', fid))) fail('googlereader: feed not found');
    const changes: Row = {};
    if (title) changes.title = title;
    if (folder) changes.category_id = await categoryFor(db, uid, folder);
    if (Object.keys(changes).length) await update(db, 'feeds', changes, 'user_id=? AND id=?', uid, fid).run();
  } else fail('googlereader: unrecognized action');
  return ok();
}
async function manageLabel(db: D1Database, uid: number, form: URLSearchParams, rename: boolean) {
  const names = form.getAll('s').map((s) => label(s, uid));
  if (!names.length) fail('googlereader: missing s parameter');
  if (rename) {
    const dest = label(form.get('dest'), uid);
    if (
      !(await update(db, 'categories', { title: dest }, 'user_id=? AND title=?', uid, names[0]).run()).meta
        .changes
    )
      missing();
  } else {
    const list = JSON.stringify(names);
    const first = await one(
      db,
      'SELECT id FROM categories WHERE user_id=? AND title NOT IN (SELECT value FROM json_each(?)) ORDER BY title LIMIT 1',
      uid,
      list,
    );
    if (!first) fail('Cannot remove the last category');
    const where = 'user_id=? AND title IN (SELECT value FROM json_each(?))';
    await db.batch([
      db
        .prepare(
          `UPDATE feeds SET category_id=? WHERE category_id IN (SELECT id FROM categories WHERE ${where})`,
        )
        .bind(first.id, uid, list),
      db.prepare(`DELETE FROM categories WHERE ${where}`).bind(uid, list),
    ]);
  }
  return ok();
}
async function markAll(db: D1Database, uid: number, form: URLSearchParams) {
  const { kind, name } = stream(form.get('s'), uid);
  const raw = form.get('ts') || '0',
    ts = integer(raw, NaN);
  const time = new Date(ts <= 0 ? Date.now() : raw.length >= 16 ? ts / 1000 : ts * 1000);
  if (!Number.isFinite(time.getTime())) fail('Invalid timestamp');
  const before = time.toISOString();
  if (kind === 'reading-list') await markRead(db, uid, 'all', 0, before);
  else if (kind === 'feed') {
    const feed = required(await owned(db, uid, 'feeds', id(name, 'feed')));
    await markRead(db, uid, 'feed', feed.id, before);
  } else if (kind === 'label') {
    const category = required(
      await one(db, 'SELECT id FROM categories WHERE user_id=? AND title=?', uid, name),
    );
    await markRead(db, uid, 'category', category.id, before);
  } else fail('googlereader: unsupported stream for mark-all-as-read');
  return ok();
}
export async function reader(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL,
  form: URLSearchParams,
) {
  const db = env.DB,
    post = request.method === 'POST';
  if (url.pathname === '/accounts/ClientLogin' && post) return login(db, form);
  if (!url.pathname.startsWith('/reader/api/0/')) missing();
  const token = post
    ? form.get('T')
    : request.headers.get('Authorization')?.match(/^GoogleLogin\s+auth=([^\s=]+)$/)?.[1];
  const name = token?.split('/')[0];
  const user = name
    ? await one(
        db,
        `SELECT u.id,u.username,i.googlereader_username,i.googlereader_password_hash FROM integrations i JOIN users u ON u.id=i.user_id WHERE i.googlereader_enabled=1 AND i.googlereader_username=?`,
        name,
      )
    : null;
  const expected = user?.googlereader_password_hash ? new TextEncoder().encode(authToken(user)) : null;
  const supplied = new TextEncoder().encode(token || '');
  if (!user || !expected || expected.length !== supplied.length || !timingSafeEqual(expected, supplied))
    return new Response('Unauthorized', { status: 401, headers: { 'X-Reader-Google-Bad-Token': 'true' } });
  const uid = user.id,
    path = url.pathname.slice('/reader/api/0/'.length);
  await db.prepare('UPDATE users SET last_login_at=? WHERE id=?').bind(new Date().toISOString(), uid).run();
  const folder = (title: string) => ({ id: `user/${uid}/label/${title}`, label: title, type: 'folder' });
  if (
    ['stream/items/ids', 'stream/items/contents', 'tag/list', 'subscription/list'].includes(path) &&
    form.get('output') !== 'json'
  )
    fail('googlereader: only json output is supported');
  switch (request.method + ' ' + path) {
    case 'GET token':
      return new Response(token);
    case 'GET user-info':
      return json({
        userId: String(uid),
        userName: user.username,
        userProfileId: String(uid),
        userEmail: user.username,
      });
    case 'GET tag/list':
      return json({
        tags: [
          { id: `user/${uid}/state/com.google/starred` },
          ...(await rows(db, 'SELECT title FROM categories WHERE user_id=? ORDER BY title', uid)).map((c) =>
            folder(c.title),
          ),
        ],
      });
    case 'GET subscription/list':
      return json({
        subscriptions: (await feedList(db, uid)).map((f) => ({
          id: 'feed/' + f.id,
          title: f.title,
          url: f.feed_url,
          htmlUrl: f.site_url,
          categories: [folder(f.category.title)],
          iconUrl: f.icon?.external_icon_id ? url.origin + '/feed-icon/' + f.icon.external_icon_id : '',
        })),
      });
    case 'POST subscription/quickadd':
    case 'POST subscription/edit':
      return editSubscription(env, uid, form, path.endsWith('quickadd'));
    case 'POST rename-tag':
    case 'POST disable-tag':
      return manageLabel(db, uid, form, path === 'rename-tag');
    case 'POST mark-all-as-read':
      return markAll(db, uid, form);
    case 'POST edit-tag':
      return editTags(env, ctx, uid, form);
    case 'POST stream/items/contents':
    case 'GET stream/items/ids':
      return items(db, user, url, form, post);
    default:
      return json([]);
  }
}
