// Postgres access and migrations (D-006). Migrations are applied in file-name order, once, under an advisory lock; the
// checksum of each applied file is recorded, and a changed file is refused (an applied migration is never edited).
import pg from 'pg';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';

pg.types.setTypeParser(20, (v: string) => Number(v)); // bigint → number; micro-USD and token counts stay far below 2^53

export interface PgConn { host: string; port: number; user: string; password: string; database: string }
export const MIGRATIONS_DIR = new URL('../../db/migrations/', import.meta.url);
const SCHEMA_RE = /^[a-z_][a-z0-9_]{0,62}$/;

export function createPool(conn: PgConn, { schema = 'public', max = 4 }: { schema?: string; max?: number } = {}): pg.Pool {
  if (!SCHEMA_RE.test(schema)) throw new Error(`invalid schema name: ${schema}`);
  const pool = new pg.Pool({ ...conn, max, options: `-c search_path=${schema}`, connectionTimeoutMillis: 3000 });
  pool.on('error', () => { /* an idle client failed; the next query reports it */ });
  return pool;
}

export async function withTx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export interface Migration { id: string; sql: string; checksum: string }

export function loadMigrations(dir: URL = MIGRATIONS_DIR): Migration[] {
  return readdirSync(dir).filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f)).sort().map((f) => {
    const sql = readFileSync(new URL(f, dir), 'utf8');
    return { id: f, sql, checksum: createHash('sha256').update(sql).digest('hex') };
  });
}

/** Apply pending migrations to the pool's schema. Returns the ids applied by this call. */
export async function migrate(pool: pg.Pool, migrations: Migration[] = loadMigrations()): Promise<string[]> {
  return withTx(pool, async (c) => {
    const schema = (await c.query<{ s: string }>('SELECT current_schema() AS s')).rows[0]?.s;
    if (!schema) throw new Error('no current schema (search_path)');
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`company-factory/migrate/${schema}`]);
    await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())');
    const applied = new Map((await c.query<{ id: string; checksum: string }>('SELECT id, checksum FROM schema_migrations')).rows.map((r) => [r.id, r.checksum]));
    const done: string[] = [];
    for (const m of migrations) {
      const prev = applied.get(m.id);
      if (prev !== undefined) {
        if (prev !== m.checksum) throw new Error(`MIGRATION_CHANGED: ${m.id} was applied with a different checksum`);
        continue;
      }
      await c.query(m.sql);
      await c.query('INSERT INTO schema_migrations (id, checksum) VALUES ($1, $2)', [m.id, m.checksum]);
      done.push(m.id);
    }
    return done;
  });
}
