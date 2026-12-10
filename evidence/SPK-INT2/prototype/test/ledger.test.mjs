// SPK-INT2 acceptance tests — one test per V2.1 §32.8 item, plus §32.4 / §32.7 extras.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger, costMicro } from '../src/ledger.mjs';

const PRICE = { provider_id: 'anthropic', model_id: 'model-x', pricing_version: 'p-2026-11', input_micro_per_mtok: 3_000_000,
  output_micro_per_mtok: 15_000_000, cached_input_micro_per_mtok: 300_000, effective_from: '2026-11-01T00:00:00Z', source: 'test fixture' };
const USD = 1_000_000;
const FOUR_USD_OUT = 266_667; // output tokens costing ~$4.000005
function fresh(limits = {}, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'int2-'));
  const db = join(dir, 'ledger.db');
  const l = new Ledger(db, opts);
  l.addPricing(PRICE);
  l.openBudget({ execution_id: 'exec-1', organization_id: 'org', project_id: 'proj', job_id: 'job', task_id: 'T-01', pricing_version: 'p-2026-11',
    max_cost_micro: 10 * USD, max_input_tokens: 1_000_000, max_output_tokens: 1_000_000, max_requests: 100, max_retry_cost_micro: 3 * USD, ...limits });
  return { l, db, dir };
}
const req = (id, out, extra = {}) => ({ reservation_id: id, execution_id: 'exec-1', agent_id: 'a', provider_id: 'anthropic', model_id: 'model-x', est_input: 0, est_output: out, ...extra });
const runWorker = (db, rid, out, startAt) => new Promise((resolve) => {
  const p = spawn(process.execPath, ['--no-warnings', new URL('./reserve-worker.mjs', import.meta.url).pathname, db, 'exec-1', rid, String(out), String(startAt)]);
  let s = ''; p.stdout.on('data', (d) => { s += d; }); p.on('close', () => resolve(JSON.parse(s)));
});

