// SPK-INT2 acceptance tests on Postgres — the same V2.1 §32.8 items as test/ledger.test.mjs (SQLite), plus
// Postgres-specific checks: TRUNCATE, application-role privileges, and the repository lease with a fencing token (§34.1).
// Needs a running Postgres (see evidence/SPK-INT2/run-postgres.sh); skipped when CF_PG_PASSWORD is not set.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { PgLedger, PgLease, DDL } from '../src/ledger-pg.mjs';
import { costMicro } from '../src/ledger.mjs';
import { conn } from './pg-conn.mjs';

const skip = !process.env.CF_PG_PASSWORD && 'CF_PG_PASSWORD not set (no Postgres)';
const PRICE = { provider_id: 'anthropic', model_id: 'model-x', pricing_version: 'p-2026-11', input_micro_per_mtok: 3_000_000,
  output_micro_per_mtok: 15_000_000, cached_input_micro_per_mtok: 300_000, effective_from: '2026-11-01T00:00:00Z', source: 'test fixture' };
const USD = 1_000_000;
const FOUR_USD_OUT = 266_667;
let admin; const ledgers = [];

before(async () => { if (!skip) admin = new pg.Pool({ ...conn(), max: 2 }); });
after(async () => { for (const l of ledgers) await l.close().catch(() => {}); await admin?.end(); });

async function fresh(limits = {}, opts = {}) {
  const schema = `t_${randomBytes(4).toString('hex')}`;
  const c = await admin.connect();
  try { await c.query(`CREATE SCHEMA ${schema}`); await c.query(`SET search_path=${schema}`); await c.query(DDL); } finally { c.release(); }
  const l = new PgLedger(conn(), { schema, ...opts }); ledgers.push(l);
  await l.addPricing(PRICE);
  await l.openBudget({ execution_id: 'exec-1', organization_id: 'org', project_id: 'proj', job_id: 'job', task_id: 'T-01', pricing_version: 'p-2026-11',
    max_cost_micro: 10 * USD, max_input_tokens: 1_000_000, max_output_tokens: 1_000_000, max_requests: 100, max_retry_cost_micro: 3 * USD, ...limits });
  return { l, schema };
}
const req = (id, out, extra = {}) => ({ reservation_id: id, execution_id: 'exec-1', agent_id: 'a', provider_id: 'anthropic', model_id: 'model-x', est_input: 0, est_output: out, ...extra });
const runWorker = (schema, rid, out, startAt) => new Promise((resolve, reject) => {
  const p = spawn(process.execPath, ['--no-warnings', new URL('./reserve-worker-pg.mjs', import.meta.url).pathname, schema, 'exec-1', rid, String(out), String(startAt)]);
  let s = '', e = ''; p.stdout.on('data', (d) => { s += d; }); p.stderr.on('data', (d) => { e += d; });
  p.on('close', () => { try { resolve(JSON.parse(s)); } catch { reject(new Error(`worker output: ${s} ${e}`)); } });
});

