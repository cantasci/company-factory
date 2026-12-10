// Migrations: applied once, in order, concurrently safe; an edited applied migration is refused.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { loadMigrations, migrate } from '../../src/store/db.ts';
import { closeAll, freshSchema, pgSkip as skip } from '../support/pg.ts';

after(closeAll);

test('migration files are numbered, unique and ordered', () => {
  const ids = loadMigrations().map((m) => m.id);
  assert.ok(ids.length >= 2);
  assert.deepEqual(ids, [...ids].sort());
  assert.equal(new Set(ids.map((i) => i.slice(0, 3))).size, ids.length, 'no two migrations share a number');
});
test('applied once; a re-run applies nothing; 5 concurrent runners apply each migration exactly once', { skip }, async () => {
  const { pool } = await freshSchema({ migrateIt: false, max: 6 });
  const runs = await Promise.all(Array.from({ length: 5 }, () => migrate(pool)));
  assert.deepEqual(runs.flat().sort(), loadMigrations().map((m) => m.id));
  assert.deepEqual(await migrate(pool), []);
});
test('an applied migration whose file changed is refused (MIGRATION_CHANGED)', { skip }, async () => {
  const { pool } = await freshSchema();
  const tampered = loadMigrations().map((m, i) => (i === 0 ? { ...m, checksum: '0'.repeat(64) } : m));
  await assert.rejects(() => migrate(pool, tampered), /MIGRATION_CHANGED: 001_/);
});
