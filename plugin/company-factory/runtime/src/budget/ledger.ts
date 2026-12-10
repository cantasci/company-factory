// Atomic budget ledger (V2.1 §32). Promoted from SPK-INT2 (Postgres run 2026-12-08: 17/17 + negative control).
// Every state change is one transaction that locks the budget row (SELECT … FOR UPDATE), so reservers of one execution are
// serialised across processes. Fail-closed: if the database is unreachable, reserve() rejects and the caller must not call
// the provider (guardrail factory.budget.allow_unreserved_requests = false).
import type pg from 'pg';
import { withTx } from '../store/db.ts';
import { factoryError, type FactoryError } from '../contract/errors.ts';

export interface Pricing {
  provider_id: string; model_id: string; pricing_version: string; currency?: string;
  input_micro_per_mtok: number; output_micro_per_mtok: number; cached_input_micro_per_mtok: number;
  effective_from: string; effective_until?: string | null; source: string;
}
export interface BudgetLimits {
  execution_id: string; organization_id: string; project_id: string; job_id: string; task_id: string; pricing_version: string;
  max_cost_micro: number; max_input_tokens: number; max_output_tokens: number; max_requests: number; max_retry_cost_micro: number;
}
export interface BudgetState extends BudgetLimits {
  reserved_cost_micro: number; reserved_input: number; reserved_output: number;
  consumed_cost_micro: number; consumed_input: number; consumed_output: number;
  requests: number; retry_cost_micro: number; status: 'ACTIVE' | 'PAUSED' | 'CLOSED'; pause_reason: string | null;
}
export interface Reservation {
  reservation_id: string; execution_id: string; agent_id: string; provider_id: string; model_id: string; is_retry: boolean;
  reserved_input: number; reserved_output: number; reserved_cost_micro: number; pricing_version: string;
  created_at: Date; expires_at: Date; status: 'ACTIVE' | 'CONSUMED' | 'RELEASED' | 'EXPIRED' | 'RECONCILIATION_REQUIRED';
  actual_input: number | null; actual_output: number | null; actual_cached: number | null; actual_cost_micro: number | null;
}
export interface ReserveRequest {
  reservation_id: string; execution_id: string; agent_id: string; provider_id: string; model_id: string;
  est_input: number; est_output: number; is_retry?: boolean; ttl_sec?: number;
}
export interface Usage { input: number; output: number; cached?: number }
export type LedgerEvent = { type: 'RESERVED' | 'CONSUMED'; reservation_id: string };

type Ok<T> = { ok: true } & T;
const budgetError = (code: string, message: string, details: { field: string; reason: string }[] = []): FactoryError =>
  factoryError(code, 'budget', message, details);

export function costMicro(p: Pick<Pricing, 'input_micro_per_mtok' | 'output_micro_per_mtok' | 'cached_input_micro_per_mtok'>, input: number, output: number, cached = 0): number {
  const uncached = Math.max(0, input - cached);
  return Math.ceil((uncached * p.input_micro_per_mtok + cached * p.cached_input_micro_per_mtok + output * p.output_micro_per_mtok) / 1_000_000);
}

async function one<T extends pg.QueryResultRow>(c: pg.PoolClient | pg.Pool, sql: string, args: unknown[]): Promise<T | undefined> {
  return (await c.query<T>(sql, args)).rows[0];
}

