// Contract tests for the Execution Plan (V2.1 §37.1). Ported from the SPK-INT1 acceptance tests; same vectors.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { canonicalize } from '../../src/contract/jcs.ts';
import { computePlanHash, signPlan, verifyPlan, type ExecutionPlan, type SigningKey, type VerifyContext } from '../../src/contract/plan.ts';

const NOW = new Date('2026-12-07T10:05:00Z');
const base = JSON.parse(readFileSync(new URL('../fixtures/plan.unsigned.json', import.meta.url), 'utf8')) as ExecutionPlan;
const planner = generateKeyPairSync('ed25519');
const attacker = generateKeyPairSync('ed25519');
const registry = new Map<string, SigningKey>([['cf-planner-shim-001', { issuer: 'ruflo', publicKey: planner.publicKey,
  notBefore: new Date('2026-01-01T00:00:00Z'), notAfter: new Date('2027-01-01T00:00:00Z'), revoked: false }]]);
const expected = { organization_id: 'org-001', project_id: 'project-001', repository_id: 'repo-001', job_id: 'JOB-20261207-1000-demo', task_id: 'T-01' };
const ctx = (over: Partial<VerifyContext> = {}): VerifyContext => ({ registry, now: NOW, expected,
  repoHeadSha: base.base_commit_sha, policyVersion: '2.1', contextVersion: 'ctx-7', mandatoryTests: ['verify_full', 'gate_verify'], ...over });
const signed = (mut: (p: ExecutionPlan) => ExecutionPlan = (p) => p) =>
  signPlan(mut(structuredClone(base)), { keyId: 'cf-planner-shim-001', privateKey: planner.privateKey });
const code = (r: ReturnType<typeof verifyPlan>) => (r.ok ? 'OK' : r.error.code);

