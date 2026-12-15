import { selectAll, selectOne } from 'css-select';
import { escapeAttribute, escapeText } from 'entities';
import { parseDocument } from 'htmlparser2';
import { isTag, type ChildNode, type AnyNode, type Element } from 'domhandler';
import { removeElement, textContent } from 'domutils';
import render from 'dom-serializer';
import type { Env } from '../types';
import { absolute, type Entry } from './parser';
import { readText, request, type Options } from './http';

const tags = new Set(
  'a abbr article aside audio b bdi bdo blockquote br caption cite code dd del details div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i img ins kbd li main mark ol p picture pre q rp rt ruby s samp section small source span strong sub summary sup table tbody td tfoot th thead time tr u ul var video wbr'.split(
    ' ',
  ),
);
const discard = new Set(
  'script style svg math iframe noscript template object embed head textarea button canvas select'.split(' '),
);
const voidTags = new Set(['br', 'hr', 'wbr', 'img', 'source']);

export function sanitize(html: string, base: string) {
  // Never serialize feed-controlled tag or attribute names outside the allowlist.
  function clean(node: ChildNode, depth: number): string {
    if (node.type === 'text') return escapeText(node.data);
    if (!isTag(node) || discard.has(node.name) || depth > 128) return '';
    const { name, attribs: a } = node;
    const body = node.children.map((child) => clean(child, depth + 1)).join('');
    if (!tags.has(name)) return body;
    const attrs: Record<string, string> = {};
    if (name === 'a') {
      const href = a.href?.trim() || '';
      if (href.startsWith('#')) attrs.href = href;
      else {
        attrs.href = /^(mailto|tel):/i.test(href) ? href : absolute(href, base);
        if (!attrs.href) return body;
        Object.assign(attrs, { rel: 'noopener noreferrer', referrerpolicy: 'no-referrer', target: '_blank' });
      }
    }
    if (['img', 'source', 'audio', 'video'].includes(name)) {
      const src = absolute(a.src || a['data-src'], base);
      if (src) attrs.src = src;
      if (name === 'img' || name === 'source') {
        if (!src || a.width === '1' || a.height === '1') return '';
        if (name === 'img') attrs.loading = 'lazy';
      } else attrs.controls = 'controls';
    }
    for (const key of ['title', 'alt', 'datetime', 'colspan', 'rowspan', 'lang', 'dir'])
      if (a[key]) attrs[key] = a[key];
    const start =
      '<' +
      name +
      Object.entries(attrs)
        .map(([key, v]) => ` ${key}="${escapeAttribute(v)}"`)
        .join('') +
      '>';
    return voidTags.has(name) ? start : start + body + `</${name}>`;
  }
  return parseDocument(html)
    .children.map((node) => clean(node, 0))
    .join('');
}

function regex(source: string, flags = '') {
  try {
    return new RegExp(source.replace(/^\(\?i\)/, ''), flags + (source.startsWith('(?i)') ? 'i' : ''));
  } catch {
    return undefined;
  }
}

function matchDate(pattern: string, value: string) {
  const time = Date.parse(value);
  if (pattern === 'future') return time > Date.now();
  const [rule, dates = ''] = pattern.split(':');
  const [from, to] = dates.split(',').map(Date.parse);
  if (rule === 'before') return time < from;
  if (rule === 'after') return time > from;
  if (rule === 'between') return time > from && time < to;
  const age = dates.match(/^(\d+)([smhdw])$/);
  return (
    rule === 'max-age' &&
    !!age &&
    time < Date.now() - Number(age[1]) * 1000 * [1, 60, 3600, 86400, 604800]['smhdw'.indexOf(age[2])]
  );
}

