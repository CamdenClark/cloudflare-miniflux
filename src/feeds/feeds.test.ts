// Cases adapted from Miniflux 2.3.6 internal/reader tests, Copyright The Miniflux Authors (Apache-2.0).
import assert from 'node:assert/strict';
import test from 'node:test';
import { testDB } from '../../tests/db';
import { parseFeed } from './parser';
import { readBytes, request } from './http';
import { createFeed, discover, fetchContent, refreshFeed, safeURL, sanitize, scheduled } from './service';

const base = 'https://example.org/feed';

test('cron queues due enabled feeds even at the former failure cutoff', async (t) => {
  const DB = await testDB(t);
  await DB.prepare(`INSERT INTO users(username,password_hash) VALUES('reader','x')`).run();
  await DB.prepare(`INSERT INTO categories(user_id,title) VALUES(1,'News')`).run();
  await DB.prepare(
    `INSERT INTO feeds(user_id,category_id,feed_url,next_check_at,disabled,parsing_error_count) VALUES
    (1,1,'https://example.org/active','2020-01-01',0,2),
    (1,1,'https://example.org/disabled','2020-01-01',1,0),
    (1,1,'https://example.org/errors','2020-01-01',0,3),
    (1,1,'https://example.org/later','2099-01-01',0,0)`,
  ).run();
  const queued: number[] = [];
  await scheduled({
    DB,
    REFRESH: {
      async createBatch(batch) {
        for (const job of batch) queued.push(job.params!.feedId);
        return [];
      },
    },
  });
  assert.deepEqual(queued, [1, 3]);
});

test('Atom accepts whitespace before XML declaration, bare ampersands and prefixed nodes', async () => {
  const feed = await parseFeed(
    base,
    `\n <?xml version="1.0"?><atom:feed xmlns:atom="http://www.w3.org/2005/Atom"><atom:link href="https://example.org/a&b"/><atom:entry><atom:title>One</atom:title></atom:entry></atom:feed>`,
  );
  assert.equal(feed.site_url, 'https://example.org/a&b');
  assert.equal(feed.entries[0].title, 'One');
});

test('RSS keeps historical hashes for reused GUIDs and resolves relative links', async () => {
  const feed = await parseFeed(
    base,
    `<?xml version="1.0"?><rss version="2.0"><channel><link>/</link><language>en_US</language>
    ${['a', 'b', 'a'].map((path) => `<item><link>${path}</link><guid isPermaLink="false">dup-guid</guid></item>`).join('')}
    </channel></rss>`,
  );
  assert.equal(feed.entries[0].language, 'en-us');
  assert.deepEqual(
    feed.entries.map((e) => e.hash),
    [
      '22561495b53d916c228504600fda7c06cefc55a80395bbdf007102a6e9070d3f',
      '3479bd288c08f8d2f8e992aa511a267ee50b18e22a4c475a4862c15c4d4f675b',
      '8e4bb51d800e7a0db6b81b48d09af4711f8a25e00d09251e3d9f675e02bfe11e',
    ],
  );
});

test('Atom inherits author, category and language, resolves self and alternate links, and selects valid dates', async () => {
  const feed = await parseFeed(
    base,
    `<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="fr_CA">
    <link rel="self" href="/atom"/><link rel="alternate" href="/blog/"/><category term="World"/>
    <author><name>Ada</name></author><entry><id>tag:1</id><link href="one"/><link rel="replies" type="text/html" href="https://example.org/comments"/>
    <published>invalid</published><updated>2025-03-01T15:30:00+02:00</updated><content type="html">&lt;p&gt;News&lt;/p&gt;</content></entry></feed>`,
  );
  assert.equal(feed.feed_url, 'https://example.org/atom');
  const [e] = feed.entries;
  assert.equal(e.url, 'https://example.org/blog/one');
  assert.equal(e.comments_url, 'https://example.org/comments');
  assert.equal(e.content, '<p>News</p>');
  assert.equal(e.title, 'News');
  assert.equal(e.language, 'fr-ca');
  assert.equal(e.author, 'Ada');
  assert.deepEqual(e.tags, ['World']);
  assert.equal(e.published_at, '2025-03-01T13:30:00.000Z');
});

