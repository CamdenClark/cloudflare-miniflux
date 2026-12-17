import upstream from './templates.json';
import catalogs from './translations.json';

const templates = {
  ...upstream,
  webpage: `{{ define "title" }}Follow a webpage{{ end }}
    {{ define "page_header" }}
    <section class="page-header">
      <h1>{{ if .articles }}Preview articles{{ else }}Follow a webpage{{ end }}</h1>
      {{ template "feed_menu" dict "csrf" .csrf }}
    </section>{{ end }}
    {{ define "content" }}
    <div class="panel">
    <h3><a href="{{ .url }}" target="_blank" rel="noopener noreferrer">{{ .title }}</a></h3>
    {{ if .articles }}
      {{ range .articles }}<div class="item"><a href="{{ .url }}" target="_blank" rel="noopener noreferrer">{{ .title }}</a></div>{{ end }}
      <p>These are sample articles. Workers AI will check for new ones every six hours.</p>
    {{ else }}
      <p>No RSS, Atom or JSON feed found at <bdi>{{ .url }}</bdi>.</p>
      <p>A Cloudflare Workflow can check this page for new articles every six hours.</p>
    {{ end }}
    </div>
    {{ if not .articles }}<p class="alert alert-info">Preview sends link titles and paths to Workers AI once. Recurring checks start only when you subscribe. Both use your AI quota.</p>{{ end }}
    <form method="post" action="/webpage/{{ if .articles }}subscribe{{ else }}preview{{ end }}">
      <input type="hidden" name="csrf" value="{{ .csrf }}">
      <input type="hidden" name="token" value="{{ .token }}">
      <label for="form-category">{{ t "form.feed.label.category" }}</label>
      <select id="form-category" name="category_id">{{ range .categories }}
        <option value="{{ .ID }}" {{ if eq $.category .ID }}selected{{ end }}>{{ .Title }}</option>
      {{ end }}</select>
      <div class="buttons">
        <button type="submit" class="button button-primary" data-label-loading="{{ t "form.submit.loading" }}">{{ if .articles }}{{ t "action.subscribe" }}{{ else }}Preview with Workers AI{{ end }}</button>
        {{ t "action.or" }} <a href="/subscribe">{{ t "action.cancel" }}</a>
      </div>
    </form>{{ end }}`.split('\n'),
};

export type Row = Record<string, any>;
export const version = '2.3.6';
export const languages = Object.keys(catalogs);
export const homes = {
  unread: 'menu.unread',
  starred: 'menu.starred',
  history: 'menu.history',
  feeds: 'menu.feeds',
  categories: 'menu.categories',
};
export function escapeHTML(value: unknown) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

// Go model names and API field names differ only in casing except for these aliases.
const aliases: Record<string, string> = {
  published_at: 'Date',
  entry_sorting_direction: 'EntryDirection',
  entry_sorting_order: 'EntryOrder',
  parsing_error_message: 'ParsingErrorMsg',
};
export function model(row: Row) {
  const result: Row = {};
  for (const [key, value] of Object.entries(row)) {
    const name = key
      .split('_')
      .map((part) =>
        ['id', 'url', 'ip', 'http', 'http2', 'js', 'cjk', 'api'].includes(part)
          ? part.toUpperCase()
          : part[0]?.toUpperCase() + part.slice(1),
      )
      .join('');
    result[aliases[key] ?? name.replace('Urlrewrite', 'UrlRewrite').replace('Googlereader', 'GoogleReader')] =
      key === 'is_admin' || key === 'mark_read_on_view' ? !!value : value;
  }
  return result;
}

