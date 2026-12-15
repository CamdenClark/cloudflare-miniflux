// Adapted from the Miniflux 2.3.6 internal/api, fever and googlereader integration tests.
// Copyright The Miniflux Authors, Apache-2.0.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { testDB } from '../../tests/db';
import { digest } from '../auth';
import type { Env, User } from '../types';
import { api, compat } from './index';

async function setup(t: TestContext) {
  const db = await testDB(t);
  await db.batch([
    db.prepare(
      "INSERT INTO users(id,username,password_hash) VALUES(1,'alice','private'),(2,'bob','private')",
    ),
    db.prepare(
      "INSERT INTO categories(id,user_id,title,hide_globally) VALUES(10,1,'Zulu',0),(20,1,'Alpha',0),(30,1,'Hidden',1),(40,2,'Private',0)",
    ),
    db.prepare(`INSERT INTO feeds(id,user_id,category_id,feed_url,title,hide_globally) VALUES
      (11,1,10,'https://example.org/a','News',0),(12,1,20,'https://example.org/b','Art',0),
      (13,1,10,'https://example.org/c','Hidden',1),(14,1,30,'https://example.org/d','Books',0),(16,2,40,'https://example.org/e','Private',0)`),
    db.prepare(`INSERT INTO entries(id,user_id,feed_id,hash,title,status,starred,tags,published_at,changed_at) VALUES
      (1,1,11,'1','Shared Z','unread',0,'["one","two"]','2025-01-03T00:00:00.000Z','2025-01-04T00:00:00.000Z'),
      (2,1,12,'2','Shared A','read',1,'["one"]','2025-01-01T00:00:00.000Z','2025-01-02T00:00:00.000Z'),
      (3,1,11,'3','Shared A','unread',0,'["one","two"]','2025-01-02T00:00:00.000Z','2025-01-03T00:00:00.000Z'),
      (4,1,13,'4','Hidden','unread',1,'[]','2025-01-01T00:00:00.000Z','2025-01-01T00:00:00.000Z'),
      (5,1,14,'5','Hidden','read',0,'[]','2025-01-01T00:00:00.000Z','2025-01-01T00:00:00.000Z'),
      (7,2,16,'7','Shared A','unread',1,'["one","two"]','2025-01-02T00:00:00.000Z','2025-01-03T00:00:00.000Z'),
      (8,1,11,'8','Shared A','unread',0,'["one","two"]','2025-01-02T00:00:00.000Z','2025-01-03T00:00:00.000Z')`),
    db.prepare("INSERT INTO enclosures(id,user_id,entry_id,url) VALUES(1,1,8,'https://example.org/song')"),
  ]);
  const user = (await db.prepare('SELECT * FROM users WHERE id=1').first<User>())!;
  const queued: number[] = [];
  const env = {
    DB: db,
    REFRESH: {
      async createBatch(jobs: WorkflowInstanceCreateOptions<{ feedId: number }>[]) {
        queued.push(...jobs.map((job) => job.params!.feedId));
        return [];
      },
    },
  } as unknown as Env;
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      pending.push(p);
    },
  } as ExecutionContext;
  async function call(path: string, method = 'GET', data?: unknown, status = 200) {
    const request = new Request('https://reader.example/v1/' + path, {
      method,
      body: typeof data === 'string' ? data : JSON.stringify(data),
    });
    const response = await api(request, env, ctx, user);
    await Promise.all(pending.splice(0));
    const text = await response.text();
    assert.equal(response.status, status, `${method} ${path}: ${text}`);
    if (path === 'export') return text;
    return text ? JSON.parse(text) : null;
  }
  function protocol(path: string, form?: URLSearchParams, token?: string) {
    return compat(
      new Request('https://reader.example' + path, {
        method: form ? 'POST' : 'GET',
        body: form,
        headers: token ? { Authorization: `GoogleLogin auth=${token}` } : {},
      }),
      env,
      ctx,
    );
  }
  return { call, protocol, db, user, queued };
}

