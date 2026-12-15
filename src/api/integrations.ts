import { createHash } from 'node:crypto';
import { digest, hashPassword } from '../auth';
import { safeURL } from '../feeds/service';
import type { Env } from '../types';
import { body, fail, json, one, type Context, type Row } from './common';

export async function saveURL(db: D1Database, uid: number): Promise<string | undefined> {
  const settings = JSON.parse(
    (await one(db, 'SELECT settings FROM integrations WHERE user_id=?', uid))?.settings || '{}',
  );
  return settings.webhook_enabled ? settings.webhook_url : undefined;
}
export async function sendEntry(env: Env, endpoint: string, entry: Row) {
  const url = safeURL(env, endpoint);
  const response = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      event_type: 'save_entry',
      entry: { ...entry, starred: !!entry.starred, tags: JSON.parse(entry.tags) },
    }),
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error(`Save webhook returned HTTP ${response.status}`);
}

export async function integrations({ db, user, request, env }: Context, status?: string) {
  const uid = user.id;
  if (status) return json({ has_integrations: !!(await saveURL(db, uid)) });
  const config = (await one(db, 'SELECT * FROM integrations WHERE user_id=?', uid)) ?? {};
  const settings = JSON.parse(config.settings || '{}');
  if (request.method === 'PUT') {
    const data = await body(
      request,
      'fever_username fever_password googlereader_username googlereader_password webhook_url',
      'fever_enabled googlereader_enabled webhook_enabled',
    );
    const feverName = data.fever_username ?? config.fever_username ?? '';
    const readerName = data.googlereader_username ?? config.googlereader_username ?? '';
    if (/[\s/=]/.test(readerName)) fail('Invalid Google Reader username');
    if (data.fever_password)
      config.fever_token = await digest(
        createHash('md5').update(`${feverName}:${data.fever_password}`).digest('hex'),
      );
    else if (feverName !== config.fever_username) config.fever_token = null;
    if (data.googlereader_password)
      config.googlereader_password_hash = await hashPassword(data.googlereader_password);
    config.fever_username = feverName;
    config.googlereader_username = readerName || null;
    config.fever_enabled = Number(data.fever_enabled ?? !!config.fever_enabled);
    config.googlereader_enabled = Number(data.googlereader_enabled ?? !!config.googlereader_enabled);
    if (config.fever_enabled && (!feverName || !config.fever_token)) fail('Fever credentials are required');
    if (config.googlereader_enabled && (!readerName || !config.googlereader_password_hash))
      fail('Google Reader credentials are required');
    settings.webhook_url = data.webhook_url ?? settings.webhook_url ?? '';
    settings.webhook_enabled = data.webhook_enabled ?? settings.webhook_enabled ?? false;
    if (settings.webhook_url || settings.webhook_enabled) {
      try {
        safeURL(env, settings.webhook_url);
      } catch {
        fail('Invalid webhook URL');
      }
    }
    await db
      .prepare(
        `INSERT INTO integrations(user_id,fever_enabled,fever_username,fever_token,googlereader_enabled,googlereader_username,googlereader_password_hash,settings)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET fever_enabled=excluded.fever_enabled,fever_username=excluded.fever_username,fever_token=excluded.fever_token,
      googlereader_enabled=excluded.googlereader_enabled,googlereader_username=excluded.googlereader_username,googlereader_password_hash=excluded.googlereader_password_hash,settings=excluded.settings`,
      )
      .bind(
        uid,
        config.fever_enabled,
        feverName,
        config.fever_token ?? null,
        config.googlereader_enabled,
        config.googlereader_username,
        config.googlereader_password_hash ?? null,
        JSON.stringify(settings),
      )
      .run();
  }
  return json({
    fever_enabled: !!config.fever_enabled,
    fever_username: config.fever_username || '',
    googlereader_enabled: !!config.googlereader_enabled,
    googlereader_username: config.googlereader_username || '',
    webhook_enabled: !!settings.webhook_enabled,
    webhook_url: settings.webhook_url || '',
  });
}
