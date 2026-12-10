// Execution Plan hashing, signing and verification (V2.0 §15, V2.1 §31). Promoted from the SPK-INT1 prototype.
// The replay/idempotency store moves to Postgres with the ledger (next slice); verification here is pure.
import { createHash, sign, verify, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { ErrorDetail, FactoryError } from './errors.ts';
import { factoryError } from './errors.ts';
import { canonicalize } from './jcs.ts';

// ajv ships CommonJS; load it through require so its default export resolves the same way under Node and tsc.
const require = createRequire(import.meta.url);
const Ajv2020 = require('ajv/dist/2020.js') as typeof import('ajv/dist/2020.js').default;
const addFormats = require('ajv-formats') as typeof import('ajv-formats').default;

const schema = JSON.parse(readFileSync(new URL('../../contracts/execution-plan.schema.json', import.meta.url), 'utf8'));
const ajv = new Ajv2020({ allErrors: true, strict: true });
addFormats(ajv);
const validateSchema = ajv.compile(schema);

export const SIGNING_DOMAIN = 'company-factory/execution-plan/v1\n';
export const DEFAULTS = { clockSkewSec: 120, maxLifetimeSec: 900 } as const; // GAP-005

export interface Stage {
  stage_id: string; stage_type: string; dependencies: string[]; role: string; model_tier: string; assigned_scope: string[];
}
export interface ExecutionPlan {
  schema_version: string; plan_id: string; issuer: string; audience: string;
  organization_id: string; project_id: string; repository_id: string; job_id: string; task_id: string; execution_id: string;
  base_commit_sha: string; context_version: string; policy_version: string; issued_at: string; expires_at: string;
  idempotency_key: string; risk_level: 'low' | 'medium' | 'high' | 'critical'; complexity: string;
  required_capabilities: string[]; stages: Stage[];
  test_plan: { required_tests: string[]; optional_tests: string[]; excluded_tests: string[] };
  budget: Record<string, number | null>;
  approval_requirement: { required: boolean; reason: string | null };
  approval_reference: string | null;
  plan_hash?: string;
  signature?: { algorithm: 'Ed25519'; key_id: string; value: string };
}

export interface SigningKey { issuer: string; publicKey: KeyObject; notBefore: Date; notAfter: Date; revoked: boolean }

export interface VerifyContext {
  registry: ReadonlyMap<string, SigningKey>;
  now: Date;
  expected: Pick<ExecutionPlan, 'organization_id' | 'project_id' | 'repository_id' | 'job_id' | 'task_id'>;
  repoHeadSha: string;
  policyVersion: string;
  contextVersion: string;
  mandatoryTests: string[];
  approvalRequiredFor?: ExecutionPlan['risk_level'][];
  clockSkewSec?: number;
  maxLifetimeSec?: number;
}

export type VerifyResult = { ok: true; status: 'VALIDATED' | 'AWAITING_APPROVAL' } | FactoryError;

export function computePlanHash(plan: ExecutionPlan): string {
  const { plan_hash: _h, signature: _s, ...content } = plan; // both excluded from the hash (GAP-004)
  return 'sha256:' + createHash('sha256').update(canonicalize(content), 'utf8').digest('hex');
}

export function signPlan(unsigned: ExecutionPlan, { keyId, privateKey }: { keyId: string; privateKey: KeyObject }): ExecutionPlan {
  const { signature: _s, ...plan } = unsigned;
  const withHash: ExecutionPlan = { ...plan, plan_hash: computePlanHash(plan) };
  const value = sign(null, Buffer.from(SIGNING_DOMAIN + withHash.plan_hash, 'utf8'), privateKey).toString('base64');
  return { ...withHash, signature: { algorithm: 'Ed25519', key_id: keyId, value } };
}

function stageGraphErrors(stages: Stage[]): ErrorDetail[] {
  const errs: ErrorDetail[] = [];
  const ids = new Set<string>();
  for (const s of stages) {
    if (ids.has(s.stage_id)) errs.push({ field: `stages.${s.stage_id}`, reason: 'duplicate stage_id' });
    ids.add(s.stage_id);
  }
  for (const s of stages) for (const d of s.dependencies) {
    if (d === s.stage_id) errs.push({ field: `stages.${s.stage_id}.dependencies`, reason: 'self dependency' });
    else if (!ids.has(d)) errs.push({ field: `stages.${s.stage_id}.dependencies`, reason: `unknown stage ${d}` });
  }
  if (errs.length) return errs;
  const state = new Map<string, 1 | 2>();
  const byId = new Map(stages.map((s) => [s.stage_id, s]));
  const visit = (id: string, path: string[]): string[] | null => {
    if (state.get(id) === 2) return null;
    if (state.get(id) === 1) return [...path, id];
    state.set(id, 1);
    for (const d of byId.get(id)!.dependencies) { const c = visit(d, [...path, id]); if (c) return c; }
    state.set(id, 2);
    return null;
  };
  for (const s of stages) {
    const cycle = visit(s.stage_id, []);
    if (cycle) return [{ field: 'stages', reason: `dependency cycle: ${cycle.join(' -> ')}` }];
  }
  return [];
}

/** Verify a plan against the schema, its signature, its time window, its target and its semantics (V2.0 §15.2, V2.1 §31.2-31.4). */
export function verifyPlan(input: unknown, ctx: VerifyContext): VerifyResult {
  const skew = (ctx.clockSkewSec ?? DEFAULTS.clockSkewSec) * 1000;
  const lifetime = (ctx.maxLifetimeSec ?? DEFAULTS.maxLifetimeSec) * 1000;
  if (!validateSchema(input)) {
    return factoryError('EXECUTION_PLAN_INVALID', 'validation', 'Execution Plan schema validation failed',
      (validateSchema.errors ?? []).map((e) => ({ field: e.instancePath || '/', reason: `${e.keyword}: ${e.message}` })));
  }
  const plan = input as ExecutionPlan & { plan_hash: string; signature: NonNullable<ExecutionPlan['signature']> };
  const key = ctx.registry.get(plan.signature.key_id);
  if (!key) return factoryError('PLAN_KEY_UNKNOWN', 'authentication', 'Unknown signing key', [{ field: 'signature.key_id', reason: 'not in registry' }]);
  if (key.issuer !== plan.issuer) return factoryError('PLAN_ISSUER_MISMATCH', 'authentication', 'Key not allowed for this issuer');
  if (key.revoked) return factoryError('PLAN_KEY_REVOKED', 'authentication', 'Signing key revoked');
  if (ctx.now < key.notBefore || ctx.now > key.notAfter) return factoryError('PLAN_KEY_EXPIRED', 'authentication', 'Signing key outside its validity window');
  if (computePlanHash(plan) !== plan.plan_hash) return factoryError('PLAN_HASH_MISMATCH', 'validation', 'plan_hash does not match content', [{ field: 'plan_hash', reason: 'recomputed hash differs' }]);
  const sigOk = verify(null, Buffer.from(SIGNING_DOMAIN + plan.plan_hash, 'utf8'), key.publicKey, Buffer.from(plan.signature.value, 'base64'));
  if (!sigOk) return factoryError('PLAN_SIGNATURE_INVALID', 'authentication', 'Signature verification failed');
  const issued = Date.parse(plan.issued_at), expires = Date.parse(plan.expires_at), now = ctx.now.getTime();
  if (issued - now > skew) return factoryError('PLAN_ISSUED_IN_FUTURE', 'validation', 'issued_at beyond clock skew');
  if (now - issued > lifetime + skew) return factoryError('PLAN_TOO_OLD', 'validation', 'issued_at too far in the past');
  if (expires <= issued) return factoryError('EXECUTION_PLAN_INVALID', 'validation', 'expires_at must be after issued_at');
  if (expires - issued > lifetime) return factoryError('PLAN_LIFETIME_TOO_LONG', 'validation', 'plan lifetime exceeds policy');
  if (now >= expires) return factoryError('PLAN_EXPIRED', 'validation', 'Execution Plan expired');
  const mismatch = (Object.entries(ctx.expected) as [keyof VerifyContext['expected'], string][])
    .filter(([k, v]) => plan[k] !== v).map(([k]) => ({ field: k, reason: 'does not match the target' }));
  if (mismatch.length) return factoryError('PLAN_TARGET_MISMATCH', 'authorization', 'Plan is bound to a different target', mismatch);
  if (plan.base_commit_sha !== ctx.repoHeadSha) return factoryError('BASE_COMMIT_MISMATCH', 'conflict', 'Repository SHA mismatch', [{ field: 'base_commit_sha', reason: 'Repository SHA mismatch' }]);
  if (plan.policy_version !== ctx.policyVersion) return factoryError('POLICY_VERSION_MISMATCH', 'conflict', 'Policy version mismatch');
  if (plan.context_version !== ctx.contextVersion) return factoryError('CONTEXT_VERSION_MISMATCH', 'conflict', 'Context version mismatch');
  const graph = stageGraphErrors(plan.stages);
  if (graph.length) return factoryError('EXECUTION_PLAN_INVALID', 'validation', 'Stage dependency validation failed', graph);
  const tp = plan.test_plan;
  const excludedMandatory = tp.excluded_tests.filter((t) => ctx.mandatoryTests.includes(t));
  const overlap = tp.excluded_tests.filter((t) => tp.required_tests.includes(t) || tp.optional_tests.includes(t));
  if (excludedMandatory.length || overlap.length) {
    return factoryError('EXECUTION_PLAN_INVALID', 'validation', 'Test plan excludes a mandatory or listed test', [
      ...excludedMandatory.map((t) => ({ field: 'test_plan.excluded_tests', reason: `mandatory: ${t}` })),
      ...overlap.map((t) => ({ field: 'test_plan.excluded_tests', reason: `also required/optional: ${t}` })),
    ]);
  }
  const needsApproval = plan.approval_requirement.required || (ctx.approvalRequiredFor ?? ['high', 'critical']).includes(plan.risk_level);
  if (needsApproval && !plan.approval_requirement.required) {
    return factoryError('EXECUTION_PLAN_INVALID', 'validation', 'Risk level requires approval_requirement.required = true',
      [{ field: 'approval_requirement.required', reason: `risk_level ${plan.risk_level}` }]);
  }
  return { ok: true, status: needsApproval ? 'AWAITING_APPROVAL' : 'VALIDATED' };
}
