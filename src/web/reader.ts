import type { User } from '../types';
import { sanitize } from '../feeds/service';
import { model, type Row, type View } from './render';

const joins = `FROM entries e JOIN feeds f ON f.id=e.feed_id JOIN categories c ON c.id=f.category_id`;
const visible = 'f.hide_globally=0 AND c.hide_globally=0';
const columns = `e.id,e.title,e.url,e.comments_url,e.status,e.language,e.published_at,e.starred,e.share_code,e.reading_time,e.feed_id,
 f.title AS feed_title,f.language AS feed_language,f.site_url,f.no_media_player,c.title AS category_title,c.id AS category_id,
 f.icon_id,(SELECT external_id FROM icons WHERE id=f.icon_id) AS external_id`;

export function feedModel(row: Row) {
  return {
    ...model(row),
    Category: { ID: row.category_id, Title: row.category_title },
    Icon: { IconID: row.icon_id || 0, ExternalIconID: row.external_id },
  };
}
function entryModel(row: Row) {
  const feed = feedModel(row);
  return {
    ...model(row),
    Feed: { ...feed, ID: row.feed_id, Title: row.feed_title, Language: row.feed_language },
  } as Row;
}

export async function nav(db: D1Database, id: number) {
  return db
    .prepare(
      `SELECT (SELECT count(*) ${joins} WHERE e.user_id=?1 AND e.status='unread' AND ${visible}) AS countUnread,
    (SELECT count(*) FROM feeds WHERE user_id=?1 AND parsing_error_count>0) AS countErrorFeeds,
    (SELECT json_extract(settings,'$.webhook_enabled') FROM integrations WHERE user_id=?1) AS hasSaveEntry`,
    )
    .bind(id)
    .first();
}
export async function status(db: D1Database, user: User, body: Row) {
  const { entry_ids: ids, status } = body;
  if (
    !['read', 'unread'].includes(status) ||
    !Array.isArray(ids) ||
    !ids.length ||
    !ids.every(Number.isSafeInteger)
  )
    return new Response('Invalid status or IDs', { status: 400 });
  const filter = `user_id=? AND id IN (SELECT value FROM json_each(?)) AND status<>? AND status<>'removed'`;
  const args = [user.id, JSON.stringify(ids), status];
  const [count] = await db.batch<{ n: number }>([
    db
      .prepare(
        `SELECT count(*) AS n FROM entries WHERE ${filter} AND feed_id IN (SELECT f.id FROM feeds f JOIN categories c ON c.id=f.category_id WHERE ${visible})`,
      )
      .bind(...args),
    db
      .prepare(`UPDATE entries SET status=?,changed_at=? WHERE ${filter}`)
      .bind(status, new Date().toISOString(), ...args),
  ]);
  return Response.json(count.results[0].n);
}

async function article(db: D1Database, filter: string, ...args: unknown[]) {
  const row = await db
    .prepare(
      `SELECT ${columns},e.content,e.author,e.tags,e.user_id ${joins} WHERE e.status<>'removed' AND ${filter}`,
    )
    .bind(...args)
    .first<Row>();
  if (!row) return null;
  const entry = entryModel(row);
  entry.Content = sanitize(row.content, row.url || row.site_url);
  entry.Tags = JSON.parse(row.tags);
  const media = await db
    .prepare('SELECT * FROM enclosures WHERE entry_id=? AND user_id=? ORDER BY id')
    .bind(row.id, row.user_id)
    .all<Row>();
  entry.Enclosures = media.results.map((m) => ({
    ...model(m),
    IsAudio: m.mime_type.startsWith('audio/'),
    IsVideo: m.mime_type.startsWith('video/'),
    IsImage: m.mime_type.startsWith('image/'),
    Html5MimeType: m.mime_type,
  }));
  Object.defineProperty(entry.Enclosures, 'FindMediaPlayerEnclosure', {
    value: entry.Enclosures.find((m: Row) => m.IsAudio || m.IsVideo),
  });
  return entry;
}
export function shared(db: D1Database, code: string) {
  return article(db, "e.share_code=? AND e.share_code<>''", code);
}