test('RDF reads siblings of channel and prefers encoded content', async () => {
  const feed = await parseFeed(
    base,
    `<rdf:RDF><channel><title>Journal</title></channel><item><dc:title>Hello</dc:title><description>Preview</description><content:encoded><![CDATA[<p>Full</p>]]></content:encoded></item></rdf:RDF>`,
  );
  assert.equal(feed.entries[0].title, 'Hello');
  assert.equal(feed.entries[0].content, '<p>Full</p>');
  await assert.rejects(parseFeed(base, '<rss><channel></rss>'));
  await assert.rejects(parseFeed(base, '<html/>'));
});

test('JSON Feed escapes plain text, merges authors and resolves attachments', async () => {
  const feed = await parseFeed(
    base,
    JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      home_page_url: '/posts/',
      authors: [{ name: 'Zed' }],
      items: [
        {
          id: '1',
          external_url: 'item',
          authors: [{ name: 'Ada' }, { name: 'Zed' }],
          content_text: '<example> & x',
          tags: ['z', 'a', 'a'],
          attachments: [{ url: 'audio', size_in_bytes: 12, mime_type: 'audio/mp3' }],
        },
      ],
    }),
  );
  const [e] = feed.entries;
  assert.equal(e.content, '&lt;example&gt; &amp; x');
  assert.equal(e.url, 'https://example.org/posts/item');
  assert.equal(e.author, 'Ada, Zed');
  assert.deepEqual(e.tags, ['a', 'z']);
  assert.deepEqual(e.enclosures, [
    { url: 'https://example.org/posts/audio', size: 12, mime_type: 'audio/mp3' },
  ]);
});

test('discovery honors base, skips WordPress REST and duplicates, handles canonical GitHub URLs', async (t) => {
  let body = `<base href="/blog/"><link type="application/json" href="/wp-json/"><link type="application/rss+xml" title="News" href="news"><link type="application/rss+xml" href="/blog/news"><link type="application/feed+json" href="/json">`;
  t.mock.method(globalThis, 'fetch', async () => new Response(body));
  assert.deepEqual(await discover({}, base), [
    { url: 'https://example.org/blog/news', title: 'News', type: 'rss' },
    { url: 'https://example.org/json', title: 'https://example.org/json', type: 'json' },
  ]);
  body = '<link rel="canonical" href="https://github.com/miniflux/v2">';
  assert.deepEqual(
    (await discover({}, base)).map((s) => s.title),
    ['Commits', 'Releases', 'Tags'],
  );
  body = '<feed/>';
  assert.deepEqual(await discover({}, base), [{ url: base, title: base, type: 'atom' }]);
});

test('private addresses are rejected on every hop and credentials never cross origins', async (t) => {
  for (const url of [
    'file:///tmp',
    'http://127.1',
    'http://[::ffff:127.0.0.1]',
    'https://10.1.1.1',
    'https://localhost.',
    'https://user:pass@example.org',
  ])
    assert.throws(() => safeURL({}, url));
  const headers: Headers[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: { headers: Headers }) => {
    headers.push(init.headers);
    return Response.redirect(headers.length === 1 ? 'https://other.example.org/' : 'https://192.168.1.1/');
  });
  await assert.rejects(request({}, base, { cookie: 'x=y', username: 'a', password: 'b' }), /Private/);
  assert.equal(headers.length, 2);
  assert.equal(headers[0].get('authorization'), 'Basic YTpi');
  assert.equal(headers[1].get('authorization'), null);
  assert.equal(headers[1].get('cookie'), null);
  await assert.rejects(readBytes(new Response('éé'), 3), /too large/);
});

test('sanitizer strips active content, resolves links and escapes attribute values', () => {
  assert.equal(
    sanitize(
      `<script>bad</script><a href="jav&#x61;script:bad">text</a><img src="/pic" onerror="bad"><svg><script>bad</script></svg><a href="../x" title="&quot;">go</a>`,
      base,
    ),
    `text<img src="https://example.org/pic" loading="lazy"><a href="https://example.org/x" rel="noopener noreferrer" referrerpolicy="no-referrer" target="_blank" title="&quot;">go</a>`,
  );
});

test('custom scraper and rewrite rules run before sanitization and reading time', async (t) => {
  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response('<nav>Menu</nav><div class="news"><p>one two three</p><span>Ad</span></div>'),
  );
  const result = await fetchContent({}, base, {
    scraper_rules: '.news',
    rewrite_rules: 'remove("span"),replace("one"|"first")',
    default_reading_speed: 2,
  });
  assert.equal(result.content, '<div><p>first two three</p></div>');
  assert.equal(result.reading_time, 2);
});

