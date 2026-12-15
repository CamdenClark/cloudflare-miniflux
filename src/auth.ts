import { timingSafeEqual } from 'node:crypto';
import type { Env, User } from './types';

const encoder = new TextEncoder();
const sessionLifetime = 30 * 86400;

function hex(data: ArrayBuffer) {
  return Array.from(new Uint8Array(data), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function randomToken(): string {
  return hex(crypto.getRandomValues(new Uint8Array(32)).buffer);
}

export async function digest(token: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', encoder.encode(token)));
}

async function derive(password: string, salt: string) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  // Workers Web Crypto caps PBKDF2 at 100,000 iterations.
  return hex(
    await crypto.subtle.deriveBits(
      {
        name: 'PBKDF2',
        hash: 'SHA-256',
        salt: encoder.encode(salt),
        iterations: 100_000,
      },
      key,
      256,
    ),
  );
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomToken();
  return `pbkdf2-sha256$100000$${salt}$${await derive(password, salt)}`;
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  const parts = /^pbkdf2-sha256\$100000\$([a-f0-9]{64})\$([a-f0-9]{64})$/.exec(hash);
  if (!parts || !password) return false;
  return timingSafeEqual(encoder.encode(await derive(password, parts[1])), encoder.encode(parts[2]));
}

// As in upstream storage/user.go, create the account and its All category atomically.
export async function createUser(
  db: D1Database,
  username: string,
  password: string,
  isAdmin: boolean,
  bootstrap = false,
): Promise<number> {
  const hash = await hashPassword(password);
  const name = username.toLowerCase();
  const [insert] = await db.batch<{ id: number }>([
    db
      .prepare(
        `INSERT INTO users(username,password_hash,is_admin) SELECT ?,?,?
      WHERE ?=0 OR NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name='users' AND seq>0)
      RETURNING id`,
      )
      .bind(name, hash, Number(isAdmin), Number(bootstrap)),
    db
      .prepare(
        `INSERT INTO categories(user_id,title) SELECT id,'All' FROM users
      WHERE username=? AND password_hash=?`,
      )
      .bind(name, hash),
  ]);
  return insert.results[0]?.id ?? 0;
}

type Account = Omit<User, 'is_admin'> & { is_admin: number; password_hash: string };

function publicUser({ password_hash, is_admin, ...user }: Account): User {
  return { ...user, is_admin: Boolean(is_admin) };
}

async function authenticate(env: Env, username: string, password: string): Promise<User | null> {
  if (!username || !password || password.length > 4096) return null;
  const query = env.DB.prepare('SELECT * FROM users WHERE username=?').bind(username.toLowerCase());
  let row = await query.first<Account>();
  if (!row && env.ADMIN_USERNAME?.toLowerCase() === username.toLowerCase() && env.ADMIN_PASSWORD) {
    await createUser(env.DB, username, env.ADMIN_PASSWORD, true, true);
    row = await query.first<Account>();
  }
  // Do the same derivation for an unknown username.
  const dummy = `pbkdf2-sha256$100000$${'0'.repeat(64)}$${'0'.repeat(64)}`;
  if (!(await verifyPassword(password, row?.password_hash ?? dummy)) || !row) return null;
  const now = new Date().toISOString();
  await env.DB.prepare('UPDATE users SET last_login_at=? WHERE id=?').bind(now, row.id).run();
  return publicUser({ ...row, last_login_at: now });
}

export function sessionToken(request: Request): string | null {
  return (
    request.headers.get('Cookie')?.match(/(?:^|;\s*)miniflux_session=([a-f0-9]{64})(?:;|$)/)?.[1] ?? null
  );
}

export async function sessionUser(request: Request, db: D1Database): Promise<User | null> {
  const token = sessionToken(request);
  if (!token) return null;
  const row = await db
    .prepare(
      `SELECT u.* FROM users u JOIN sessions s ON s.user_id=u.id
    WHERE s.token_hash=? AND s.expires_at>?`,
    )
    .bind(await digest(token), new Date().toISOString())
    .first<Account>();
  return row && publicUser(row);
}

// Match Miniflux's precedence: an invalid explicit key must never fall back to another identity.
export async function apiUser(request: Request, env: Env): Promise<User | null> {
  const token = request.headers.get('X-Auth-Token');
  if (token) {
    const hash = await digest(token);
    const now = new Date().toISOString();
    const [result] = await env.DB.batch<Account>([
      env.DB.prepare(
        `UPDATE users SET last_login_at=? WHERE id=(SELECT user_id FROM api_keys WHERE token_hash=?) RETURNING *`,
      ).bind(now, hash),
      env.DB.prepare('UPDATE api_keys SET last_used_at=? WHERE token_hash=?').bind(now, hash),
    ]);
    return result.results[0] ? publicUser(result.results[0]) : null;
  }
  const auth = request.headers.get('Authorization');
  if (!auth) return sessionUser(request, env.DB);
  if (!/^Basic /i.test(auth)) return null;
  let credentials: string;
  try {
    credentials = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      Uint8Array.from(atob(auth.slice(6)), (c) => c.charCodeAt(0)),
    );
  } catch {
    return null;
  }
  const colon = credentials.indexOf(':');
  return colon < 1 ? null : authenticate(env, credentials.slice(0, colon), credentials.slice(colon + 1));
}

function redirect(request: Request, location: string, token: string) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return new Response(null, {
    status: 303,
    headers: {
      Location: location,
      'Set-Cookie': `miniflux_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${token ? sessionLifetime : 0}${secure}`,
    },
  });
}

export async function login(request: Request, env: Env) {
  if (
    !/^application\/x-www-form-urlencoded|^multipart\/form-data/i.test(
      request.headers.get('Content-Type') ?? '',
    )
  ) {
    return new Response('Expected a login form', { status: 415 });
  }
  const form = await request.formData().catch(() => null);
  if (!form) return new Response('Invalid login form', { status: 400 });
  const path = String(form.get('redirect_url') || '/');
  const target = URL.parse(path, request.url);
  const location =
    path.startsWith('/') &&
    target?.origin === new URL(request.url).origin &&
    !target.pathname.startsWith('//')
      ? target.pathname + target.search
      : '/';
  const user = await authenticate(
    env,
    String(form.get('username') ?? ''),
    String(form.get('password') ?? ''),
  );
  if (!user) {
    const retry = location === '/' ? '' : '&redirect_url=' + encodeURIComponent(location);
    return new Response(null, { status: 303, headers: { Location: '/login?error=1' + retry } });
  }
  const token = randomToken();
  await env.DB.prepare('INSERT INTO sessions(token_hash,user_id,expires_at,user_agent) VALUES (?,?,?,?)')
    .bind(
      await digest(token),
      user.id,
      new Date(Date.now() + sessionLifetime * 1000).toISOString(),
      request.headers.get('User-Agent') ?? '',
    )
    .run();
  return redirect(request, location, token);
}

export async function logout(request: Request, db: D1Database) {
  const token = sessionToken(request);
  if (token)
    await db
      .prepare('DELETE FROM sessions WHERE token_hash=?')
      .bind(await digest(token))
      .run();
  return redirect(request, '/login', '');
}
