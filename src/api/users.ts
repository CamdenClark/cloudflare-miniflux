import { createUser, digest, hashPassword, randomToken } from '../auth';
import {
  body,
  booleans,
  empty,
  fail,
  forbidden,
  id,
  json,
  markRead,
  missing,
  one,
  required,
  rows,
  update,
  type Context,
  type Row,
} from './common';

const switches =
  'mark_read_on_view mark_read_on_media_player_completion always_open_external_links open_external_links_in_new_tab keyboard_shortcuts show_reading_time entry_swipe is_admin';
const preferences =
  'username password theme language timezone entry_sorting_direction entry_sorting_order stylesheet custom_js external_font_hosts gesture_nav display_mode default_home_page categories_sorting_order block_filter_entry_rules keep_filter_entry_rules';
const choices = {
  theme: 'light_serif light_sans_serif dark_serif dark_sans_serif system_serif system_sans_serif',
  entry_sorting_direction: 'asc desc',
  entry_sorting_order: 'published_at created_at',
  categories_sorting_order: 'alphabetical unread_count',
  display_mode: 'fullscreen standalone minimal-ui browser',
  gesture_nav: 'none tap swipe',
  default_home_page: 'unread starred history feeds categories',
};
function profile({ password_hash, ...row }: Row) {
  return booleans(row, switches);
}

export async function users({ db, user, request }: Context, [resource, key, action]: string[]) {
  const method = request.method;
  if (resource === 'me')
    return json(profile(required(await one(db, 'SELECT * FROM users WHERE id=?', user.id))));
  if (action === 'mark-all-as-read') {
    if (id(key, 'user') !== user.id) forbidden();
    await markRead(db, user.id, 'all', 0);
    return empty();
  }
  if (!user.is_admin && method !== 'PUT') forbidden();
  if (method === 'GET') {
    if (!key) return json((await rows(db, 'SELECT * FROM users ORDER BY username')).map(profile));
    const found = /^\d+$/.test(key)
      ? await one(db, 'SELECT * FROM users WHERE id=?', id(key, 'user'))
      : await one(db, 'SELECT * FROM users WHERE username=? COLLATE NOCASE', key);
    return json(profile(required(found)));
  }
  let uid = key ? id(key, 'user') : 0;
  if (uid && !user.is_admin && uid !== user.id) forbidden();
  if (uid && !(await one(db, 'SELECT id FROM users WHERE id=?', uid))) missing();
  if (method === 'DELETE') {
    if (uid === user.id) fail('you cannot remove yourself');
    await db.prepare('DELETE FROM users WHERE id=?').bind(uid).run();
    return empty();
  }
  const input = uid
    ? await body(
        request,
        preferences,
        switches,
        'entries_per_page default_reading_speed cjk_reading_speed media_playback_rate',
      )
    : await body(request, 'username password google_id openid_connect_id', 'is_admin');
  if (!user.is_admin && input.is_admin) fail('only administrators can change permissions of standard users');
  if (!uid || input.username != null) {
    if (!input.username) fail('The username is mandatory.');
    if (!/^[\p{L}\p{N}_@.-]+$/u.test(input.username))
      fail('Invalid username. Only letters, numbers, and the characters _ - @ . are allowed.');
    input.username = input.username.toLowerCase();
    if (await one(db, 'SELECT id FROM users WHERE username=? COLLATE NOCASE AND id<>?', input.username, uid))
      fail('This user already exists.');
  }
  if (
    (!uid || input.password != null) &&
    (!input.password || new TextEncoder().encode(input.password).length < 6)
  )
    fail('The password must have at least 6 characters.');
  if (input.password?.length > 4096) fail('Password is too long.');
  for (const [name, options] of Object.entries(choices))
    if (input[name] != null && !options.split(' ').includes(input[name])) fail(`Invalid ${name}`);
  if (input.timezone != null) {
    try {
      new Intl.DateTimeFormat('en', { timeZone: input.timezone });
    } catch {
      fail('Invalid timezone');
    }
  }
  if (
    input.language != null &&
    !'ar_SA de_DE el_EL en_US es_ES fi_FI fr_FR gl_ES hi_IN id_ID it_IT ja_JP ko_KR nan_Latn_pehoeji nl_NL pl_PL pt_BR ro_RO ru_RU tr_TR uk_UA vi_VN zh_CN zh_TW'
      .split(' ')
      .includes(input.language)
  )
    fail('Invalid language.');
  if (input.entries_per_page < 1 || input.entries_per_page > 1000) fail('Invalid entries per page');
  if (input.default_reading_speed <= 0 || input.cjk_reading_speed <= 0)
    fail('Reading speed must be positive');
  if (input.media_playback_rate < 0.25 || input.media_playback_rate > 4) fail('Invalid media playback rate');
  if (input.external_font_hosts != null) {
    input.external_font_hosts = input.external_font_hosts.trim();
    if (
      input.external_font_hosts &&
      input.external_font_hosts.split(/[,\s]+/).some((host: string) => !/^([\w-]+\.)+[a-z]+$/i.test(host))
    )
      fail('Invalid domain list');
  }
  if (!uid) {
    uid = await createUser(db, input.username, input.password, !!input.is_admin);
    delete input.username;
    delete input.password;
    delete input.is_admin;
  }
  if (input.password) {
    input.password_hash = await hashPassword(input.password);
    delete input.password;
  }
  if (Object.keys(input).length) {
    const changes = [update(db, 'users', input, 'id=?', uid)];
    if (input.password_hash) changes.push(db.prepare('DELETE FROM sessions WHERE user_id=?').bind(uid));
    await db.batch(changes);
  }
  return json(profile(required(await one(db, 'SELECT * FROM users WHERE id=?', uid))), 201);
}

export async function keys({ db, user, request }: Context, key?: string) {
  const fields = 'id,user_id,description,last_used_at,created_at';
  if (key) {
    const result = await db
      .prepare('DELETE FROM api_keys WHERE user_id=? AND id=?')
      .bind(user.id, id(key, 'API key'))
      .run();
    if (!result.meta.changes) missing();
    return empty();
  }
  if (request.method === 'GET')
    return json(
      await rows(db, `SELECT ${fields} FROM api_keys WHERE user_id=? ORDER BY description`, user.id),
    );
  const { description } = await body(request, 'description');
  if (!description) fail('All fields are mandatory.');
  if (
    await one(
      db,
      'SELECT id FROM api_keys WHERE user_id=? AND description=? COLLATE NOCASE',
      user.id,
      description,
    )
  )
    fail('This API Key already exists.');
  const token = randomToken();
  const record = await one(
    db,
    `INSERT INTO api_keys(user_id,description,token_hash) VALUES(?,?,?) RETURNING ${fields}`,
    user.id,
    description,
    await digest(token),
  );
  return json({ ...record, token }, 201);
}
