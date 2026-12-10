// Budget ledger acceptance tests (V2.1 §32.8 + §32.4, §32.6, §32.7). Same vectors as SPK-INT2's Postgres run.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { Ledger, costMicro, type BudgetLimits, type ReserveRequest } from '../../src/budget/ledger.ts';
import { createPool } from '../../src/store/db.ts';
import { adminPool, closeAll, conn, freshSchema, pgSkip as skip } from '../support/pg.ts';

after(closeAll);
const PRICE = { provider_id: 'anthropic', model_id: 'model-x', pricing_version: 'p-2026-11', input_micro_per_mtok: 3_000_000,
  output_micro_per_mtok: 15_000_000, cached_input_micro_per_mtok: 300_000, effective_from: '2026-11-01T00:00:00Z', source: 'test fixture' };
const USD = 1_000_000;
const FOUR_USD_OUT = 266_667;

async function fresh(limits: Partial<BudgetLimits> = {}, telemetry?: () => void) {
  const { schema, pool } = await freshSchema();
  const l = new Ledger(pool, telemetry ? { telemetry } : {});
  await l.addPricing(PRICE);
  await l.openBudget({ execution_id: 'exec-1', organization_id: 'org', project_id: 'proj', job_id: 'job', task_id: 'T-01', pricing_version: 'p-2026-11',
    max_cost_micro: 10 * USD, max_input_tokens: 1_000_000, max_output_tokens: 1_000_000, max_requests: 100, max_retry_cost_micro: 3 * USD, ...limits });
  return { l, schema };
}
const req = (id: string, out: number, extra: Partial<ReserveRequest> = {}): ReserveRequest =>
  ({ reservation_id: id, execution_id: 'exec-1', agent_id: 'a', provider_id: 'anthropic', model_id: 'model-x', est_input: 0, est_output: out, ...extra });
const code = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? 'OK' : r.error!.code);
const limitsHit = (r: { ok: boolean; error?: { details: { field: string }[] } }) => (r.ok ? [] : r.error!.details.map((d) => d.field));
const runWorker = (schema: string, rid: string, out: number, startAt: number) => new Promise<{ ok: boolean; code: string | null }>((resolve, reject) => {
  const p = spawn(process.execPath, ['--no-warnings', new URL('../support/reserve-worker.ts', import.meta.url).pathname, schema, 'exec-1', rid, String(out), String(startAt)]);
  let s = '', e = ''; p.stdout.on('data', (d) => { s += d; }); p.stderr.on('data', (d) => { e += d; });
  p.on('close', () => { try { resolve(JSON.parse(s)); } catch { reject(new Error(`worker: ${s} ${e}`)); } });
});

