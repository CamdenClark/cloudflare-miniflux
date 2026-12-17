import ipaddr from 'ipaddr.js';
import { parseDocument } from 'htmlparser2';
import type { AnyNode, Element } from 'domhandler';
import { selectAll, selectOne } from 'css-select';
import type { Env } from '../types';
import { absolute, detect } from './parser';

export type Options = Record<string, unknown>;
type Network = Pick<Env, 'ALLOW_PRIVATE_NETWORKS'>;

export function safeURL(env: Network, input: string) {
  const url = absolute(input);
  if (!url) throw new Error('Invalid HTTP URL');
  const parsed = new URL(url);
  const host = parsed.hostname.replace(/^\[|\]$|\.$/g, '').toLowerCase();
  if (env.ALLOW_PRIVATE_NETWORKS !== 'true') {
    const privateHost = ipaddr.isValid(host)
      ? ipaddr.process(host).range() !== 'unicast'
      : !host.includes('.') || /\.(localhost|local|internal|home\.arpa)$/.test(host);
    if (privateHost) throw new Error('Private network addresses are disabled');
  }
  return parsed;
}

export async function request(env: Network, input: string, options: Options = {}, redirect = true) {
  let url = safeURL(env, input);
  const headers = new Headers({
    'user-agent': String(options.user_agent || 'Miniflux/2.3.6'),
    accept:
      'application/atom+xml, application/rss+xml, application/feed+json, application/xml, text/html, */*',
  });
  if (options.cookie) headers.set('cookie', String(options.cookie));
  if (options.username) {
    const bytes = new TextEncoder().encode(`${options.username}:${options.password || ''}`);
    headers.set('authorization', 'Basic ' + btoa(String.fromCharCode(...bytes)));
  }
  if (!options.ignore_http_cache) {
    if (options.etag_header) headers.set('if-none-match', String(options.etag_header));
    if (options.last_modified_header) headers.set('if-modified-since', String(options.last_modified_header));
  }
  const signal = AbortSignal.timeout(20000);
  for (let i = 0; i <= 5; i++) {
    const response = await fetch(url.href, { headers: new Headers(headers), signal, redirect: 'manual' });
    if (response.ok || response.status === 304) return { response, url: url.href };
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (!redirect || ![301, 302, 303, 307, 308].includes(response.status) || !location)
      throw new Error(`HTTP status ${response.status}`);
    const next = safeURL(env, absolute(location, url.href));
    if (next.origin !== url.origin) {
      for (const key of ['authorization', 'cookie', 'if-none-match', 'if-modified-since'])
        headers.delete(key);
    }
    url = next;
  }
  throw new Error('Too many redirects');
}

export async function readBytes(response: Response, limit: number) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Empty response');
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > limit) {
      await reader.cancel();
      throw new Error('Response too large');
    }
    chunks.push(value);
  }
  const data = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.length;
  }
  return data;
}

