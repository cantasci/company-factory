// Security incident response (V2.1 §33.7) and the meter fail-safe pause (§32.5-32.6), durable on Postgres (migration 003).
// Promoted from SPK-INT3 (incident.mjs). Changes while promoting (S3 notes): the hold is stored, not kept in memory (a
// restart no longer resumes); a clearance is checked by a verifier (approvals, slice S6; until then every clearance is
// refused), is bound to the latest incident (a clearance for incident #1 cannot clear incident #2) and is used once;
// the security hold and the meter pause are separate latches (clearing one never clears the other); incident details
// are redacted before they are stored; if the safety state cannot be read, tools are stopped (fail closed).
// Steps of §33.7 covered here: 1 (no new tool calls: assertToolsEnabled, checked by the runner), 3 (hold), 4 (revocation
// list), 5 (append-only audit), 8 (clearance). Step 2 (cancel running commands) is Runner.abortExecution; steps 6-7
// (worktree evidence, human review) belong to the Deliver Floor adapter (S4) and approvals (S6).
import type pg from 'pg';
import { withTx } from '../store/db.ts';
import { factoryError, type FactoryError } from '../contract/errors.ts';
import { redactDeep } from './redact.ts';
import type { ToolGate } from './runner.ts';

export type SafetyStateName = 'RUNNING' | 'PAUSED' | 'SECURITY_HOLD';
export interface SafetyState {
  execution_id: string;
  state: SafetyStateName;
  tools_enabled: boolean;
  security_hold: boolean;
  meter_paused: boolean;
  hold_incident_seq: number | null;
}
export interface ClearanceContext { executionId: string; incidentSeq: number }
export type ClearanceVerdict = { ok: true; clearance_id: string; approver: string } | { ok: false; reason: string };
export type ClearanceVerifier = (clearance: unknown, ctx: ClearanceContext) => Promise<ClearanceVerdict>;
export interface MeterHealth { healthy: boolean; checked_at: string }

/** The default until approvals exist (S6): nothing clears a security hold. */
export const refuseAllClearances: ClearanceVerifier = async () => ({ ok: false, reason: 'no clearance verifier configured (approvals arrive in slice S6)' });

interface Row { execution_id: string; security_hold: boolean; hold_incident_seq: number | null; meter_paused: boolean }

const toState = (id: string, r: Row | undefined): SafetyState => {
  const hold = r?.security_hold ?? false, paused = r?.meter_paused ?? false;
  return {
    execution_id: id, security_hold: hold, meter_paused: paused, hold_incident_seq: r?.hold_incident_seq ?? null,
    state: hold ? 'SECURITY_HOLD' : paused ? 'PAUSED' : 'RUNNING', tools_enabled: !hold && !paused,
  };
};

export class SafetyStore implements ToolGate {
  readonly #pool: pg.Pool;
  readonly #verify: ClearanceVerifier;
  readonly #secrets: () => readonly string[];

  constructor(pool: pg.Pool, o: { verifyClearance?: ClearanceVerifier; secrets?: () => readonly string[] } = {}) {
    this.#pool = pool;
    this.#verify = o.verifyClearance ?? refuseAllClearances;
    this.#secrets = o.secrets ?? (() => []);
  }

  async #lock(c: pg.PoolClient, id: string, now: Date): Promise<Row> {
    await c.query('INSERT INTO execution_safety (execution_id, updated_at) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, now]);
    return (await c.query<Row>('SELECT * FROM execution_safety WHERE execution_id = $1 FOR UPDATE', [id])).rows[0]!;
  }
  async #event(c: pg.PoolClient, id: string, type: string, detail: unknown, now: Date): Promise<number> {
    // Review R7: a detail Postgres or JSON cannot store (a NUL byte in jsonb, a BigInt) must never roll back the hold.
    let json: string;
    try {
      json = JSON.stringify(redactDeep(detail, { secrets: this.#secrets() }), (_k, v) => (typeof v === 'string' ? v.replaceAll('\u0000', '␀') : v));
    } catch (e) {
      json = JSON.stringify({ unserialisable_detail: String((e as Error).message).slice(0, 200) });
    }
    return Number((await c.query<{ seq: number }>('INSERT INTO safety_events (execution_id, type, detail, at) VALUES ($1,$2,$3,$4) RETURNING seq',
      [id, type, json, now])).rows[0]!.seq);
  }
  async #read(c: pg.Pool | pg.PoolClient, id: string): Promise<SafetyState> {
    return toState(id, (await c.query<Row>('SELECT * FROM execution_safety WHERE execution_id = $1', [id])).rows[0]);
  }

  /** §33.7 steps 1, 3, 4, 5: stop tools, hold, revoke the given credentials, audit. A new incident re-binds the hold. */
  raiseIncident(executionId: string, kind: string, detail: Record<string, unknown> = {}, o: { credentials?: readonly string[]; now?: Date } = {}): Promise<SafetyState> {
    const now = o.now ?? new Date(), credentials = o.credentials ?? [];
    return withTx(this.#pool, async (c) => {
      await this.#lock(c, executionId, now);
      const seq = await this.#event(c, executionId, 'SECURITY_INCIDENT', { kind, ...detail, revoked: credentials.length }, now);
      for (const cred of credentials) {
        await c.query('INSERT INTO revoked_credentials VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [cred, executionId, seq, now]);
      }
      await c.query('UPDATE execution_safety SET security_hold = true, hold_incident_seq = $2, updated_at = $3 WHERE execution_id = $1', [executionId, seq, now]);
      return this.#read(c, executionId);
    });
  }

  meterFailure(executionId: string, reason: string, now = new Date()): Promise<SafetyState> {
    return withTx(this.#pool, async (c) => {
      await this.#lock(c, executionId, now);
      await this.#event(c, executionId, 'METER_FAILURE', { reason }, now);
      await c.query('UPDATE execution_safety SET meter_paused = true, updated_at = $2 WHERE execution_id = $1', [executionId, now]);
      return this.#read(c, executionId);
    });
  }

