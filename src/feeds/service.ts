import type { Env, User } from '../types';
import { blocked, cleanURL, fetchContent, processContent } from './content';
import { request, readText, readBytes, safeURL, siteIcon, type Options } from './http';
import { parseFeed, sha256, type Feed, type Entry } from './parser';
import { confirmedPage, pageEntries, pollPage } from './webpage';

export { discover, safeURL } from './http';
export { sanitize, fetchContent } from './content';
export { sha256 } from './parser';

type ReaderEnv = Pick<Env, 'DB' | 'ALLOW_PRIVATE_NETWORKS' | 'AI'>;
type Subscription = Options & { user_id: number; feed_url: string; id: number };

function nextCheck(headers?: Headers, ttl = 0) {
  const age = Number(headers?.get('cache-control')?.match(/\bmax-age=(\d+)/i)?.[1]) || 0;
  const expires = (Date.parse(headers?.get('expires') || '') - Date.now()) / 1000 || 0;
  const delay = Math.min(86400, Math.max(3600, age, expires, ttl));
  return new Date(Date.now() + delay * 1000).toISOString();
}

async function prepareEntries(env: ReaderEnv, items: Entry[], feed: Subscription, force: boolean) {
  const user = await env.DB.prepare(
    'SELECT default_reading_speed,cjk_reading_speed,block_filter_entry_rules,keep_filter_entry_rules FROM users WHERE id=?',
  )
    .bind(feed.user_id)
    .first<User>();
  if (!user) throw new Error('User not found');
  const options = {
    ...feed,
    ...user,
    block_filter_entry_rules: `${user.block_filter_entry_rules}\n${feed.block_filter_entry_rules || ''}`,
    keep_filter_entry_rules: `${user.keep_filter_entry_rules}\n${feed.keep_filter_entry_rules || ''}`,
  };
  const skipExisting = !force && (feed.crawler || feed.ignore_entry_updates);
  const skipped = new Set<string>();
  if (feed.id && items.length) {
    const known = await env.DB.prepare(
      `SELECT value AS hash FROM json_each(?) WHERE EXISTS
      (SELECT 1 FROM entry_tombstones WHERE feed_id=? AND hash=value)
      OR (? AND EXISTS (SELECT 1 FROM entries WHERE feed_id=? AND hash=value))`,
    )
      .bind(JSON.stringify(items.map((item) => item.hash)), feed.id, Number(!!skipExisting), feed.id)
      .all<{ hash: string }>();
    for (const row of known.results) skipped.add(row.hash);
  }
  const entries: Entry[] = [];
  for (const entry of items.reverse()) {
    if (skipped.has(entry.hash) || blocked(entry, options)) continue;
    entry.url = cleanURL(entry.url, feed.urlrewrite_rules);
    const extracted = feed.crawler
      ? await fetchContent(env, entry.url, { ...options, title: entry.title }).catch(() => null)
      : null;
    Object.assign(
      entry,
      extracted || processContent(entry.content, entry.url, options, entry.title, entry.reading_time),
    );
    if (extracted && blocked(entry, options)) continue;
    entries.push(entry);
  }
  return entries;
}

