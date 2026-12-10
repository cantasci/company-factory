// SPK-INT1 acceptance tests (node:test). Maps to V2.1 §37.1 / §35.6 items.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize } from '../src/jcs.mjs';
import { computePlanHash, signPlan, verifyPlan, ReplayStore } from '../src/plan.mjs';
import { actionHash, signApproval, ApprovalStore, validateAndConsumeApproval } from '../src/approval.mjs';

const NOW = new Date('2026-12-07T10:05:00Z');
const base = JSON.parse(readFileSync(new URL('../examples/plan.unsigned.json', import.meta.url), 'utf8'));
const planner = generateKeyPairSync('ed25519');
const attacker = generateKeyPairSync('ed25519');
const registry = new Map([['cf-planner-shim-001', { issuer: 'ruflo', publicKey: planner.publicKey,
  notBefore: new Date('2026-01-01T00:00:00Z'), notAfter: new Date('2027-01-01T00:00:00Z'), revoked: false }]]);
const ctx = (over = {}) => ({ registry, now: NOW,
  expected: { organization_id: 'org-001', project_id: 'project-001', repository_id: 'repo-001', job_id: 'JOB-20261207-1000-demo', task_id: 'T-01' },
  repoHeadSha: base.base_commit_sha, policyVersion: '2.1', contextVersion: 'ctx-7', mandatoryTests: ['verify_full', 'gate_verify'], ...over });
const signed = (mut = (p) => p) => signPlan(mut(structuredClone(base)), { keyId: 'cf-planner-shim-001', privateKey: planner.privateKey });

test('JCS: RFC 8785 sample vector', () => {
  const input = JSON.parse('{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],"string":"\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/","literals":[null,true,false]}');
  assert.equal(canonicalize(input), '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}');
});
test('JCS: key order independent, rejects NaN / lone surrogate', () => {
  assert.equal(canonicalize({ b: 1, a: [2, { d: 3, c: 4 }] }), canonicalize({ a: [2, { c: 4, d: 3 }], b: 1 }));
  assert.throws(() => canonicalize({ x: NaN }));
  assert.throws(() => canonicalize({ x: '\uD800' }));
});

