// The entry flow (D-041): the person starts work from company-factory, never from Deliver Floor.
//   propose: a short read-only planning execution (company-factory-signed, bound to the MCP gate) asks Ruflo for advice;
//            company-factory builds the delivery Execution Plan (approval required), signs it and registers it AWAITING_APPROVAL.
//            Ruflo unavailable or refused → no plan (V2.0 failure table: "Ruflo unavailable → stop creating new plans").
//   decide:  the person's approval or rejection of the latest pending plan, recorded once (primary key = plan hash). An approval
//            first verifies the plan again (signature, expiry, repository head); then the adapter starts the DF job
//            (`dl new`, headless, pinned, under the repository lease) and applies the settings pin.
// Stated limits: before S6 the approval is a command the person types, protected like DF's own human commands — not an
// approver signature (D-023); a plan lives at most 15 minutes (GAP-005), a later approval needs a new proposal.
import { randomBytes, type KeyObject } from 'node:crypto';
import type pg from 'pg';
import { factoryError, type FactoryError } from '../contract/errors.ts';
import { signPlan, verifyPlan, type ExecutionPlan, type SigningKey, type VerifyContext } from '../contract/plan.ts';
import { ReplayStore } from '../contract/replay.ts';
import type { McpGate } from '../mcp/gate.ts';
import type { CallOptions, CallResult } from '../adapters/ruflo/client.ts';
import type { DlDriver } from '../adapters/deliver-floor/dl.ts';
import { jobTextViolation } from '../adapters/deliver-floor/dl.ts';
import { trustedGit, gitDirOf } from '../adapters/deliver-floor/git-tree.ts';
import type { LeaseManager } from '../execution/lease.ts';
import { redact } from '../security/redact.ts';

export interface FlowConfig {
  target: { organizationId: string; projectId: string; repositoryId: string; root: string };
  signer: { keyId: string; privateKey: KeyObject };
  registry: ReadonlyMap<string, SigningKey>;
  policyVersion: string;
  contextVersion: string;
  mandatoryTests: string[];
  /** The Ruflo advice tool (must be allowed in the tool policy). */
  adviceTool?: string;
  /** Lease holder id of this company-factory process. */
  holder: string;
  /** The delivery job's hard limits (V2.1 §32.5): USD, tokens, requests, duration. */
  budget: { max_cost_usd: number; max_tokens: number; max_requests: number; max_duration_seconds: number };
  planLifetimeSec?: number;
}
/** The planning execution makes one gated tool call and no model call. */
const ADVICE_BUDGET = { max_cost_usd: 0.01, max_tokens: 1, max_requests: 1, max_duration_seconds: 120 };
export interface Advisor { call(tool: string, args: Record<string, unknown>, o: CallOptions): Promise<CallResult> }
export type DfStarter = Pick<DlDriver, 'newJob' | 'applySettingsPin'>;
export type SignedPlan = ExecutionPlan & { plan_hash: string };
export interface Proposal { jobId: string; plan: SignedPlan; advice: string }
export interface Pending { plan_hash: string; job_id: string; request: string; plan: SignedPlan; advice: string }
export type Decision = { ok: true; decision: 'approved'; jobId: string; dfJobId: string } | { ok: true; decision: 'rejected'; jobId: string };

const MAX_ADVICE = 20_000;
const iso = (d: Date) => d.toISOString().replace(/\.\d+Z$/, 'Z');
/** A dl job title from the request: its first words, letters and digits only. */
export function titleOf(request: string): string {
  const t = request.normalize('NFKD').replace(/\p{M}+/gu, '').replace(/[^A-Za-z0-9 ]+/g, ' ').trim().split(/\s+/).slice(0, 6).join(' ').slice(0, 60).trim();
  return /^[A-Za-z0-9]/.test(t) ? t : 'job';
}

export class FactoryFlow {
  readonly #pool: pg.Pool;
  readonly #cfg: FlowConfig;
  readonly #gate: McpGate;
  readonly #advisor: Advisor;
  readonly #df: DfStarter;
  readonly #lease: LeaseManager;
  readonly #replay: ReplayStore;

  constructor(pool: pg.Pool, cfg: FlowConfig, deps: { gate: McpGate; advisor: Advisor; df: DfStarter; lease: LeaseManager }) {
    this.#pool = pool; this.#cfg = cfg; this.#gate = deps.gate; this.#advisor = deps.advisor; this.#df = deps.df; this.#lease = deps.lease;
    this.#replay = new ReplayStore(pool);
  }