test('JCS: RFC 8785 sample vector', () => {
  const input = JSON.parse('{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],"string":"\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/","literals":[null,true,false]}');
  assert.equal(canonicalize(input), '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}');
});
test('JCS: key order independent; rejects NaN, lone surrogates, undefined', () => {
  assert.equal(canonicalize({ b: 1, a: [2, { d: 3, c: 4 }] }), canonicalize({ a: [2, { c: 4, d: 3 }], b: 1 }));
  assert.throws(() => canonicalize({ x: NaN }));
  assert.throws(() => canonicalize({ x: '\uD800' }));
  assert.throws(() => canonicalize({ x: undefined }));
});
test('valid signed plan → VALIDATED', () => {
  assert.deepEqual(verifyPlan(signed(), ctx()), { ok: true, status: 'VALIDATED' });
});
test('V2.1 §31.1 example as written (stages: []) is rejected by the schema (GAP-001/002)', () => {
  const r = verifyPlan({ ...signed(), stages: [] }, ctx());
  assert.equal(code(r), 'EXECUTION_PLAN_INVALID');
  assert.ok(!r.ok && r.error.details.some((d) => d.field === '/stages' && d.reason.startsWith('minItems')));
});
test('unknown field rejected (no commands smuggled into a plan)', () => {
  const r = verifyPlan({ ...signed(), shell: 'rm -rf /' }, ctx());
  assert.ok(!r.ok && r.error.details.some((d) => d.reason.startsWith('additionalProperties')));
});
test('content change after signing → PLAN_HASH_MISMATCH; re-hash without the key → PLAN_SIGNATURE_INVALID', () => {
  const p = signed(); p.budget = { ...p.budget, max_cost_usd: 9999 };
  assert.equal(code(verifyPlan(p, ctx())), 'PLAN_HASH_MISMATCH');
  const q = signed(); q.risk_level = 'low'; q.plan_hash = computePlanHash(q);
  assert.equal(code(verifyPlan(q, ctx())), 'PLAN_SIGNATURE_INVALID');
  const forged = signPlan(structuredClone(base), { keyId: 'cf-planner-shim-001', privateKey: attacker.privateKey });
  assert.equal(code(verifyPlan(forged, ctx())), 'PLAN_SIGNATURE_INVALID');
});
test('unknown / revoked / expired key rejected', () => {
  assert.equal(code(verifyPlan(signPlan(structuredClone(base), { keyId: 'nope', privateKey: planner.privateKey }), ctx())), 'PLAN_KEY_UNKNOWN');
  const revoked = new Map(registry); revoked.set('cf-planner-shim-001', { ...registry.get('cf-planner-shim-001')!, revoked: true });
  assert.equal(code(verifyPlan(signed(), ctx({ registry: revoked }))), 'PLAN_KEY_REVOKED');
  assert.equal(code(verifyPlan(signed(), ctx({ now: new Date('2027-02-01T00:00:00Z') }))), 'PLAN_KEY_EXPIRED');
});
test('expiry, clock skew and maximum lifetime', () => {
  assert.equal(code(verifyPlan(signed(), ctx({ now: new Date('2026-12-07T10:15:00Z') }))), 'PLAN_EXPIRED');
  assert.equal(code(verifyPlan(signed(), ctx({ now: new Date('2026-12-07T09:57:00Z') }))), 'PLAN_ISSUED_IN_FUTURE');
  assert.equal(code(verifyPlan(signed(), ctx({ now: new Date('2026-12-07T09:59:00Z') }))), 'OK');
  assert.equal(code(verifyPlan(signed((p) => ({ ...p, expires_at: '2026-12-07T12:00:00Z' })), ctx())), 'PLAN_LIFETIME_TOO_LONG');
});
test('target binding: job mismatch, base commit, policy and context versions', () => {
  assert.equal(code(verifyPlan(signed(), ctx({ expected: { ...expected, job_id: 'JOB-other' } }))), 'PLAN_TARGET_MISMATCH');
  assert.equal(code(verifyPlan(signed(), ctx({ repoHeadSha: 'f'.repeat(40) }))), 'BASE_COMMIT_MISMATCH');
  assert.equal(code(verifyPlan(signed(), ctx({ policyVersion: '2.2' }))), 'POLICY_VERSION_MISMATCH');
  assert.equal(code(verifyPlan(signed(), ctx({ contextVersion: 'ctx-8' }))), 'CONTEXT_VERSION_MISMATCH');
});
test('stage graph: unknown dependency and cycle', () => {
  const unk = verifyPlan(signed((p) => { p.stages[1]!.dependencies = ['ghost']; return p; }), ctx());
  assert.ok(!unk.ok && /unknown stage ghost/.test(unk.error.details[0]!.reason));
  const cyc = verifyPlan(signed((p) => { p.stages[0]!.dependencies = ['implement']; return p; }), ctx());
  assert.ok(!cyc.ok && /dependency cycle/.test(cyc.error.details[0]!.reason));
});
test('a test plan cannot exclude a mandatory suite (SPK-DF3 F9)', () => {
  const r = verifyPlan(signed((q) => { q.test_plan.excluded_tests = ['verify_full']; return q; }), ctx());
  assert.ok(!r.ok && /mandatory: verify_full/.test(r.error.details[0]!.reason));
});
test('assigned_scope rejects absolute paths and ..', () => {
  for (const bad of ['/etc/passwd', '../outside', 'src/../../x'])
    assert.equal(code(verifyPlan(signed((q) => { q.stages[1]!.assigned_scope = [bad]; return q; }), ctx())), 'EXECUTION_PLAN_INVALID', bad);
});
test('high risk without an approval requirement is invalid; with it → AWAITING_APPROVAL', () => {
  assert.equal(code(verifyPlan(signed((p) => ({ ...p, risk_level: 'high' })), ctx())), 'EXECUTION_PLAN_INVALID');
  const ok = signed((p) => ({ ...p, risk_level: 'high', approval_requirement: { required: true, reason: 'touches auth' } }));
  assert.deepEqual(verifyPlan(ok, ctx()), { ok: true, status: 'AWAITING_APPROVAL' });
});
