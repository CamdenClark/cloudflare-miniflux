import { api } from '../api/index';
import type { Env, User } from '../types';
import assets from './assets.json';
import { homes, model, render, version, type Row, type View } from './render';
import { nav, read, shared, status, type Page } from './reader';
import { forms } from './forms';

function binary(content: string, type: string) {
  return new Response(
    Uint8Array.from(atob(content), (c) => c.charCodeAt(0)),
    {
      headers: {
        'content-type': type,
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox",
        'cache-control': 'public, max-age=86400',
      },
    },
  );
}
async function asset(path: string, env: Env, user: User | null) {
  const headers = {
    'cache-control': 'public, max-age=86400',
    'content-type': 'text/javascript; charset=utf-8',
  };
  if (path === '/robots.txt') return new Response('User-agent: *\nDisallow: /\n');
  if (path === '/manifest.json')
    return Response.json({
      name: 'Miniflux',
      short_name: 'Miniflux',
      start_url: '/',
      display: user?.display_mode || 'standalone',
      icons: [192, 512].map((n) => ({
        src: `/icon/${version}/icon-${n}.png`,
        type: 'image/png',
        sizes: `${n}x${n}`,
      })),
      shortcuts: ['unread', 'starred', 'history', 'feeds', 'categories', 'search', 'settings'].map(
        (name) => ({ name: name[0].toUpperCase() + name.slice(1), url: '/' + name }),
      ),
    });
  if (/^\/js\/[^/]+\/app\.js$/.test(path)) return new Response(assets.app, { headers });
  if (/^\/js\/[^/]+\/service-worker\.js$/.test(path))
    return new Response(assets.worker, { headers: { ...headers, 'service-worker-allowed': '/' } });
  const css = path.match(/^\/stylesheets\/[^/]+\/(light|dark|system)_(serif|sans_serif)\.css$/);
  if (css)
    return new Response(
      [css[1], css[2], 'common'].map((key) => (assets.css as Row)[key + '.css']).join('\n'),
      { headers: { ...headers, 'content-type': 'text/css; charset=utf-8' } },
    );
  const name = path === '/favicon.ico' ? 'favicon.ico' : path.match(/^\/icon\/[^/]+\/([^/]+)$/)?.[1];
  if (name && Object.hasOwn(assets.icons, name))
    return binary(
      (assets.icons as Row)[name],
      name.endsWith('.svg') ? 'image/svg+xml' : name.endsWith('.ico') ? 'image/x-icon' : 'image/png',
    );
  const icon = path.match(/^\/feed-icon\/([\w-]+)$/);
  if (icon) {
    const row = await env.DB.prepare('SELECT content,mime_type FROM icons WHERE external_id=?')
      .bind(icon[1])
      .first<Row>();
    if (row && /^image\/(png|gif|jpeg|webp|x-icon|vnd.microsoft.icon|svg\+xml)$/i.test(row.mime_type))
      return binary(row.content, row.mime_type);
  }
}