  async #head(): Promise<string> {
    return (await trustedGit(gitDirOf(this.#cfg.target.root), ['rev-parse', '--verify', 'HEAD^{commit}'])).toString().trim();
  }

  #ctx(jobId: string, taskId: string, head: string, now: Date): VerifyContext {
    const t = this.#cfg.target;
    return { registry: this.#cfg.registry, now, expected: { organization_id: t.organizationId, project_id: t.projectId, repository_id: t.repositoryId, job_id: jobId, task_id: taskId },
      repoHeadSha: head, policyVersion: this.#cfg.policyVersion, contextVersion: this.#cfg.contextVersion, mandatoryTests: this.#cfg.mandatoryTests };
  }

  #plan(p: { jobId: string; taskId: string; exec: string; head: string; now: Date; risk: ExecutionPlan['risk_level']; caps: string[];
    stages: ExecutionPlan['stages']; approval: ExecutionPlan['approval_requirement']; maxRetries: number; budget: FlowConfig['budget'] }): ExecutionPlan {
    const t = this.#cfg.target;
    return {
      schema_version: '1.0', plan_id: `plan-${p.exec}`, issuer: 'ruflo', audience: 'deliver-floor',
      organization_id: t.organizationId, project_id: t.projectId, repository_id: t.repositoryId, job_id: p.jobId, task_id: p.taskId, execution_id: p.exec,
      base_commit_sha: p.head, context_version: this.#cfg.contextVersion, policy_version: this.#cfg.policyVersion,
      issued_at: iso(p.now), expires_at: iso(new Date(p.now.getTime() + (this.#cfg.planLifetimeSec ?? 900) * 1000)),
      idempotency_key: `idem-${p.exec}`, risk_level: p.risk, complexity: 'medium', required_capabilities: p.caps, stages: p.stages,
      test_plan: { required_tests: [...this.#cfg.mandatoryTests], optional_tests: [], excluded_tests: [] },
      budget: { ...p.budget, max_retries: p.maxRetries }, approval_requirement: p.approval, approval_reference: null,
    };
  }

  /** Step 1: Ruflo's advice, then the signed delivery plan awaiting the person's approval. */
  async propose(request: string, proposedBy: string, now = new Date()): Promise<({ ok: true } & Proposal) | FactoryError> {
    const text = request.trim();
    const bad = jobTextViolation(titleOf(text), text);
    if (bad) return factoryError('REQUEST_INVALID', 'validation', bad);
    const head = await this.#head();
    const id = `${iso(now).replace(/[-:TZ]/g, '').slice(0, 14)}-${randomBytes(3).toString('hex')}`;
    const jobId = `CF-${id}`;
    // The planning execution: read-only, no approval needed, bound so the gate allows exactly the advice call.
    const planning = signPlan(this.#plan({ jobId, taskId: 'advice', exec: `advice-${id}`, head, now, risk: 'low', caps: ['repository_read'], maxRetries: 0, budget: ADVICE_BUDGET,
      stages: [{ stage_id: 'advice', stage_type: 'planning', dependencies: [], role: 'lead', model_tier: 'tier_3', assigned_scope: [] }],
      approval: { required: false, reason: null } }), this.#cfg.signer);
    const bound = await this.#gate.bindExecution(planning, this.#ctx(jobId, 'advice', head, now), proposedBy, now);
    if (!bound.ok) return bound;
    const tool = this.#cfg.adviceTool ?? 'guidance_recommend';
    let advice: CallResult;
    try { advice = await this.#advisor.call(tool, { task: text }, { executionId: planning.execution_id, toolUseId: 'advice-1', timeoutMs: 60_000 }); }
    catch (e) { advice = factoryError('RUFLO_ERROR', 'provider', (e as Error).message); }
    await this.#gate.endExecution(planning.execution_id, advice.ok ? 'advice received' : 'advice failed', advice.ok ? 'COMPLETED' : 'FAILED');
    if (!advice.ok) return factoryError('RUFLO_ADVICE_UNAVAILABLE', 'provider', 'Ruflo gave no advice, so no plan is made', [{ field: tool, reason: `${advice.error.code}: ${advice.error.message}`.slice(0, 500) }], advice.error.retryable);
    // The delivery plan: Deliver Floor's governance roles; the implementing roles are chosen by DF at intake and approved at its plan gate.
    const plan = signPlan(this.#plan({ jobId, taskId: 'deliver', exec: `exec-${id}`, head, now, risk: 'medium', maxRetries: 2, budget: this.#cfg.budget,
      caps: ['repository_read', 'repository_write', 'test_execution'],
      stages: [
        { stage_id: 'intake', stage_type: 'planning', dependencies: [], role: 'business-analyst', model_tier: 'tier_3', assigned_scope: [] },
        { stage_id: 'cards', stage_type: 'planning', dependencies: ['intake'], role: 'lead', model_tier: 'tier_3', assigned_scope: [] },
        { stage_id: 'qa', stage_type: 'testing', dependencies: ['cards'], role: 'qa-tester', model_tier: 'tier_2', assigned_scope: [] },
        { stage_id: 'review', stage_type: 'review', dependencies: ['qa'], role: 'reviewer', model_tier: 'tier_3', assigned_scope: [] },
      ],
      approval: { required: true, reason: 'D-041: a person approves every job before Deliver Floor starts it' } }), this.#cfg.signer) as SignedPlan;
    const v = verifyPlan(plan, this.#ctx(jobId, 'deliver', head, now));
    if (!v.ok) return v;
    const reg = await this.#replay.register(plan, 'AWAITING_APPROVAL', now);
    if (!reg.ok) return reg;
    const adviceText = redact(advice.text).text.slice(0, MAX_ADVICE);
    await this.#pool.query('INSERT INTO factory_proposals VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
      [plan.plan_hash, jobId, plan.execution_id, this.#cfg.target.repositoryId, this.#cfg.target.root, text, plan, adviceText, planning.execution_id, proposedBy, now]);
    return { ok: true, jobId, plan, advice: adviceText };
  }

  /** The latest proposal for this repository that has no decision yet. */
  async pending(): Promise<Pending | null> {
    const r = await this.#pool.query<Pending>(`SELECT p.plan_hash, p.job_id, p.request, p.plan, p.advice FROM factory_proposals p
      LEFT JOIN factory_decisions d USING (plan_hash) WHERE p.repository_id = $1 AND d.plan_hash IS NULL ORDER BY p.proposed_at DESC LIMIT 1`, [this.#cfg.target.repositoryId]);
    return r.rows[0] ?? null;
  }

  /** Step 2: the person's decision on the latest pending plan; an approval starts the Deliver Floor job. */
  async decide(decision: 'approved' | 'rejected', decidedBy: string, note: string, now = new Date()): Promise<Decision | FactoryError> {
    const p = await this.pending();
    if (!p) return factoryError('NO_PENDING_PLAN', 'conflict', 'there is no plan waiting for a decision; start one with /company-factory:start <request>');
    if (decision === 'approved') {
      const v = verifyPlan(p.plan, this.#ctx(p.job_id, 'deliver', await this.#head(), now));
      if (!v.ok) return factoryError(v.error.code, v.error.category, `${v.error.message}; nothing was approved: start again with /company-factory:start`, v.error.details);
      if (v.status !== 'AWAITING_APPROVAL') return factoryError('PLAN_NOT_AWAITING_APPROVAL', 'validation', 'the plan does not require an approval');
    }
    const ins = await this.#pool.query('INSERT INTO factory_decisions VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING', [p.plan_hash, decision, decidedBy, note.slice(0, 2000), now]);
    if (ins.rowCount === 0) return factoryError('PLAN_ALREADY_DECIDED', 'conflict', 'this plan was already decided; a decision is used once');
    if (decision === 'rejected') {
      await this.#replay.setStatus(p.plan.execution_id, 'CANCELLED');
      return { ok: true, decision, jobId: p.job_id };
    }
    await this.#replay.setStatus(p.plan.execution_id, 'RUNNING');
    const started = await this.#startDf(p);
    await this.#pool.query('INSERT INTO factory_job_starts VALUES ($1,$2,$3,$4,$5)',
      [p.plan_hash, started.ok ? started.dfJobId : null, started.ok ? 'started' : started.error.code, started.ok ? 'dl new + settings pin' : started.error.message, new Date()]);
    if (!started.ok) { await this.#replay.setStatus(p.plan.execution_id, 'FAILED'); return started; }
    return { ok: true, decision, jobId: p.job_id, dfJobId: started.dfJobId };
  }

  async #startDf(p: Pending): Promise<{ ok: true; dfJobId: string } | FactoryError> {
    const repo = this.#cfg.target.repositoryId;
    const token = await this.#lease.acquire(repo, this.#cfg.holder, 120);
    if (token == null) return factoryError('LEASE_HELD', 'conflict', 'another company-factory process holds this repository', [], true);
    const w = { executionId: p.plan.execution_id, repoId: repo, holder: this.#cfg.holder, token };
    try {
      const created = await this.#df.newJob(this.#cfg.target.root, titleOf(p.request), p.request, w);
      if (!created.ok) return created;
      const dfJobId = created.stdout.trim().split('\n').at(-1)!.trim();
      const pinned = await this.#df.applySettingsPin(this.#cfg.target.root, w);
      if (!pinned.ok) return factoryError(pinned.error.code, pinned.error.category, `job ${dfJobId} was created but its settings pin failed: ${pinned.error.message}`, pinned.error.details);
      return { ok: true, dfJobId };
    } finally { await this.#lease.release(repo, this.#cfg.holder, token); }
  }
}
