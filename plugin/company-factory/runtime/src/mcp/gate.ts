// The MCP tool gate (slice S5; D-020, D-035, D-039; GAP-055). Host-neutral decision core: each host (Claude Code, Codex,
// Grok Build, Gemini CLI — D-038) gets a thin pre-tool hook shim (hook.ts); the adapter's own Ruflo calls go through the
// same decide() (adapters/ruflo/client.ts).
// Inside a factory execution, an MCP tool call is allowed only when ALL hold — else denied, and every decision is recorded
// append-only (mcp_gate_decisions):
//   1. the tool name parses for this host (unknown host formats are refused);
//   2. the execution is not on hold or paused (incident gate);
//   3. the execution was bound from a company-factory-signed plan (verifyPlan; Ruflo never signs, D-035 #7), has not ended
//      and its plan has not expired; a plan that needs an approval is not bound until approvals exist (S6);
//   4. the tool is listed in the tool policy VERSION pinned at bind time (a later policy change does not widen a running
//      execution); unknown tools and unknown servers are refused (default deny);
//   5. the tool's capability is one the plan granted (required_capabilities);
//   6. the arguments pass the tool's schema (untrusted input: no extra properties, bounded strings, ≤ 16 KB);
//   7. the tool call id is new for this execution (replay of a call id is refused).
// Outside a factory execution, Ruflo's tools are always refused and other MCP servers are left to the host.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import type pg from 'pg';
import { factoryError, type FactoryError } from '../contract/errors.ts';
import { canonicalize } from '../contract/jcs.ts';
import { verifyPlan, type ExecutionPlan, type VerifyContext } from '../contract/plan.ts';
import { ReplayStore } from '../contract/replay.ts';
import { MCP_TOOL_POLICY, PolicyStore, type McpToolPolicy, type ToolRule } from '../policy/store.ts';
import type { ToolGate } from '../security/runner.ts';
import { redact } from '../security/redact.ts';
import { withTx } from '../store/db.ts';

const require = createRequire(import.meta.url);
const Ajv = require('ajv') as new (o: object) => { compile(s: object): ((d: unknown) => boolean) & { errors?: { instancePath: string; message?: string }[] | null } };

export type Host = 'claude' | 'codex' | 'grok' | 'gemini' | 'company-factory';
export interface ParsedTool { server: string; tool: string; plugin?: string }
export const RUFLO_SERVERS = new Set(['ruflo', 'claude-flow']);
const MAX_ARGS_BYTES = 16 * 1024;

/** Host-specific MCP tool names → server and tool. null: not an MCP tool for this host (or a host format not supported yet). */
export function parseToolName(host: Host, name: string): ParsedTool | null {
  const split = (rest: string): [string, string] | null => { const i = rest.indexOf('__'); return i > 0 && i < rest.length - 2 ? [rest.slice(0, i), rest.slice(i + 2)] : null; };
  if (host === 'claude' && name.startsWith('mcp__plugin_')) {
    const r = split(name.slice('mcp__plugin_'.length)); if (!r) return null;
    const u = r[0].indexOf('_'); if (u <= 0 || u === r[0].length - 1) return null;
    return { plugin: r[0].slice(0, u), server: r[0].slice(u + 1), tool: r[1] };
  }
  if (host === 'claude' || host === 'codex') {
    if (!name.startsWith('mcp__')) return null;
    const r = split(name.slice(5)); return r ? { server: r[0], tool: r[1] } : null;
  }
  if (host === 'grok') { const r = split(name); return r ? { server: r[0], tool: r[1] } : null; }
  return null; // gemini: P4 (D-038); company-factory callers pass a ParsedTool directly
}

/** Ruflo is recognised by its server names and, in plugin mode, by plugin names starting with "ruflo". */
export const isRuflo = (t: ParsedTool) => RUFLO_SERVERS.has(t.server) || (t.plugin !== undefined && /^ruflo(-|$)/.test(t.plugin));
const canonicalServer = (t: ParsedTool) => (isRuflo(t) ? 'ruflo' : t.server);

export interface GateInput { host: Host; tool: ParsedTool | null; rawName: string; args: unknown; toolUseId: string | null; executionId: string | null }
export type GateDecision = { decision: 'allow' | 'deny' | 'none'; code: string; reason: string; rule?: ToolRule };
interface ExecRow { execution_id: string; capabilities: string[]; max_retries: number; tool_policy_version: number; expires_at: Date; ended: boolean }

