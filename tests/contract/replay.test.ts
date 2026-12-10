// Execution Plan replay / idempotency on Postgres (V2.1 §31.4, §37.1). SPK-INT1 vectors, plus concurrency.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { signPlan, type ExecutionPlan } from '../../src/contract/plan.ts';
import { ReplayStore } from '../../src/contract/replay.ts';
import { closeAll, freshSchema, pgSkip as skip } from '../support/pg.ts';

after(closeAll);
const base = JSON.parse(readFileSync(new URL('../fixtures/plan.unsigned.json', import.meta.url), 'utf8')) as ExecutionPlan;
const key = generateKeyPairSync('ed25519');
const signed = (mut: (p: ExecutionPlan) => ExecutionPlan = (p) => p) =>
  signPlan(mut(structuredClone(base)), { keyId: 'k1', privateKey: key.privateKey }) as ExecutionPlan & { plan_hash: string };
const code = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? 'OK' : r.error!.code);

test('idempotent resubmission, conflicts, replay of a finished execution', { skip }, async () => {
  const store = new ReplayStore((await freshSchema()).pool);
  const p = signed();
  assert.deepEqual(await store.register(p, 'VALIDATED'), { ok: true, idempotent: false, status: 'VALIDATED' });
  assert.deepEqual(await store.register(p, 'VALIDATED'), { ok: true, idempotent: true, status: 'VALIDATED' });
  assert.equal(code(await store.register({ ...p, execution_id: 'execution-002', idempotency_key: 'idem-other-000000001' }, 'VALIDATED')), 'PLAN_CONFLICT');
  const reused = await store.register(signed((q) => ({ ...q, execution_id: 'execution-003', idempotency_key: 'idem-other-000000002', complexity: 'high' })), 'VALIDATED');
  assert.ok(!reused.ok && reused.error.details.some((d) => d.field === 'plan_id'));
  await store.setStatus(p.execution_id, 'COMPLETED');
  assert.equal(code(await store.register(p, 'VALIDATED')), 'PLAN_REPLAY');
});
test('the same plan submitted 10 times concurrently registers exactly once', { skip }, async () => {
  const store = new ReplayStore((await freshSchema({ max: 10 })).pool);
  const p = signed();
  const rs = await Promise.all(Array.from({ length: 10 }, () => store.register(p, 'VALIDATED')));
  assert.equal(rs.filter((r) => r.ok && !r.idempotent).length, 1);
  assert.equal(rs.filter((r) => r.ok && r.idempotent).length, 9);
});
test('10 different plans racing for one execution_id: exactly one wins, the rest conflict', { skip }, async () => {
  const store = new ReplayStore((await freshSchema({ max: 10 })).pool);
  const plans = Array.from({ length: 10 }, (_, i) => signed((q) => ({ ...q, plan_id: `plan-${i}`, idempotency_key: `idem-race-${String(i).padStart(10, '0')}` })));
  const rs = await Promise.all(plans.map((p) => store.register(p, 'VALIDATED')));
  assert.equal(rs.filter((r) => r.ok).length, 1);
  assert.equal(rs.filter((r) => !r.ok && r.error.code === 'PLAN_CONFLICT').length, 9);
});
