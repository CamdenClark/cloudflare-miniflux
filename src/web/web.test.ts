// Route and query cases adapted from Miniflux 2.3.6 internal/ui/routes_test.go
// and internal/template/functions_test.go (The Miniflux Authors, Apache-2.0).
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { testDB } from '../../tests/db';
import { refreshFeed } from '../feeds/service';
import type { Env, User } from '../types';
import { web } from './index';
import { render } from './render';

const origin = 'https://reader.example';
async function fixture(t: TestContext, AI?: Ai) {
  const db = await testDB(t);
  await db.batch([
    db.prepare(
      "INSERT INTO users(username,password_hash,is_admin,entries_per_page) VALUES('reader','',1,1),('other','',0,1)",
    ),
    db.prepare(
      "INSERT INTO categories(user_id,title,hide_globally) VALUES(1,'News',0),(1,'Quiet',1),(2,'Private',0)",
    ),
    db.prepare(
      "INSERT INTO feeds(user_id,category_id,title,feed_url) VALUES(1,1,'Example','https://example.org/rss'),(1,2,'Quiet','https://example.org/quiet'),(2,3,'Other','https://example.org/private')",
    ),
    db.prepare(`INSERT INTO entries(user_id,feed_id,hash,title,content,url,tags) VALUES
      (1,1,'a','AI <one>','<p>Article body</p><script>bad()</script>','https://example.org/a','["Science"]'),
      (1,1,'b','AI two','','javascript:alert(1)','[]'),(1,2,'c','Hidden','','','[]'),(2,3,'d','Private','','','[]')`),
  ]);
  const user = (await db.prepare('SELECT * FROM users WHERE id=1').first<User>())!;
  const get = (path: string, as: User | null = user, init?: RequestInit) =>
    web(new Request(origin + path, init), { DB: db, AI } as Env, {} as ExecutionContext, as);
  const post = (path: string, data: Record<string, string> = {}) =>
    get(path, user, { method: 'POST', headers: { origin }, body: new URLSearchParams(data) });
  return { db, user, get, post };
}

test('login and static assets are public, reader and admin actions require permission', async (t) => {
  const { get, user } = await fixture(t);
  for (const path of [
    '/',
    '/login',
    '/offline',
    '/manifest.json',
    '/favicon.ico',
    '/robots.txt',
    '/stylesheets/checksum/light_serif.css',
    '/js/checksum/app.js',
    '/icon/checksum/icon-120.png',
  ])
    assert.equal((await get(path, null)).status, 200, path);
  assert.equal((await get('/unread', null)).headers.get('location'), '/login?redirect_url=%2Funread');
  assert.equal((await get('/users', { ...user, is_admin: false })).status, 403);
  assert.equal(
    (await get('/user/save', { ...user, is_admin: false }, { method: 'POST', headers: { origin } })).status,
    403,
  );
  assert.equal(
    (
      await get('/mark-all-as-read', user, {
        method: 'POST',
        headers: { origin: 'https://elsewhere.example' },
      })
    ).status,
    403,
  );
});

test('pagination preserves filters, omits defaults and escapes user data', async (t) => {
  const { get } = await fixture(t);
  const html = await (await get('/search?q=ai&unread=1')).text();
  assert.match(html, /AI &lt;one&gt;/);
  assert.match(html, /href="\/search\?offset=1&amp;q=ai&amp;unread=1"/);
  assert.match(html, /href="\/search\/entry\/1\?q=ai&amp;unread=1"/);
  assert.doesNotMatch(await (await get('/unread?offset=1')).text(), /javascript:alert|offset=0/);
  const body = render('search', {
    searchQuery: 'ai',
    entries: [{}],
    pagination: { Route: '/search', ShowNext: true, NextOffset: 20, SearchQuery: 'ai', UnreadOnly: true },
  });
  assert.match(body, /offset=20&amp;q=ai&amp;unread=1/);
});

