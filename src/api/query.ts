import { fail, flag, integer, json, owned, rows, type Context, type Row } from './common';
import { feedList } from './subscriptions';

const orders: Record<string, string> = {
  id: 'e.id',
  status: "(e.status='read')",
  changed_at: 'e.changed_at',
  published_at: 'e.published_at',
  created_at: 'e.created_at',
  category_title: 'c.title',
  category_id: 'f.category_id',
  title: 'e.title',
  author: 'e.author',
};
const times = ['before', 'after', 'published_before', 'published_after', 'changed_before', 'changed_after'];
const identifiers = ['feed_id', 'category_id', 'before_entry_id', 'after_entry_id'];
export function checkStatus(status: string) {
  if (status !== 'read' && status !== 'unread')
    fail('invalid entry status, valid status values are: "read" and "unread"');
}
function validateIDs(url: URL) {
  if (url.search.includes(';')) fail('invalid query parameters');
  try {
    decodeURIComponent(url.search);
  } catch {
    fail('invalid query parameters');
  }
  const q = url.searchParams;
  for (const key of [
    ...times,
    ...identifiers,
    'starred',
    'globally_visible',
    'order',
    'direction',
    'search',
  ]) {
    if (q.getAll(key).length > 1) fail(`invalid ${key} parameter, must be specified only once`);
  }
  for (const key of identifiers)
    if (q.has(key) && integer(q.get(key)) <= 0) fail(`invalid ${key} parameter, must be a positive integer`);
  for (const key of times)
    if (q.has(key) && integer(q.get(key), -1) < 0)
      fail(`invalid ${key} parameter, must be a non-negative integer`);
  for (const key of ['starred', 'globally_visible'])
    if (q.has(key) && !['true', 'false'].includes(q.get(key)!))
      fail(`invalid ${key} parameter, must be "true" or "false"`);
  if (q.getAll('status').some((s) => !s.trim())) checkStatus('');
}

export async function expand(db: D1Database, uid: number, entries: Row[]) {
  if (!entries.length) return [];
  const feeds = await feedList(
    db,
    uid,
    'f.id IN (SELECT value FROM json_each(?))',
    JSON.stringify([...new Set(entries.map((e) => e.feed_id))]),
  );
  const byFeed = new Map(feeds.map((f) => [f.id, f]));
  const media = await rows(
    db,
    'SELECT * FROM enclosures WHERE user_id=? AND entry_id IN (SELECT value FROM json_each(?)) ORDER BY id',
    uid,
    JSON.stringify(entries.map((e) => e.id)),
  );
  const byEntry = new Map<number, Row[]>();
  for (const m of media) {
    const group = byEntry.get(m.entry_id) ?? [];
    group.push(m);
    byEntry.set(m.entry_id, group);
  }
  return entries.map((e) => ({
    ...e,
    tags: JSON.parse(e.tags || '[]'),
    starred: !!e.starred,
    feed: byFeed.get(e.feed_id),
    enclosures: byEntry.get(e.id) ?? [],
  }));
}