  /** Clears the meter pause only (never a security hold), and only on a healthy meter reading. */
  async meterRecovered(executionId: string, health: MeterHealth, now = new Date()): Promise<SafetyState | FactoryError> {
    if (health?.healthy !== true) return factoryError('METER_UNHEALTHY', 'conflict', 'the meter must be healthy before the pause is cleared', [{ field: 'health', reason: JSON.stringify(health) }]);
    return withTx(this.#pool, async (c) => {
      const row = await this.#lock(c, executionId, now);
      if (row.meter_paused) {
        await this.#event(c, executionId, 'METER_RECOVERED', { checked_at: health.checked_at }, now);
        await c.query('UPDATE execution_safety SET meter_paused = false, updated_at = $2 WHERE execution_id = $1', [executionId, now]);
      }
      return this.#read(c, executionId);
    });
  }

  /** §33.7 step 8: a verified human security clearance for the latest incident, used once. Refusals are audited. */
  async resumeAfterIncident(executionId: string, clearance: unknown, now = new Date()): Promise<SafetyState | FactoryError> {
    const before = await this.#read(this.#pool, executionId);
    if (!before.security_hold) return before;
    const incidentSeq = before.hold_incident_seq!;
    let verdict: ClearanceVerdict;
    try { verdict = await this.#verify(clearance, { executionId, incidentSeq }); } catch (e) { verdict = { ok: false, reason: `verifier error: ${(e as Error).message}` }; }
    return withTx(this.#pool, async (c) => {
      const row = await this.#lock(c, executionId, now);
      let refusal: string | null = null;
      if (!row.security_hold) return this.#read(c, executionId);
      if (Number(row.hold_incident_seq) !== incidentSeq) refusal = `a newer incident (#${row.hold_incident_seq}) was raised after the clearance was checked for #${incidentSeq}`;
      else if (!verdict.ok) refusal = verdict.reason;
      else {
        const used = await c.query('INSERT INTO used_clearances VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING', [verdict.clearance_id, executionId, incidentSeq, verdict.approver, now]);
        if (used.rowCount === 0) refusal = `clearance ${verdict.clearance_id} was already used`;
      }
      if (refusal !== null || !verdict.ok) {
        await this.#event(c, executionId, 'RESUME_REFUSED', { incident_seq: incidentSeq, reason: refusal }, now);
        return factoryError('CLEARANCE_REFUSED', 'authorization', 'resume after a security incident needs a verified human security clearance', [{ field: 'clearance', reason: refusal ?? 'refused' }]);
      }
      await this.#event(c, executionId, 'SECURITY_CLEARANCE', { incident_seq: incidentSeq, clearance_id: verdict.clearance_id, approver: verdict.approver }, now);
      await c.query('UPDATE execution_safety SET security_hold = false, updated_at = $2 WHERE execution_id = $1', [executionId, now]);
      return this.#read(c, executionId);
    });
  }

  state(executionId: string): Promise<SafetyState> { return this.#read(this.#pool, executionId); }

  /** ToolGate: checked by the runner before every command. Fail closed when the state cannot be read. */
  async assertToolsEnabled(executionId: string): Promise<FactoryError | null> {
    let s: SafetyState;
    try { s = await this.#read(this.#pool, executionId); } catch (e) {
      return factoryError('SAFETY_STATE_UNAVAILABLE', 'infrastructure', 'execution safety state unreadable: tools stay stopped', [{ field: 'execution_safety', reason: (e as Error).message }], true);
    }
    if (s.security_hold) return factoryError('EXECUTION_SECURITY_HOLD', 'conflict', 'execution is on security hold', [{ field: 'execution_id', reason: `incident #${s.hold_incident_seq}` }]);
    if (s.meter_paused) return factoryError('EXECUTION_PAUSED', 'conflict', 'execution is paused (meter failure)', [{ field: 'execution_id', reason: 'meter' }]);
    return null;
  }

  async isRevoked(credentialId: string): Promise<boolean> {
    return (await this.#pool.query('SELECT 1 FROM revoked_credentials WHERE credential_id = $1', [credentialId])).rowCount === 1;
  }

  async events(executionId: string): Promise<{ seq: number; type: string; detail: Record<string, unknown>; at: Date }[]> {
    return (await this.#pool.query('SELECT seq, type, detail, at FROM safety_events WHERE execution_id = $1 ORDER BY seq', [executionId])).rows;
  }
}
