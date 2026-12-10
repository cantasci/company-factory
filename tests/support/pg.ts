// Test support for the Postgres-backed modules. Tests are skipped (not passed) when no database is configured;
// scripts/test-full.sh starts a throw-away container and sets CF_PG_*.
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { createPool, migrate, type PgConn } from '../../src/store/db.ts';

export const conn = (): PgConn => ({
  host: process.env.CF_PG_HOST ?? '127.0.0.1',
  port: Number(process.env.CF_PG_PORT ?? 55432),
  user: process.env.CF_PG_USER ?? 'postgres',
  password: process.env.CF_PG_PASSWORD ?? '',
  database: process.env.CF_PG_DB ?? 'factory',
});
export const pgSkip: false | string = process.env.CF_PG_PASSWORD ? false : 'CF_PG_PASSWORD not set: run scripts/test-full.sh';

const pools: pg.Pool[] = [];
let admin: pg.Pool | undefined;
export function adminPool(): pg.Pool { return (admin ??= createPool(conn(), { max: 2 })); }

/** A new schema with all migrations applied; every test gets its own. */
export async function freshSchema(opts: { max?: number; migrateIt?: boolean } = {}): Promise<{ schema: string; pool: pg.Pool }> {
  const schema = `t_${randomBytes(5).toString('hex')}`;
  await adminPool().query(`CREATE SCHEMA ${schema}`);
  const pool = createPool(conn(), { schema, max: opts.max ?? 4 });
  pools.push(pool);
  if (opts.migrateIt !== false) await migrate(pool);
  return { schema, pool };
}

export async function closeAll(): Promise<void> {
  for (const p of pools.splice(0)) await p.end().catch(() => {});
  await admin?.end().catch(() => {});
  admin = undefined;
}
