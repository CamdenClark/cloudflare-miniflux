import assert from 'node:assert/strict';
import test from 'node:test';
import { apiUser, createUser, digest, login, logout, randomToken, sessionUser } from '../src/auth';
import type { Env } from '../src/types';
import { testDB } from './db';

const origin = 'https://reader.example';
const username = 'Admin';
const password = 'sé:cret';
const basic = 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64');

test('parallel bootstrap creates one admin, never reactivates a deleted account', async (t) => {
  const DB = await testDB(t);
  const env = { DB, ADMIN_USERNAME: username, ADMIN_PASSWORD: password } as Env;
  const request = new Request(origin, { headers: { Authorization: basic } });
  const users = await Promise.all([apiUser(request, env), apiUser(request, env)]);
  for (const user of users) {
    assert.equal(user?.is_admin, true);
    assert.equal(user.username, 'admin');
    assert.ok(!('password_hash' in user));
  }
  assert.deepEqual((await DB.prepare('SELECT title FROM categories').all()).results, [{ title: 'All' }]);
  await DB.prepare('DELETE FROM users').run();
  assert.equal(await apiUser(request, env), null);
});

test('session expiry, logout and explicit API credentials cannot fall back to the wrong user', async (t) => {
  const DB = await testDB(t);
  const env = { DB } as Env;
  const id = await createUser(DB, username, password, false);
  const other = await createUser(DB, 'other', 'other password', false);
  const key = randomToken();
  await DB.prepare("INSERT INTO api_keys(user_id,token_hash,description) VALUES (?,?,'reader')")
    .bind(other, await digest(key))
    .run();
  const signIn = (password: string, redirect_url = '') =>
    login(
      new Request(origin, {
        method: 'POST',
        body: new URLSearchParams({ username, password, redirect_url }),
      }),
      env,
    );
  assert.equal((await signIn('wrong')).headers.get('Set-Cookie'), null);
  for (const path of ['//elsewhere.example', '/\\elsewhere.example', '/a/..//elsewhere.example']) {
    assert.equal((await signIn('wrong', path)).headers.get('Location'), '/login?error=1');
  }
  const result = await signIn(password, '/search?q=updates');
  assert.equal(result.headers.get('Location'), '/search?q=updates');
  const cookie = result.headers.get('Set-Cookie')!;
  assert.match(cookie, /HttpOnly; SameSite=Lax; Max-Age=\d+; Secure/);
  const request = (extra = {}) =>
    new Request(origin, { headers: { Cookie: cookie.split(';')[0], ...extra } });
  assert.equal((await apiUser(request(), env))?.id, id);
  assert.equal((await apiUser(request({ 'X-Auth-Token': key }), env))?.id, other);
  assert.equal(await apiUser(request({ 'X-Auth-Token': 'invalid', Authorization: basic }), env), null);
  assert.equal(await apiUser(request({ Authorization: 'Basic !!!' }), env), null);
  await DB.prepare("UPDATE sessions SET expires_at='2001-01-01T00:00:00Z'").run();
  assert.equal(await sessionUser(request(), DB), null);
  await logout(request(), DB);
  assert.equal(await DB.prepare('SELECT 1 FROM sessions').first(), null);
});
