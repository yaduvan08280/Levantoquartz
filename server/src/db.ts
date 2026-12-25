import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { config } from './config.js';

/* In Docker the password is handed over on its own (DB_PASSWORD), not inside
   an address: a password may contain @ : / # and the like, which an address
   cannot carry as they are. */
export const pool = new pg.Pool(process.env.DB_PASSWORD !== undefined
  ? {
      host: process.env.DB_HOST || 'db', port: Number(process.env.DB_PORT) || 5432,
      user: process.env.DB_USER || 'levanto', database: process.env.DB_NAME || 'levanto',
      password: process.env.DB_PASSWORD, max: 12
    }
  : { connectionString: config.databaseUrl, max: 12 });

export async function migrate(): Promise<string[]> {
  const applied: string[] = [];
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(72650011)');
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const done = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    const files = fs.readdirSync(config.migrationsDir).filter((f) => f.endsWith('.sql')).sort();
    for (const f of files) {
      if (done.has(f)) continue;
      const sql = fs.readFileSync(path.join(config.migrationsDir, f), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations(name) VALUES ($1)', [f]);
        await client.query('COMMIT');
        applied.push(f);
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      }
    }
  } finally {
    try { await client.query('SELECT pg_advisory_unlock(72650011)'); } catch { /* connection gone */ }
    client.release();
  }
  return applied;
}

/**
 * Undo one migration: run its file in migrations/down and forget that it was
 * applied. Only the newest applied migration can be undone, so the schema is
 * always one that a version of the app was written for.
 */
export async function migrateDown(): Promise<string | null> {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(72650011)');
    const last = (await client.query('SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 1')).rows[0];
    if (!last) return null;
    const file = path.join(config.migrationsDir, 'down', last.name);
    if (!fs.existsSync(file)) throw new Error('There is no undo file for ' + last.name + ' (migrations/down/' + last.name + ').');
    await client.query('BEGIN');
    try {
      await client.query(fs.readFileSync(file, 'utf8'));
      await client.query('DELETE FROM schema_migrations WHERE name = $1', [last.name]);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; }
    return last.name;
  } finally {
    try { await client.query('SELECT pg_advisory_unlock(72650011)'); } catch { /* connection gone */ }
    client.release();
  }
}
