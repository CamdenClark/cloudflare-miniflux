// Adapted from Miniflux 2.3.6 internal/storage/entry.go ArchiveEntries (Apache-2.0).
import type { Env } from './types';

export async function cleanup(
  env: Pick<Env, 'DB' | 'CLEANUP_ARCHIVE_READ_DAYS' | 'CLEANUP_ARCHIVE_UNREAD_DAYS'>,
  now: number,
) {
  const db = env.DB;
  const daysAgo = (days: number) => new Date(now - days * 86400000).toISOString();
  const statements = [
    db.prepare('DELETE FROM sessions WHERE expires_at<=?').bind(daysAgo(0)),
    db.prepare("DELETE FROM webpage_previews WHERE expires<=unixepoch() AND day<>date('now')"),
    // A subscription can still be inserting its feed after saving the icon.
    db
      .prepare(
        'DELETE FROM icons WHERE created_at<? AND NOT EXISTS (SELECT 1 FROM feeds WHERE icon_id=icons.id)',
      )
      .bind(daysAgo(1)),
  ];
  const retention = {
    read: env.CLEANUP_ARCHIVE_READ_DAYS ?? '60',
    unread: env.CLEANUP_ARCHIVE_UNREAD_DAYS ?? '180',
  };
  for (const [status, days] of Object.entries(retention)) {
    if (!/^\d+$/.test(days)) continue;
    const cutoff = daysAgo(Math.max(1, Number(days)));
    // Use the same stable selection twice in one D1 transaction. No other writer
    // can star or share an entry between creating its tombstone and deleting it.
    const selected = `SELECT id FROM entries WHERE status=? AND created_at<? AND starred=0 AND share_code=''
      ORDER BY created_at,id LIMIT 10000`;
    statements.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO entry_tombstones(feed_id,hash)
        SELECT feed_id,hash FROM entries WHERE id IN (${selected}) AND hash<>''`,
        )
        .bind(status, cutoff),
      db.prepare(`DELETE FROM entries WHERE id IN (${selected})`).bind(status, cutoff),
    );
  }
  await db.batch(statements);
}