test('D1 refresh preserves reader state, replaces enclosures, respects tombstones, cache and forced refresh', async (t) => {
  const DB = await testDB(t);
  await DB.prepare(
    `INSERT INTO users(username,password_hash,block_filter_entry_rules) VALUES('reader','x','EntryTitle=Sponsored')`,
  ).run();
  await DB.prepare(`INSERT INTO categories(user_id,title) VALUES(1,'News')`).run();
  let version = 1;
  let headers = new Headers();
  t.mock.method(globalThis, 'fetch', async (url: string, init: { headers: Headers }) => {
    if (url.endsWith('/favicon.ico'))
      return new Response('icon', { headers: { 'Content-Type': 'image/png' } });
    headers = init.headers;
    if (version === -2) throw new DOMException('Timed out', 'TimeoutError');
    if (version === 0) return new Response(null, { status: 304 });
    if (version < 0) return new Response('not a feed');
    return new Response(
      `<rss><channel><title>Sample</title><ttl>120</ttl>
      <item><title>Sponsored</title></item><item><title>Post ${version}</title><guid>one</guid><link>/a?utm_campaign=ads&amp;id=1</link><description><![CDATA[<b>text</b><script>bad</script>]]></description>
      <pubDate>2024-01-0${version}</pubDate><enclosure url="/audio" length="${version}"/><enclosure url="/v${version}"/></item></channel></rss>`,
      { headers: { etag: `"v${version}"` } },
    );
  });
  const id = await createFeed({ DB }, 1, { category_id: 1, feed_url: base });
  assert.equal(id, 1);
  const feed = () => DB.prepare('SELECT * FROM feeds').first();
  assert.equal((await feed())?.icon_id, 1);
  assert.ok(Date.parse(String((await feed())?.next_check_at)) > Date.now() + 7100000);
  assert.equal(await DB.prepare('SELECT count(*) n FROM entries').first('n'), 1);
  await DB.prepare(`UPDATE entries SET status='read',starred=1,share_code='keep'`).run();
  await DB.prepare(`UPDATE enclosures SET media_progression=78`).run();
  version = 2;
  await refreshFeed({ DB }, id);
  assert.equal(headers.get('if-none-match'), '"v1"');
  assert.deepEqual(
    await DB.prepare('SELECT title,status,starred,share_code,published_at,url,content FROM entries').first(),
    {
      title: 'Post 2',
      status: 'read',
      starred: 1,
      share_code: 'keep',
      published_at: '2024-01-01T00:00:00.000Z',
      url: 'https://example.org/a?id=1',
      content: '<b>text</b>',
    },
  );
  assert.deepEqual(
    (await DB.prepare('SELECT url,media_progression,size FROM enclosures ORDER BY url').all()).results,
    [
      { url: 'https://example.org/audio', media_progression: 78, size: 2 },
      { url: 'https://example.org/v2', media_progression: 0, size: 0 },
    ],
  );
  version = -1;
  await assert.rejects(refreshFeed({ DB }, id), /detect/);
  assert.equal((await feed())?.parsing_error_count, 1);
  version = -2;
  for (const hours of [2, 4, 8, 16, 24, 24]) {
    await assert.rejects(refreshFeed({ DB }, id), { name: 'TimeoutError' });
    const row = (await feed())!;
    const delay = Date.parse(String(row.next_check_at)) - Date.parse(String(row.checked_at));
    assert.ok(Math.abs(delay - hours * 3600000) < 1000);
  }
  version = 0;
  await refreshFeed({ DB }, id);
  assert.equal((await feed())?.parsing_error_count, 0);
  assert.equal((await feed())?.parsing_error_message, '');
  assert.ok(Date.parse(String((await feed())?.next_check_at)) <= Date.now() + 3600000);
  assert.equal((await feed())?.etag_header, '"v2"');
  await DB.prepare('UPDATE feeds SET ignore_entry_updates=1').run();
  version = 3;
  await refreshFeed({ DB }, id);
  assert.equal(await DB.prepare('SELECT title FROM entries').first('title'), 'Post 2');
  await refreshFeed({ DB }, id, true);
  assert.equal(headers.get('if-none-match'), null);
  assert.equal(await DB.prepare('SELECT title FROM entries').first('title'), 'Post 3');
  await DB.prepare('INSERT INTO entry_tombstones(feed_id,hash) SELECT feed_id,hash FROM entries').run();
  await DB.prepare('DELETE FROM entries').run();
  await refreshFeed({ DB }, id, true);
  assert.equal(await DB.prepare('SELECT count(*) n FROM entries').first('n'), 0);
});
