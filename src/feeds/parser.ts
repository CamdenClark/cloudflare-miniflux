// Adapted from Miniflux 2.3.6 internal/reader/{rss,rdf,atom,json} (Apache-2.0).
import { parseDocument } from 'htmlparser2';
import { isTag, type Element } from 'domhandler';
import { textContent, getInnerHTML } from 'domutils';
import { decodeHTML, escapeText } from 'entities';
import { XMLValidator } from 'fast-xml-parser';

export interface Entry {
  hash: string;
  url: string;
  title: string;
  content: string;
  author: string;
  language: string;
  comments_url: string;
  published_at: string;
  tags: string[];
  reading_time: number;
  enclosures: { url: string; mime_type: string; size: number }[];
}

export interface Feed {
  feed_url: string;
  site_url: string;
  title: string;
  description: string;
  language: string;
  icon: string;
  ttl: number;
  entries: Entry[];
}

export function absolute(value: string | undefined, base?: string) {
  if (!value?.trim()) return '';
  const url = URL.parse(value, base);
  return url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : '';
}

export async function sha256(value: string | Uint8Array<ArrayBuffer>) {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function language(value = '') {
  return /^[a-zA-Z0-9_-]{1,50}$/.test(value.trim()) ? value.trim().replaceAll('_', '-').toLowerCase() : '';
}

function date(...values: string[]) {
  for (const value of values) {
    const time = Date.parse(value);
    if (Number.isFinite(time)) return new Date(time).toISOString();
  }
  return new Date().toISOString();
}

function plain(html: string) {
  return textContent(parseDocument(html)).replace(/\s+/g, ' ').trim();
}

function fallbackTitle(html: string) {
  const chars = Array.from(plain(html));
  return chars.length > 100 ? chars.slice(0, 100).join('') + '…' : chars.join('');
}

function unique(values: string[]) {
  return [...new Set(values.map((v) => v.trim()).filter(Boolean))].sort();
}

function children(parent: Element, ...names: string[]) {
  return parent.children
    .filter(isTag)
    .filter((n) => names.includes(n.name) || names.includes(n.name.replace(/^atom:/, '')));
}

function value(parent: Element, ...names: string[]) {
  for (const name of names) {
    const node = children(parent, name)[0];
    if (!node) continue;
    const container = node.attribs.type === 'xhtml' ? children(node, 'div')[0] || node : node;
    const body = container.children.some(isTag)
      ? getInnerHTML(container, { xmlMode: true, encodeEntities: 'utf8' })
      : textContent(container);
    if (body.trim()) return body.trim();
  }
  return '';
}

function link(parent: Element, rel = 'alternate') {
  const links = children(parent, 'link', 'atom:link');
  if (rel === 'alternate') {
    const original =
      value(parent, 'feedburner:origlink') || links.map((n) => textContent(n).trim()).find(Boolean);
    if (original) return original;
  }
  return (
    links
      .find(
        (n) =>
          (n.attribs.rel?.toLowerCase() || 'alternate') === rel &&
          (rel === 'self' ||
            !n.attribs.type ||
            ['text/html', 'application/xhtml+xml'].includes(n.attribs.type)),
      )
      ?.attribs.href?.trim() || ''
  );
}

function authors(parent: Element) {
  return (
    value(parent, 'googleplay:author', 'itunes:author', 'dc:creator', 'podcast:person') ||
    unique(children(parent, 'author').map((n) => value(n, 'name', 'email') || textContent(n).trim())).join(
      ', ',
    ) ||
    value(parent, 'managingeditor')
  );
}

function tags(parent: Element) {
  return unique(
    children(parent, 'category', 'dc:subject', 'itunes:category').map(
      (n) => n.attribs.label || n.attribs.term || n.attribs.text || textContent(n),
    ),
  );
}

function enclosures(item: Element, base: string) {
  const result: Entry['enclosures'] = [];
  for (const group of [item, ...children(item, 'media:group')]) {
    for (const { name, attribs: a } of children(
      group,
      'enclosure',
      'media:content',
      'media:thumbnail',
      'link',
      'atom:link',
      'itunes:image',
    )) {
      if (name.endsWith('link') && a.rel !== 'enclosure') continue;
      const url = absolute(a.url || a.href, base);
      if (url && !result.some((e) => e.url === url))
        result.push({ url, mime_type: a.type || '', size: Number(a.length || a.filesize) || 0 });
    }
  }
  return result;
}

function xmlFeed(base: string, body: string) {
  // Miniflux's non-strict XML reader accepts bare ampersands in links. Only
  // escape them in the validation copy so CDATA and encoded HTML stay intact.
  if (/<!ENTITY\s/i.test(body) || XMLValidator.validate(body.replaceAll('&', '&amp;')) !== true)
    throw new Error('Invalid feed XML');
  const root = parseDocument(body, {
    xmlMode: true,
    lowerCaseTags: true,
    lowerCaseAttributeNames: true,
  }).children.find(isTag);
  if (!root) throw new Error('Missing feed root');
  const atom = root.name === 'feed' || root.name === 'atom:feed';
  const rdf = root.name === 'rdf:rdf' || root.name === 'rdf';
  const channel = atom ? root : children(root, 'channel')[0];
  if (!channel || (!atom && !rdf && root.name !== 'rss')) throw new Error('Unable to detect feed format');
  const site = absolute(link(channel), base) || base;
  const image = children(channel, 'image')[0];
  const feed: Feed = {
    feed_url: absolute(link(channel, 'self'), base) || base,
    site_url: site,
    title: decodeHTML(value(channel, 'title')) || site,
    description: value(channel, 'description', 'subtitle', 'tagline'),
    language: language(channel.attribs['xml:lang'] || value(channel, 'language', 'dc:language')),
    icon: absolute(value(channel, 'icon', 'logo') || (image && value(image, 'url')), site),
    ttl: Number(value(channel, 'ttl')) * 60 || 0,
    entries: [],
  };
  const seen = new Set<string>();
  const inheritedTags = tags(channel),
    inheritedAuthors = authors(channel);
  for (const item of children(rdf ? root : channel, atom ? 'entry' : 'item')) {
    const id = value(item, atom ? 'id' : 'guid');
    const permalink = children(item, 'guid')[0]?.attribs.ispermalink !== 'false';
    const original = link(item) || (atom ? absolute(id) : permalink ? id : '');
    const media = enclosures(item, site);
    const url = absolute(original, absolute(item.attribs['xml:base'], site) || site) || media[0]?.url || site;
    const group = children(item, 'media:group')[0];
    let content =
      value(
        item,
        'content:encoded',
        'content',
        'description',
        'summary',
        'googleplay:description',
        'itunes:summary',
        'itunes:subtitle',
        'media:description',
      ) || (group ? value(group, 'media:description') : '');
    if (atom && children(item, value(item, 'content') ? 'content' : 'summary')[0]?.attribs.type === 'text')
      content = escapeText(content);
    const title =
      plain(value(item, 'title', 'dc:title', 'itunes:title')) || (!rdf && fallbackTitle(content)) || url;
    let hash = id || original || (rdf ? value(item, 'title') + value(item, 'description') : title + content);
    if (!atom && id && seen.has(id)) hash = id + '|' + url;
    seen.add(id);
    const itemTags = tags(item);
    const duration = value(item, 'itunes:duration');
    feed.entries.push({
      hash,
      url,
      content,
      title,
      author: authors(item) || inheritedAuthors,
      language: language(item.attribs['xml:lang'] || value(item, 'dc:language')) || feed.language,
      published_at: date(
        ...['dc:date', 'pubdate', 'published', 'issued', 'updated', 'modified'].map((k) => value(item, k)),
      ),
      comments_url: absolute(value(item, 'comments') || link(item, 'replies')),
      tags: itemTags.length ? itemTags : inheritedTags,
      reading_time: /^\d+(:\d+){0,2}$/.test(duration)
        ? Math.floor(duration.split(':').reduce((s, n) => 60 * s + Number(n), 0) / 60)
        : 0,
      enclosures: media,
    });
  }
  return feed;
}

type Author = { name?: string };
type JsonItem = {
  id?: string;
  url?: string;
  external_url?: string;
  title?: string;
  author?: Author;
  authors?: Author[];
  language?: string;
  content_html?: string;
  content_text?: string;
  summary?: string;
  date_published?: string;
  date_modified?: string;
  tags?: string[];
  attachments?: { url?: string; mime_type?: string; size_in_bytes?: number }[];
};

function jsonFeed(base: string, body: string): Feed {
  const data = JSON.parse(body);
  if (!/^https?:\/\/jsonfeed\.org\/version\//.test(data?.version) || !Array.isArray(data.items))
    throw new Error('Invalid JSON Feed');
  const feed_url = absolute(data.feed_url, base) || base;
  const site_url = absolute(data.home_page_url, base) || feed_url;
  return {
    feed_url,
    site_url,
    title: data.title?.trim() || site_url,
    description: data.description?.trim() || '',
    language: language(data.language),
    ttl: 0,
    icon: absolute(data.favicon || data.icon, site_url),
    entries: data.items.map((item: JsonItem) => {
      const url = absolute(item.url, site_url) || absolute(item.external_url, site_url) || site_url;
      const html = item.content_html?.trim() || '',
        text = item.content_text?.trim() || '',
        summary = item.summary?.trim() || '';
      const names = [data.authors, item.authors, item.author, data.author].flat().map((a) => a?.name || '');
      return {
        hash: item.id?.trim() || item.url?.trim() || item.external_url?.trim() || text + html + summary,
        title: item.title?.trim() || fallbackTitle(summary || text || html) || url,
        url,
        comments_url: '',
        language: language(item.language) || language(data.language),
        content: html || escapeText(text || summary),
        author: unique(names).join(', '),
        tags: unique(item.tags || []),
        reading_time: 0,
        published_at: date(item.date_published || '', item.date_modified || ''),
        enclosures: (item.attachments || [])
          .map((a) => ({
            url: absolute(a.url, site_url),
            mime_type: a.mime_type || '',
            size: Number(a.size_in_bytes) || 0,
          }))
          .filter((a) => a.url),
      };
    }),
  };
}

export function detect(body: string) {
  if (body.trimStart().startsWith('{')) {
    try {
      return /^https?:\/\/jsonfeed\.org\/version\//.test(JSON.parse(body.trimStart())?.version) ? 'json' : '';
    } catch {
      return '';
    }
  }
  const name = body
    .match(
      /^\s*(?:(?:<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>]*>)\s*)*<(?:atom:|rdf:)?(rss|feed|rdf)(?=[\s/>])/i,
    )?.[1]
    ?.toLowerCase();
  return name === 'feed' ? 'atom' : name || '';
}

export async function parseFeed(base: string, body: string) {
  body = body.trimStart();
  const format = detect(body);
  if (!format) throw new Error('Unable to detect feed format');
  const feed = format === 'json' ? jsonFeed(base, body) : xmlFeed(base, body);
  for (const entry of feed.entries) entry.hash = await sha256(entry.hash);
  return feed;
}