function truth(x: any) {
  return Array.isArray(x) ? x.length > 0 : !!x;
}
function format(s: string, ...args: unknown[]) {
  return s.replace(/%[ds]/g, () => String(args.shift() ?? ''));
}
function queryString(params: Row) {
  const query = new URLSearchParams();
  for (const [key, v] of Object.entries(params)) if (v) query.set(key, v === true ? '1' : String(v));
  return query.size ? '?' + query : '';
}
function helpers(data: Row): Row {
  const catalog: Record<string, string | string[]> = (catalogs as Row)[data.language] ?? catalogs.en_US;
  const t = (k: string, ...args: unknown[]) =>
    format(String(catalog[k] ?? (catalogs.en_US as Row)[k] ?? k), ...args);
  const rules = new Intl.PluralRules(languages.includes(data.language) ? data.language.split('_')[0] : 'en');
  const plural = (k: string, n: number, ...args: unknown[]) => {
    const forms = catalog[k] ?? (catalogs.en_US as Row)[k];
    if (!Array.isArray(forms)) return t(k, ...args);
    const rule = rules.select(n);
    const index =
      forms.length === 6
        ? ['zero', 'one', 'two', 'few', 'many', 'other'].indexOf(rule)
        : rule === 'one'
          ? 0
          : rule === 'few'
            ? 1
            : forms.length - 1;
    return format(forms[index] ?? forms[0], ...args);
  };
  function elapsed(_: string, date: string) {
    const seconds = (Date.now() - Date.parse(date)) / 1000;
    if (!Number.isFinite(seconds) || seconds < 0) return t('time_elapsed.not_yet');
    for (const [unit, size] of Object.entries({
      years: 31536000,
      months: 2592000,
      weeks: 604800,
      days: 86400,
      hours: 3600,
      minutes: 60,
    })) {
      if (seconds >= size) {
        const n = Math.floor(seconds / size);
        return plural('time_elapsed.' + unit, n, n);
      }
    }
    return t('time_elapsed.now');
  }
  return {
    t,
    plural,
    elapsed,
    queryString,
    routePath: format,
    printf: format,
    rootURL: data.origin,
    baseURL: data.origin,
    iconPath: (file: string) => `/icon/${version}/${file}`,
    icon: (name: string) =>
      `<svg class="icon" aria-hidden="true"><use href="/icon/${version}/sprite.svg#icon-${escapeHTML(name)}"></use></svg>`,
    theme_color: (theme: string, mode: string) =>
      theme.startsWith('dark') || (theme.startsWith('system') && mode === 'dark') ? '#111111' : '#ffffff',
    dict: (...args: any[]) =>
      Object.fromEntries(args.flatMap((key, i) => (i % 2 ? [] : [[key, args[i + 1]]]))),
    eq: (a: any, b: any) => a === b,
    ne: (a: any, b: any) => a !== b,
    gt: (a: number, b: number) => a > b,
    ge: (a: number, b: number) => a >= b,
    lt: (a: number, b: number) => a < b,
    not: (x: any) => !truth(x),
    and: (...xs: any[]) => xs.every(truth),
    or: (...xs: any[]) => xs.find(truth),
    len: (x: any) => x?.length ?? 0,
    subtract: (a: number, b: number) => a - b,
    replace: (s: string, a: string, b: string) => s.replaceAll(a, b),
    truncate: (s: string, n: number) => (s?.length > n ? s.slice(0, n) + '…' : s),
    isEmail: (s: string) => /^[^\s@]+@[^\s@]+$/.test(s),
    domain: (s: string) => (URL.canParse(s) ? new URL(s).hostname : ''),
    urlEncode: encodeURIComponent,
    duration: (s: string) =>
      Date.parse(s) > Date.now() ? Math.ceil((Date.parse(s) - Date.now()) / 60000) + 'm' : '',
    formatFileSize: (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KiB`),
    startsWith: (s: string, prefix: string) => s?.startsWith(prefix),
    contains: (s: string, part: string) => s?.includes(part),
    apiEnabled: true,
    disableLocalAuth: false,
    hasAuthProxy: false,
    hasOAuth2Provider: false,
    webAuthnEnabled: false,
    mustBeProxyfied: false,
    isodate: String,
    deRef: Number,
    proxyFilter: String,
    safeHTML: String,
  };
}

// Interpret only the actions used by the pinned templates. No eval or user-supplied templates.
type Scope = { root: Row; dot: any; vars: Row; fns: Row };
type Expression = (scope: Scope) => any;
function expression(tokens: string[]): Expression {
  const name = tokens[0];
  const call = /^[a-z]/.test(name);
  if (call) tokens.shift();
  const args: Expression[] = [];
  while (tokens.length) {
    const token = tokens.shift()!;
    if (token === ')') break;
    if (token === '(') args.push(expression(tokens));
    else if (token === 'true' || token.startsWith('"') || /^-?\d/.test(token)) {
      const value = JSON.parse(token);
      args.push(() => value);
    } else {
      const [base, ...keys] = token.split('.');
      args.push((s) => {
        let value =
          base === '$' ? s.root : base === '' ? s.dot : base.startsWith('$') ? s.vars[base] : s.fns[base];
        for (const key of keys) if (key) value = value?.[key];
        return value;
      });
    }
  }
  if (!call) return args[0];
  return (s) => {
    const fn = s.fns[name];
    return typeof fn === 'function' ? fn(...args.map((arg) => arg(s))) : fn;
  };
}

type Block = (s: Scope) => string;
type Definitions = Record<string, Block>;
const cache = new Map<string, Definitions>();
function parse(file: keyof typeof templates) {
  const cached = cache.get(file);
  if (cached) return cached;
  const defs: Definitions = {};
  const parts = templates[file]
    .join('\n')
    .replace(/\s*{{-/g, '{{')
    .replace(/-}}\s*/g, '}}')
    .split(/({{[\s\S]*?}})/);
  let i = 0;
  function block(onlyBranch = false): Block {
    const chunks: Block[] = [];
    while (i < parts.length) {
      const text = parts[i++];
      if (!text.startsWith('{{')) {
        if (text) chunks.push(() => text);
        continue;
      }
      const action = text.slice(2, -2).trim();
      const tokens = action.match(/"[^"]*"|[()]|[^\s(),]+/g)!;
      const kind = tokens[0];
      if (kind === 'end' || kind === 'else') break;
      if (kind === 'define') {
        defs[JSON.parse(tokens[1])] = block();
        continue;
      }
      if (kind === 'template') {
        const name = JSON.parse(tokens[1]),
          arg = expression(tokens.slice(2));
        chunks.push((s) => {
          const root = arg(s);
          return s.fns.templates[name]({ ...s, root, dot: root, vars: {} });
        });
        continue;
      }
      if (['if', 'range', 'with'].includes(kind)) {
        const assign = tokens.indexOf(':=');
        const names = assign < 0 ? [] : tokens.slice(1, assign);
        const evaluate = expression(tokens.slice(assign < 0 ? 1 : assign + 1));
        const yes = block();
        const branch = parts[i - 1].slice(2, -2).trim();
        if (branch.startsWith('else if')) parts[--i] = '{{' + branch.slice(5) + '}}';
        const no = branch.startsWith('else') ? block(branch.startsWith('else if')) : () => '';
        chunks.push((s) => {
          const v = evaluate(s);
          if (!truth(v)) return no(s);
          if (kind === 'if') return yes(s);
          if (kind === 'with') return yes({ ...s, dot: v });
          return Object.entries(v)
            .map(([key, dot]) => {
              const vars = { ...s.vars };
              if (names.length === 2) vars[names[0]] = Array.isArray(v) ? Number(key) : key;
              if (names.length) vars[names.at(-1)!] = dot;
              return yes({ ...s, dot, vars });
            })
            .join('');
        });
        if (onlyBranch) break;
        continue;
      }
      if (tokens[1] === ':=') {
        const value = expression(tokens.slice(2));
        chunks.push((s) => {
          s.vars[kind] = value(s);
          return '';
        });
        continue;
      }
      const value = expression(action.split(' | ').length > 1 ? [kind] : tokens);
      const url = /\b(?:href|src)="$/.test(parts[i - 2]);
      chunks.push((s) => {
        const v = value(s);
        // Article HTML is sanitized at ingestion; other model data is always escaped.
        if (kind === 'icon' || kind === 'safeHTML') return v;
        if (action.endsWith('| safeCSS') || action.endsWith('| safeJS'))
          return String(v).replace(/<\//g, '<\\/');
        if (url && !/^(?:https?:\/\/|\/(?![\/\\]))/i.test(v)) return '#';
        return escapeHTML(v);
      });
    }
    return (s) => chunks.map((chunk) => chunk(s)).join('');
  }
  block();
  cache.set(file, defs);
  return defs;
}

export type View = keyof typeof templates;
export function render(view: View, data: Row = {}) {
  const user = data.user;
  const root = {
    language: user?.Language || 'en_US',
    theme: user?.Theme || 'system_serif',
    theme_checksum: version,
    app_js_checksum: version + '-status1',
    sw_js_checksum: version,
    version,
    ...data,
  };
  const fns = helpers(root);
  fns.templates = {
    ...parse('layout'),
    ...parse('pagination'),
    ...parse('feed_list'),
    ...parse('feed_menu'),
    ...parse('item_meta'),
    ...parse('settings_menu'),
    ...parse(view),
  };
  return fns.templates.base({ root, dot: root, vars: {}, fns }) as string;
}