test('valid signed plan → VALIDATED', () => {
  const r = verifyPlan(signed(), ctx());
  assert.deepEqual(r, { ok: true, status: 'VALIDATED' });
});
test('V2.1 §31.1 example as written (stages: []) is rejected by the schema (GAP-001/002)', () => {
  const v21 = { ...signed(), stages: [] };
  const r = verifyPlan(v21, ctx());
  assert.equal(r.error.code, 'EXECUTION_PLAN_INVALID');
  assert.ok(r.error.details.some((d) => d.field === '/stages' && d.reason.startsWith('minItems')));
});
test('unknown field rejected', () => {
  const r = verifyPlan({ ...signed(), shell: 'rm -rf /' }, ctx());
  assert.equal(r.error.code, 'EXECUTION_PLAN_INVALID');
  assert.ok(r.error.details.some((d) => d.reason.startsWith('additionalProperties')));
});
test('content change after signing → PLAN_HASH_MISMATCH', () => {
  const p = signed(); p.budget = { ...p.budget, max_cost_usd: 9999 };
  assert.equal(verifyPlan(p, ctx()).error.code, 'PLAN_HASH_MISMATCH');
});
test('re-hashed by an attacker without the key → PLAN_SIGNATURE_INVALID', () => {
  const p = signed(); p.risk_level = 'low'; p.plan_hash = computePlanHash(p);
  assert.equal(verifyPlan(p, ctx()).error.code, 'PLAN_SIGNATURE_INVALID');
  const forged = signPlan(structuredClone(base), { keyId: 'cf-planner-shim-001', privateKey: attacker.privateKey });
  assert.equal(verifyPlan(forged, ctx()).error.code, 'PLAN_SIGNATURE_INVALID');
});
test('unknown / revoked / expired key rejected', () => {
  const p = signPlan(structuredClone(base), { keyId: 'nope', privateKey: planner.privateKey });
  assert.equal(verifyPlan(p, ctx()).error.code, 'PLAN_KEY_UNKNOWN');
  const reg2 = new Map(registry); reg2.set('cf-planner-shim-001', { ...registry.get('cf-planner-shim-001'), revoked: true });
  assert.equal(verifyPlan(signed(), ctx({ registry: reg2 })).error.code, 'PLAN_KEY_REVOKED');
  assert.equal(verifyPlan(signed(), ctx({ now: new Date('2027-02-01T00:00:00Z') })).error.code, 'PLAN_KEY_EXPIRED');
});
test('expiry and clock skew', () => {
  assert.equal(verifyPlan(signed(), ctx({ now: new Date('2026-12-07T10:15:00Z') })).error.code, 'PLAN_EXPIRED');
  assert.equal(verifyPlan(signed(), ctx({ now: new Date('2026-12-07T09:57:00Z') })).error.code, 'PLAN_ISSUED_IN_FUTURE');
  assert.equal(verifyPlan(signed(), ctx({ now: new Date('2026-12-07T09:59:00Z') })).ok, true); // within 120 s skew
  const long = signed((p) => ({ ...p, expires_at: '2026-12-07T12:00:00Z' }));
  assert.equal(verifyPlan(long, ctx()).error.code, 'PLAN_LIFETIME_TOO_LONG');
});
test('target binding: job/task/repo mismatch and base commit mismatch', () => {
  assert.equal(verifyPlan(signed(), ctx({ expected: { ...ctx().expected, job_id: 'JOB-other' } })).error.code, 'PLAN_TARGET_MISMATCH');
  assert.equal(verifyPlan(signed(), ctx({ repoHeadSha: 'f'.repeat(40) })).error.code, 'BASE_COMMIT_MISMATCH');
  assert.equal(verifyPlan(signed(), ctx({ policyVersion: '2.2' })).error.code, 'POLICY_VERSION_MISMATCH');
});
test('stage graph: unknown dependency and cycle', () => {
  const unk = signed((p) => { p.stages[1].dependencies = ['ghost']; return p; });
  assert.match(verifyPlan(unk, ctx()).error.details[0].reason, /unknown stage ghost/);
  const cyc = signed((p) => { p.stages[0].dependencies = ['implement']; return p; });
  assert.match(verifyPlan(cyc, ctx()).error.details[0].reason, /dependency cycle/);
});
test('test plan cannot exclude a mandatory suite (SPK-DF3 F9)', () => {
  const p = signed((q) => { q.test_plan.excluded_tests = ['verify_full']; return q; });
  assert.match(verifyPlan(p, ctx()).error.details[0].reason, /mandatory: verify_full/);
});
test('assigned_scope rejects absolute paths and ..', () => {
  for (const bad of ['/etc/passwd', '../outside', 'src/../../x']) {
    const p = signed((q) => { q.stages[1].assigned_scope = [bad]; return q; });
    assert.equal(verifyPlan(p, ctx()).error.code, 'EXECUTION_PLAN_INVALID', bad);
  }
});
test('high risk without approval requirement is invalid; with it → AWAITING_APPROVAL', () => {
  assert.equal(verifyPlan(signed((p) => ({ ...p, risk_level: 'high' })), ctx()).error.code, 'EXECUTION_PLAN_INVALID');
  const ok = signed((p) => ({ ...p, risk_level: 'high', approval_requirement: { required: true, reason: 'touches auth' } }));
  assert.deepEqual(verifyPlan(ok, ctx()), { ok: true, status: 'AWAITING_APPROVAL' });
});