test('§32.3 example: $10 budget, three parallel $4 reservations from three processes → exactly two succeed', { skip }, async () => {
  const { l, schema } = await fresh();
  const startAt = Date.now() + 1500;
  const results = await Promise.all(['A', 'B', 'C'].map((n) => runWorker(schema, `res-${n}`, FOUR_USD_OUT, startAt)));
  assert.equal(results.filter((r) => r.ok).length, 2, JSON.stringify(results));
  assert.equal(results.find((r) => !r.ok).code, 'BUDGET_EXCEEDED');
  assert.ok((await l.state('exec-1')).reserved_cost_micro <= 10 * USD);
});
test('§32.8 parallel reservations never exceed the budget (20 processes × ~$1)', { skip }, async () => {
  const { l, schema } = await fresh();
  const startAt = Date.now() + 2500;
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => runWorker(schema, `r-${i}`, 66_667, startAt)));
  assert.equal(results.filter((r) => r.ok).length, 9, 'floor(10 / 1.000005) = 9 reservations fit');
  assert.ok((await l.state('exec-1')).reserved_cost_micro <= 10 * USD);
});
test('§32.8 duplicate reservation id is idempotent (also when sent concurrently); duplicate usage event is not counted twice', { skip }, async () => {
  const { l } = await fresh();
  const both = await Promise.all([l.reserve(req('r1', 1000)), l.reserve(req('r1', 1000))]);
  assert.deepEqual(both.map((r) => r.idempotent).sort(), [false, true]);
  assert.equal((await l.state('exec-1')).requests, 1);
  const twice = await Promise.all([l.consume('r1', { input: 0, output: 900 }, 'usage-evt-1'), l.consume('r1', { input: 0, output: 900 }, 'usage-evt-1')]);
  assert.deepEqual(twice.map((r) => r.idempotent).sort(), [false, true]);
  assert.equal((await l.state('exec-1')).consumed_cost_micro, costMicro(PRICE, 0, 900));
  assert.equal((await l.consume('r1', { input: 0, output: 900 }, 'usage-evt-OTHER')).error.code, 'RESERVATION_NOT_ACTIVE');
});
test('§32.8 provider timeout: the reservation is not lost; after TTL it keeps its hold until usage arrives', { skip }, async () => {
  const { l } = await fresh();
  await l.reserve(req('r1', FOUR_USD_OUT, { ttl_sec: 60 }), new Date('2026-12-07T10:00:00Z'));
  assert.deepEqual(await l.expireStale(new Date('2026-12-07T10:02:00Z')), ['r1']);
  assert.equal((await l.reservation('r1')).status, 'RECONCILIATION_REQUIRED');
  assert.equal((await l.state('exec-1')).reserved_cost_micro, costMicro(PRICE, 0, FOUR_USD_OUT), 'hold kept');
  await l.consume('r1', { input: 0, output: 100_000 }, 'late-usage');
  const s = await l.state('exec-1');
  assert.equal(s.reserved_cost_micro, 0);
  assert.equal(s.consumed_cost_micro, costMicro(PRICE, 0, 100_000));
});
test('§32.8 worker crash: a process dies after reserving; reconciliation settles it fail-safe', { skip }, async () => {
  const { l, schema } = await fresh();
  await runWorker(schema, 'crashy', FOUR_USD_OUT, Date.now());
  assert.deepEqual(await l.expireStale(new Date(Date.now() + 3600_000)), ['crashy']);
  await l.settleUnknown('crashy');
  const s = await l.state('exec-1');
  assert.equal(s.reserved_cost_micro, 0);
  assert.equal(s.consumed_cost_micro, costMicro(PRICE, 0, FOUR_USD_OUT));
});
test('§32.8 USD hard limit and token hard limit are independent', { skip }, async () => {
  const usd = await fresh({ max_cost_micro: 5 * USD });
  assert.equal((await usd.l.reserve(req('r1', FOUR_USD_OUT))).ok, true);
  assert.deepEqual((await usd.l.reserve(req('r2', FOUR_USD_OUT))).error.limits.map((x) => x.limit), ['max_cost_usd']);
  const tok = await fresh({ max_output_tokens: 1000 });
  assert.deepEqual((await tok.l.reserve(req('r1', 1001))).error.limits.map((x) => x.limit), ['max_output_tokens']);
});
test('§32.8 request limit', { skip }, async () => {
  const { l } = await fresh({ max_requests: 2 });
  await l.reserve(req('r1', 10)); await l.reserve(req('r2', 10));
  assert.deepEqual((await l.reserve(req('r3', 10))).error.limits.map((x) => x.limit), ['max_provider_requests']);
});
test('§32.8 retry cost counts in the main budget and in its own cap', { skip }, async () => {
  const { l } = await fresh({ max_retry_cost_micro: 3 * USD });
  await l.reserve(req('r1', FOUR_USD_OUT)); await l.consume('r1', { input: 0, output: FOUR_USD_OUT }, 'e1');
  assert.deepEqual((await l.reserve(req('r2', FOUR_USD_OUT, { is_retry: true }))).error.limits.map((x) => x.limit), ['max_retry_cost_usd']);
  assert.equal((await l.reserve(req('r3', 133_333, { is_retry: true }))).ok, true);
  await l.consume('r3', { input: 0, output: 133_333 }, 'e3');
  const s = await l.state('exec-1');
  assert.equal(s.consumed_cost_micro, costMicro(PRICE, 0, FOUR_USD_OUT) + costMicro(PRICE, 0, 133_333));
  assert.equal(s.retry_cost_micro, costMicro(PRICE, 0, 133_333));
});
test('actual usage above the reservation pauses the budget (no new calls)', { skip }, async () => {
  const { l } = await fresh({ max_cost_micro: 5 * USD });
  await l.reserve(req('r1', FOUR_USD_OUT));
  await l.consume('r1', { input: 0, output: 400_000 }, 'e1');
  assert.equal((await l.state('exec-1')).status, 'PAUSED');
  assert.equal((await l.reserve(req('r2', 10))).error.code, 'BUDGET_PAUSED');
});
test('§32.8 telemetry outage does not affect the ledger', { skip }, async () => {
  const { l } = await fresh({}, { telemetry: () => { throw new Error('telemetry queue down'); } });
  assert.equal((await l.reserve(req('r1', 1000))).ok, true);
  assert.equal((await l.consume('r1', { input: 0, output: 1000 }, 'e1')).ok, true);
  assert.equal((await l.state('exec-1')).consumed_output, 1000);
});
test('§32.8 ledger outage stops new provider calls (fail-closed): closed pool and unreachable server both reject', { skip }, async () => {
  const { l } = await fresh();
  await l.close();
  await assert.rejects(() => l.reserve(req('r1', 10)));
  const dead = new PgLedger({ ...conn(), port: 1 }, { schema: 'public' }); ledgers.push(dead);
  await assert.rejects(() => dead.reserve(req('r1', 10)));
});
test('§32.6 meter failure pauses the execution', { skip }, async () => {
  const { l } = await fresh();
  await l.meterFailure('exec-1', 'usage envelope unreadable');
  assert.equal((await l.reserve(req('r1', 10))).error.code, 'BUDGET_PAUSED');
});
test('§32.4 pricing version is frozen per execution; unknown price fails safe', { skip }, async () => {
  const { l } = await fresh();
  await l.addPricing({ ...PRICE, pricing_version: 'p-2026-12', output_micro_per_mtok: 30_000_000 });
  const r = await l.reserve(req('r1', 100_000));
  assert.equal(r.reservation.pricing_version, 'p-2026-11');
  assert.equal(r.reservation.reserved_cost_micro, costMicro(PRICE, 0, 100_000));
  assert.equal((await l.reserve(req('r2', 10, { model_id: 'model-unknown' }))).error.code, 'PRICING_UNKNOWN');
});
test('§32.7 audit history is append-only: UPDATE, DELETE and TRUNCATE refused (even for the table owner)', { skip }, async () => {
  const { l, schema } = await fresh();
  await l.reserve(req('r1', 10));
  for (const sql of [`UPDATE ${schema}.ledger_events SET payload='{}'`, `DELETE FROM ${schema}.ledger_events`, `TRUNCATE ${schema}.ledger_events`])
    await assert.rejects(() => admin.query(sql), /append-only/, sql);
});
test('why the TRUNCATE trigger exists: row-level triggers alone do not stop TRUNCATE (the 2026-12-07 design)', { skip }, async () => {
  const schema = `t_${randomBytes(4).toString('hex')}`;
  await admin.query(`CREATE SCHEMA ${schema}; CREATE TABLE ${schema}.ev (id int);
    CREATE FUNCTION ${schema}.no() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'append-only'; END $$;
    CREATE TRIGGER t BEFORE UPDATE OR DELETE ON ${schema}.ev FOR EACH ROW EXECUTE FUNCTION ${schema}.no();
    INSERT INTO ${schema}.ev VALUES (1);`);
  await assert.rejects(() => admin.query(`DELETE FROM ${schema}.ev`), /append-only/);
  await admin.query(`TRUNCATE ${schema}.ev`);                              // succeeds: the row trigger does not fire
  assert.equal((await admin.query(`SELECT count(*)::int n FROM ${schema}.ev`)).rows[0].n, 0);
});
test('application role: INSERT/SELECT only on ledger_events (privilege layer under the trigger)', { skip }, async () => {
  const { schema } = await fresh();
  const role = `app_${schema}`; const pw = randomBytes(12).toString('hex');
  await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${pw}'; GRANT USAGE ON SCHEMA ${schema} TO ${role};
    GRANT SELECT, INSERT, UPDATE ON ${schema}.budgets, ${schema}.reservations TO ${role}; GRANT SELECT ON ${schema}.pricing TO ${role};
    GRANT SELECT, INSERT ON ${schema}.ledger_events TO ${role}; GRANT USAGE ON SEQUENCE ${schema}.ledger_events_seq_seq TO ${role};`);
  const app = new PgLedger({ ...conn(), user: role, password: pw }, { schema }); ledgers.push(app);
  assert.equal((await app.reserve(req('r1', 10))).ok, true, 'the ledger works with the restricted role');
  for (const sql of ['UPDATE ledger_events SET payload=\'{}\'', 'DELETE FROM ledger_events', 'TRUNCATE ledger_events', 'UPDATE pricing SET source=\'x\''])
    await assert.rejects(() => app.pool.query(sql), /permission denied/, sql);
});
test('§34.1 repository lease: one holder, takeover only after expiry with a new fencing token; a stale holder is fenced out', { skip }, async () => {
  const { schema } = await fresh();
  const pool = new pg.Pool({ ...conn(), options: `-c search_path=${schema}`, max: 12 });
  try {
    const lease = new PgLease(pool);
    const grabs = await Promise.all(Array.from({ length: 10 }, (_, i) => lease.acquire('repo-1', `w${i}`, 1)));
    const winners = grabs.filter((t) => t !== null);
    assert.deepEqual(winners, [1], 'exactly one of 10 concurrent acquirers wins, token 1');
    const a = `w${grabs.indexOf(1)}`;
    assert.equal((await lease.fencedWrite('repo-1', a, 1, 'card T-01 merge')).ok, true);
    assert.equal(await lease.acquire('repo-1', 'b', 1), null, 'no takeover while the lease is live');
    await new Promise((r) => setTimeout(r, 1300));                        // A stalls (GC pause, network) past its TTL
    assert.equal(await lease.acquire('repo-1', 'b', 30), 2, 'takeover after expiry bumps the token');
    assert.equal(await lease.renew('repo-1', a, 1, 30), false, 'stale holder cannot renew');
    assert.deepEqual(await lease.fencedWrite('repo-1', a, 1, 'late write from A'), { ok: false, code: 'FENCED_OUT', current_token: 2 });
    assert.equal((await lease.fencedWrite('repo-1', 'b', 2, 'card T-02 merge')).ok, true);
    const writes = (await pool.query('SELECT holder, fencing_token FROM fenced_writes ORDER BY seq')).rows;
    assert.deepEqual(writes, [{ holder: a, fencing_token: 1 }, { holder: 'b', fencing_token: 2 }]);
  } finally { await pool.end(); }
});