export async function readText(response: Response, limit = 15 * 1024 * 1024) {
  const bytes = await readBytes(response, limit);
  if ((bytes[0] === 255 && bytes[1] === 254) || (bytes[0] === 60 && bytes[1] === 0))
    return new TextDecoder('utf-16le').decode(bytes);
  if ((bytes[0] === 254 && bytes[1] === 255) || (bytes[0] === 0 && bytes[1] === 60))
    return new TextDecoder('utf-16be').decode(bytes);
  const encoding =
    response.headers.get('content-type')?.match(/charset=["']?([\w-]+)/i)?.[1] ||
    new TextDecoder().decode(bytes.subarray(0, 256)).match(/^\s*<\?xml[^>]*encoding=["']([\w-]+)/i)?.[1];
  return new TextDecoder(encoding || 'utf-8').decode(bytes);
}

function specialFeeds(site: URL) {
  const atom = (title: string, url: string) => ({ title, url, type: 'atom' });
  if (/^(www\.)?github\.com$/.test(site.hostname)) {
    const parts = site.pathname.split('/').filter(Boolean);
    if (parts.length === 1) return [atom(parts[0], `https://github.com/${parts[0]}.atom`)];
    if (parts.length === 2)
      return ['Commits', 'Releases', 'Tags'].map((title) =>
        atom(title, `https://github.com/${parts.join('/')}/${title.toLowerCase()}.atom`),
      );
  }
  if (/(^|\.)youtube\.com$/.test(site.hostname)) {
    const prefix = 'https://www.youtube.com/feeds/videos.xml?';
    const id = site.pathname.match(/^\/channel\/UC([\w-]+)/)?.[1];
    if (id)
      return [
        atom('Channel', prefix + 'channel_id=UC' + id),
        atom('Videos', prefix + 'playlist_id=UULF' + id),
        atom('Short videos', prefix + 'playlist_id=UUSH' + id),
        atom('Live streams', prefix + 'playlist_id=UULV' + id),
      ];
    const list = site.searchParams.get('list');
    if (list && /^\/(watch|playlist)/.test(site.pathname))
      return [atom(site.href, prefix + 'playlist_id=' + encodeURIComponent(list))];
  }
  return [];
}

const formats = new Map([
  ['application/rss+xml', 'rss'],
  ['application/atom+xml', 'atom'],
  ['application/json', 'json'],
  ['application/feed+json', 'json'],
  ['application/rdf+xml', 'rdf'],
]);

// As in internal/reader/icon/finder.go, resolve declared icons against the final site URL.
export async function siteIcon(env: Network, site: string) {
  const { url, response } = await request(env, site);
  const doc = parseDocument(new TextDecoder().decode(await readBytes(response, 1024 * 1024)));
  const base = absolute(selectOne<AnyNode, Element>('base[href]', doc)?.attribs.href, url) || url;
  const link = selectOne<AnyNode, Element>(
    'link[rel~="icon" i][href],link[rel="apple-touch-icon" i][href]',
    doc,
  );
  return absolute(link?.attribs.href, base);
}

export async function discover(env: Network, input: string, options: Options = {}) {
  return (await inspectSite(env, input, options)).found;
}

export async function inspectSite(env: Network, input: string, options: Options = {}) {
  const { url, response } = await request(env, input, options);
  const body = await readText(response);
  const type = detect(body);
  if (type) return { found: [{ url, title: url, type }] };
  const doc = parseDocument(body);
  const base = absolute(selectOne<AnyNode, Element>('base[href]', doc)?.attribs.href, url) || url;
  const site = new URL(
    absolute(selectOne<AnyNode, Element>('link[rel="canonical" i]', doc)?.attribs.href, base) || url,
  );
  const found = specialFeeds(site);
  if (found.length) return { found };
  for (const { attribs } of selectAll<AnyNode, Element>('link[type][href]', doc)) {
    const type = formats.get(attribs.type.split(';')[0].trim().toLowerCase());
    const href = absolute(attribs.href, base);
    if (
      !type ||
      !href ||
      found.some((f) => f.url === href) ||
      (type === 'json' && href.includes('/wp-json/'))
    )
      continue;
    found.push({ url: href, title: attribs.title || href, type });
  }
  if (found.length) return { found };
  const credentials = site.origin === new URL(input).origin ? options : {};
  for (const directory of new Set([site.origin + '/', new URL('./', site).href])) {
    for (const path of [
      'atom.xml',
      'feed.atom',
      'feed.json',
      'feed.xml',
      'feed/',
      'index.rss',
      'index.xml',
      'rss.xml',
      'rss/',
      'rss/feed.xml',
    ]) {
      try {
        const probe = await request(env, directory + path, credentials, false);
        const type = detect(await readText(probe.response));
        if (type) found.push({ url: probe.url, title: probe.url, type });
      } catch {
        /* A missing or redirected well-known path is not a feed. */
      }
    }
  }
  return { found, page: !found.length && isPage(response, body) ? { url, doc } : undefined };
}

export function isPage(response: Response, body: string) {
  return (
    response.ok &&
    /^(text\/html|application\/xhtml\+xml)\b/i.test(response.headers.get('content-type') || '') &&
    /<(?:html|body|main|article|a)\b/i.test(body) &&
    new TextEncoder().encode(body).length <= 1024 * 1024
  );
}