function html(view: View, data: Row, code = 200) {
  const nonce = crypto.randomUUID().replaceAll('-', '');
  return new Response(render(view, { ...data, cspNonce: nonce }), {
    status: code,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': `default-src 'self'; script-src 'nonce-${nonce}'; worker-src 'self'; style-src 'nonce-${nonce}'; img-src 'self' https: http: data:; media-src 'self' https: http:; frame-src https:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'`,
    },
  });
}
export function redirect(location: string) {
  return new Response(null, { status: 303, headers: { location } });
}
export type Call = (path: string, method?: string, body?: unknown) => Promise<Response>;

export async function web(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  user: User | null,
): Promise<Response> {
  const url = new URL(request.url),
    path = url.pathname;
  const get = request.method === 'GET' || request.method === 'HEAD';
  const missing = new Response('Not found', { status: 404 });
  if (!get && request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  if (get) {
    const file = await asset(path, env, user);
    if (file) return file;
    if (path === '/offline') return html('offline', {});
    const share = path.match(/^\/share\/([\w-]+)$/);
    if (share) {
      const entry = await shared(env.DB, share[1]);
      return entry ? html('entry', { entry }) : missing;
    }
    if (path === '/' || path === '/login')
      return user
        ? redirect('/' + (Object.hasOwn(homes, user.default_home_page) ? user.default_home_page : 'unread'))
        : html('login', {
            redirectURL: url.searchParams.get('redirect_url'),
            errorMessage: url.searchParams.has('error') ? 'Invalid username or password.' : '',
          });
  }
  if (!user)
    return get
      ? redirect('/login?redirect_url=' + encodeURIComponent(path + url.search))
      : new Response('Unauthorized', { status: 401 });
  const forbidden = new Response('Forbidden', { status: 403 });
  if (/^\/users?($|\/)/.test(path) && !user.is_admin) return forbidden;
  const origin = request.headers.get('origin');
  if (!get && (origin ? origin !== url.origin : request.headers.get('sec-fetch-site') !== 'same-origin'))
    return forbidden;
  if (get && /\/entry\/\d+$/.test(path)) {
    const site = request.headers.get('sec-fetch-site');
    if (
      (site && site !== 'none' && site !== 'same-origin') ||
      (origin && origin !== url.origin) ||
      request.method === 'HEAD'
    )
      user = { ...user, mark_read_on_view: 0 };
  }
  const account = user;
  const page: Page = async (view, { navigation, ...data } = {}, code) =>
    html(
      view,
      {
        origin: url.origin,
        menu: 'settings',
        user: model(account),
        ...(navigation ?? (await nav(env.DB, account.id).first())),
        ...data,
      },
      code,
    );
  const call: Call = (route, method = 'GET', body) =>
    api(
      new Request(url.origin + '/v1' + route, {
        method,
        headers: {
          'content-type': typeof body === 'string' ? 'application/xml' : 'application/json',
          origin: url.origin,
        },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
      env,
      ctx,
      account,
    );
  if (get) {
    const result = await read(env.DB, user, url, page);
    if (result) return result;
    if (path === '/export') {
      const res = await call('/export');
      if (res.ok) res.headers.set('content-disposition', 'attachment; filename="feeds.opml"');
      return res;
    }
  } else {
    if (path === '/entry/status')
      return status(env.DB, user, (await request.json<Row>().catch(() => null)) ?? {});
    const enclosure = path.match(/^\/entry\/enclosure\/(\d+)\/save-progression$/);
    if (enclosure) {
      const data = await request.json<Row>().catch(() => null);
      if (!Number.isSafeInteger(data?.progression) || data?.progression < 0)
        return new Response('Invalid position', { status: 400 });
      return call('/enclosures/' + enclosure[1], 'PUT', { media_progression: data!.progression });
    }
    const entry = path.match(/^\/entry\/(star|save|share|unshare|download)\/(\d+)$/);
    if (entry) {
      const [, action, id] = entry;
      const route = '/entries/' + id + '/';
      if (action === 'download') {
        const res = await call(route + 'fetch-content?update_content=true');
        if (!res.ok) return res;
        const data = await res.json<Row>();
        return Response.json({
          ...data,
          reading_time: `${Math.max(1, Math.ceil(data.content.split(/\s+/).length / user.default_reading_speed))} min read`,
        });
      }
      if (action === 'star') return call(route + 'star', 'PUT');
      if (action === 'save') return call(route + 'save', 'POST');
      const result = await call(route + 'share', action === 'share' ? 'POST' : 'DELETE');
      return result.ok && action === 'share'
        ? redirect(
            '/feed/' +
              (await env.DB.prepare('SELECT feed_id FROM entries WHERE id=? AND user_id=?')
                .bind(id, user.id)
                .first('feed_id')) +
              '/entry/' +
              id,
          )
        : result;
    }
    if (path === '/history/flush') return call('/flush-history', 'PUT');
    if (path === '/mark-all-as-read') return call(`/users/${user.id}/mark-all-as-read`, 'PUT');
    if (path === '/feeds/refresh') {
      const res = await call('/feeds/refresh', 'PUT');
      return res.ok ? redirect('/feeds') : res;
    }
    const action = path.match(
      /^\/(?:category\/(\d+)\/)?(feed|category)\/(\d+)\/(?:((?:feeds|entries))\/)?(refresh|mark-all-as-read|remove)$/,
    );
    if (action) {
      const [, category, kind, id, tab, op] = action;
      const route = kind === 'feed' ? '/feeds/' : '/categories/';
      const force = kind === 'feed' && op === 'refresh' && url.searchParams.get('forceRefresh') === 'true';
      const endpoint = route + id + (op === 'remove' ? '' : '/' + op) + (force ? '?force=true' : '');
      const res = await call(endpoint, op === 'remove' ? 'DELETE' : 'PUT');
      if (!res.ok) return res;
      return redirect(
        category ? `/category/${category}/feeds` : tab ? `/category/${id}/${tab}` : route.slice(0, -1),
      );
    }
  }
  return (await forms(request, env, user, page, call)) ?? missing;
}
