// SPK-INT2 negative control on Postgres (not part of npm test). Three processes reserve $4 each against a $10 budget with
// check-then-write and no row lock — what an application-level counter does. Expected: oversubscription, which shows the
// FOR UPDATE in src/ledger-pg.mjs is what prevents it. Usage: node negative-control-pg.mjs [rounds]   (connection: CF_PG_* env)
import pg from 'pg';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { conn } from './pg-conn.mjs';

if (process.argv[2] === '--worker') {
  const [, , , schema, cost, startAt] = process.argv;
  const c = new pg.Client({ ...conn(), options: `-c search_path=${schema}` }); await c.connect();
  while (Date.now() < Number(startAt)) {}
  await c.query('BEGIN');
  const b = (await c.query("SELECT max_cost_micro::bigint m, reserved_cost_micro::bigint r FROM budgets WHERE execution_id='exec-1'")).rows[0];
  const ok = Number(b.r) + Number(cost) <= Number(b.m);
  await new Promise((r) => setTimeout(r, 50));                       // the gap between check and write
  if (ok) await c.query("UPDATE budgets SET reserved_cost_micro = reserved_cost_micro + $1 WHERE execution_id='exec-1'", [Number(cost)]);
  await c.query('COMMIT'); await c.end();
  process.stdout.write(JSON.stringify({ ok }));
} else {
  const admin = new pg.Client(conn()); await admin.connect();
  const rounds = Number(process.argv[2] ?? 3);
  for (let i = 0; i < rounds; i++) {
    const schema = `nc_${randomBytes(4).toString('hex')}`;
    await admin.query(`CREATE SCHEMA ${schema}; CREATE TABLE ${schema}.budgets (execution_id text PRIMARY KEY, max_cost_micro bigint, reserved_cost_micro bigint);
      INSERT INTO ${schema}.budgets VALUES ('exec-1', 10000000, 0);`);
    const startAt = Date.now() + 800;
    const results = await Promise.all([0, 1, 2].map(() => new Promise((resolve) => {
      const p = spawn(process.execPath, [new URL(import.meta.url).pathname, '--worker', schema, '4000000', String(startAt)]);
      let s = ''; p.stdout.on('data', (d) => { s += d; }); p.on('close', () => resolve(JSON.parse(s)));
    })));
    const reserved = Number((await admin.query(`SELECT reserved_cost_micro FROM ${schema}.budgets`)).rows[0].reserved_cost_micro);
    console.log(`round ${i + 1}: accepted ${results.filter((r) => r.ok).length}/3, reserved $${reserved / 1e6} against a $10 budget`);
  }
  await admin.end();
}
