// SPK-INT1 spike prototype — Execution Plan hashing, signing, verification and replay protection.
// Disposable evidence code; the product implementation follows after the spikes (D-002).
import { createHash, sign, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { canonicalize } from './jcs.mjs';

const schema = JSON.parse(readFileSync(new URL('../contracts/execution-plan.schema.json', import.meta.url), 'utf8'));
const ajv = new Ajv2020({ allErrors: true, strict: true });
addFormats(ajv);
const validateSchema = ajv.compile(schema);

export const SIGNING_DOMAIN = 'company-factory/execution-plan/v1\n';
export const DEFAULTS = { clockSkewSec: 120, maxLifetimeSec: 900 }; // GAP-005 proposals

// Standard error contract (V2.1 §31.6)
export function planError(code, category, message, details = [], retryable = false) {
  return { ok: false, error: { code, message, category, retryable, details } };
}

export function computePlanHash(plan) {
  const { plan_hash, signature, ...content } = plan; // both excluded (GAP-004)
  return 'sha256:' + createHash('sha256').update(canonicalize(content), 'utf8').digest('hex');
}

export function signPlan(unsigned, { keyId, privateKey }) {
  const plan = { ...unsigned };
  delete plan.signature;
  plan.plan_hash = computePlanHash(plan);
  const value = sign(null, Buffer.from(SIGNING_DOMAIN + plan.plan_hash, 'utf8'), privateKey).toString('base64');
  return { ...plan, signature: { algorithm: 'Ed25519', key_id: keyId, value } };
}

function stageGraphErrors(stages) {
  const errs = [];
  const ids = new Set();
  for (const s of stages) {
    if (ids.has(s.stage_id)) errs.push({ field: `stages.${s.stage_id}`, reason: 'duplicate stage_id' });
    ids.add(s.stage_id);
  }
  for (const s of stages) {
    for (const d of s.dependencies) {
      if (d === s.stage_id) errs.push({ field: `stages.${s.stage_id}.dependencies`, reason: 'self dependency' });
      else if (!ids.has(d)) errs.push({ field: `stages.${s.stage_id}.dependencies`, reason: `unknown stage ${d}` });
    }
  }
  if (errs.length) return errs;
  const state = new Map(); // 1 = visiting, 2 = done
  const byId = new Map(stages.map((s) => [s.stage_id, s]));
  const visit = (id, path) => {
    if (state.get(id) === 2) return null;
    if (state.get(id) === 1) return [...path, id];
    state.set(id, 1);
    for (const d of byId.get(id).dependencies) { const c = visit(d, [...path, id]); if (c) return c; }
    state.set(id, 2);
    return null;
  };
  for (const s of stages) {
    const cycle = visit(s.stage_id, []);
    if (cycle) return [{ field: 'stages', reason: `dependency cycle: ${cycle.join(' -> ')}` }];
  }
  return [];
}

/**
 * Verify a plan. ctx = { registry: Map<key_id,{issuer, publicKey, notBefore, notAfter, revoked}>, now: Date,
 *   expected: {organization_id, project_id, repository_id, job_id, task_id}, repoHeadSha, policyVersion,
 *   contextVersion, mandatoryTests: string[], approvalRequiredFor: string[] }
 * Returns { ok: true, status: 'VALIDATED' | 'AWAITING_APPROVAL' } or the standard error.
 */
export function verifyPlan(plan, ctx) {
  const o = { ...DEFAULTS, ...ctx };
  if (!validateSchema(plan)) {
    return planError('EXECUTION_PLAN_INVALID', 'validation', 'Execution Plan schema validation failed',
      validateSchema.errors.map((e) => ({ field: e.instancePath || '/', reason: `${e.keyword}: ${e.message}` })));
  }
  // key and issuer checks (V2.1 §31.3)
  const key = o.registry.get(plan.signature.key_id);
  if (!key) return planError('PLAN_KEY_UNKNOWN', 'authentication', 'Unknown signing key', [{ field: 'signature.key_id', reason: 'not in registry' }]);
  if (key.issuer !== plan.issuer) return planError('PLAN_ISSUER_MISMATCH', 'authentication', 'Key not allowed for this issuer');
  if (key.revoked) return planError('PLAN_KEY_REVOKED', 'authentication', 'Signing key revoked');
  if (o.now < key.notBefore || o.now > key.notAfter) return planError('PLAN_KEY_EXPIRED', 'authentication', 'Signing key outside its validity window');
  // integrity
  const expectedHash = computePlanHash(plan);
  if (expectedHash !== plan.plan_hash) return planError('PLAN_HASH_MISMATCH', 'validation', 'plan_hash does not match content', [{ field: 'plan_hash', reason: 'recomputed hash differs' }]);
  const sigOk = verify(null, Buffer.from(SIGNING_DOMAIN + plan.plan_hash, 'utf8'), key.publicKey, Buffer.from(plan.signature.value, 'base64'));
  if (!sigOk) return planError('PLAN_SIGNATURE_INVALID', 'authentication', 'Signature verification failed');
  // time window (V2.1 §31.4)
  const issued = Date.parse(plan.issued_at), expires = Date.parse(plan.expires_at), now = o.now.getTime();
  if (issued - now > o.clockSkewSec * 1000) return planError('PLAN_ISSUED_IN_FUTURE', 'validation', 'issued_at beyond clock skew');
  if (now - issued > o.maxLifetimeSec * 1000 + o.clockSkewSec * 1000) return planError('PLAN_TOO_OLD', 'validation', 'issued_at too far in the past');
  if (expires <= issued) return planError('EXECUTION_PLAN_INVALID', 'validation', 'expires_at must be after issued_at');
  if (expires - issued > o.maxLifetimeSec * 1000) return planError('PLAN_LIFETIME_TOO_LONG', 'validation', 'plan lifetime exceeds policy');
  if (now >= expires) return planError('PLAN_EXPIRED', 'validation', 'Execution Plan expired');
  // binding to the target (V2.0 §15.2, V2.1 §31.4)
  const mismatch = Object.entries(o.expected).filter(([k, v]) => plan[k] !== v).map(([k]) => ({ field: k, reason: 'does not match the target' }));
  if (mismatch.length) return planError('PLAN_TARGET_MISMATCH', 'authorization', 'Plan is bound to a different target', mismatch);
  if (plan.base_commit_sha !== o.repoHeadSha) return planError('BASE_COMMIT_MISMATCH', 'conflict', 'Repository SHA mismatch', [{ field: 'base_commit_sha', reason: 'Repository SHA mismatch' }]);
  if (plan.policy_version !== o.policyVersion) return planError('POLICY_VERSION_MISMATCH', 'conflict', 'Policy version mismatch');
  if (plan.context_version !== o.contextVersion) return planError('CONTEXT_VERSION_MISMATCH', 'conflict', 'Context version mismatch');
  // semantics
  const graph = stageGraphErrors(plan.stages);
  if (graph.length) return planError('EXECUTION_PLAN_INVALID', 'validation', 'Stage dependency validation failed', graph);
  const tp = plan.test_plan;
  const excludedMandatory = tp.excluded_tests.filter((t) => (o.mandatoryTests || []).includes(t));
  const overlap = tp.excluded_tests.filter((t) => tp.required_tests.includes(t) || tp.optional_tests.includes(t));
  if (excludedMandatory.length || overlap.length) {
    return planError('EXECUTION_PLAN_INVALID', 'validation', 'Test plan excludes a mandatory or listed test',
      [...excludedMandatory.map((t) => ({ field: 'test_plan.excluded_tests', reason: `mandatory: ${t}` })),
       ...overlap.map((t) => ({ field: 'test_plan.excluded_tests', reason: `also required/optional: ${t}` }))]);
  }
  const needsApproval = plan.approval_requirement.required || (o.approvalRequiredFor || ['high', 'critical']).includes(plan.risk_level);
  if (needsApproval && plan.approval_requirement.required === false) {
    return planError('EXECUTION_PLAN_INVALID', 'validation', 'Risk level requires approval_requirement.required = true', [{ field: 'approval_requirement.required', reason: `risk_level ${plan.risk_level}` }]);
  }
  return { ok: true, status: needsApproval ? 'AWAITING_APPROVAL' : 'VALIDATED' };
}

// Replay / idempotency store (V2.1 §31.4: plan_id + plan_hash + execution_id + issuer)
export class ReplayStore {
  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS plan_registrations (
        issuer TEXT NOT NULL, plan_id TEXT NOT NULL, plan_hash TEXT NOT NULL, execution_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL, status TEXT NOT NULL, registered_at TEXT NOT NULL,
        UNIQUE (issuer, plan_id), UNIQUE (plan_hash), UNIQUE (execution_id), UNIQUE (idempotency_key));`);
  }
  register(plan, status, nowIso) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const q = this.db.prepare(`SELECT * FROM plan_registrations WHERE (issuer=? AND plan_id=?) OR plan_hash=? OR execution_id=? OR idempotency_key=?`);
      const rows = q.all(plan.issuer, plan.plan_id, plan.plan_hash, plan.execution_id, plan.idempotency_key);
      const same = rows.find((r) => r.issuer === plan.issuer && r.plan_id === plan.plan_id && r.plan_hash === plan.plan_hash
        && r.execution_id === plan.execution_id && r.idempotency_key === plan.idempotency_key);
      if (same && rows.length === 1) {
        this.db.exec('COMMIT');
        if (['COMPLETED', 'FAILED', 'CANCELLED'].includes(same.status)) {
          return planError('PLAN_REPLAY', 'conflict', 'Plan resubmitted for a finished execution', [{ field: 'execution_id', reason: same.status }]);
        }
        return { ok: true, idempotent: true, status: same.status };
      }
      if (rows.length) {
        this.db.exec('COMMIT');
        const r = rows[0];
        const details = [];
        if (r.plan_hash === plan.plan_hash) details.push({ field: 'plan_hash', reason: `already bound to execution ${r.execution_id}` });
        if (r.plan_id === plan.plan_id && r.plan_hash !== plan.plan_hash) details.push({ field: 'plan_id', reason: 'reused with different content' });
        if (r.execution_id === plan.execution_id && r.plan_hash !== plan.plan_hash) details.push({ field: 'execution_id', reason: 'already has another plan' });
        if (r.idempotency_key === plan.idempotency_key && r.plan_hash !== plan.plan_hash) details.push({ field: 'idempotency_key', reason: 'reused with different content' });
        return planError('PLAN_CONFLICT', 'conflict', 'Plan conflicts with an existing registration', details);
      }
      this.db.prepare(`INSERT INTO plan_registrations VALUES (?,?,?,?,?,?,?)`).run(plan.issuer, plan.plan_id, plan.plan_hash,
        plan.execution_id, plan.idempotency_key, status, nowIso);
      this.db.exec('COMMIT');
      return { ok: true, idempotent: false, status };
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw e;
    }
  }
  setStatus(executionId, status) {
    this.db.prepare('UPDATE plan_registrations SET status=? WHERE execution_id=?').run(status, executionId);
  }
}