export class McpGate {
  readonly #pool: pg.Pool;
  readonly #safety: ToolGate;
  readonly #policies: PolicyStore;
  readonly #replay: ReplayStore;
  readonly #validators = new Map<string, ReturnType<InstanceType<typeof Ajv>['compile']>>();

  constructor(pool: pg.Pool, safety: ToolGate) {
    this.#pool = pool; this.#safety = safety; this.#policies = new PolicyStore(pool); this.#replay = new ReplayStore(pool);
  }

  /** Bind an execution: the plan must be company-factory-signed and valid; its capabilities and the current tool policy version are pinned. */
  async bindExecution(plan: ExecutionPlan, ctx: VerifyContext, boundBy: string, now = new Date()): Promise<{ ok: true; toolPolicyVersion: number } | FactoryError> {
    const v = verifyPlan(plan, { ...ctx, now });
    if (!v.ok) return v;
    if (v.status === 'AWAITING_APPROVAL') return factoryError('MCP_APPROVAL_REQUIRED', 'authorization', 'the plan needs an approval; approvals arrive in slice S6, so it is not bound', [{ field: 'approval_requirement', reason: 'required' }]);
    const policy = await this.#policies.current<McpToolPolicy>(MCP_TOOL_POLICY);
    if ('error' in policy) return policy;
    const reg = await this.#replay.register(plan as ExecutionPlan & { plan_hash: string }, 'RUNNING', now);
    if (!reg.ok) return reg;
    if (reg.idempotent) return factoryError('MCP_ALREADY_BOUND', 'conflict', 'this plan is already registered; an execution is bound once', [{ field: 'execution_id', reason: plan.execution_id }]);
    await this.#pool.query('INSERT INTO mcp_executions VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [plan.execution_id, plan.plan_hash, plan.required_capabilities, plan.budget.max_retries, policy.version, plan.expires_at, boundBy, now]);
    return { ok: true, toolPolicyVersion: policy.version };
  }

  async endExecution(executionId: string, reason: string, status: 'COMPLETED' | 'FAILED' | 'CANCELLED' = 'COMPLETED', now = new Date()): Promise<void> {
    await withTx(this.#pool, async (c) => {
      await c.query('INSERT INTO mcp_execution_ends VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [executionId, reason, now]);
      await c.query('UPDATE plan_registrations SET status = $1 WHERE execution_id = $2', [status, executionId]);
    });
  }

