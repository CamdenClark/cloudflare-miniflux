import type { Env, User } from '../types';

export type Context = {
  request: Request;
  env: Env;
  ctx: ExecutionContext;
  user: User;
  db: D1Database;
  url: URL;
};
export type Row = Record<string, any>;
export const json = (data: unknown, status = 200) => Response.json(data, { status });
export const empty = (status = 204) => new Response(null, { status });
export function fail(message: string, status = 400): never {
  throw json({ error_message: message }, status);
}
export function missing(): never {
  return fail('resource not found', 404);
}
export function forbidden(): never {
  return fail('access forbidden', 403);
}
export function required<T>(value: T | null | undefined): T {
  return value ?? missing();
}
export function integer(value: string | null, fallback = 0) {
  return value && /^[+-]?\d+$/.test(value) && Number.isSafeInteger(+value) ? +value : fallback;
}
export function id(value: string, name: string) {
  const n = integer(value);
  // A valid int64 beyond D1's safe JS integer range must not alias another row.
  if (
    !n &&
    /^\d{16,19}$/.test(value) &&
    BigInt(value) > BigInt(Number.MAX_SAFE_INTEGER) &&
    BigInt(value) <= 9223372036854775807n
  )
    missing();
  if (n <= 0) fail(`invalid ${name} ID`);
  return n;
}
export function flag(value: string | null, fallback = false) {
  if (value && /^(1|true|t)$/i.test(value)) return true;
  if (value && /^(0|false|f)$/i.test(value)) return false;
  return fallback;
}
export async function body(request: Request, fields: string, bools = '', numbers = ''): Promise<Row> {
  const input = await request.json<Row>().catch(() => fail('invalid JSON'));
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('expected a JSON object');
  const result: Row = {};
  for (const [type, keys] of [
    ['string', fields],
    ['boolean', bools],
    ['number', numbers],
  ]) {
    for (const key of keys.split(' ')) {
      if (!key || input[key] == null) continue;
      if (
        typeof input[key] !== type ||
        (type === 'number' && key !== 'media_playback_rate' && !Number.isSafeInteger(input[key]))
      )
        fail(`invalid ${key}`);
      result[key] = input[key];
    }
  }
  return result;
}
export function booleans(row: Row, keys: string) {
  for (const key of keys.split(' ')) if (key in row) row[key] = !!row[key];
  return row;
}
// Only pass columns selected by body() or explicitly assigned by the handler.
export function update(db: D1Database, table: string, values: Row, where: string, ...args: unknown[]) {
  return db
    .prepare(
      `UPDATE ${table} SET ${Object.keys(values)
        .map((k) => `${k}=?`)
        .join(',')} WHERE ${where}`,
    )
    .bind(...Object.values(values).map((v) => (typeof v === 'boolean' ? Number(v) : v)), ...args);
}
export async function rows(db: D1Database, sql: string, ...args: unknown[]) {
  return (
    await db
      .prepare(sql)
      .bind(...args)
      .all<Row>()
  ).results;
}
export function one(db: D1Database, sql: string, ...args: unknown[]) {
  return db
    .prepare(sql)
    .bind(...args)
    .first<Row>();
}
export function owned(
  db: D1Database,
  uid: number,
  table: 'feeds' | 'categories' | 'entries' | 'enclosures',
  key: number,
) {
  return one(db, `SELECT * FROM ${table} WHERE user_id=? AND id=?`, uid, key);
}
export function markRead(
  db: D1Database,
  uid: number,
  scope: 'feed' | 'category' | 'all',
  key: number,
  before?: string,
) {
  const where = ['user_id=?', "status='unread'"];
  const params: (string | number)[] = [new Date().toISOString(), uid];
  if (scope !== 'all') {
    where.push(scope === 'feed' ? 'feed_id=?' : 'feed_id IN (SELECT id FROM feeds WHERE category_id=?)');
    params.push(key);
  }
  if (before) {
    where.push('published_at < ?');
    params.push(before);
  }
  return db
    .prepare(`UPDATE entries SET status='read', changed_at=? WHERE ${where.join(' AND ')}`)
    .bind(...params)
    .run();
}
export function changeEntries(db: D1Database, uid: number, ids: number[], values: Row) {
  return update(
    db,
    'entries',
    { ...values, changed_at: new Date().toISOString() },
    'user_id=? AND id IN (SELECT value FROM json_each(?))',
    uid,
    JSON.stringify(ids),
  ).run();
}