// Batch feed metadata and entries in one transaction. On creation the new feed ID
// isn't available until the batch returns, so look it up by its unique user/URL.
function writes(db: D1Database, feed: Subscription, entries: Entry[]) {
  const statements: D1PreparedStatement[] = [];
  const upsert =
    db.prepare(`INSERT INTO entries (user_id,feed_id,hash,title,url,comments_url,language,published_at,content,author,reading_time,tags)
    SELECT user_id,id,?,?,?,?,?,?,?,?,?,? FROM feeds WHERE user_id=? AND feed_url=? AND (?=0 OR id=?)
      AND NOT EXISTS (SELECT 1 FROM entry_tombstones WHERE feed_id=feeds.id AND hash=?)
    ON CONFLICT(feed_id,hash) DO UPDATE SET title=excluded.title,url=excluded.url,
      comments_url=excluded.comments_url,language=excluded.language,content=excluded.content,
      author=excluded.author,reading_time=excluded.reading_time,tags=excluded.tags`);
  const entryQuery = `SELECT e.id FROM entries e JOIN feeds f ON e.feed_id=f.id
    WHERE f.user_id=? AND f.feed_url=? AND (?=0 OR f.id=?) AND e.hash=?`;
  const prune = db.prepare(
    `DELETE FROM enclosures WHERE entry_id=(${entryQuery}) AND url NOT IN (SELECT value FROM json_each(?))`,
  );
  const attach = db.prepare(`INSERT INTO enclosures (entry_id,user_id,url,mime_type,size)
    SELECT id,user_id,?,?,? FROM entries WHERE id=(${entryQuery})
    ON CONFLICT(entry_id,url) DO UPDATE SET mime_type=excluded.mime_type,size=excluded.size`);
  for (const e of entries) {
    const identity = [feed.user_id, feed.feed_url, feed.id, feed.id, e.hash];
    statements.push(
      upsert.bind(
        e.hash,
        e.title,
        e.url,
        e.comments_url,
        e.language,
        e.published_at,
        e.content,
        e.author,
        e.reading_time,
        JSON.stringify(e.tags),
        ...identity,
      ),
    );
    if (feed.id) statements.push(prune.bind(...identity, JSON.stringify(e.enclosures.map((a) => a.url))));
    for (const a of e.enclosures) statements.push(attach.bind(a.url, a.mime_type, a.size, ...identity));
  }
  return statements;
}

async function iconId(env: ReaderEnv, feed: Feed) {
  const declared = feed.icon || (await siteIcon(env, feed.site_url).catch(() => ''));
  const { response } = await request(env, declared || new URL('/favicon.ico', feed.site_url).href);
  const mime = response.headers.get('content-type')?.split(';')[0] || '';
  if (!/^image\/(png|gif|webp|jpeg|x-icon|vnd.microsoft.icon)$/i.test(mime)) {
    await response.body?.cancel();
    return null;
  }
  const bytes = await readBytes(response, 512 * 1024);
  if (!bytes.length) return null;
  const hash = await sha256(bytes);
  let raw = '';
  for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return env.DB.prepare(
    `INSERT INTO icons(hash,content,mime_type,external_id) VALUES(?,?,?,?)
    ON CONFLICT(hash) DO UPDATE SET hash=excluded.hash RETURNING id`,
  )
    .bind(hash, btoa(raw), mime, hash)
    .first<number>('id');
}

const strings = [
  'user_agent',
  'cookie',
  'username',
  'password',
  'scraper_rules',
  'rewrite_rules',
  'urlrewrite_rules',
  'blocklist_rules',
  'keeplist_rules',
  'block_filter_entry_rules',
  'keep_filter_entry_rules',
  'proxy_url',
];
const flags = [
  'crawler',
  'ignore_entry_updates',
  'disabled',
  'no_media_player',
  'ignore_http_cache',
  'allow_self_signed_certificates',
  'fetch_via_proxy',
  'hide_globally',
  'disable_http2',
];