export class Ledger {
  readonly pool: pg.Pool;
  readonly #telemetry: (ev: LedgerEvent) => void;
  constructor(pool: pg.Pool, { telemetry = () => {} }: { telemetry?: (ev: LedgerEvent) => void } = {}) {
    this.pool = pool;
    this.#telemetry = telemetry;
  }
  #emit(ev: LedgerEvent) { try { this.#telemetry(ev); } catch { /* telemetry outage: the ledger already committed */ } }
  #event(c: pg.PoolClient, eventId: string, executionId: string, reservationId: string | null, type: string, payload: unknown, at: Date) {
    return c.query('INSERT INTO ledger_events (event_id, execution_id, reservation_id, type, payload, at) VALUES ($1,$2,$3,$4,$5,$6)',
      [eventId, executionId, reservationId, type, JSON.stringify(payload), at.toISOString()]);
  }

  async addPricing(p: Pricing): Promise<void> {
    await this.pool.query('INSERT INTO pricing VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)', [p.provider_id, p.model_id, p.pricing_version, p.currency ?? 'USD',
      p.input_micro_per_mtok, p.output_micro_per_mtok, p.cached_input_micro_per_mtok, p.effective_from, p.effective_until ?? null, p.source]);
  }
  async openBudget(b: BudgetLimits): Promise<void> {
    await this.pool.query(`INSERT INTO budgets (execution_id, organization_id, project_id, job_id, task_id, pricing_version, max_cost_micro,
      max_input_tokens, max_output_tokens, max_requests, max_retry_cost_micro) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [b.execution_id, b.organization_id, b.project_id, b.job_id, b.task_id, b.pricing_version, b.max_cost_micro,
        b.max_input_tokens, b.max_output_tokens, b.max_requests, b.max_retry_cost_micro]);
  }
  state(executionId: string) { return one<BudgetState>(this.pool, 'SELECT * FROM budgets WHERE execution_id=$1', [executionId]); }
  reservation(id: string) { return one<Reservation>(this.pool, 'SELECT * FROM reservations WHERE reservation_id=$1', [id]); }

  async reserve(r: ReserveRequest, now = new Date()): Promise<Ok<{ idempotent: boolean; reservation: Reservation }> | FactoryError> {
    const res = await withTx(this.pool, async (c) => {
      const b = await one<BudgetState>(c, 'SELECT * FROM budgets WHERE execution_id=$1 FOR UPDATE', [r.execution_id]);
      const existing = await one<Reservation>(c, 'SELECT * FROM reservations WHERE reservation_id=$1', [r.reservation_id]);
      if (existing) {
        if (existing.execution_id !== r.execution_id) return budgetError('RESERVATION_ID_CONFLICT', 'reservation_id used by another execution');
        return { ok: true as const, idempotent: true, reservation: existing };
      }
      if (!b) return budgetError('BUDGET_UNKNOWN', 'no budget for execution');
      if (b.status !== 'ACTIVE') return budgetError('BUDGET_PAUSED', `budget ${b.status}: ${b.pause_reason ?? ''}`);
      const p = await one<Pricing>(c, 'SELECT * FROM pricing WHERE provider_id=$1 AND model_id=$2 AND pricing_version=$3', [r.provider_id, r.model_id, b.pricing_version]);
      if (!p) return budgetError('PRICING_UNKNOWN', `no price for ${r.provider_id}/${r.model_id} in ${b.pricing_version}`);
      const est = costMicro(p, r.est_input, r.est_output);
      const checks: [string, number, number][] = [
        ['max_cost_usd', b.consumed_cost_micro + b.reserved_cost_micro + est, b.max_cost_micro],
        ['max_input_tokens', b.consumed_input + b.reserved_input + r.est_input, b.max_input_tokens],
        ['max_output_tokens', b.consumed_output + b.reserved_output + r.est_output, b.max_output_tokens],
        ['max_provider_requests', b.requests + 1, b.max_requests],
      ];
      if (r.is_retry) {
        const held = (await one<{ s: number }>(c, `SELECT COALESCE(SUM(reserved_cost_micro),0)::bigint s FROM reservations
          WHERE execution_id=$1 AND is_retry AND status IN ('ACTIVE','RECONCILIATION_REQUIRED')`, [r.execution_id]))!.s;
        checks.push(['max_retry_cost_usd', b.retry_cost_micro + held + est, b.max_retry_cost_micro]);
      }
      const over = checks.filter(([, v, max]) => v > max);
      if (over.length) return budgetError('BUDGET_EXCEEDED', 'reservation would exceed a hard limit',
        over.map(([n, v, m]) => ({ field: n, reason: `would be ${v}, max ${m}` })));
      const expires = new Date(now.getTime() + (r.ttl_sec ?? 600) * 1000);
      await c.query(`INSERT INTO reservations (reservation_id, execution_id, agent_id, provider_id, model_id, is_retry, reserved_input, reserved_output,
        reserved_cost_micro, pricing_version, created_at, expires_at, status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'ACTIVE')`,
        [r.reservation_id, r.execution_id, r.agent_id, r.provider_id, r.model_id, !!r.is_retry, r.est_input, r.est_output, est, b.pricing_version,
          now.toISOString(), expires.toISOString()]);
      await c.query(`UPDATE budgets SET reserved_cost_micro=reserved_cost_micro+$1, reserved_input=reserved_input+$2, reserved_output=reserved_output+$3,
        requests=requests+1 WHERE execution_id=$4`, [est, r.est_input, r.est_output, r.execution_id]);
      await this.#event(c, `reserve:${r.reservation_id}`, r.execution_id, r.reservation_id, 'RESERVED',
        { est_cost_micro: est, est_input: r.est_input, est_output: r.est_output, is_retry: !!r.is_retry }, now);
      return { ok: true as const, idempotent: false, reservation: (await one<Reservation>(c, 'SELECT * FROM reservations WHERE reservation_id=$1', [r.reservation_id]))! };
    });
    if (res.ok && !res.idempotent) this.#emit({ type: 'RESERVED', reservation_id: r.reservation_id });
    return res;
  }

  /** Lock order: budget row, then reservation row (no lock cycles). */
  async #lockReservation(c: pg.PoolClient, reservationId: string): Promise<Reservation | undefined> {
    const peek = await one<{ execution_id: string }>(c, 'SELECT execution_id FROM reservations WHERE reservation_id=$1', [reservationId]);
    if (!peek) return undefined;
    await c.query('SELECT 1 FROM budgets WHERE execution_id=$1 FOR UPDATE', [peek.execution_id]);
    return one<Reservation>(c, 'SELECT * FROM reservations WHERE reservation_id=$1 FOR UPDATE', [reservationId]);
  }

  /** Book actual provider usage. eventId makes delivery idempotent (the same usage event is counted once). */
  async consume(reservationId: string, usage: Usage, eventId: string, now = new Date(), { assumed = false } = {}):
    Promise<Ok<{ idempotent: boolean; actual_cost_micro?: number }> | FactoryError> {
    const res = await withTx(this.pool, async (c) => {
      const rv = await this.#lockReservation(c, reservationId);
      if (await one(c, 'SELECT 1 FROM ledger_events WHERE event_id=$1', [eventId])) return { ok: true as const, idempotent: true };
      if (!rv) return budgetError('RESERVATION_UNKNOWN', 'no such reservation');
      if (rv.status !== 'ACTIVE' && rv.status !== 'RECONCILIATION_REQUIRED') return budgetError('RESERVATION_NOT_ACTIVE', `status ${rv.status}`);
      const p = (await one<Pricing>(c, 'SELECT * FROM pricing WHERE provider_id=$1 AND model_id=$2 AND pricing_version=$3', [rv.provider_id, rv.model_id, rv.pricing_version]))!;
      const actual = costMicro(p, usage.input, usage.output, usage.cached ?? 0);
      await c.query(`UPDATE budgets SET reserved_cost_micro=reserved_cost_micro-$1, reserved_input=reserved_input-$2, reserved_output=reserved_output-$3,
        consumed_cost_micro=consumed_cost_micro+$4, consumed_input=consumed_input+$5, consumed_output=consumed_output+$6,
        retry_cost_micro=retry_cost_micro+$7 WHERE execution_id=$8`,
        [rv.reserved_cost_micro, rv.reserved_input, rv.reserved_output, actual, usage.input, usage.output, rv.is_retry ? actual : 0, rv.execution_id]);
      await c.query(`UPDATE reservations SET status='CONSUMED', actual_input=$1, actual_output=$2, actual_cached=$3, actual_cost_micro=$4 WHERE reservation_id=$5`,
        [usage.input, usage.output, usage.cached ?? 0, actual, reservationId]);
      await this.#event(c, eventId, rv.execution_id, reservationId, assumed ? 'CONSUMED_ASSUMED' : 'CONSUMED',
        { actual_cost_micro: actual, reserved_cost_micro: rv.reserved_cost_micro, delta_micro: actual - rv.reserved_cost_micro, usage }, now);
      const b = (await one<BudgetState>(c, 'SELECT * FROM budgets WHERE execution_id=$1', [rv.execution_id]))!;
      const breached = b.consumed_cost_micro > b.max_cost_micro || b.consumed_input > b.max_input_tokens
        || b.consumed_output > b.max_output_tokens || b.retry_cost_micro > b.max_retry_cost_micro;
      if (breached && b.status === 'ACTIVE') {
        await c.query(`UPDATE budgets SET status='PAUSED', pause_reason='HARD_LIMIT_EXCEEDED_BY_ACTUAL_USAGE' WHERE execution_id=$1`, [rv.execution_id]);
        await this.#event(c, `pause:${eventId}`, rv.execution_id, reservationId, 'PAUSED', { reason: 'HARD_LIMIT_EXCEEDED_BY_ACTUAL_USAGE' }, now);
      }
      return { ok: true as const, idempotent: false, actual_cost_micro: actual };
    });
    if (res.ok && !res.idempotent) this.#emit({ type: 'CONSUMED', reservation_id: reservationId });
    return res;
  }

  async release(reservationId: string, eventId: string, now = new Date()): Promise<Ok<{ idempotent: boolean }> | FactoryError> {
    return withTx(this.pool, async (c) => {
      const rv = await this.#lockReservation(c, reservationId);
      if (await one(c, 'SELECT 1 FROM ledger_events WHERE event_id=$1', [eventId])) return { ok: true as const, idempotent: true };
      if (!rv || rv.status !== 'ACTIVE') return budgetError('RESERVATION_NOT_ACTIVE', `status ${rv?.status}`);
      await c.query(`UPDATE budgets SET reserved_cost_micro=reserved_cost_micro-$1, reserved_input=reserved_input-$2, reserved_output=reserved_output-$3,
        requests=requests-1 WHERE execution_id=$4`, [rv.reserved_cost_micro, rv.reserved_input, rv.reserved_output, rv.execution_id]);
      await c.query(`UPDATE reservations SET status='RELEASED' WHERE reservation_id=$1`, [reservationId]);
      await this.#event(c, eventId, rv.execution_id, reservationId, 'RELEASED', {}, now);
      return { ok: true as const, idempotent: false };
    });
  }

  /** TTL sweep (V2.1 §32.2, §32.6): an expired ACTIVE reservation keeps its hold and waits for usage. */
  async expireStale(now = new Date()): Promise<string[]> {
    return withTx(this.pool, async (c) => {
      const { rows } = await c.query<{ reservation_id: string; execution_id: string }>(`UPDATE reservations SET status='RECONCILIATION_REQUIRED'
        WHERE status='ACTIVE' AND expires_at <= $1 RETURNING reservation_id, execution_id`, [now.toISOString()]);
      for (const r of rows) await this.#event(c, `expire:${r.reservation_id}`, r.execution_id, r.reservation_id, 'RECONCILIATION_REQUIRED', { hold_kept: true }, now);
      return rows.map((r) => r.reservation_id);
    });
  }

  /** No usage ever arrived: settle fail-safe at the reserved amount (assume it was spent). */
  async settleUnknown(reservationId: string, now = new Date()) {
    const rv = await this.reservation(reservationId);
    if (!rv || rv.status !== 'RECONCILIATION_REQUIRED') return budgetError('RESERVATION_NOT_PENDING', `status ${rv?.status}`);
    return this.consume(reservationId, { input: rv.reserved_input, output: rv.reserved_output, cached: 0 }, `settle:${reservationId}`, now, { assumed: true });
  }

  /** The provider meter/telemetry is unreadable → fail-safe pause (V2.1 §32.6). */
  async meterFailure(executionId: string, reason: string, now = new Date()): Promise<void> {
    await withTx(this.pool, async (c) => {
      await c.query(`UPDATE budgets SET status='PAUSED', pause_reason=$1 WHERE execution_id=$2 AND status='ACTIVE'`, [`METER_FAILURE: ${reason}`, executionId]);
      await this.#event(c, `meter:${executionId}:${now.getTime()}`, executionId, null, 'PAUSED', { reason: 'METER_FAILURE', detail: reason }, now);
    });
  }
}