test('entry lists and ID snapshots share filters, counts and deterministic tie breaks', async (t) => {
  const { call } = await setup(t);
  const cases: [string, number[]][] = [
    ['status=read&status=unread', [1, 2, 3, 4, 5, 8]],
    ['tags=ONE&tags=two&tags=', [1, 3, 8]],
    ['search=shared&starred=false', [1, 3, 8]],
    ['globally_visible=true', [1, 2, 3, 8]],
    ['feed_id=11&category_id=20', []],
    ['before=1735776000', [2, 4, 5]],
    ['after=1735776000', [1]],
    ['published_after=1735689600&changed_before=1735948800', [3, 8]],
    ['after_entry_id=3&before_entry_id=8', [4, 5]],
  ];
  for (const [query, expected] of cases) {
    const filters = `?order=id&direction=asc&${query}`;
    const list = await call('entries' + filters);
    assert.deepEqual(
      list.entries.map((e: { id: number }) => e.id),
      expected,
      query,
    );
    assert.deepEqual(
      await call('entries/ids' + filters),
      { entry_ids: expected, total: expected.length },
      query,
    );
  }
  assert.deepEqual(await call('entries/ids?order=published_at&limit=1&offset=1'), {
    entry_ids: [8],
    total: 6,
  });
  const scoped = await call('feeds/11/entries?feed_id=12&limit=1');
  assert.equal(scoped.total, 3);
  assert.equal(scoped.entries[0].id, 3);
  assert.equal(scoped.entries[0].feed.category.title, 'Zulu');
  assert.deepEqual((await call('entries/ids?limit=0&offset=-1')).entry_ids, [8, 5, 4, 3, 2, 1]);
  for (const bad of [
    'feed_id=16',
    'category_id=40',
    'feed_id=0',
    'status=removed',
    'status=',
    'search=%00',
    'tags=%ff',
    'order=__proto__',
    'before=9224318016000',
    'starred=1',
    'direction=asc&direction=asc',
  ]) {
    assert.ok((await call('entries/ids?' + bad, 'GET', undefined, 400)).error_message);
  }
  await call('categories/20/entries/1', 'GET', undefined, 404);
  await call('entries?limit=1001', 'GET', undefined, 400);
  await call('feeds/11/entries?changed_before=9223372036854775807', 'GET', undefined, 400);
});

test('OPML imports once, exports escaped titles and schedules only owned active feeds', async (t) => {
  const { call, queued } = await setup(t);
  const document =
    '<opml version="2.0"><body><outline text="R&amp;D"><outline text="A &amp; B" xmlUrl="https://example.org/new"/></outline></body></opml>';
  await call('import', 'POST', document, 201);
  await call('import', 'POST', document, 201);
  const exported = await call('export');
  assert.match(exported, /A &amp; B/);
  assert.doesNotMatch(exported, /Private/);
  assert.deepEqual(queued, [17]);
  await call('feeds/11', 'PUT', { disabled: true }, 201);
  await call('categories/10/refresh', 'PUT', undefined, 204);
  assert.deepEqual(queued, [17, 13]);
  await call('integrations', 'PUT', { webhook_enabled: true, webhook_url: 'http://127.0.0.1/save' }, 400);
  assert.deepEqual(await call('integrations/status'), { has_integrations: false });
});

test('native writes isolate users, protect secrets and prevent history resurrection', async (t) => {
  const { call, db, user } = await setup(t);
  assert.equal((await call('me')).password_hash, undefined);
  await call('users', 'GET', undefined, 403);
  await call('users/1', 'PUT', { is_admin: true }, 400);
  await call('users/2', 'PUT', { theme: 'dark_serif' }, 403);
  await call('feeds/11', 'PUT', { category_id: 40 }, 400);
  await call('categories/40', 'DELETE', undefined, 404);
  await call('entries/8/save', 'POST', undefined, 400);
  await call('entries/9223372036854775807/share', 'POST', undefined, 404);
  await call('entries/9223372036854775807/share', 'DELETE', undefined, 404);
  const key = await call('api-keys', 'POST', { description: 'Phone' }, 201);
  assert.equal(
    await db.prepare('SELECT token_hash FROM api_keys').first('token_hash'),
    await digest(key.token),
  );
  const [listed] = await call('api-keys');
  assert.ok(!('token' in listed || 'token_hash' in listed));
  await call('api-keys/' + key.id, 'DELETE', undefined, 204);
  await call('enclosures/1', 'PUT', { media_progression: 43 }, 204);
  assert.equal((await call('entries/8')).enclosures[0].media_progression, 43);
  const article = { url: 'https://example.org/story', content: '<script>unsafe()</script><p>hello</p>' };
  const { id } = await call('feeds/11/entries/import', 'POST', article, 201);
  assert.deepEqual(await call('feeds/11/entries/import', 'POST', article), { id });
  assert.doesNotMatch((await call(`entries/${id}`)).content, /script/);
  await call('entries', 'PUT', { entry_ids: [1, 7, 8], status: 'read', starred: false }, 204);
  const code = await call('entries/8/share', 'POST', undefined, 201);
  assert.deepEqual(await call('entries/8/share', 'POST'), code);
  await call('flush-history', 'DELETE', undefined, 202);
  assert.deepEqual((await call('entries/ids')).entry_ids, [8, 4, 3, 2]);
  await call('feeds/11/entries/import', 'POST', article, 400);
  assert.equal(await db.prepare('SELECT status FROM entries WHERE id=7').first('status'), 'unread');
  user.is_admin = true;
  const created = await call('users', 'POST', { username: 'Test.User', password: 'abcde1' }, 201);
  assert.equal(created.username, 'test.user');
  assert.ok(!('password_hash' in created));
  await call('users/' + created.id, 'DELETE', undefined, 204);
});