test('§32.3 example: $10 budget, three parallel $4 reservations from three processes → exactly two succeed', async () => {
  const { db } = fresh();
  const startAt = Date.now() + 800;
  const results = await Promise.all(['A', 'B', 'C'].map((n) => runWorker(db, `res-${n}`, FOUR_USD_OUT, startAt)));
  assert.equal(results.filter((r) => r.ok).length, 2, JSON.stringify(results));
  assert.equal(results.find((r) => !r.ok).code, 'BUDGET_EXCEEDED');
  const s = new Ledger(db).state('exec-1');
  assert.ok(s.reserved_cost_micro <= 10 * USD);
});
test('§32.8 parallel reservations never exceed the budget (20 processes × ~$1)', async () => {
  const { db } = fresh();
  const startAt = Date.now() + 1500;
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => runWorker(db, `r-${i}`, 66_667, startAt)));
  const s = new Ledger(db).state('exec-1');
  assert.equal(results.filter((r) => r.ok).length, 9, 'floor(10 / 1.000005) = 9 reservations fit');
  assert.ok(s.reserved_cost_micro <= 10 * USD);
});
test('§32.8 duplicate reservation id is idempotent; duplicate usage event is not counted twice', () => {
  const { l } = fresh();
  assert.equal(l.reserve(req('r1', 1000)).idempotent, false);
  assert.equal(l.reserve(req('r1', 1000)).idempotent, true);
  assert.equal(l.state('exec-1').requests, 1);
  l.consume('r1', { input: 0, output: 900 }, 'usage-evt-1');
  const once = l.state('exec-1').consumed_cost_micro;
  assert.equal(l.consume('r1', { input: 0, output: 900 }, 'usage-evt-1').idempotent, true);
  assert.equal(l.state('exec-1').consumed_cost_micro, once);
  assert.equal(l.consume('r1', { input: 0, output: 900 }, 'usage-evt-OTHER').error.code, 'RESERVATION_NOT_ACTIVE');
});
test('§32.8 provider timeout: the reservation is not lost; after TTL it keeps its hold until usage arrives', () => {
  const { l } = fresh();
  const t0 = new Date('2026-12-07T10:00:00Z');
  l.reserve(req('r1', FOUR_USD_OUT, { ttl_sec: 60 }), t0);
  assert.deepEqual(l.expireStale(new Date('2026-12-07T10:02:00Z')), ['r1']);
  assert.equal(l.reservation('r1').status, 'RECONCILIATION_REQUIRED');
  assert.equal(l.state('exec-1').reserved_cost_micro, costMicro(PRICE, 0, FOUR_USD_OUT), 'hold kept');
  l.consume('r1', { input: 0, output: 100_000 }, 'late-usage');       // late provider usage reconciles the difference
  assert.equal(l.state('exec-1').reserved_cost_micro, 0);
  assert.equal(l.state('exec-1').consumed_cost_micro, costMicro(PRICE, 0, 100_000));
});
test('§32.8 worker crash: a process dies after reserving; reconciliation settles it fail-safe', async () => {
  const { l, db } = fresh();
  await runWorker(db, 'crashy', FOUR_USD_OUT, Date.now());           // the worker exits without consuming = crash
  const ids = l.expireStale(new Date(Date.now() + 3600_000));
  assert.deepEqual(ids, ['crashy']);
  l.settleUnknown('crashy');                                          // no usage ever → assume the reserved amount was spent
  const s = l.state('exec-1');
  assert.equal(s.reserved_cost_micro, 0);
  assert.equal(s.consumed_cost_micro, costMicro(PRICE, 0, FOUR_USD_OUT));
});
test('§32.8 USD hard limit and token hard limit are independent', () => {
  const usd = fresh({ max_cost_micro: 5 * USD });
  assert.equal(usd.l.reserve(req('r1', FOUR_USD_OUT)).ok, true);
  const r2 = usd.l.reserve(req('r2', FOUR_USD_OUT));
  assert.deepEqual(r2.error.limits.map((x) => x.limit), ['max_cost_usd']);
  const tok = fresh({ max_output_tokens: 1000 });                     // USD is fine, tokens are not
  const r = tok.l.reserve(req('r1', 1001));
  assert.deepEqual(r.error.limits.map((x) => x.limit), ['max_output_tokens']);
});
test('§32.8 request limit', () => {
  const { l } = fresh({ max_requests: 2 });
  l.reserve(req('r1', 10)); l.reserve(req('r2', 10));
  assert.deepEqual(l.reserve(req('r3', 10)).error.limits.map((x) => x.limit), ['max_provider_requests']);
});
test('§32.8 retry cost counts in the main budget and in its own cap', () => {
  const { l } = fresh({ max_retry_cost_micro: 3 * USD });
  l.reserve(req('r1', FOUR_USD_OUT)); l.consume('r1', { input: 0, output: FOUR_USD_OUT }, 'e1');
  const retry = l.reserve(req('r2', FOUR_USD_OUT, { is_retry: true }));
  assert.deepEqual(retry.error.limits.map((x) => x.limit), ['max_retry_cost_usd']);
  assert.equal(l.reserve(req('r3', 133_333, { is_retry: true })).ok, true);   // ~$2 retry fits
  l.consume('r3', { input: 0, output: 133_333 }, 'e3');
  const s = l.state('exec-1');
  assert.equal(s.consumed_cost_micro, costMicro(PRICE, 0, FOUR_USD_OUT) + costMicro(PRICE, 0, 133_333));
  assert.equal(s.retry_cost_micro, costMicro(PRICE, 0, 133_333));
});
test('actual usage above the reservation pauses the budget (no new calls)', () => {
  const { l } = fresh({ max_cost_micro: 5 * USD });
  l.reserve(req('r1', FOUR_USD_OUT));
  l.consume('r1', { input: 0, output: 400_000 }, 'e1');               // provider spent $6 against a $4 hold
  assert.equal(l.state('exec-1').status, 'PAUSED');
  assert.equal(l.reserve(req('r2', 10)).error.code, 'BUDGET_PAUSED');
});
test('§32.8 telemetry outage does not affect the ledger', () => {
  const { l } = fresh({}, { telemetry: () => { throw new Error('telemetry queue down'); } });
  assert.equal(l.reserve(req('r1', 1000)).ok, true);
  assert.equal(l.consume('r1', { input: 0, output: 1000 }, 'e1').ok, true);
  assert.equal(l.state('exec-1').consumed_output, 1000);
});
test('§32.8 ledger outage stops new provider calls (fail-closed)', () => {
  const { l, dir } = fresh();
  l.db.close();
  assert.throws(() => l.reserve(req('r1', 10)));                      // caller gets an exception → must not call the provider
  chmodSync(dir, 0o500);
  try { assert.throws(() => new Ledger(join(dir, 'new.db'))); } finally { chmodSync(dir, 0o700); }
});
test('§32.6 meter failure pauses the execution', () => {
  const { l } = fresh();
  l.meterFailure('exec-1', 'usage envelope unreadable');
  assert.equal(l.reserve(req('r1', 10)).error.code, 'BUDGET_PAUSED');
});
test('§32.4 pricing version is frozen per execution; unknown price fails safe', () => {
  const { l } = fresh();
  l.addPricing({ ...PRICE, pricing_version: 'p-2026-12', output_micro_per_mtok: 30_000_000 });   // new price list
  const r = l.reserve(req('r1', 100_000));
  assert.equal(r.reservation.pricing_version, 'p-2026-11');
  assert.equal(r.reservation.reserved_cost_micro, costMicro(PRICE, 0, 100_000));
  assert.equal(l.reserve(req('r2', 10, { model_id: 'model-unknown' })).error.code, 'PRICING_UNKNOWN');
});
test('§32.7 audit history is append-only', () => {
  const { l } = fresh();
  l.reserve(req('r1', 10));
  assert.throws(() => l.db.exec(`UPDATE ledger_events SET payload='{}'`), /append-only/);
  assert.throws(() => l.db.exec(`DELETE FROM ledger_events`), /append-only/);
});