test('reading, navigation, share and bulk status respect ownership and global visibility', async (t) => {
  const { get, post, db, user } = await fixture(t);
  const hidden = await (await get('/feed/2/entries')).text();
  assert.match(hidden, /data-toggle-status="true" data-hidden-globally/);
  assert.match(hidden, /class="scope-unread">1</);
  assert.match(hidden, /class="unread-counter">2</);
  assert.doesNotMatch(await (await get('/feed/1/entries/all')).text(), /data-hidden-globally|scope-unread/);
  const html = await (await get('/unread/entry/1')).text();
  assert.match(html, /href="\/unread\/entry\/2"/);
  assert.match(html, /<p>Article body<\/p>/);
  assert.doesNotMatch(html, /bad\(\)/);
  assert.equal((await get('/unread/entry/4')).status, 404);
  assert.equal(await db.prepare('SELECT status FROM entries WHERE id=1').first('status'), 'read');
  const res = await get('/entry/status', user, {
    method: 'POST',
    headers: { origin },
    body: JSON.stringify({ entry_ids: [1, 2, 3, 4], status: 'read' }),
  });
  assert.equal(await res.json(), 1);
  assert.equal(await db.prepare('SELECT status FROM entries WHERE id=4').first('status'), 'unread');
  assert.ok((await post('/entry/star/1')).ok);
  assert.match(await (await get('/starred')).text(), /AI &lt;one&gt;/);
  assert.equal((await post('/entry/share/1')).status, 303);
  const code = await db.prepare('SELECT share_code FROM entries WHERE id=1').first<string>('share_code');
  const shared = await (await get('/share/' + code, null)).text();
  assert.match(shared, /Article body/);
  assert.doesNotMatch(shared, /header-menu|data-star-url/);
  assert.ok((await post('/entry/unshare/1')).ok);
  assert.equal((await get('/share/' + code, null)).status, 404);
});

