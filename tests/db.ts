import { readFile, readdir } from 'node:fs/promises';
import type { TestContext } from 'node:test';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';

export async function testDB(t: TestContext): Promise<D1Database> {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      script: 'export default {};',
      modules: true,
      d1Databases: ['DB'],
      compatibilityDate: '2026-12-01',
    }),
  );
  t.after(() => mf.dispose());
  return migrate(mf);
}

export async function migrate(mf: Miniflare): Promise<D1Database> {
  const db = await mf.getD1Database('DB');
  for (const file of (await readdir('migrations')).sort()) {
    const sql = await readFile(`migrations/${file}`, 'utf8');
    await db.batch(unstable_splitSqlQuery(sql).map((statement) => db.prepare(statement)));
  }
  return db;
}
