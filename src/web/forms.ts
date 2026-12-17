import { digest, sessionToken, verifyPassword } from '../auth';
import { request as fetchRemote, inspectSite, readText } from '../feeds/http';
import { subscribePage } from '../feeds/service';
import { offerPage, previewPage, snapshot } from '../feeds/webpage';
import type { Env, User } from '../types';
import { redirect, type Call } from './index';
import { feedModel, nav, type Page } from './reader';
import { homes, languages, model, type Row, type View } from './render';

const readBehaviors = {
  NoAutoMarkAsRead: 'no-auto',
  MarkAsReadOnView: 'on-view',
  MarkAsReadOnlyOnPlayerCompletion: 'on-player-completion',
  MarkAsReadOnViewButWaitForPlayerCompletion: 'on-view-but-wait-for-player-completion',
};
const themes = {
  light_serif: 'Light (Serif)',
  light_sans_serif: 'Light (Sans Serif)',
  dark_serif: 'Dark (Serif)',
  dark_sans_serif: 'Dark (Sans Serif)',
  system_serif: 'System (Serif)',
  system_sans_serif: 'System (Sans Serif)',
};
function settings(user: User) {
  const names = new Intl.DisplayNames(['en'], { type: 'language' });
  return {
    form: {
      ...model(user),
      CustomCSS: user.stylesheet,
      MarkReadBehavior:
        Object.values(readBehaviors)[
          Number(user.mark_read_on_view) + 2 * Number(user.mark_read_on_media_player_completion)
        ],
    },
    readBehaviors,
    themes,
    languages: Object.fromEntries(
      languages.map((code) => [code, names.of(code.split('_')[0]) + ' (' + code + ')']),
    ),
    timezones: [...new Set(['UTC', user.timezone, ...Intl.supportedValuesOf('timeZone')])],
    default_home_pages: homes,
    maxEntriesPerPage: 1000,
    categories_sorting_options: {
      alphabetical: 'form.prefs.select.alphabetical',
      unread_count: 'form.prefs.select.unread_count',
    },
  };
}
function fields(form: FormData, strings: string, checks = '', numbers = '') {
  const data: Row = {};
  for (const key of strings.split(' ')) if (form.has(key)) data[key] = String(form.get(key));
  for (const key of checks.split(' ')) if (key) data[key] = form.has(key);
  for (const key of numbers.split(' ')) if (key && form.has(key)) data[key] = Number(form.get(key));
  return data;
}
async function message(res: Response) {
  return (await res.json<Row>().catch(() => null))?.error_message || 'Unable to save changes.';
}