test('feed navigation uses the original order and the badge reflects the read update', async (t) => {
  const { db, get, user } = await fixture(t);
  await db.prepare("INSERT INTO entries(user_id,feed_id,hash,title) VALUES(1,1,'e','Third')").run();
  const path = '/feed/1/entry/2';
  for (const denied of ['/feed/3/entries', '/category/3/entry/2', '/feed/3/entry/2', '/feed/1/entry/4'])
    assert.equal((await get(denied)).status, 404, denied);
  await get(path, user, { method: 'HEAD' });
  await get(path, user, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
  const unread = () => db.prepare("SELECT count(*) FROM entries WHERE status='unread'").first('count(*)');
  assert.equal(await unread(), 5);
  const html = await (await get(path)).text();
  assert.match(html, /href="\/feed\/1\/entry\/1" title="AI &lt;one&gt;" data-page="previous"/);
  assert.match(html, /href="\/feed\/1\/entry\/5" title="Third" data-page="next"/);
  assert.match(html, /class="unread-counter">2<\/span>/);
  assert.equal(await unread(), 4);
  assert.equal(await db.prepare('SELECT status FROM entries WHERE id=2').first('status'), 'read');
  const list = await (await get('/feed/1/entries?offset=1')).text();
  assert.match(list, /Third/);
  assert.doesNotMatch(list, /AI two|Private|Hidden/);
});

test('media completion defers marking read and removed entries stay inaccessible', async (t) => {
  const { db, get, user } = await fixture(t);
  await db.prepare(`INSERT INTO enclosures(user_id,entry_id,url,mime_type)
    VALUES(1,1,'https://example.org/audio','audio/mpeg')`).run();
  await db.prepare("UPDATE entries SET status='removed' WHERE id=2").run();
  const html = await (await get('/unread/entry/1', { ...user, mark_read_on_media_player_completion: 1 })).text();
  assert.match(html, /class="unread-counter">1<\/span>/);
  assert.doesNotMatch(html, /AI two/);
  assert.equal((await get('/unread/entry/2')).status, 404);
  assert.equal(await db.prepare('SELECT status FROM entries WHERE id=1').first('status'), 'unread');
});

test('management pages and forms read and update real records', async (t) => {
  const { get, post, db } = await fixture(t);
  for (const path of [
    '/categories',
    '/category/create',
    '/category/1/edit',
    '/category/1/feeds',
    '/category/1/entries',
    '/category/1/entries/starred',
    '/feed/1/edit',
    '/feed/1/entries/all',
    '/tags/Science/entries/all',
    '/feeds',
    '/subscribe',
    '/import',
    '/history',
    '/shares',
    '/settings',
    '/authentication',
    '/sessions',
    '/keys',
    '/keys/create',
    '/about',
    '/integrations',
    '/users',
    '/user/create',
    '/users/2/edit',
  ]) {
    const res = await get(path);
    assert.equal(res.status, 200, path);
    const body = await res.text();
    assert.match(body, /<main id="main">\s*<[^>]+>/, path);
    assert.doesNotMatch(body, /\{\{|undefined|\[object Object\]/, path);
  }
  assert.equal(
    (
      await post('/settings', {
        theme: 'dark_sans_serif',
        mark_read_behavior: 'on-player-completion',
        entries_per_page: '17',
        is_admin: '0',
      })
    ).status,
    303,
  );
  const saved = await db
    .prepare(
      'SELECT theme,entries_per_page,mark_read_on_view,mark_read_on_media_player_completion,is_admin FROM users WHERE id=1',
    )
    .first();
  assert.deepEqual(saved, {
    theme: 'dark_sans_serif',
    entries_per_page: 17,
    mark_read_on_view: 0,
    mark_read_on_media_player_completion: 1,
    is_admin: 1,
  });
  assert.equal((await post('/category/save', { title: 'Technology' })).status, 303);
  assert.match(await (await get('/subscribe')).text(), />Technology<\/option>/);
  assert.equal((await post('/users/2/update', { username: 'updated', is_admin: '1' })).status, 303);
  assert.equal(
    await db.prepare('SELECT is_admin FROM users WHERE username=?').bind('updated').first('is_admin'),
    1,
  );
  assert.equal((await post('/keys/save', { description: 'Tablet' })).status, 200);
  assert.match(await (await get('/keys')).text(), /Tablet/);
});

test('public webpage opt-in, preview ownership and six-hour refresh with mocked Workers AI', async (t) => {
  const url = 'https://journal.example/posts';
  let html = `<title>Journal</title><a href="javascript:alert(1)">bad</a><a href="http://localhost/">private</a>
    <a href="/story?utm_medium=rss#intro"><p>News</p><p>First &lt;story&gt;</p><p>Summary</p></a>
    <a href="/story">duplicate</a><a href="/about">About</a>`;
  let response = '[0,0]';
  let calls = 0;
  const AI = {
    async run(_model: string, input: { messages: { content: string }[] }) {
      calls++;
      assert.doesNotMatch(input.messages[1].content, /private|duplicate|javascript/);
      return calls === 1 ? { choices: [{ message: { content: response } }] } : { response };
    },
  } as unknown as Ai;
  const { db, post, get, user } = await fixture(t, AI);
  t.mock.method(globalThis, 'fetch', async (site: string) =>
    site === url
      ? new Response(html, { headers: { 'content-type': 'text/html' } })
      : new Response(null, { status: 404 }),
  );
  const discover = async () => (await post('/subscribe', { url, category_id: '1' })).text();
  for (const site of ['http://localhost/', 'https://journal.example/missing'])
    assert.equal((await post('/subscribe', { url: site })).status, 400);
  const offer = await discover();
  assert.match(offer, /Preview with Workers AI/);
  const token = offer.match(/name="token" value="([^"]+)"/)![1];
  assert.equal((await post('/webpage/subscribe', { token, category_id: '1' })).status, 400);
  assert.equal(
    (
      await get(
        '/webpage/preview',
        { ...user, id: 2 },
        { method: 'POST', headers: { origin }, body: new URLSearchParams({ token }) },
      )
    ).status,
    400,
  );
  assert.equal(calls, 0);
  const preview = await post('/webpage/preview', { token });
  assert.match(await preview.text(), /First &lt;story&gt;/);
  assert.equal((await post('/webpage/preview', { token })).status, 400);
  assert.equal((await post('/webpage/subscribe', { token, category_id: '3' })).status, 400);
  const before = Date.now();
  assert.equal(
    (await post('/webpage/subscribe', { token, category_id: '1' })).headers.get('location'),
    '/feed/4/entries',
  );
  const next = async () =>
    Date.parse(
      (await db.prepare('SELECT next_check_at FROM feeds WHERE id=4').first<string>('next_check_at'))!,
    );
  assert.ok((await next()) >= before + 21600000 && (await next()) <= Date.now() + 21600000);
  const refresh = () => refreshFeed({ DB: db, AI }, 4, true);
  await refresh();
  assert.equal(calls, 1);
  await db.prepare("UPDATE entries SET status='read',starred=1 WHERE feed_id=4").run();
  html = '<a href="/new"><h2>Second</h2></a>' + html.replace('utm_medium=rss', 'utm_source=other');
  response = '[0,1]';
  for (let i = 0; i < 2; i++) {
    await db.prepare("UPDATE feeds SET next_check_at='2000-01-01' WHERE id=4").run();
    await Promise.all([refresh(), refresh()]);
    assert.equal(calls, i + 2);
    assert.ok((await next()) > Date.now() + 21590000);
  }
  assert.deepEqual(
    (await db.prepare('SELECT url,status,starred FROM entries WHERE feed_id=4 ORDER BY id').all()).results,
    [
      { url: 'https://journal.example/story', status: 'read', starred: 1 },
      { url: 'https://journal.example/new', status: 'unread', starred: 0 },
    ],
  );
  response = '[0,99]';
  await db.prepare("UPDATE feeds SET next_check_at='2000-01-01' WHERE id=4").run();
  await assert.rejects(refresh(), /No article links/);
  assert.equal(
    await db.prepare('SELECT parsing_error_count FROM feeds WHERE id=4').first('parsing_error_count'),
    1,
  );
  html = '<link type="application/feed+json" href="/feed.json">' + html;
  assert.doesNotMatch(await discover(), /Preview with Workers AI/);
});

test('subscription discovery, feed creation, forced refresh, export and removal', async (t) => {
  const { get, post } = await fixture(t);
  const site = 'https://news.example.org/';
  const validators: (string | null)[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (String(url) === site)
      return new Response(
        '<link rel="alternate" type="application/rss+xml" title="News" href="/rss"><link rel="alternate" type="application/atom+xml" title="Photos" href="/atom">',
      );
    if (String(url) === site + 'rss') {
      validators.push(new Headers(init.headers).get('if-none-match'));
      return new Response(
        `<rss version="2.0"><channel><title>News</title><link>${site}</link><item><title>Local news</title><link>${site}article</link></item></channel></rss>`,
        { headers: { etag: '"first"' } },
      );
    }
    return new Response(null, { status: 404 });
  });
  const choose = await (await post('/subscribe', { url: site, category_id: '1' })).text();
  assert.match(choose, /action="\/subscriptions"/);
  assert.match(choose, /value="https:\/\/news.example.org\/rss"/);
  const result = await post('/subscriptions', { url: site + 'rss', category_id: '1' });
  assert.equal(result.headers.get('location'), '/feed/4/entries');
  validators.length = 0;
  assert.equal((await post('/feed/4/refresh?forceRefresh=false')).status, 303);
  assert.equal((await post('/feed/4/refresh?forceRefresh=true')).status, 303);
  assert.deepEqual(validators, ['"first"', null]);
  assert.match(await (await get('/feed/4/entries')).text(), /Local news/);
  assert.match(await (await get('/export')).text(), /news.example.org\/rss/);
  assert.equal((await post('/feed/4/remove')).status, 303);
  assert.equal((await get('/feed/4/edit')).status, 404);
});