  async maxRetries(executionId: string): Promise<number> {
    return Number((await this.#pool.query('SELECT max_retries FROM mcp_executions WHERE execution_id = $1', [executionId])).rows[0]?.max_retries ?? 0);
  }

  async decide(i: GateInput, now = new Date()): Promise<GateDecision> {
    let d: GateDecision, policyVersion: number | null = null, argsSha: string | null = null;
    try {
      ({ d, policyVersion, argsSha } = await this.#evaluate(i, now));
    } catch (e) {
      d = { decision: 'deny', code: 'MCP_GATE_ERROR', reason: `the gate could not decide: ${(e as Error).message}` };
    }
    if (d.decision === 'none') return d;
    try {
      await this.#record(i, d, policyVersion, argsSha, now);
    } catch (e) {
      if ((e as { code?: string }).code === '23505') {
        const replay: GateDecision = { decision: 'deny', code: 'MCP_REPLAY', reason: `tool call id ${i.toolUseId} was already decided in this execution` };
        try { await this.#record({ ...i, toolUseId: null }, replay, policyVersion, argsSha, now); } catch { /* the deny stands */ }
        return replay;
      }
      return { decision: 'deny', code: 'MCP_AUDIT_UNAVAILABLE', reason: 'the decision could not be recorded; denied' };
    }
    return d;
  }

  async #evaluate(i: GateInput, now: Date): Promise<{ d: GateDecision; policyVersion: number | null; argsSha: string | null }> {
    const deny = (code: string, reason: string, policyVersion: number | null = null, argsSha: string | null = null) => ({ d: { decision: 'deny' as const, code, reason }, policyVersion, argsSha });
    if (!i.tool) return i.executionId || /ruflo|claude-flow/i.test(i.rawName)
      ? deny('MCP_TOOL_UNPARSED', `tool name ${JSON.stringify(i.rawName)} is not understood for host ${i.host}`)
      : { d: { decision: 'none', code: 'NOT_MCP', reason: 'not an MCP tool' }, policyVersion: null, argsSha: null };
    if (!i.executionId) return isRuflo(i.tool) ? deny('MCP_NO_EXECUTION', 'Ruflo tools are only available inside a factory execution') : { d: { decision: 'none', code: 'OUT_OF_SCOPE', reason: 'not a Ruflo tool and no factory execution' }, policyVersion: null, argsSha: null };
    const held = await this.#safety.assertToolsEnabled(i.executionId);
    if (held) return deny(held.error.code, held.error.message);
    const ex = (await this.#pool.query<ExecRow>(
      `SELECT e.*, (x.execution_id IS NOT NULL) AS ended FROM mcp_executions e LEFT JOIN mcp_execution_ends x USING (execution_id) WHERE e.execution_id = $1`, [i.executionId])).rows[0];
    if (!ex) return deny('MCP_EXECUTION_UNKNOWN', `execution ${i.executionId} was not bound from a verified plan`);
    if (ex.ended) return deny('MCP_EXECUTION_ENDED', `execution ${i.executionId} has ended`);
    if (now > new Date(ex.expires_at)) return deny('MCP_PLAN_EXPIRED', 'the execution plan has expired');
    const policy = await this.#policies.at<McpToolPolicy>(MCP_TOOL_POLICY, ex.tool_policy_version);
    if ('error' in policy) return deny(policy.error.code, policy.error.message);
    const key = `${canonicalServer(i.tool)}/${i.tool.tool}`;
    const rule = Object.hasOwn(policy.value.tools, key) ? policy.value.tools[key] : undefined;
    let text: string;
    try { text = canonicalize(i.args ?? {}); } catch { return deny('MCP_ARGS_INVALID', 'arguments are not plain JSON', ex.tool_policy_version); }
    const argsSha = createHash('sha256').update(text).digest('hex');
    if (!rule) return deny('MCP_TOOL_NOT_ALLOWED', `${key} is not in tool policy v${ex.tool_policy_version}`, ex.tool_policy_version, argsSha);
    if (!ex.capabilities.includes(rule.capability)) return deny('MCP_CAPABILITY_NOT_GRANTED', `${key} needs ${rule.capability}, which the plan does not grant`, ex.tool_policy_version, argsSha);
    if (Buffer.byteLength(text) > MAX_ARGS_BYTES) return deny('MCP_ARGS_INVALID', `arguments larger than ${MAX_ARGS_BYTES} bytes`, ex.tool_policy_version, argsSha);
    const vkey = `${ex.tool_policy_version}:${key}`;
    let validate = this.#validators.get(vkey);
    if (!validate) { validate = new Ajv({ strict: true, allErrors: false }).compile(rule.args); this.#validators.set(vkey, validate); }
    if (!validate(JSON.parse(text))) {
      const why = (validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message}`).join('; ');
      return deny('MCP_ARGS_INVALID', `arguments refused by the ${key} schema: ${redact(why).text.slice(0, 300)}`, ex.tool_policy_version, argsSha);
    }
    if (!i.toolUseId) return deny('MCP_CALL_ID_MISSING', 'a tool call id is required inside an execution (replay protection)', ex.tool_policy_version, argsSha);
    return { d: { decision: 'allow', code: 'MCP_ALLOWED', reason: `${key} allowed by tool policy v${ex.tool_policy_version}`, rule }, policyVersion: ex.tool_policy_version, argsSha };
  }

  async #record(i: GateInput, d: GateDecision, policyVersion: number | null, argsSha: string | null, now: Date): Promise<void> {
    await this.#pool.query(
      'INSERT INTO mcp_gate_decisions (execution_id, tool_use_id, host, server, tool, decision, code, reason, tool_policy_version, args_sha256, at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
      [i.executionId, i.toolUseId, i.host, i.tool ? canonicalServer(i.tool) : null, i.tool?.tool ?? i.rawName.slice(0, 200), d.decision, d.code, redact(d.reason).text, policyVersion, argsSha, now]);
  }
}