export async function createFeed(env: ReaderEnv, userId: number, options: Options) {
  const category = Number(options.category_id);
  if (
    !(await env.DB.prepare('SELECT id FROM categories WHERE id=? AND user_id=?')
      .bind(category, userId)
      .first())
  )
    throw new Error('Category not found');
  const input = safeURL(env, String(options.feed_url));
  const { response, url } = await request(env, input.href, { ...options, ignore_http_cache: true });
  const parsed = await parseFeed(url, await readText(response));
  // A cross-origin redirect or self link must not acquire saved credentials on the next poll.
  const feed_url = new URL(parsed.feed_url).origin === input.origin ? parsed.feed_url : input.href;
  if (
    await env.DB.prepare('SELECT id FROM feeds WHERE user_id=? AND feed_url IN (?,?,?)')
      .bind(userId, feed_url, url, input.href)
      .first()
  )
    throw new Error('Feed already exists');
  const feed = { ...options, user_id: userId, id: 0, feed_url };
  const entries = await prepareEntries(env, parsed.entries, feed, false);
  const icon = await iconId(env, parsed).catch(() => null);
  const fields = [
    'user_id',
    'category_id',
    'feed_url',
    'site_url',
    'title',
    'description',
    'language',
    'icon_id',
    'next_check_at',
    'etag_header',
    'last_modified_header',
    ...strings,
    ...flags,
  ];
  const insert = env.DB.prepare(
    `INSERT INTO feeds (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')}) RETURNING id`,
  ).bind(
    userId,
    category,
    feed_url,
    parsed.site_url,
    parsed.title,
    parsed.description,
    parsed.language,
    icon,
    nextCheck(response.headers, parsed.ttl),
    response.headers.get('etag') || '',
    response.headers.get('last-modified') || '',
    ...strings.map((k) => String(options[k] ?? '')),
    ...flags.map((k) => Number(!!options[k])),
  );
  const [result] = await env.DB.batch<{ id: number }>([insert, ...writes(env.DB, feed, entries)]);
  return result.results[0].id;
}

const nextPageCheck = () => new Date(Date.now() + 6 * 3600000).toISOString();

export async function subscribePage(env: ReaderEnv, uid: number, category: number, token: string) {
  const db = env.DB;
  const page = await confirmedPage(db, uid, token);
  if (!(await db.prepare('SELECT id FROM categories WHERE user_id=? AND id=?').bind(uid, category).first()))
    throw new Error('Category not found.');
  if (await db.prepare('SELECT id FROM feeds WHERE user_id=? AND feed_url=?').bind(uid, page.url).first())
    throw new Error('Feed already exists.');
  const feed = { user_id: uid, feed_url: page.url, id: 0 };
  const entries = await prepareEntries(env, await pageEntries(page.articles), feed, false);
  const [result] = await db.batch<{ id: number }>([
    db
      .prepare(
        `INSERT INTO feeds(user_id,category_id,feed_url,site_url,title,next_check_at,ignore_entry_updates)
      SELECT user_id,?,?,?,?,?,1 FROM webpage_previews WHERE user_id=? AND token=? AND expires>unixepoch()
      AND (SELECT count(*) FROM webpage_feeds w JOIN feeds f ON f.id=w.feed_id WHERE f.user_id=?)<10 RETURNING id`,
      )
      .bind(category, page.url, page.url, page.title, nextPageCheck(), uid, token, uid),
    db
      .prepare('INSERT INTO webpage_feeds SELECT id,feed_url FROM feeds WHERE user_id=? AND feed_url=?')
      .bind(uid, page.url),
    ...writes(db, feed, entries),
    db
      .prepare("UPDATE webpage_previews SET snapshot='',selected=NULL,expires=0 WHERE user_id=? AND token=?")
      .bind(uid, token),
  ]);
  if (!result.results.length) throw new Error('Preview expired or limit of 10 webpage feeds reached.');
  return result.results[0].id;
}

