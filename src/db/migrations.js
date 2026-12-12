import { lockSql } from './lock-keys.js';
import { readdir, readFile } from 'node:fs/promises';
import { transaction } from './pool.js';

const directory = new URL('../../migrations/', import.meta.url);

/** @param {import('pg').Pool} pool */
export async function migrate(pool) {
  const files = (await readdir(directory)).filter(name => /^\d+_[\w-]+\.sql$/.test(name)).sort();
  await transaction(pool, async client => {
    await client.query(`SELECT pg_advisory_xact_lock(${lockSql.migrations})`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    /** @type {import('pg').QueryResult<{filename: string}>} */
    const applied = await client.query('SELECT filename FROM schema_migrations');
    const versions = new Set(applied.rows.map(row => row.filename));
    for (const name of files) {
      if (versions.has(name)) continue;
      await client.query(await readFile(new URL(name, directory), 'utf8'));
      await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [name]);
    }
  });
}