export async function listEntries({ db, user, url }: Context, ids: boolean, feed = 0, category = 0) {
  const q = url.searchParams;
  if (ids) validateIDs(url);
  const order = q.get('order') ?? (ids ? 'id' : 'published_at');
  const dir = q.get('direction') ?? (ids ? 'desc' : 'asc');
  if (!Object.hasOwn(orders, order))
    fail(
      `invalid entry order, valid order values are: ${Object.keys(orders)
        .map((k) => `"${k}"`)
        .join(', ')}`,
    );
  if (!['asc', 'desc'].includes(dir)) fail('invalid direction, valid direction values are: "asc" or "desc"');
  let limit = integer(q.get('limit'), ids ? 10000 : 100),
    offset = integer(q.get('offset'));
  if (!ids && offset < 0) fail('offset value should be >= 0');
  if (!ids && limit < 0) fail('limit value should be >= 0');
  if (!ids && limit > 1000) fail('limit value should be <= 1000');
  if (limit <= 0 || limit > 10000) limit = ids ? 10000 : 1000;
  const conditions = ['e.user_id=?'];
  const args: unknown[] = [user.id];
  function add(sql: string, value: unknown) {
    conditions.push(sql);
    args.push(value);
  }
  feed ||= integer(q.get('feed_id'));
  category ||= integer(q.get('category_id'));
  if (category > 0) {
    if (!(await owned(db, user.id, 'categories', category))) fail('invalid category ID');
    add('f.category_id=?', category);
  }
  if (feed > 0) {
    if (!(await owned(db, user.id, 'feeds', feed))) fail('invalid feed ID');
    add('e.feed_id=?', feed);
  }
  const statuses = q
    .getAll('status')
    .map((s) => s.trim())
    .filter(Boolean);
  statuses.forEach(checkStatus);
  if (new Set(statuses).size === 1) add('e.status=?', statuses[0]);
  if (q.has('globally_visible') && flag(q.get('globally_visible'), true))
    conditions.push('NOT f.hide_globally AND NOT c.hide_globally');
  const starred = q.get('starred');
  if (starred && /^(0|1|true|false|t|f)$/i.test(starred)) add('e.starred=?', Number(flag(starred)));
  for (const key of [...times, 'before_entry_id', 'after_entry_id']) {
    const raw = q.get(key);
    if (times.includes(key) && raw && /^\+?\d+$/.test(raw) && Number(raw) >= 9224318016000)
      fail(`invalid ${key} parameter, timestamp is out of range`);
    const value = integer(raw);
    if (value <= 0) continue;
    const op = key.includes('before') ? '<' : '>';
    if (key.endsWith('_id')) add(`e.id ${op} ?`, value);
    else {
      const field = key.startsWith('changed') ? 'changed_at' : 'published_at';
      add(`unixepoch(e.${field},'subsec') ${op} ?`, value);
    }
  }
  for (const key of ['search', 'tags'])
    if (q.getAll(key).some((s) => /[\0\ufffd]/.test(s)))
      fail(`invalid ${key} parameter, must be valid UTF-8 without null bytes`);
  const tags = q
    .getAll('tags')
    .map((s) => s.trim())
    .filter(Boolean);
  if (tags.length)
    add(
      `NOT EXISTS (SELECT 1 FROM json_each(?) t WHERE NOT EXISTS (SELECT 1 FROM json_each(e.tags) et WHERE et.value=t.value COLLATE NOCASE))`,
      JSON.stringify(tags),
    );
  const search = q.get('search')?.trim();
  if (search)
    add(
      `NOT EXISTS (SELECT 1 FROM json_each(?) term WHERE instr(lower(e.title||' '||e.content||' '||e.author),lower(term.value))=0)`,
      JSON.stringify(search.split(/\s+/)),
    );
  const from = `FROM entries e JOIN feeds f ON e.feed_id=f.id AND e.user_id=f.user_id JOIN categories c ON f.category_id=c.id AND c.user_id=e.user_id WHERE ${conditions.join(' AND ')}`;
  const sort = `${orders[order]} ${dir}, ${search ? '(instr(lower(e.title),lower(?))>0) DESC,' : ''} e.id ${dir}`;
  const [count, page] = await db.batch<Row>([
    db.prepare(`SELECT count(*) total ${from}`).bind(...args),
    db
      .prepare(`SELECT ${ids ? 'e.id' : 'e.*'} ${from} ORDER BY ${sort} LIMIT ? OFFSET ?`)
      .bind(...args, ...(search ? [search] : []), limit, Math.max(offset, 0)),
  ]);
  const total = count.results[0].total;
  return ids
    ? json({ total, entry_ids: page.results.map((e) => e.id) })
    : json({ total, entries: await expand(db, user.id, page.results) });
}