test('§32.3: $10 budget, three processes reserve $4 at the same instant → exactly two succeed', { skip }, async () => {
  const { l, schema } = await fresh();
  const startAt = Date.now() + 2000;
  const rs = await Promise.all(['A', 'B', 'C'].map((n) => runWorker(schema, `res-${n}`, FOUR_USD_OUT, startAt)));
  assert.equal(rs.filter((r) => r.ok).length, 2, JSON.stringify(rs));
  assert.equal(rs.find((r) => !r.ok)?.code, 'BUDGET_EXCEEDED');
  assert.ok((await l.state('exec-1'))!.reserved_cost_micro <= 10 * USD);
});
test('§32.8 parallel reservations never exceed the budget (20 processes × ~$1 → 9)', { skip }, async () => {
  const { l, schema } = await fresh();
  const startAt = Date.now() + 3000;
  const rs = await Promise.all(Array.from({ length: 20 }, (_, i) => runWorker(schema, `r-${i}`, 66_667, startAt)));
  assert.equal(rs.filter((r) => r.ok).length, 9);
  assert.ok((await l.state('exec-1'))!.reserved_cost_micro <= 10 * USD);
});
test('§32.8 idempotency: the same reservation or usage event, also concurrently, is counted once', { skip }, async () => {
  const { l } = await fresh();
  const both = await Promise.all([l.reserve(req('r1', 1000)), l.reserve(req('r1', 1000))]);
  assert.deepEqual(both.map((r) => (r.ok ? r.idempotent : null)).sort(), [false, true]);
  assert.equal((await l.state('exec-1'))!.requests, 1);
  const twice = await Promise.all([l.consume('r1', { input: 0, output: 900 }, 'evt-1'), l.consume('r1', { input: 0, output: 900 }, 'evt-1')]);
  assert.deepEqual(twice.map((r) => (r.ok ? r.idempotent : null)).sort(), [false, true]);
  assert.equal((await l.state('exec-1'))!.consumed_cost_micro, costMicro(PRICE, 0, 900));
  assert.equal(code(await l.consume('r1', { input: 0, output: 900 }, 'evt-OTHER')), 'RESERVATION_NOT_ACTIVE');
});
test('§32.8 provider timeout: after TTL the reservation keeps its hold until usage arrives', { skip }, async () => {
  const { l } = await fresh();
  await l.reserve(req('r1', FOUR_USD_OUT, { ttl_sec: 60 }), new Date('2026-12-07T10:00:00Z'));
  assert.deepEqual(await l.expireStale(new Date('2026-12-07T10:02:00Z')), ['r1']);
  assert.equal((await l.reservation('r1'))!.status, 'RECONCILIATION_REQUIRED');
  assert.equal((await l.state('exec-1'))!.reserved_cost_micro, costMicro(PRICE, 0, FOUR_USD_OUT));
  await l.consume('r1', { input: 0, output: 100_000 }, 'late-usage');
  const s = (await l.state('exec-1'))!;
  assert.equal(s.reserved_cost_micro, 0);
  assert.equal(s.consumed_cost_micro, costMicro(PRICE, 0, 100_000));
});
test('§32.8 worker crash: reserved then died → settled fail-safe at the reserved amount', { skip }, async () => {
  const { l, schema } = await fresh();
  await runWorker(schema, 'crashy', FOUR_USD_OUT, Date.now());
  assert.deepEqual(await l.expireStale(new Date(Date.now() + 3_600_000)), ['crashy']);
  await l.settleUnknown('crashy');
  const s = (await l.state('exec-1'))!;
  assert.equal(s.reserved_cost_micro, 0);
  assert.equal(s.consumed_cost_micro, costMicro(PRICE, 0, FOUR_USD_OUT));
});
test('§32.8 USD, token and request limits are independent', { skip }, async () => {
  const usd = await fresh({ max_cost_micro: 5 * USD });
  assert.equal(code(await usd.l.reserve(req('r1', FOUR_USD_OUT))), 'OK');
  assert.deepEqual(limitsHit(await usd.l.reserve(req('r2', FOUR_USD_OUT))), ['max_cost_usd']);
  const tok = await fresh({ max_output_tokens: 1000 });
  assert.deepEqual(limitsHit(await tok.l.reserve(req('r1', 1001))), ['max_output_tokens']);
  const reqs = await fresh({ max_requests: 2 });
  await reqs.l.reserve(req('r1', 10)); await reqs.l.reserve(req('r2', 10));
  assert.deepEqual(limitsHit(await reqs.l.reserve(req('r3', 10))), ['max_provider_requests']);
});
test('§32.8 retry cost counts in the main budget and in its own cap', { skip }, async () => {
  const { l } = await fresh({ max_retry_cost_micro: 3 * USD });
  await l.reserve(req('r1', FOUR_USD_OUT)); await l.consume('r1', { input: 0, output: FOUR_USD_OUT }, 'e1');
  assert.deepEqual(limitsHit(await l.reserve(req('r2', FOUR_USD_OUT, { is_retry: true }))), ['max_retry_cost_usd']);
  assert.equal(code(await l.reserve(req('r3', 133_333, { is_retry: true }))), 'OK');
  await l.consume('r3', { input: 0, output: 133_333 }, 'e3');
  const s = (await l.state('exec-1'))!;
  assert.equal(s.consumed_cost_micro, costMicro(PRICE, 0, FOUR_USD_OUT) + costMicro(PRICE, 0, 133_333));
  assert.equal(s.retry_cost_micro, costMicro(PRICE, 0, 133_333));
});
test('actual usage above the hold pauses the budget; meter failure pauses it too (§32.6)', { skip }, async () => {
  const { l } = await fresh({ max_cost_micro: 5 * USD });
  await l.reserve(req('r1', FOUR_USD_OUT));
  await l.consume('r1', { input: 0, output: 400_000 }, 'e1');
  assert.equal((await l.state('exec-1'))!.status, 'PAUSED');
  assert.equal(code(await l.reserve(req('r2', 10))), 'BUDGET_PAUSED');
  const m = await fresh();
  await m.l.meterFailure('exec-1', 'usage envelope unreadable');
  assert.equal(code(await m.l.reserve(req('r1', 10))), 'BUDGET_PAUSED');
});
test('§32.8 telemetry outage does not affect the ledger; ledger outage rejects (fail-closed)', { skip }, async () => {
  const { l } = await fresh({}, () => { throw new Error('telemetry queue down'); });
  assert.equal(code(await l.reserve(req('r1', 1000))), 'OK');
  assert.equal(code(await l.consume('r1', { input: 0, output: 1000 }, 'e1')), 'OK');
  const dead = new Ledger(createPool({ ...conn(), port: 1 }));
  await assert.rejects(() => dead.reserve(req('r1', 10)));
  await dead.pool.end();
});
test('§32.4 pricing version is frozen per execution; an unknown price fails safe', { skip }, async () => {
  const { l } = await fresh();
  await l.addPricing({ ...PRICE, pricing_version: 'p-2026-12', output_micro_per_mtok: 30_000_000 });
  const r = await l.reserve(req('r1', 100_000));
  assert.ok(r.ok);
  assert.equal(r.reservation.pricing_version, 'p-2026-11');
  assert.equal(r.reservation.reserved_cost_micro, costMicro(PRICE, 0, 100_000));
  assert.equal(code(await l.reserve(req('r2', 10, { model_id: 'model-unknown' }))), 'PRICING_UNKNOWN');
});
test('§32.7 audit history is append-only: UPDATE, DELETE and TRUNCATE refused even for the owner', { skip }, async () => {
  const { l, schema } = await fresh();
  await l.reserve(req('r1', 10));
  for (const sql of [`UPDATE ${schema}.ledger_events SET payload='{}'`, `DELETE FROM ${schema}.ledger_events`, `TRUNCATE ${schema}.ledger_events`])
    await assert.rejects(() => adminPool().query(sql), /append-only/, sql);
});
test('application role with INSERT/SELECT only on ledger_events runs the ledger; cannot rewrite history or prices', { skip }, async () => {
  const { schema } = await fresh();
  const role = `app_${schema}`, pw = randomBytes(12).toString('hex');
  await adminPool().query(`CREATE ROLE ${role} LOGIN PASSWORD '${pw}'; GRANT USAGE ON SCHEMA ${schema} TO ${role};
    GRANT SELECT, INSERT, UPDATE ON ${schema}.budgets, ${schema}.reservations TO ${role}; GRANT SELECT ON ${schema}.pricing TO ${role};
    GRANT SELECT, INSERT ON ${schema}.ledger_events TO ${role}; GRANT USAGE ON SEQUENCE ${schema}.ledger_events_seq_seq TO ${role};`);
  const app = new Ledger(createPool({ ...conn(), user: role, password: pw }, { schema }));
  try {
    assert.equal(code(await app.reserve(req('r1', 10))), 'OK');
    for (const sql of [`UPDATE ledger_events SET payload='{}'`, 'DELETE FROM ledger_events', 'TRUNCATE ledger_events', `UPDATE pricing SET source='x'`])
      await assert.rejects(() => app.pool.query(sql), /permission denied/, sql);
  } finally { await app.pool.end(); }
});
