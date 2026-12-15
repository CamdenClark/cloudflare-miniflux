// Endpoint contracts follow Miniflux 2.3.6 internal/{api,fever,googlereader}.
import type { Env, User } from '../types';
import { fail, json, missing, type Context } from './common';
import { enclosure, entries, flush } from './entries';
import { fever } from './fever';
import { integrations } from './integrations';
import { opml } from './opml';
import { reader } from './reader';
import { categories, subscriptions } from './subscriptions';
import { keys, users } from './users';

// Match literal routes before the ID variants so a wrong method cannot trigger a write.
const routes: [RegExp, string][] = [
  [/^(me|export|integrations\/status|feeds\/counters|entries\/ids|icons\/[^/]+)$/, 'GET'],
  [/^(discover|import|feeds\/[^/]+\/entries\/import)$/, 'POST'],
  [/^(users|categories|feeds|api-keys)$/, 'GET POST'],
  [/^users\/[^/]+$/, 'GET PUT DELETE'],
  [/^feeds\/refresh$/, 'PUT'],
  [/^feeds\/[^/]+$/, 'GET PUT DELETE'],
  [/^categories\/[^/]+$|^flush-history$/, 'PUT DELETE'],
  [/^api-keys\/[^/]+$/, 'DELETE'],
  [/^(users|feeds|categories)\/[^/]+\/mark-all-as-read$/, 'PUT'],
  [/^(feeds|categories)\/[^/]+\/refresh$/, 'PUT'],
  [/^(categories\/[^/]+\/feeds|feeds\/[^/]+\/icon)$/, 'GET'],
  [/^(feeds|categories)\/[^/]+\/entries(\/[^/]+)?$/, 'GET'],
  [/^(integrations|entries|entries\/[^/]+|enclosures\/[^/]+)$/, 'GET PUT'],
  [/^entries\/[^/]+\/(star|bookmark)$/, 'PUT'],
  [/^entries\/[^/]+\/share$/, 'POST DELETE'],
  [/^entries\/[^/]+\/save$/, 'POST'],
  [/^entries\/[^/]+\/fetch-content$/, 'GET'],
];

async function dispatch(c: Context) {
  const path = c.url.pathname.slice('/v1/'.length);
  const allow = routes.find(([pattern]) => pattern.test(path))?.[1];
  if (!allow) missing();
  if (!allow.split(' ').includes(c.request.method))
    return new Response(null, { status: 405, headers: { Allow: allow.replaceAll(' ', ', ') } });
  const parts = path.split('/');
  const [resource, key, action] = parts;
  if (resource === 'entries' || action === 'entries') return entries(c, parts);
  switch (resource) {
    case 'me':
    case 'users':
      return users(c, parts);
    case 'api-keys':
      return keys(c, key);
    case 'feeds':
    case 'icons':
    case 'discover':
      return subscriptions(c, resource, key, action);
    case 'categories':
      return categories(c, key, action);
    case 'integrations':
      return integrations(c, key);
    case 'enclosures':
      return enclosure(c, key);
    case 'flush-history':
      return flush(c);
    case 'import':
    case 'export':
      return opml(c);
    default:
      missing();
  }
}

function errorResponse(error: unknown) {
  if (error instanceof Response) return error;
  if (error instanceof Error && error.message.includes('UNIQUE constraint failed'))
    return json({ error_message: 'Resource already exists' }, 400);
  return json({ error_message: 'Internal Server Error' }, 500);
}
export async function api(request: Request, env: Env, ctx: ExecutionContext, user: User): Promise<Response> {
  return dispatch({ request, env, ctx, user, db: env.DB, url: new URL(request.url) }).catch(errorResponse);
}
export async function compat(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  try {
    const url = new URL(request.url),
      form = new URLSearchParams();
    if (request.method === 'POST') {
      if (request.headers.get('Content-Type')?.startsWith('multipart/form-data')) {
        const data = await request.formData().catch(() => fail('invalid form'));
        data.forEach((v, k) => {
          if (typeof v === 'string') form.append(k, v);
        });
      } else new URLSearchParams(await request.text()).forEach((v, k) => form.append(k, v));
    }
    url.searchParams.forEach((v, k) => form.append(k, v));
    if (/^\/fever(\/|$)/.test(url.pathname)) return await fever(env, ctx, url.searchParams, form);
    return await reader(request, env, ctx, url, form);
  } catch (error) {
    return errorResponse(error);
  }
}