test('replay store: idempotent resubmission, conflicts, finished execution', () => {
  const store = new ReplayStore(join(mkdtempSync(join(tmpdir(), 'int1-')), 'replay.db'));
  const p = signed();
  assert.deepEqual(store.register(p, 'VALIDATED', NOW.toISOString()), { ok: true, idempotent: false, status: 'VALIDATED' });
  assert.deepEqual(store.register(p, 'VALIDATED', NOW.toISOString()), { ok: true, idempotent: true, status: 'VALIDATED' });
  const sameHashOtherExec = { ...p, execution_id: 'execution-002', idempotency_key: 'idem-other-000000001' };
  assert.equal(store.register(sameHashOtherExec, 'VALIDATED', NOW.toISOString()).error.code, 'PLAN_CONFLICT');
  const samePlanIdNewContent = signed((q) => ({ ...q, execution_id: 'execution-003', idempotency_key: 'idem-other-000000002', complexity: 'high' }));
  const r = store.register(samePlanIdNewContent, 'VALIDATED', NOW.toISOString());
  assert.equal(r.error.code, 'PLAN_CONFLICT');
  assert.ok(r.error.details.some((d) => d.field === 'plan_id'));
  store.setStatus(p.execution_id, 'COMPLETED');
  assert.equal(store.register(p, 'VALIDATED', NOW.toISOString()).error.code, 'PLAN_REPLAY');
});

// ---- approvals (V2.1 §35.6) ----
const approverKey = generateKeyPairSync('ed25519');
const approvers = new Map([['alice@example.test', { keyId: 'appr-alice-1', publicKey: approverKey.publicKey, scopes: ['execution.start', 'merge'], revoked: false }]]);
function approvalFor(plan, action, over = {}) {
  return signApproval({ approval_id: randomUUID(), organization_id: plan.organization_id, project_id: plan.project_id, job_id: plan.job_id,
    task_id: plan.task_id, execution_id: plan.execution_id, plan_id: plan.plan_id, plan_hash: plan.plan_hash,
    requested_action_hash: actionHash(action), approval_scope: 'execution.start', approver_identity: 'alice@example.test',
    decision: 'APPROVED', issued_at: '2026-12-07T10:04:00Z', expires_at: '2026-12-07T10:30:00Z', nonce: randomUUID(),
    policy_version: plan.policy_version, ...over }, { keyId: 'appr-alice-1', privateKey: approverKey.privateKey });
}
test('approval: valid once, then replay rejected (one-time)', () => {
  const plan = signed((p) => ({ ...p, risk_level: 'high', approval_requirement: { required: true, reason: 'auth' } }));
  const action = { action_type: 'execution.start', execution_id: plan.execution_id, plan_hash: plan.plan_hash, parameters: {} };
  const a = approvalFor(plan, action); const store = new ApprovalStore();
  assert.deepEqual(validateAndConsumeApproval(a, { plan, action, now: NOW, approvers, store }), { ok: true, status: 'CONSUMED' });
  assert.equal(validateAndConsumeApproval(a, { plan, action, now: NOW, approvers, store }).error.code, 'APPROVAL_REPLAY');
});
test('approval: changed plan, other action, expiry, revocation, unknown approver, scope, tampering', () => {
  const plan = signed(); const store = new ApprovalStore();
  const action = { action_type: 'execution.start', execution_id: plan.execution_id, plan_hash: plan.plan_hash, parameters: {} };
  const changed = signed((p) => ({ ...p, complexity: 'high' }));
  const code = (a, c = {}) => validateAndConsumeApproval(a, { plan, action, now: NOW, approvers, store, ...c }).error?.code;
  assert.equal(code(approvalFor(plan, action), { plan: changed }), 'APPROVAL_BINDING_MISMATCH');
  assert.equal(code(approvalFor(plan, action), { action: { ...action, action_type: 'merge' } }), 'APPROVAL_BINDING_MISMATCH');
  assert.equal(code(approvalFor(plan, action), { now: new Date('2026-12-07T11:00:00Z') }), 'APPROVAL_EXPIRED');
  const rv = approvalFor(plan, action); store.revoke(rv.approval_id, NOW.toISOString());
  assert.equal(code(rv), 'APPROVAL_REVOKED');
  assert.equal(code(approvalFor(plan, action, { approver_identity: 'mallory@example.test' })), 'APPROVER_UNKNOWN');
  assert.equal(code(approvalFor(plan, action, { approval_scope: 'policy.change' })), 'APPROVAL_SCOPE_DENIED');
  const t = approvalFor(plan, action); t.expires_at = '2027-01-01T00:00:00Z';
  assert.equal(code(t), 'APPROVAL_SIGNATURE_INVALID');
});