test('Fever uppercase credentials, invalid selectors, ownership and explicit group zero', async (t) => {
  const { call, protocol, db } = await setup(t);
  const token = createHash('md5').update('alice:pass').digest('hex');
  await call('integrations', 'PUT', { fever_enabled: true, fever_username: 'alice', fever_password: 'pass' });
  assert.equal(
    await db.prepare('SELECT fever_token FROM integrations').first('fever_token'),
    await digest(token),
  );
  async function fever(query: string) {
    return (await protocol(`/fever/?api&api_key=${token.toUpperCase()}&${query}`)).json<any>();
  }
  assert.equal((await fever('groups')).groups.length, 3);
  assert.deepEqual((await fever('items&with_ids=bad,-1,7')).items, []);
  assert.deepEqual(
    (await fever('items&max_id=4')).items.map((e: any) => e.id),
    [3, 2, 1],
  );
  await fever('mark=group&as=read&id=bad');
  assert.equal((await fever('items')).items[0].is_read, 0);
  await fever('mark=group&as=read&id=0');
  assert.equal((await fever('unread_item_ids')).unread_item_ids, '');
  await call('integrations', 'PUT', { fever_enabled: false });
  assert.equal((await fever('groups')).auth, 0);
});

test('Google Reader authenticates, paginates and mutates only owned items and labels', async (t) => {
  const { call, protocol } = await setup(t);
  const state = 'user/-/state/com.google/',
    label = 'user/-/label/';
  await call('integrations', 'PUT', {
    googlereader_enabled: true,
    googlereader_username: 'app',
    googlereader_password: 'pass',
  });
  const { Auth } = await (
    await protocol(
      '/accounts/ClientLogin',
      new URLSearchParams({ Email: 'app', Passwd: 'pass', output: 'json' }),
    )
  ).json<any>();
  assert.match(Auth, /^app\//);
  const get = (path: string) => protocol('/reader/api/0/' + path, undefined, Auth);
  const post = (path: string, values: Record<string, string>) =>
    protocol('/reader/api/0/' + path, new URLSearchParams({ T: Auth, ...values }));
  assert.equal(await (await get('token')).text(), Auth);
  const page = await get(`stream/items/ids?output=json&s=feed/11&n=2&xt=${state}read`);
  assert.deepEqual(await page.json(), { itemRefs: [{ id: '1' }, { id: '8' }], continuation: '2' });
  assert.equal((await post('edit-tag', { i: '7', a: state + 'read' })).status, 200);
  assert.equal((await post('edit-tag', { i: '8', a: state + 'read', r: state + 'read' })).status, 400);
  assert.equal(
    (await post('edit-tag', { i: 'tag:google.com,2005:reader/item/8', a: state + 'read' })).status,
    200,
  );
  assert.equal((await call('entries/8')).status, 'read');
  assert.equal((await post('disable-tag', { s: label + 'Zulu' })).status, 200);
  assert.equal((await call('feeds/11')).category.title, 'Alpha');
  assert.equal((await post('mark-all-as-read', { s: 'feed/16' })).status, 404);
  await call('integrations', 'PUT', { googlereader_password: 'new-password' });
  const denied = await get('token');
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get('X-Reader-Google-Bad-Token'), 'true');
});
