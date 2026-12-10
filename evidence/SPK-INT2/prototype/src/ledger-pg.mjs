// SPK-INT2 spike prototype — the atomic budget ledger on Postgres (V2.1 §32). Disposable evidence code (D-002).
// Same API and rules as src/ledger.mjs (SQLite), but async. Every state change runs in one transaction; the budget row is
// locked with SELECT ... FOR UPDATE, which serialises all reservers of one execution across processes.
// Fail-closed: if the database is unreachable, reserve() rejects and the caller must not call the provider.
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { costMicro } from './ledger.mjs';

pg.types.setTypeParser(20, (v) => Number(v));             // bigint → number (micro-USD stays far below 2^53)
export const DDL = readFileSync(new URL('../sql/postgres.sql', import.meta.url), 'utf8');
const err = (code, reason, details = {}) => ({ ok: false, error: { code, category: 'budget', retryable: false, reason, ...details } });
const iso = (d) => d.toISOString();

export class PgLedger {
  /** conn = pg connection config; schema = search_path for this ledger (one schema per test) */
  constructor(conn, { schema = 'public', telemetry = () => {}, max = 4 } = {}) {
    this.pool = new pg.Pool({ ...conn, max, options: `-c search_path=${schema}`, connectionTimeoutMillis: 3000 });
    this.pool.on('error', () => {});                       // idle-client errors surface on the next query instead
    this.telemetry = telemetry;
  }
  close() { return this.pool.end(); }
  async #tx(fn) {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const r = await fn(c);
      await c.query('COMMIT');
      return r;
    } catch (e) { try { await c.query('ROLLBACK'); } catch {} throw e; }
    finally { c.release(); }
  }
  #event(c, eventId, executionId, reservationId, type, payload, at) {
    return c.query('INSERT INTO ledger_events (event_id, execution_id, reservation_id, type, payload, at) VALUES ($1,$2,$3,$4,$5,$6)',
      [eventId, executionId, reservationId, type, JSON.stringify(payload), at]);
  }
  #emit(ev) { try { this.telemetry(ev); } catch { /* telemetry outage: ledger already committed */ } }
  async #one(c, sql, args) { return (await c.query(sql, args)).rows[0]; }

  async addPricing(p) {
    await this.pool.query('INSERT INTO pricing VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)', [p.provider_id, p.model_id, p.pricing_version, p.currency ?? 'USD',
      p.input_micro_per_mtok, p.output_micro_per_mtok, p.cached_input_micro_per_mtok, p.effective_from, p.effective_until ?? null, p.source]);
  }
  async openBudget(b) {
    await this.pool.query(`INSERT INTO budgets (execution_id, organization_id, project_id, job_id, task_id, pricing_version, max_cost_micro,
      max_input_tokens, max_output_tokens, max_requests, max_retry_cost_micro) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [b.execution_id, b.organization_id, b.project_id, b.job_id, b.task_id, b.pricing_version, b.max_cost_micro,
        b.max_input_tokens, b.max_output_tokens, b.max_requests, b.max_retry_cost_micro]);
  }
  async state(executionId) { return (await this.pool.query('SELECT * FROM budgets WHERE execution_id=$1', [executionId])).rows[0]; }
  async reservation(id) { return (await this.pool.query('SELECT * FROM reservations WHERE reservation_id=$1', [id])).rows[0]; }

  /** r = { reservation_id, execution_id, agent_id, provider_id, model_id, est_input, est_output, is_retry, ttl_sec } */
  async reserve(r, now = new Date()) {
    const res = await this.#tx(async (c) => {
      const b = await this.#one(c, 'SELECT * FROM budgets WHERE execution_id=$1 FOR UPDATE', [r.execution_id]);
      const existing = await this.#one(c, 'SELECT * FROM reservations WHERE reservation_id=$1', [r.reservation_id]);
      if (existing) {
        if (existing.execution_id !== r.execution_id) return err('RESERVATION_ID_CONFLICT', 'reservation_id used by another execution');
        return { ok: true, idempotent: true, reservation: existing };
      }
      if (!b) return err('BUDGET_UNKNOWN', 'no budget for execution');
      if (b.status !== 'ACTIVE') return err('BUDGET_PAUSED', `budget ${b.status}: ${b.pause_reason ?? ''}`);
      const p = await this.#one(c, 'SELECT * FROM pricing WHERE provider_id=$1 AND model_id=$2 AND pricing_version=$3', [r.provider_id, r.model_id, b.pricing_version]);
      if (!p) return err('PRICING_UNKNOWN', `no price for ${r.provider_id}/${r.model_id} in ${b.pricing_version}`);
      const est = costMicro(p, r.est_input, r.est_output);
      const checks = [
        ['max_cost_usd', b.consumed_cost_micro + b.reserved_cost_micro + est, b.max_cost_micro],
        ['max_input_tokens', b.consumed_input + b.reserved_input + r.est_input, b.max_input_tokens],
        ['max_output_tokens', b.consumed_output + b.reserved_output + r.est_output, b.max_output_tokens],
        ['max_provider_requests', b.requests + 1, b.max_requests],
      ];
      if (r.is_retry) {
        const heldRetry = (await this.#one(c, `SELECT COALESCE(SUM(reserved_cost_micro),0)::bigint s FROM reservations WHERE execution_id=$1 AND is_retry AND status IN ('ACTIVE','RECONCILIATION_REQUIRED')`, [r.execution_id])).s;
        checks.push(['max_retry_cost_usd', b.retry_cost_micro + heldRetry + est, b.max_retry_cost_micro]);
      }
      const over = checks.filter(([, v, max]) => v > max);
      if (over.length) return err('BUDGET_EXCEEDED', 'reservation would exceed a hard limit', { limits: over.map(([n, v, m]) => ({ limit: n, would_be: v, max: m })) });
      const expires = new Date(now.getTime() + (r.ttl_sec ?? 600) * 1000);
      await c.query(`INSERT INTO reservations (reservation_id, execution_id, agent_id, provider_id, model_id, is_retry, reserved_input, reserved_output,
        reserved_cost_micro, pricing_version, created_at, expires_at, status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'ACTIVE')`,
        [r.reservation_id, r.execution_id, r.agent_id, r.provider_id, r.model_id, !!r.is_retry, r.est_input, r.est_output, est, b.pricing_version, iso(now), iso(expires)]);
      await c.query(`UPDATE budgets SET reserved_cost_micro=reserved_cost_micro+$1, reserved_input=reserved_input+$2, reserved_output=reserved_output+$3,
        requests=requests+1 WHERE execution_id=$4`, [est, r.est_input, r.est_output, r.execution_id]);
      await this.#event(c, `reserve:${r.reservation_id}`, r.execution_id, r.reservation_id, 'RESERVED', { est_cost_micro: est, est_input: r.est_input, est_output: r.est_output, is_retry: !!r.is_retry }, iso(now));
      return { ok: true, idempotent: false, reservation: await this.#one(c, 'SELECT * FROM reservations WHERE reservation_id=$1', [r.reservation_id]) };
    });
    if (res.ok && !res.idempotent) this.#emit({ type: 'RESERVED', reservation_id: r.reservation_id });
    return res;
  }

  /** Lock order: budget row, then reservation row. */
  async #lockReservation(c, reservationId) {
    const peek = await this.#one(c, 'SELECT execution_id FROM reservations WHERE reservation_id=$1', [reservationId]);
    if (!peek) return null;
    await c.query('SELECT 1 FROM budgets WHERE execution_id=$1 FOR UPDATE', [peek.execution_id]);
    return this.#one(c, 'SELECT * FROM reservations WHERE reservation_id=$1 FOR UPDATE', [reservationId]);
  }

  /** usage = { input, output, cached }; eventId makes provider-usage delivery idempotent */
  async consume(reservationId, usage, eventId, now = new Date(), { assumed = false } = {}) {
    const res = await this.#tx(async (c) => {
      const rv = await this.#lockReservation(c, reservationId);
      if (await this.#one(c, 'SELECT 1 FROM ledger_events WHERE event_id=$1', [eventId])) return { ok: true, idempotent: true };
      if (!rv) return err('RESERVATION_UNKNOWN', 'no such reservation');
      if (!['ACTIVE', 'RECONCILIATION_REQUIRED'].includes(rv.status)) return err('RESERVATION_NOT_ACTIVE', `status ${rv.status}`);
      const p = await this.#one(c, 'SELECT * FROM pricing WHERE provider_id=$1 AND model_id=$2 AND pricing_version=$3', [rv.provider_id, rv.model_id, rv.pricing_version]);
      const actual = costMicro(p, usage.input, usage.output, usage.cached ?? 0);
      await c.query(`UPDATE budgets SET reserved_cost_micro=reserved_cost_micro-$1, reserved_input=reserved_input-$2, reserved_output=reserved_output-$3,
        consumed_cost_micro=consumed_cost_micro+$4, consumed_input=consumed_input+$5, consumed_output=consumed_output+$6,
        retry_cost_micro=retry_cost_micro+$7 WHERE execution_id=$8`,
        [rv.reserved_cost_micro, rv.reserved_input, rv.reserved_output, actual, usage.input, usage.output, rv.is_retry ? actual : 0, rv.execution_id]);
      await c.query(`UPDATE reservations SET status='CONSUMED', actual_input=$1, actual_output=$2, actual_cached=$3, actual_cost_micro=$4 WHERE reservation_id=$5`,
        [usage.input, usage.output, usage.cached ?? 0, actual, reservationId]);
      await this.#event(c, eventId, rv.execution_id, reservationId, assumed ? 'CONSUMED_ASSUMED' : 'CONSUMED',
        { actual_cost_micro: actual, reserved_cost_micro: rv.reserved_cost_micro, delta_micro: actual - rv.reserved_cost_micro, usage }, iso(now));
      const b = await this.#one(c, 'SELECT * FROM budgets WHERE execution_id=$1', [rv.execution_id]);
      const breached = b.consumed_cost_micro > b.max_cost_micro || b.consumed_input > b.max_input_tokens || b.consumed_output > b.max_output_tokens
        || b.retry_cost_micro > b.max_retry_cost_micro;
      if (breached && b.status === 'ACTIVE') {
        await c.query(`UPDATE budgets SET status='PAUSED', pause_reason='HARD_LIMIT_EXCEEDED_BY_ACTUAL_USAGE' WHERE execution_id=$1`, [rv.execution_id]);
        await this.#event(c, `pause:${eventId}`, rv.execution_id, reservationId, 'PAUSED', { reason: 'HARD_LIMIT_EXCEEDED_BY_ACTUAL_USAGE' }, iso(now));
      }
      return { ok: true, idempotent: false, actual_cost_micro: actual };
    });
    if (res.ok && !res.idempotent) this.#emit({ type: 'CONSUMED', reservation_id: reservationId });
    return res;
  }

  async release(reservationId, eventId, now = new Date()) {
    return this.#tx(async (c) => {
      const rv = await this.#lockReservation(c, reservationId);
      if (await this.#one(c, 'SELECT 1 FROM ledger_events WHERE event_id=$1', [eventId])) return { ok: true, idempotent: true };
      if (!rv || rv.status !== 'ACTIVE') return err('RESERVATION_NOT_ACTIVE', `status ${rv?.status}`);
      await c.query(`UPDATE budgets SET reserved_cost_micro=reserved_cost_micro-$1, reserved_input=reserved_input-$2, reserved_output=reserved_output-$3,
        requests=requests-1 WHERE execution_id=$4`, [rv.reserved_cost_micro, rv.reserved_input, rv.reserved_output, rv.execution_id]);
      await c.query(`UPDATE reservations SET status='RELEASED' WHERE reservation_id=$1`, [reservationId]);
      await this.#event(c, eventId, rv.execution_id, reservationId, 'RELEASED', {}, iso(now));
      return { ok: true, idempotent: false };
    });
  }

  /** TTL sweep (V2.1 §32.2, §32.6): an expired ACTIVE reservation keeps its hold and waits for usage. */
  async expireStale(now = new Date()) {
    return this.#tx(async (c) => {
      const { rows } = await c.query(`UPDATE reservations SET status='RECONCILIATION_REQUIRED' WHERE status='ACTIVE' AND expires_at <= $1
        RETURNING reservation_id, execution_id`, [iso(now)]);
      for (const r of rows) await this.#event(c, `expire:${r.reservation_id}`, r.execution_id, r.reservation_id, 'RECONCILIATION_REQUIRED', { hold_kept: true }, iso(now));
      return rows.map((r) => r.reservation_id);
    });
  }

  /** No usage ever arrived: settle fail-safe at the reserved amount (assume it was spent). */
  async settleUnknown(reservationId, now = new Date()) {
    const rv = await this.reservation(reservationId);
    if (!rv || rv.status !== 'RECONCILIATION_REQUIRED') return err('RESERVATION_NOT_PENDING', `status ${rv?.status}`);
    return this.consume(reservationId, { input: rv.reserved_input, output: rv.reserved_output, cached: 0 }, `settle:${reservationId}`, now, { assumed: true });
  }

  /** Meter/telemetry of the provider is unreadable → fail-safe pause (pause_on_meter_failure). */
  async meterFailure(executionId, reason, now = new Date()) {
    return this.#tx(async (c) => {
      await c.query(`UPDATE budgets SET status='PAUSED', pause_reason=$1 WHERE execution_id=$2 AND status='ACTIVE'`, [`METER_FAILURE: ${reason}`, executionId]);
      await this.#event(c, `meter:${executionId}:${now.getTime()}`, executionId, null, 'PAUSED', { reason: 'METER_FAILURE', detail: reason }, iso(now));
      return { ok: true };
    });
  }
}

/** Repository lease with a fencing token (V2.1 §34.1, GAP-027). */
export class PgLease {
  constructor(pool) { this.pool = pool; }
  async acquire(repo, holder, ttlSec) {
    await this.pool.query('INSERT INTO repo_leases (repository_id) VALUES ($1) ON CONFLICT DO NOTHING', [repo]);
    const { rows } = await this.pool.query(`UPDATE repo_leases SET holder=$2, fencing_token=fencing_token+1, expires_at=now() + make_interval(secs => $3)
      WHERE repository_id=$1 AND (holder IS NULL OR expires_at < now()) RETURNING fencing_token`, [repo, holder, ttlSec]);
    return rows[0]?.fencing_token ?? null;
  }
  async renew(repo, holder, token, ttlSec) {
    const { rowCount } = await this.pool.query(`UPDATE repo_leases SET expires_at=now() + make_interval(secs => $4)
      WHERE repository_id=$1 AND holder=$2 AND fencing_token=$3 AND expires_at >= now()`, [repo, holder, token, ttlSec]);
    return rowCount === 1;
  }
  /** A write is committed only if the caller's token is still the current one, checked in the same transaction. */
  async fencedWrite(repo, holder, token, what) {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const cur = (await c.query('SELECT holder, fencing_token, expires_at >= now() AS live FROM repo_leases WHERE repository_id=$1 FOR UPDATE', [repo])).rows[0];
      if (!cur || cur.fencing_token !== token || cur.holder !== holder || !cur.live) { await c.query('ROLLBACK'); return { ok: false, code: 'FENCED_OUT', current_token: cur?.fencing_token }; }
      await c.query('INSERT INTO fenced_writes (repository_id, fencing_token, holder, what, at) VALUES ($1,$2,$3,$4,now())', [repo, token, holder, what]);
      await c.query('COMMIT');
      return { ok: true };
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
  }
}
