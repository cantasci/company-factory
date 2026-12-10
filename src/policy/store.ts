// Versioned operator policies (D-031). A value is changed only by inserting the next version (migration 005): who changed
// it, why, and the previous value are kept, append-only — the audit trail. Every decision that uses a policy records the
// version it used. Values are validated before they are stored; a missing or invalid policy fails closed (POLICY_UNAVAILABLE).
import type pg from 'pg';
import { withTx } from '../store/db.ts';
import { factoryError, type FactoryError } from '../contract/errors.ts';

export interface PolicyVersion<T> { name: string; version: number; value: T; previous: T | null; changed_by: string; reason: string; at: Date }
type Validator<T> = (v: unknown) => { ok: true; value: T } | { ok: false; reason: string };

export interface PostMergePolicy { unsure_below: number }
export const POST_MERGE_POLICY = 'post_merge.review_decision';

/** The MCP tool gate's capability policy (D-035). A tool is listed only once a test proves what it does (GAP-069). */
export const MCP_TOOL_POLICY = 'mcp.tool_policy';
export const CAPABILITIES = ['repository_read', 'repository_write', 'test_execution', 'dependency_install', 'network_egress_allowlisted', 'secret_read_scoped'] as const;
export interface ToolRule {
  capability: (typeof CAPABILITIES)[number];
  /** JSON Schema of the arguments: an object schema, additionalProperties false, every string bounded. */
  args: Record<string, unknown>;
  side_effects: 'none' | 'workspace';
  /** May the adapter retry this call after a timeout? Only for calls that are safe to repeat. */
  retry_safe: boolean;
  /** Where the test that proves the behaviour lives. */
  evidence: string;
}
export interface McpToolPolicy { tools: Record<string, ToolRule> }
const TOOL_KEY = /^(ruflo|company-factory)\/[a-z0-9][a-z0-9_-]{0,63}$/;

function checkArgsSchema(s: unknown): string | null {
  const o = s as { type?: unknown; additionalProperties?: unknown; properties?: Record<string, any>; required?: unknown } | null;
  if (!o || typeof o !== 'object' || o.type !== 'object' || o.additionalProperties !== false) return 'args must be an object schema with additionalProperties false';
  for (const [k, p] of Object.entries(o.properties ?? {})) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(k)) return `bad property name ${k}`;
    if (p?.type === 'string') { if (!Number.isInteger(p.maxLength) || p.maxLength > 4096) return `${k}: strings need maxLength <= 4096`; }
    else if (p?.type === 'array') { if (p.items?.type !== 'string' || !Number.isInteger(p.items?.maxLength) || p.items.maxLength > 1024 || !Number.isInteger(p.maxItems) || p.maxItems > 64) return `${k}: arrays of bounded strings only`; }
    else if (p?.type === 'integer') { if (!Number.isInteger(p.minimum) || !Number.isInteger(p.maximum)) return `${k}: integers need minimum and maximum`; }
    else if (p?.type !== 'boolean') return `${k}: type must be string, boolean, integer or array`;
  }
  return null;
}

const VALIDATORS: Record<string, Validator<unknown>> = {
  [MCP_TOOL_POLICY]: (v) => {
    const x = v as Partial<McpToolPolicy> | null;
    if (!x || typeof x !== 'object' || Object.keys(x).some((k) => k !== 'tools') || !x.tools || typeof x.tools !== 'object' || Array.isArray(x.tools)) return { ok: false, reason: 'expected { tools: { "<server>/<tool>": rule } }' };
    for (const [key, r] of Object.entries(x.tools)) {
      if (!TOOL_KEY.test(key)) return { ok: false, reason: `bad tool key ${key}` };
      if (!r || typeof r !== 'object' || Object.keys(r).sort().join() !== 'args,capability,evidence,retry_safe,side_effects') return { ok: false, reason: `${key}: rule needs exactly capability, args, side_effects, retry_safe, evidence` };
      if (!(CAPABILITIES as readonly string[]).includes(r.capability)) return { ok: false, reason: `${key}: unknown capability` };
      if (!['none', 'workspace'].includes(r.side_effects) || typeof r.retry_safe !== 'boolean' || typeof r.evidence !== 'string' || !r.evidence.trim()) return { ok: false, reason: `${key}: side_effects, retry_safe and evidence required` };
      const bad = checkArgsSchema(r.args);
      if (bad) return { ok: false, reason: `${key}: ${bad}` };
    }
    return { ok: true, value: { tools: x.tools } };
  },
  [POST_MERGE_POLICY]: (v) => {
    const x = v as Partial<PostMergePolicy> | null;
    if (!x || typeof x !== 'object' || Object.keys(x).some((k) => k !== 'unsure_below')) return { ok: false, reason: 'expected { unsure_below }' };
    const t = x.unsure_below;
    if (typeof t !== 'number' || !Number.isFinite(t) || t <= 0 || t > 1) return { ok: false, reason: 'unsure_below must be a number in (0, 1]' };
    return { ok: true, value: { unsure_below: t } };
  },
};

