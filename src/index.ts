// Routes and authentication order adapted from Miniflux 2.3.6 internal/http/server
// and internal/api/middleware.go (Copyright The Miniflux Authors, Apache-2.0).
import { api, compat } from './api';
import { apiUser, login, logout, sessionUser } from './auth';
import { cleanup } from './cleanup';
import { scheduled } from './feeds';
import type { Env } from './types';
import { web } from './web';

export { RefreshWorkflow } from './feeds';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'X-Auth-Token, Authorization, Content-Type, Accept',
  'Access-Control-Max-Age': '3600',
};

function sameOrigin(request: Request, url: URL) {
  const origin = request.headers.get('Origin');
  if (origin) return origin === url.origin;
  return request.headers.get('Sec-Fetch-Site') === 'same-origin';
}

async function limited(request: Request, limiter: RateLimit) {
  const key = request.headers.get('CF-Connecting-IP') || 'unknown';
  return !(await limiter.limit({ key })).success;
}

function tooManyAttempts() {
  return Response.json(
    { error_message: 'Too many login attempts. Try again in one minute.' },
    { status: 429, headers: { 'Retry-After': '60' } },
  );
}

async function route(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  const path = url.pathname;
  if (path === '/liveness' || path === '/healthz') return new Response('OK');
  if (['/healthcheck', '/readyz', '/readiness'].includes(path)) {
    try {
      await env.DB.prepare('SELECT 1 FROM users LIMIT 1').first();
      return new Response('OK');
    } catch {
      return new Response('Database Connection Error', { status: 503 });
    }
  }
  if (path === '/accounts/ClientLogin' && request.method === 'POST' && await limited(request, env.LOGIN_LIMIT))
    return tooManyAttempts();
  if (
    path === '/accounts/ClientLogin' ||
    path.startsWith('/reader/') ||
    path === '/fever' ||
    path.startsWith('/fever/')
  ) {
    return compat(request, env, ctx);
  }

  const mutation = !['GET', 'HEAD', 'OPTIONS'].includes(request.method);
  const native = path.startsWith('/v1/');
  const explicitAuth =
    native && (request.headers.get('X-Auth-Token') || request.headers.get('Authorization'));
  if (mutation && !explicitAuth && !sameOrigin(request, url)) {
    return Response.json({ error_message: 'Expected a same-origin request' }, { status: 403 });
  }
  if (native) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204 });
    // Basic clients send a password on every sync request. Explicit API keys take precedence.
    if (
      !request.headers.get('X-Auth-Token') &&
      /^Basic /i.test(request.headers.get('Authorization') ?? '') &&
      await limited(request, env.BASIC_LIMIT)
    ) return tooManyAttempts();
    const user = await apiUser(request, env);
    if (!user)
      return Response.json(
        { error_message: 'access unauthorized' },
        {
          status: 401,
          headers: { 'WWW-Authenticate': 'Basic realm="Restricted"' },
        },
      );
    if (path === '/v1/version' && request.method === 'GET') {
      // Report the upstream compatibility target and the actual runtime separately.
      return Response.json({
        version: '2.3.6',
        commit: 'a5ff7e7430ac37b1586fc1497ce640cf74ac258c',
        build_date: '2026-11-29T13:31:56-08:00',
        go_version: 'N/A (TypeScript)',
        compiler: 'esbuild',
        arch: 'V8',
        os: 'Cloudflare Workers',
      });
    }
    return api(request, env, ctx, user);
  }
  if (path === '/login' && request.method === 'POST') {
    if (await limited(request, env.LOGIN_LIMIT)) return tooManyAttempts();
    return login(request, env);
  }
  if (path === '/logout' && request.method === 'POST') return logout(request, env.DB);
  return web(request, env, ctx, await sessionUser(request, env.DB));
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    let result: Response;
    try {
      result = await route(request, env, ctx, url);
    } catch (error) {
      console.error(
        'Request failed',
        error instanceof Error ? error.name : 'unknown',
        request.method,
        url.pathname.split('/')[1],
      );
      result = Response.json({ error_message: 'Internal server error' }, { status: 500 });
    }
    const response = new Response(result.body, result);
    if (url.pathname.startsWith('/v1/')) {
      for (const [header, value] of Object.entries(cors)) response.headers.set(header, value);
    }
    if (!response.headers.has('Cache-Control')) response.headers.set('Cache-Control', 'no-store');
    response.headers.set('X-Content-Type-Options', 'nosniff');
    response.headers.set('X-Frame-Options', 'DENY');
    response.headers.set('Referrer-Policy', 'no-referrer');
    return response;
  },

  async scheduled(controller, env) {
    if (controller.cron === '17 3 * * *') await cleanup(env, controller.scheduledTime);
    else await scheduled(env);
  },
} satisfies ExportedHandler<Env>;