export async function forms(request: Request, env: Env, user: User, page: Page, call: Call) {
  const url = new URL(request.url),
    path = url.pathname,
    post = request.method === 'POST';
  const db = env.DB;
  const form = post && request.body ? await request.formData().catch(() => null) : new FormData();
  if (!form) return new Response('Invalid form', { status: 400 });
  const text = (key: string) => String(form.get(key) ?? '');
  const rows = async (sql: string, ...args: unknown[]) =>
    (
      await db
        .prepare(sql)
        .bind(user.id, ...args)
        .all<Row>()
    ).results;
  const categories = async () =>
    (await rows('SELECT * FROM categories WHERE user_id=? ORDER BY title COLLATE NOCASE')).map(model);
  const error = (view: View, data: Row, errorMessage: string) => page(view, { ...data, errorMessage }, 400);
  const save = async (res: Response, to: string, view: View, data: Row) =>
    res.ok ? redirect(to) : error(view, data, await message(res));
  const category = path.match(/^\/category\/(\d+)\/(edit|update|feeds)$/);
  const feed = path.match(/^\/feed\/(\d+)\/(edit|update)$/);
  const target = path.match(/^\/users\/(\d+)\/(edit|update|remove)$/);
  if (!post) {
    if (path === '/categories') {
      const order = user.categories_sorting_order === 'unread_count' ? 'total_unread DESC,' : '';
      const list = await rows(
        `SELECT c.*,count(distinct f.id) feed_count,count(e.id) total_unread FROM categories c LEFT JOIN feeds f ON f.category_id=c.id LEFT JOIN entries e ON e.feed_id=f.id AND e.status='unread' WHERE c.user_id=? GROUP BY c.id ORDER BY ${order} c.title COLLATE NOCASE`,
      );
      return page('categories', { menu: 'categories', categories: list.map(model), total: list.length });
    }
    if (path === '/feeds' || category?.[2] === 'feeds') {
      const selected = category && (await categories()).find((c) => c.ID === Number(category[1]));
      if (category && !selected) return;
      const [feeds, navigation] = await db.batch<Row>([
        db.prepare(
          `SELECT f.*,c.title category_title,i.external_id,count(e.id) number_of_visible_entries,count(e.id) FILTER(WHERE e.status='unread') unread_count FROM feeds f JOIN categories c ON c.id=f.category_id LEFT JOIN icons i ON i.id=f.icon_id LEFT JOIN entries e ON e.feed_id=f.id AND e.status<>'removed' WHERE f.user_id=? ${category ? 'AND c.id=?' : ''} GROUP BY f.id ORDER BY f.parsing_error_count DESC,f.title COLLATE NOCASE`,
        ).bind(user.id, ...(category ? [category[1]] : [])),
        nav(db, user.id),
      ]);
      return page(category ? 'category_feeds' : 'feeds', {
        menu: category ? 'categories' : 'feeds',
        category: selected,
        navigation: navigation.results[0],
        feeds: feeds.results.map(feedModel),
        total: feeds.results.length,
      });
    }
    if (path === '/category/create') return page('create_category', { menu: 'categories' });
    if (path === '/subscribe' || path === '/bookmarklet')
      return page('add_subscription', {
        menu: 'feeds',
        categories: await categories(),
        form: {
          URL: url.searchParams.get('uri') ?? url.searchParams.get('url'),
          CategoryID: Number(url.searchParams.get('category_id')),
        },
      });
    if (path === '/import') return page('import', { menu: 'feeds' });
    if (path === '/user/create') return page('create_user');
    if (path === '/users')
      return page('users', {
        users: (
          await db
            .prepare('SELECT id,username,is_admin,last_login_at FROM users ORDER BY username')
            .all<Row>()
        ).results.map(model),
      });
    if (path === '/authentication') return page('authentication', { form: model(user), hasPassword: true });
    if (path === '/settings') return page('settings', settings(user));
    if (path === '/about') return page('about');
    if (path === '/integrations') {
      const res = await call('/integrations');
      return res.ok ? page('integrations', { form: model(await res.json<Row>()) }) : res;
    }
    if (path === '/keys/create') return page('create_api_key');
    if (path === '/sessions') {
      const currentSessionID = await digest(sessionToken(request) || '');
      const sessions = await rows(
        'SELECT token_hash id,created_at,user_agent FROM sessions WHERE user_id=? AND expires_at>? ORDER BY created_at DESC',
        new Date().toISOString(),
      );
      return page('sessions', { currentSessionID, sessions: sessions.map(model) });
    }
  }
  if ((!post && path === '/keys') || (post && path === '/keys/save')) {
    let createdAPIKey;
    if (post) {
      const res = await call('/api-keys', 'POST', { description: text('description') });
      if (!res.ok) return error('create_api_key', {}, await message(res));
      createdAPIKey = model(await res.json<Row>());
    }
    const keys = await rows(
      'SELECT id,description,created_at,last_used_at FROM api_keys WHERE user_id=? ORDER BY id',
    );
    return page('api_keys', { apiKeys: keys.map(model), createdAPIKey });
  }
  if ((post && path === '/category/save') || category?.[2] === (post ? 'update' : 'edit')) {
    const current = category && (await categories()).find((c) => c.ID === Number(category[1]));
    if (category && !current) return;
    const data = { menu: 'categories', form: current, category: current };
    if (!post) return page('edit_category', data);
    const input = fields(form, 'title', 'hide_globally');
    return save(
      await call(current ? `/categories/${current.ID}` : '/categories', current ? 'PUT' : 'POST', input),
      '/categories',
      current ? 'edit_category' : 'create_category',
      { ...data, form: model(input) },
    );
  }
  if (post && (path === '/webpage/preview' || path === '/webpage/subscribe')) {
    const token = text('token'),
      category = Number(text('category_id'));
    const data = { menu: 'feeds', categories: await categories(), token, category };
    try {
      if (path === '/webpage/preview') {
        const preview = await previewPage(env, user.id, token);
        return page('webpage', { ...data, ...preview, articles: preview.articles.slice(0, 5) });
      }
      const id = await subscribePage(env, user.id, category, token);
      return redirect(`/feed/${id}/entries`);
    } catch (e) {
      return error(
        'add_subscription',
        data,
        e instanceof Error && !e.message.startsWith('D1_') ? e.message : 'Unable to follow this page.',
      );
    }
  }
  if (feed?.[2] === (post ? 'update' : 'edit') || (post && ['/subscribe', '/subscriptions'].includes(path))) {
    const row = feed && (await rows('SELECT * FROM feeds WHERE user_id=? AND id=?', feed[1]))[0];
    if (feed && !row) return;
    const data = {
      menu: 'feeds',
      categories: await categories(),
      feed: row && feedModel(row),
      form: row ? model(row) : {},
    };
    if (!post) return page('edit_feed', data);
    const input = fields(
      form,
      'feed_url site_url title description cookie user_agent proxy_url scraper_rules rewrite_rules urlrewrite_rules blocklist_rules keeplist_rules block_filter_entry_rules keep_filter_entry_rules',
      'crawler ignore_entry_updates ignore_http_cache disable_http2 fetch_via_proxy allow_self_signed_certificates disabled hide_globally no_media_player',
      'category_id',
    );
    input.username = text('feed_username');
    input.password = text('feed_password');
    data.form = { ...model(input), URL: text('url') };
    if (feed) return save(await call('/feeds/' + feed[1], 'PUT', input), '/feeds', 'edit_feed', data);
    input.feed_url = text('url');
    if (path === '/subscribe') {
      const result = await inspectSite(env, input.feed_url, input).catch(() => null);
      if (!result) return error('add_subscription', data, 'Could not open this URL.');
      const choices = result.found;
      if (!choices.length) {
        if (
          !env.AI ||
          !result.page ||
          input.cookie ||
          input.username ||
          input.password ||
          env.ALLOW_PRIVATE_NETWORKS === 'true'
        )
          return error('add_subscription', data, 'No feed found.');
        const source = snapshot(result.page.url, result.page.doc);
        const token = await offerPage(db, user.id, source);
        return page('webpage', {
          ...data,
          title: source.title,
          url: source.url,
          token,
          category: input.category_id,
        });
      }
      if (
        (input.cookie || input.username || input.password) &&
        choices.some((choice) => new URL(choice.url).origin !== new URL(input.feed_url).origin)
      ) {
        return error(
          'add_subscription',
          data,
          'A feed is on a different origin. Enter its URL directly to use credentials.',
        );
      }
      if (choices.length > 1)
        return page('choose_subscription', { ...data, subscriptions: choices.map(model) });
      if (choices.length) input.feed_url = choices[0].url;
    }
    const res = await call('/feeds', 'POST', input);
    if (!res.ok) return error('add_subscription', data, await message(res));
    return redirect(`/feed/${(await res.json<Row>()).feed_id}/entries`);
  }
  if (
    target?.[2] === (post ? 'update' : 'edit') ||
    (post && ['/user/save', '/authentication'].includes(path))
  ) {
    const own = path === '/authentication';
    const id = own ? user.id : target?.[1];
    const current = id
      ? await db.prepare('SELECT id,username,is_admin FROM users WHERE id=?').bind(id).first<Row>()
      : null;
    if (id && !current) return;
    const input = fields(form, 'username', own ? '' : 'is_admin');
    const data = {
      selected_user: current && model(current),
      form: model(post ? input : current!),
      hasPassword: own,
    };
    if (!post) return page('edit_user', data);
    const view = own ? 'authentication' : id ? 'edit_user' : 'create_user';
    if (text('password') !== text('confirmation')) return error(view, data, 'The passwords do not match.');
    if (own) {
      const hash = await db
        .prepare('SELECT password_hash FROM users WHERE id=?')
        .bind(user.id)
        .first<string>('password_hash');
      if (!hash || !(await verifyPassword(text('current_password'), hash)))
        return error(view, data, 'Invalid current password.');
    }
    if (text('password')) input.password = text('password');
    return save(
      await call(id ? `/users/${id}` : '/users', id ? 'PUT' : 'POST', input),
      own ? '/authentication' : '/users',
      view,
      data,
    );
  }
  if (!post) return;
  if (target?.[2] === 'remove') return call('/users/' + target[1], 'DELETE');
  const key = path.match(/^\/keys\/(\d+)\/delete$/);
  if (key) return call('/api-keys/' + key[1], 'DELETE');
  const remove = path.match(/^\/sessions\/([a-f0-9]{64})\/remove$/);
  if (remove) {
    await db.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash=?').bind(user.id, remove[1]).run();
    return redirect('/sessions');
  }
  if (path === '/settings') {
    const input = fields(
      form,
      'theme language timezone display_mode gesture_nav default_home_page categories_sorting_order custom_js external_font_hosts block_filter_entry_rules keep_filter_entry_rules',
      'keyboard_shortcuts entry_swipe always_open_external_links open_external_links_in_new_tab show_reading_time',
      'entries_per_page cjk_reading_speed default_reading_speed media_playback_rate',
    );
    if (form.has('entry_order')) input.entry_sorting_order = text('entry_order');
    if (form.has('entry_direction')) input.entry_sorting_direction = text('entry_direction');
    if (form.has('custom_css')) input.stylesheet = text('custom_css');
    const behavior = text('mark_read_behavior');
    if (behavior) {
      input.mark_read_on_view = behavior.startsWith('on-view');
      input.mark_read_on_media_player_completion = behavior.endsWith('player-completion');
    }
    return save(await call('/users/' + user.id, 'PUT', input), '/settings', 'settings', settings(user));
  }
  if (path === '/integration') {
    const input = fields(
      form,
      'fever_username googlereader_username webhook_url',
      'fever_enabled googlereader_enabled webhook_enabled',
    );
    for (const k of ['fever_password', 'googlereader_password']) if (text(k)) input[k] = text(k);
    return save(await call('/integrations', 'PUT', input), '/integrations', 'integrations', {});
  }
  if (path === '/upload' || path === '/fetch') {
    const file = form.get('file');
    let xml = '';
    if (path === '/fetch') {
      try {
        const { response } = await fetchRemote(env, text('url'));
        if (response.ok) xml = await readText(response);
      } catch {
        return error('import', { menu: 'feeds' }, 'Unable to download OPML.');
      }
    } else if (file && typeof file !== 'string') xml = await file.text();
    if (!xml) return error('import', { menu: 'feeds' }, 'An OPML file is required.');
    return save(await call('/import', 'POST', xml), '/feeds', 'import', { menu: 'feeds' });
  }
}