export async function refreshFeed(env: ReaderEnv, feedId: number, force = false) {
  const feed = await env.DB.prepare(
    'SELECT f.*,w.source FROM feeds f LEFT JOIN webpage_feeds w ON w.feed_id=f.id WHERE f.id=?',
  )
    .bind(feedId)
    .first<Subscription & { source: string | null; parsing_error_count: number }>();
  if (!feed) throw new Error('Feed not found');
  if (feed.source) {
    // Claim the interval before network I/O, including for overlapping manual and Workflow refreshes.
    const claim = await env.DB.prepare(
      'UPDATE feeds SET next_check_at=? WHERE id=? AND disabled=0 AND next_check_at<=?',
    )
      .bind(nextPageCheck(), feedId, new Date().toISOString())
      .run();
    if (!claim.meta.changes) return;
  }
  try {
    if (feed.source) {
      const articles = await pollPage(env.AI, feed.source);
      const entries = await prepareEntries(
        env,
        await pageEntries(articles),
        { ...feed, crawler: false, ignore_entry_updates: true },
        false,
      );
      await env.DB.batch([
        env.DB.prepare(
          "UPDATE feeds SET checked_at=?,parsing_error_count=0,parsing_error_message='' WHERE id=?",
        ).bind(new Date().toISOString(), feedId),
        ...writes(env.DB, feed, entries),
      ]);
      return;
    }
    const ignore = force || !!feed.ignore_http_cache;
    const { response, url } = await request(env, feed.feed_url, { ...feed, ignore_http_cache: ignore });
    const etag = response.headers.get('etag') || '',
      modified = response.headers.get('last-modified') || '';
    const unchanged =
      response.status === 304 ||
      (!ignore && (etag ? etag === feed.etag_header : modified && modified === feed.last_modified_header));
    const success = `UPDATE feeds SET checked_at=?,next_check_at=?,parsing_error_message='',parsing_error_count=0,etag_header=?,last_modified_header=?`;
    if (unchanged) {
      await response.body?.cancel();
      await env.DB.prepare(`${success} WHERE id=? AND feed_url=?`)
        .bind(
          new Date().toISOString(),
          nextCheck(response.headers),
          etag || feed.etag_header,
          modified || feed.last_modified_header,
          feedId,
          feed.feed_url,
        )
        .run();
      return;
    }
    const parsed = await parseFeed(url, await readText(response));
    const entries = await prepareEntries(env, parsed.entries, feed, force);
    const icon = force || !feed.icon_id ? await iconId(env, parsed).catch(() => null) : null;
    const update = env.DB.prepare(
      `${success},language=?,icon_id=coalesce(?,icon_id) WHERE id=? AND feed_url=?`,
    ).bind(
      new Date().toISOString(),
      nextCheck(response.headers, parsed.ttl),
      etag,
      modified,
      parsed.language,
      icon,
      feedId,
      feed.feed_url,
    );
    await env.DB.batch([update, ...writes(env.DB, feed, entries)]);
  } catch (error) {
    const retryHours = Math.min(24, 2 ** feed.parsing_error_count);
    await env.DB.prepare(
      `UPDATE feeds SET checked_at=?,next_check_at=?,parsing_error_count=parsing_error_count+1,parsing_error_message=? WHERE id=? AND feed_url=?`,
    )
      .bind(
        new Date().toISOString(),
        feed.source ? nextPageCheck() : new Date(Date.now() + retryHours * 3600000).toISOString(),
        error instanceof Error ? error.message : 'Unable to refresh feed',
        feedId,
        feed.feed_url,
      )
      .run();
    throw error;
  }
}

export async function scheduled(env: {
  DB: D1Database;
  REFRESH: {
    createBatch(batch: WorkflowInstanceCreateOptions<{ feedId: number }>[]): Promise<WorkflowInstance[]>;
  };
}) {
  const due = await env.DB.prepare(
    `SELECT id,next_check_at FROM feeds WHERE disabled=0 AND next_check_at<=? ORDER BY next_check_at,id LIMIT 100`,
  )
    .bind(new Date().toISOString())
    .all<{ id: number; next_check_at: string }>();
  // Deduplicate overlapping cron runs, but allow recovery if a Workflow timed
  // out before it could persist next_check_at.
  const window = Math.floor(Date.now() / 600000);
  if (due.results.length)
    await env.REFRESH.createBatch(
      due.results.map((row) => ({
        id: `feed-${row.id}-${Date.parse(row.next_check_at)}-${window}`,
        params: { feedId: row.id },
      })),
    );
}
