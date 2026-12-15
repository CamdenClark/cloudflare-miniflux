import { XMLBuilder, XMLParser, XMLValidator } from 'fast-xml-parser';
import { safeURL } from '../feeds/service';
import { enqueueRefresh } from './subscriptions';
import { fail, json, one, rows, type Context, type Row } from './common';

export async function categoryFor(db: D1Database, uid: number, title?: string) {
  if (!title)
    return (
      (await one(db, 'SELECT id FROM categories WHERE user_id=? ORDER BY title LIMIT 1', uid))?.id ??
      fail('Category not found')
    );
  return (await one(
    db,
    'INSERT INTO categories(user_id,title) VALUES(?,?) ON CONFLICT(user_id,title) DO UPDATE SET title=title RETURNING id',
    uid,
    title,
  ))!.id;
}

export async function opml({ db, user, request, env, ctx }: Context) {
  const uid = user.id;
  if (request.method === 'GET') {
    const folders = new Map<string, Row[]>();
    for (const f of await rows(
      db,
      `SELECT c.title folder,f.title,f.feed_url,f.site_url FROM feeds f JOIN categories c ON c.id=f.category_id WHERE f.user_id=? ORDER BY c.title,f.title`,
      uid,
    )) {
      if (!folders.has(f.folder)) folders.set(f.folder, []);
      folders
        .get(f.folder)!
        .push({
          '@_type': 'rss',
          '@_title': f.title,
          '@_text': f.title,
          '@_xmlUrl': f.feed_url,
          '@_htmlUrl': f.site_url,
        });
    }
    const outline = Array.from(folders, ([title, items]) => ({ '@_text': title, outline: items }));
    const xml = new XMLBuilder({ ignoreAttributes: false, format: true }).build({
      opml: { '@_version': '2.0', head: { title: 'Miniflux' }, body: { outline } },
    });
    return new Response('<?xml version="1.0" encoding="UTF-8"?>\n' + xml, {
      headers: { 'Content-Type': 'application/xml; charset=utf-8' },
    });
  }
  const xml = await request.text();
  if (/<!DOCTYPE/i.test(xml) || XMLValidator.validate(xml) !== true) fail('Invalid OPML');
  const doc = new XMLParser({
    ignoreAttributes: false,
    isArray: (name) => name === 'outline',
    transformAttributeName: (name) => name.toLowerCase(),
  }).parse(xml);
  if (doc.opml?.body == null) fail('Invalid OPML');
  const pending: Row[] = [];
  function collect(items: Row[], folder?: string) {
    for (const item of items) {
      const title = item['@_title'] || item['@_text'];
      const url = item['@_xmlurl'];
      if (url) {
        try {
          safeURL(env, url);
        } catch {
          fail('Invalid feed URL');
        }
        const site = item['@_htmlurl'];
        pending.push({ url, title: title || url, site: /^https?:\/\//i.test(site) ? site : url, folder });
      } else if (item.outline) collect(item.outline, title || folder);
    }
  }
  collect(doc.opml.body.outline ?? []);
  const categories = new Map<string, number>();
  const jobs = [];
  for (const item of pending) {
    if (!categories.has(item.folder)) categories.set(item.folder, await categoryFor(db, uid, item.folder));
    jobs.push(
      db
        .prepare(
          'INSERT INTO feeds(user_id,category_id,feed_url,title,site_url) VALUES(?,?,?,?,?) ON CONFLICT(user_id,feed_url) DO NOTHING RETURNING id',
        )
        .bind(uid, categories.get(item.folder), item.url, item.title, item.site),
    );
  }
  if (jobs.length) {
    const inserted = await db.batch<Row>(jobs);
    const ids = inserted.flatMap((job) => job.results.map((r) => r.id));
    ctx.waitUntil(enqueueRefresh(env, ids));
  }
  return json({ message: 'Feeds imported successfully' }, 201);
}
