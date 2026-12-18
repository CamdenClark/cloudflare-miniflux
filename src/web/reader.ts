import type { User } from '../types';
import { sanitize } from '../feeds/service';
import { model, type Row, type View } from './render';

const joins = `FROM entries e JOIN feeds f ON f.id=e.feed_id JOIN categories c ON c.id=f.category_id`;
const visible = 'f.hide_globally=0 AND c.hide_globally=0';
const columns = `e.id,e.title,e.url,e.comments_url,e.status,e.language,e.published_at,e.starred,e.share_code,e.reading_time,e.feed_id,
 f.title AS feed_title,f.language AS feed_language,f.site_url,f.no_media_player,c.title AS category_title,c.id AS category_id,
 f.icon_id,(NOT (${visible})) AS hidden_globally,(SELECT external_id FROM icons WHERE id=f.icon_id) AS external_id`;

export function feedModel(row: Row) {
  return {
    ...model(row),
    Stale: !row.disabled && row.parsing_error_count >= 3,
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

export function nav(db: D1Database, id: number) {
  return db
    .prepare(
      `SELECT (SELECT count(*) ${joins} WHERE e.user_id=?1 AND e.status='unread' AND ${visible}) AS countUnread,
    (SELECT count(*) FROM feeds WHERE user_id=?1 AND parsing_error_count>0) AS countErrorFeeds,
    (SELECT json_extract(settings,'$.webhook_enabled') FROM integrations WHERE user_id=?1) AS hasSaveEntry`,
    )
    .bind(id);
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

const article = `SELECT ${columns},e.content,e.author,e.tags,e.user_id ${joins} WHERE e.status<>'removed'`;
const enclosures = 'SELECT * FROM enclosures WHERE entry_id=? AND user_id=? ORDER BY id';

function articleModel(row: Row, media: Row[]) {
  const entry = entryModel(row);
  entry.Content = sanitize(row.content, row.url || row.site_url);
  entry.Tags = JSON.parse(row.tags);
  entry.Enclosures = media.map((m) => ({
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
export async function shared(db: D1Database, code: string) {
  const row = await db.prepare(`${article} AND e.share_code=? AND e.share_code<>''`).bind(code).first<Row>();
  if (!row) return null;
  const media = await db.prepare(enclosures).bind(row.id, row.user_id).all<Row>();
  return articleModel(row, media.results);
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
  let scope: D1PreparedStatement | undefined;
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
      scope = db
        .prepare(
          isFeed
            ? 'SELECT f.*,c.title AS category_title FROM feeds f JOIN categories c ON c.id=f.category_id WHERE f.user_id=? AND f.id=?'
            : 'SELECT * FROM categories WHERE user_id=? AND id=?',
        )
        .bind(user.id, scoped[3]);
      filters.push(isFeed ? 'f.id=?' : 'c.id=?');
      args.push(scoped[3]);
    }
  }
  async function load(statements: D1PreparedStatement[]) {
    if (scope) statements.push(scope);
    const results = await db.batch<Row>(statements);
    if (scope) {
      const target = results.pop()!.results[0];
      if (!target) return null;
      data[kind] = kind === 'feed' ? feedModel(target) : model(target);
    }
    return results;
  }
  const direction = user.entry_sorting_direction === 'desc' ? 'DESC' : 'ASC';
  const field = user.entry_sorting_order === 'created_at' ? 'created_at' : 'published_at';
  const order =
    kind === 'history'
      ? 'e.changed_at DESC,e.published_at DESC,e.id DESC'
      : `${mode === 'all' ? "(e.status='read')," : ''}e.${field} ${direction},e.id ${direction}`;
  const where = filters.join(' AND ');
  if (id) {
    // Resolve neighbors before marking read, which can change the entry's position.
    const results = await load([
      db.prepare(`${article} AND e.user_id=? AND e.id=?`).bind(user.id, id),
      db.prepare(enclosures).bind(id, user.id),
      db.prepare(
        `SELECT n.prev,n.next,p.title AS prevTitle,s.title AS nextTitle FROM (
          SELECT e.id,lag(e.id) OVER w AS prev,lead(e.id) OVER w AS next ${joins}
          WHERE e.user_id=? AND (e.id=? OR (${where})) WINDOW w AS (ORDER BY ${order})
        ) n LEFT JOIN entries p ON p.id=n.prev AND p.user_id=?1
        LEFT JOIN entries s ON s.id=n.next AND s.user_id=?1 WHERE n.id=?`,
      ).bind(user.id, id, ...args, id),
    ]);
    if (!results || !results[0].results.length) return missing();
    const [rows, media, neighbors] = results;
    const entry = articleModel(rows.results[0], media.results);
    const near = neighbors.results[0];
    for (const side of ['prev', 'next'])
      if (near?.[side]) {
        data[side + 'Entry'] = { Title: near[side + 'Title'] };
        data[side + 'EntryRoute'] = path.replace(/\d+$/, String(near[side]));
      }
    // Only same-origin navigations (or direct visits) can trigger a read-on-view update.
    if (
      entry.Status === 'unread' &&
      user.mark_read_on_view &&
      !(user.mark_read_on_media_player_completion && entry.Enclosures.FindMediaPlayerEnclosure)
    ) {
      const [, navigation] = await db.batch<Row>([
        db.prepare("UPDATE entries SET status='read',changed_at=? WHERE user_id=? AND id=? AND status='unread'")
          .bind(new Date().toISOString(), user.id, entry.ID),
        nav(db, user.id),
      ]);
      data.navigation = navigation.results[0];
      entry.Status = 'read';
    }
    if (user.always_open_external_links && /^https?:\/\//i.test(entry.URL) && URL.canParse(entry.URL))
      return Response.redirect(entry.URL, 302);
    return page('entry', { ...data, entry });
  }
  const limit = user.entries_per_page;
  const offset = Math.max(0, Number.parseInt(url.searchParams.get('offset') || '0') || 0);
  const base = `${joins} WHERE e.user_id=? AND ${where}`;
  const results = await load([
    nav(db, user.id),
    db
      .prepare(`SELECT ${columns} ${base} ORDER BY ${order} LIMIT ? OFFSET ?`)
      .bind(user.id, ...args, limit, offset),
    ...(kind === 'unread' ? [] : [db.prepare(`SELECT count(*) AS total ${base}`).bind(user.id, ...args)]),
  ]);
  if (!results) return missing();
  const [navigation, entries, count] = results;
  data.navigation = navigation.results[0];
  const total = count ? count.results[0].total : data.navigation.countUnread;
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