export class PolicyStore {
  readonly #pool: pg.Pool;
  constructor(pool: pg.Pool) { this.#pool = pool; }

  async current<T>(name: string): Promise<PolicyVersion<T> | FactoryError> {
    const validate = VALIDATORS[name];
    if (!validate) return factoryError('POLICY_UNKNOWN', 'validation', `unknown policy ${name}`);
    let row: PolicyVersion<unknown> | undefined;
    try {
      row = (await this.#pool.query<PolicyVersion<unknown>>('SELECT * FROM policy_versions WHERE name = $1 ORDER BY version DESC LIMIT 1', [name])).rows[0];
    } catch (e) {
      return factoryError('POLICY_UNAVAILABLE', 'infrastructure', `policy ${name} could not be read`, [{ field: name, reason: (e as Error).message }], true);
    }
    if (!row) return factoryError('POLICY_UNAVAILABLE', 'infrastructure', `policy ${name} has no version`);
    const v = validate(row.value);
    if (!v.ok) return factoryError('POLICY_UNAVAILABLE', 'infrastructure', `policy ${name} v${row.version} is invalid`, [{ field: name, reason: v.reason }]);
    return { ...row, value: v.value as T, previous: row.previous as T | null };
  }

  /** Store the next version. The previous value is kept in the new row; concurrent changes are serialised per policy. */
  async set<T>(name: string, value: unknown, by: { changedBy: string; reason: string }, now = new Date()): Promise<PolicyVersion<T> | FactoryError> {
    const validate = VALIDATORS[name];
    if (!validate) return factoryError('POLICY_UNKNOWN', 'validation', `unknown policy ${name}`);
    const v = validate(value);
    if (!v.ok) return factoryError('POLICY_INVALID', 'validation', `policy ${name} value refused`, [{ field: name, reason: v.reason }]);
    if (!by.changedBy.trim() || !by.reason.trim()) return factoryError('POLICY_INVALID', 'validation', 'a policy change needs who and why', [{ field: 'audit', reason: 'changedBy and reason are required' }]);
    return withTx(this.#pool, async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`policy:${name}`]);
      const last = (await c.query<{ version: number; value: unknown }>('SELECT version, value FROM policy_versions WHERE name = $1 ORDER BY version DESC LIMIT 1', [name])).rows[0];
      const row = (await c.query<PolicyVersion<T>>(
        'INSERT INTO policy_versions (name, version, value, previous, changed_by, reason, at) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *',
        [name, (last?.version ?? 0) + 1, JSON.stringify(v.value), last ? JSON.stringify(last.value) : null, by.changedBy, by.reason, now])).rows[0]!;
      return row;
    });
  }

  /** A specific version (an execution keeps the version it was bound with). */
  async at<T>(name: string, version: number): Promise<PolicyVersion<T> | FactoryError> {
    const validate = VALIDATORS[name];
    if (!validate) return factoryError('POLICY_UNKNOWN', 'validation', `unknown policy ${name}`);
    let row: PolicyVersion<unknown> | undefined;
    try { row = (await this.#pool.query<PolicyVersion<unknown>>('SELECT * FROM policy_versions WHERE name = $1 AND version = $2', [name, version])).rows[0]; } catch (e) {
      return factoryError('POLICY_UNAVAILABLE', 'infrastructure', `policy ${name} could not be read`, [{ field: name, reason: (e as Error).message }], true);
    }
    if (!row) return factoryError('POLICY_UNAVAILABLE', 'infrastructure', `policy ${name} v${version} does not exist`);
    const v = validate(row.value);
    if (!v.ok) return factoryError('POLICY_UNAVAILABLE', 'infrastructure', `policy ${name} v${version} is invalid`, [{ field: name, reason: v.reason }]);
    return { ...row, value: v.value as T, previous: row.previous as T | null };
  }

  async history(name: string): Promise<PolicyVersion<unknown>[]> {
    return (await this.#pool.query<PolicyVersion<unknown>>('SELECT * FROM policy_versions WHERE name = $1 ORDER BY version', [name])).rows;
  }
}