export type Page = (view: View, data?: Row, status?: number) => Promise<Response>;
const lists: Record<string, View> = {
  unread: 'unread_entries',
  history: 'history_entries',
  starred: 'starred_entries',
  search: 'search',
  shares: 'shared_entries',
  feed: 'feed_entries',
  category: 'category_entries',
  tags: 'tag_entries',
};
export async function read(db: D1Database, user: User, url: URL, page: Page) {
  const path = url.pathname;
  const global = path.match(/^\/(unread|history|starred|search|shares)(?:\/entry\/(\d+))?$/);
  const scoped = path.match(
    /^\/(?:(unread|starred)\/)?(feed|category|tags)\/([^/]+)\/(?:entries(?:\/(all|starred))?|entry\/(\d+))$/,
  );
  if (!global && !scoped) return;
  const kind = global?.[1] ?? scoped![2];
  const id = global?.[2] ?? scoped?.[5];
  const mode = global?.[1] ?? (id ? scoped?.[1] || 'all' : scoped?.[4] || 'unread');
  const q = url.searchParams.get('q')?.trim() ?? '';
  const unread = kind === 'search' && url.searchParams.get('unread') === '1';
  const data: Row = {
    menu:
      kind === 'feed' ? 'feeds' : kind === 'category' ? 'categories' : kind === 'shares' ? 'history' : kind,
    searchQuery: q,
    searchUnreadOnly: unread,
    showOnlyUnreadEntries: mode === 'unread',
    showOnlyStarredEntries: mode === 'starred',
  };
  const filters = ["e.status<>'removed'"];
  const args: unknown[] = [];
  const missing = () => new Response('Not found', { status: 404 });
  if (kind === 'unread') filters.push(visible);
  if (mode === 'unread' || unread) filters.push("e.status='unread'");
  if (mode === 'starred') filters.push('e.starred=1');
  if (kind === 'history') filters.push("e.status='read'");
  if (kind === 'shares') filters.push("e.share_code<>''");
  if (kind === 'search') {
    if (!q && !id) return page('search', { ...data, total: 0 });
    for (const word of q.split(/\s+/).slice(0, 32)) {
      filters.push("instr(lower(e.title||' '||e.content||' '||e.author||' '||e.url),lower(?))>0");
      args.push(word);
    }
  }
  if (scoped) {
    if (kind === 'tags') {
      try {
        data.tagName = decodeURIComponent(scoped[3]);
      } catch {
        return missing();
      }
      filters.push('EXISTS (SELECT 1 FROM json_each(e.tags) WHERE value=?)');
      args.push(data.tagName);
    } else {
      if (!/^\d+$/.test(scoped[3])) return missing();
      const isFeed = kind === 'feed';
      const target = await db
        .prepare(
          isFeed
            ? 'SELECT f.*,c.title AS category_title FROM feeds f JOIN categories c ON c.id=f.category_id WHERE f.user_id=? AND f.id=?'
            : 'SELECT * FROM categories WHERE user_id=? AND id=?',
        )
        .bind(user.id, scoped[3])
        .first<Row>();
      if (!target) return missing();
      data[kind] = isFeed ? feedModel(target) : model(target);
      filters.push(isFeed ? 'f.id=?' : 'c.id=?');
      args.push(target.id);
    }
  }
  const direction = user.entry_sorting_direction === 'desc' ? 'DESC' : 'ASC';
  const field = user.entry_sorting_order === 'created_at' ? 'created_at' : 'published_at';
  const order =
    kind === 'history'
      ? 'e.changed_at DESC,e.published_at DESC,e.id DESC'
      : `${mode === 'all' ? "(e.status='read')," : ''}e.${field} ${direction},e.id ${direction}`;
  const where = filters.join(' AND ');
  if (id) {
    const entry = await article(db, 'e.user_id=? AND e.id=?', user.id, id);
    if (!entry) return missing();
    const near = await db
      .prepare(
        `SELECT * FROM (SELECT e.id,lag(e.id) OVER w AS prev,lead(e.id) OVER w AS next ${joins}
      WHERE e.user_id=? AND (e.id=? OR (${where})) WINDOW w AS (ORDER BY ${order})) WHERE id=?`,
      )
      .bind(user.id, id, ...args, id)
      .first<Row>();
    for (const side of ['prev', 'next'])
      if (near?.[side]) {
        data[side + 'Entry'] = model(
          (await db
            .prepare('SELECT title FROM entries WHERE id=? AND user_id=?')
            .bind(near[side], user.id)
            .first<Row>()) ?? {},
        );
        data[side + 'EntryRoute'] = path.replace(/\d+$/, String(near[side]));
      }
    // Only same-origin navigations (or direct visits) can trigger a read-on-view update.
    if (
      entry.Status === 'unread' &&
      user.mark_read_on_view &&
      !(user.mark_read_on_media_player_completion && entry.Enclosures.FindMediaPlayerEnclosure)
    ) {
      await status(db, user, { entry_ids: [entry.ID], status: 'read' });
      entry.Status = 'read';
    }
    if (user.always_open_external_links && /^https?:\/\//i.test(entry.URL) && URL.canParse(entry.URL))
      return Response.redirect(entry.URL, 302);
    return page('entry', { ...data, entry });
  }
  const limit = user.entries_per_page;
  const offset = Math.max(0, Number.parseInt(url.searchParams.get('offset') || '0') || 0);
  const base = `${joins} WHERE e.user_id=? AND ${where}`;
  const [count, entries] = await db.batch<Row>([
    db.prepare(`SELECT count(*) AS total ${base}`).bind(user.id, ...args),
    db
      .prepare(`SELECT ${columns} ${base} ORDER BY ${order} LIMIT ? OFFSET ?`)
      .bind(user.id, ...args, limit, offset),
  ]);
  const total = count.results[0].total;
  const pagination = {
    Route: path,
    SearchQuery: q,
    UnreadOnly: unread,
    ShowFirst: offset > 0,
    ShowPrev: offset > 0,
    ShowNext: offset + limit < total,
    ShowLast: offset + limit < total,
    FirstOffset: 0,
    PrevOffset: Math.max(0, offset - limit),
    NextOffset: offset + limit,
    LastOffset: Math.max(0, Math.ceil(total / limit) - 1) * limit,
  };
  return page(lists[kind], { ...data, total, entries: entries.results.map(entryModel), pagination });
}