export function blocked(entry: Entry, options: Options) {
  const fields: Record<string, string[]> = {
    EntryTitle: [entry.title],
    EntryURL: [entry.url],
    EntryAuthor: [entry.author],
    EntryCommentsURL: [entry.comments_url],
    EntryContent: [entry.content],
    EntryTag: entry.tags,
  };
  function matches(rules: unknown) {
    const lines = String(rules || '')
      .split('\n')
      .filter((line) => line.includes('='));
    if (!lines.length) return undefined;
    return lines.some((line) => {
      const field = line.slice(0, line.indexOf('=')).trim(),
        pattern = line.slice(line.indexOf('=') + 1).trim();
      if (field === 'EntryDate') return matchDate(pattern, entry.published_at);
      const re = regex(pattern);
      return re && Object.hasOwn(fields, field) && fields[field].some((v) => re.test(v));
    });
  }
  function legacy(pattern: unknown) {
    const re = pattern && regex(String(pattern));
    return re instanceof RegExp
      ? [entry.title, entry.url, entry.author, ...entry.tags].some((v) => re.test(v))
      : undefined;
  }
  if (matches(options.block_filter_entry_rules) || legacy(options.blocklist_rules)) return true;
  return !(matches(options.keep_filter_entry_rules) ?? legacy(options.keeplist_rules) ?? true);
}

export function cleanURL(input: string, rule: unknown) {
  const url = new URL(input);
  for (const key of [...url.searchParams.keys()])
    if (/^(utm_|fbclid$|gclid$|mc_cid$|mc_eid$|igshid$|msclkid$)/i.test(key)) url.searchParams.delete(key);
  const parts = String(rule || '').match(/^rewrite\("([^"]+)"\|"([^"]+)"\)$/);
  const re = parts && regex(parts[1], 'g');
  return re ? absolute(url.href.replace(re, parts[2])) || url.href : url.href;
}

export function processContent(html: string, base: string, options: Options, title = '', minutes = 0) {
  for (const [, name, first, second] of String(options.rewrite_rules || '').matchAll(
    /(\w+)(?:\("([^"]*)"(?:\|"([^"]*)")?\))?/g,
  )) {
    if (name === 'remove_tables' || (name === 'remove' && first)) {
      const doc = parseDocument(html);
      for (const n of selectAll(name === 'remove_tables' ? 'table' : first, doc)) removeElement(n);
      html = render(doc);
    } else if ((name === 'replace' || name === 'replace_title') && first && second !== undefined) {
      const re = regex(first, 'g');
      if (!re) continue;
      if (name === 'replace_title') title = title.replace(re, second);
      else html = html.replace(re, second);
    }
  }
  const content = sanitize(html, base);
  const text = textContent(parseDocument(content.replace(/<[^>]+>/g, ' '))).trim();
  const letters = (text.match(/\p{L}/gu) || []).slice(0, 100);
  const cjk =
    letters.filter((c) =>
      /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Yi}\p{Script=Bopomofo}]/u.test(
        c,
      ),
    ).length >
    letters.length / 2;
  const reading_time =
    minutes ||
    Math.ceil(
      cjk
        ? Array.from(text).length / (Number(options.cjk_reading_speed) || 500)
        : (text ? text.split(/\s+/).length : 0) / (Number(options.default_reading_speed) || 265),
    );
  return { content, title, reading_time };
}

export async function fetchContent(
  env: Pick<Env, 'ALLOW_PRIVATE_NETWORKS'>,
  input: string,
  options: Options = {},
) {
  const cookie =
    options.feed_url && new URL(String(options.feed_url)).origin === new URL(input).origin
      ? options.cookie
      : '';
  const { response, url } = await request(env, input, { cookie, user_agent: options.user_agent });
  const doc = parseDocument(await readText(response));
  const base = absolute(selectOne<AnyNode, Element>('base[href]', doc)?.attribs.href, url) || url;
  const selector = String(options.scraper_rules || '').trim();
  if (!selector)
    for (const node of selectAll('nav,aside,footer,form,script,style,header,button,[hidden]', doc))
      removeElement(node);
  const nodes = selector
    ? selectAll(selector, doc)
    : [selectOne('article', doc) || selectOne('main', doc) || selectOne('body', doc) || doc];
  const { content, reading_time, title } = processContent(
    render(nodes),
    base,
    options,
    String(options.title || ''),
  );
  if (!content.trim()) throw new Error('No article content found');
  return { content, reading_time, title };
}
