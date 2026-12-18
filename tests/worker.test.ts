import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { build } from 'esbuild';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { migrate } from './db';

test('login, subscribe, read and refresh through the scheduled Workflow', async (t) => {
  let revision = 1;
  const server = createServer((req, res) => {
    if (req.url !== '/rss') return res.writeHead(404).end();
    const articles = Array.from(
      { length: revision },
      (_, i) => `<item><guid>post-${i}</guid>
      <title>Story ${i}</title><link>https://example.org/${i}</link>
      <description>Article number ${i}</description></item>`,
    );
    res.writeHead(200, { 'Content-Type': 'application/rss+xml' }).end(`<rss version="2.0"><channel>
      <title>Test Journal</title><link>http://${req.headers.host}/</link>${articles.join('')}</channel></rss>`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const feed_url = `http://127.0.0.1:${address.port}/rss`;
  const credentials = { username: 'reader', password: crypto.randomUUID() };
  const bundle = await build({
    entryPoints: ['src/index.ts'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    external: ['cloudflare:*', 'node:*'],
  });
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      name: 'miniflux',
      script: bundle.outputFiles[0].text,
      modules: true,
      compatibilityDate: '2026-12-01',
      compatibilityFlags: ['nodejs_compat'],
      bindings: {
        ADMIN_USERNAME: credentials.username,
        ADMIN_PASSWORD: credentials.password,
        ALLOW_PRIVATE_NETWORKS: 'true',
      },
      d1Databases: ['DB'],
      ratelimits: {
        LOGIN_LIMIT: { namespace_id: '1', simple: { limit: 2, period: 60 } },
        BASIC_LIMIT: { namespace_id: '2', simple: { limit: 3, period: 60 } },
      },
      workflows: { REFRESH: { name: 'miniflux-refresh', className: 'RefreshWorkflow' } },
    }),
  );
  t.after(() => mf.dispose());
  const db = await migrate(mf);
  const origin = 'https://reader.example';
  const login = await mf.dispatchFetch(origin + '/login', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(credentials).toString(),
    redirect: 'manual',
  });
  assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const headers = { cookie, origin };
  await t.test('password limits span hosts and spare existing sessions and other IPs', async () => {
    const ip = '192.0.2.1';
    const attempt = (host: string, path: string, address = ip) =>
      mf.dispatchFetch(host + path, {
        method: 'POST',
        headers: { origin: host, 'CF-Connecting-IP': address, 'content-type': 'application/x-www-form-urlencoded' },
        body: 'username=reader&password=wrong&Email=reader&Passwd=wrong',
        redirect: 'manual',
      });
    assert.equal((await attempt(origin, '/login')).status, 303);
    assert.equal((await attempt(origin, '/accounts/ClientLogin')).status, 401);
    const blocked = await attempt('https://other.example', '/login');
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get('Retry-After'), '60');
    assert.equal(blocked.headers.get('Set-Cookie'), null);
    assert.equal((await attempt(origin, '/login', '192.0.2.2')).status, 303);

    const authorization = 'Basic ' + btoa(`${credentials.username}:${credentials.password}`);
    const me = (extra: Record<string, string>) =>
      mf.dispatchFetch(origin + '/v1/me', { headers: { 'CF-Connecting-IP': ip, ...extra } });
    for (let i = 0; i < 3; i++) assert.equal((await me({ authorization })).status, 200);
    assert.equal((await me({ authorization })).status, 429);
    assert.equal((await me({ authorization, 'X-Auth-Token': 'invalid' })).status, 401);
    assert.equal((await me({ cookie })).status, 200);
  });
  const categories = await mf.dispatchFetch(origin + '/v1/categories', { headers });
  const [{ id: category_id }] = (await categories.json()) as { id: number }[];
  const body = JSON.stringify({ feed_url, category_id });
  const blocked = await mf.dispatchFetch(origin + '/v1/feeds', {
    method: 'POST',
    headers: { cookie, origin: 'https://other.example' },
    body,
  });
  assert.equal(blocked.status, 403);
  const subscription = await mf.dispatchFetch(origin + '/v1/feeds', {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body,
  });
  assert.equal(subscription.status, 201, await subscription.text());
  const id = await db.prepare('SELECT id FROM entries').first<number>('id');
  const article = await mf.dispatchFetch(origin + `/unread/entry/${id}`, { headers });
  assert.match(await article.text(), /Article number 0/);
  assert.equal(await db.prepare('SELECT status FROM entries').first('status'), 'read');

  revision++;
  await db.prepare(`UPDATE feeds SET next_check_at='2020-01-01T00:00:00.000Z',
    parsing_error_count=3,parsing_error_message='Timed out'`).run();
  const reader = async (path: string) => (await mf.dispatchFetch(origin + path, { headers })).text();
  assert.match(await reader('/feeds'), /Stale feed/);
  assert.match(await reader('/feed/1/entries'), /Stale feed/);
  const worker = await mf.getWorker();
  await worker.scheduled();
  for (let i = 0; i < 100; i++) {
    if (await db.prepare("SELECT id FROM entries WHERE status='unread'").first()) break;
    await setTimeout(100);
  }
  const entries = await mf.dispatchFetch(origin + '/v1/entries?status=unread', { headers });
  assert.doesNotMatch(await reader('/feeds'), /Stale feed|Timed out/);
  const page = (await entries.json()) as { entries: { title: string }[] };
  assert.deepEqual(
    page.entries.map((e) => e.title),
    ['Story 1'],
  );
  await mf.dispatchFetch(origin + '/logout', { method: 'POST', headers, redirect: 'manual' });
  assert.equal((await mf.dispatchFetch(origin + '/v1/me', { headers })).status, 401);
});
