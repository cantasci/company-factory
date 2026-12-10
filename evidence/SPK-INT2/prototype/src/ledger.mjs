// SPK-INT2 spike prototype — atomic budget ledger (V2.1 §32). Disposable evidence code (D-002).
// Every state change runs in one BEGIN IMMEDIATE transaction on a durable store; nothing is kept in memory only.
// Fail-closed: if the store cannot be opened or written, reserve() throws and the caller must not call the provider.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

const DDL = readFileSync(new URL('../sql/sqlite.sql', import.meta.url), 'utf8');
const err = (code, reason, details = {}) => ({ ok: false, error: { code, category: 'budget', retryable: false, reason, ...details } });

export function costMicro(p, input, output, cached = 0) {
  const uncached = Math.max(0, input - cached);
  return Math.ceil((uncached * p.input_micro_per_mtok + cached * p.cached_input_micro_per_mtok + output * p.output_micro_per_mtok) / 1_000_000);
}

export class Ledger {
  constructor(path, { telemetry = () => {} } = {}) {
    this.db = new DatabaseSync(path);       // throws if the path is unusable → fail-closed
    this.db.exec(DDL);
    this.telemetry = telemetry;              // independent sink (V2.1 §32.1); its failure never affects the ledger
  }
  #tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.db.exec('COMMIT'); return r; }
    catch (e) { try { this.db.exec('ROLLBACK'); } catch {} throw e; }
  }
  #event(eventId, executionId, reservationId, type, payload, now) {
    this.db.prepare('INSERT INTO ledger_events (event_id, execution_id, reservation_id, type, payload, at) VALUES (?,?,?,?,?,?)')
      .run(eventId, executionId, reservationId, type, JSON.stringify(payload), now);
  }
  #emit(ev) { try { this.telemetry(ev); } catch { /* telemetry outage: ledger already committed */ } }

  addPricing(p) {
    this.db.prepare(`INSERT INTO pricing VALUES (?,?,?,?,?,?,?,?,?,?)`).run(p.provider_id, p.model_id, p.pricing_version, p.currency ?? 'USD',
      p.input_micro_per_mtok, p.output_micro_per_mtok, p.cached_input_micro_per_mtok, p.effective_from, p.effective_until ?? null, p.source);
  }
  openBudget(b) {
    this.db.prepare(`INSERT INTO budgets (execution_id, organization_id, project_id, job_id, task_id, pricing_version, max_cost_micro,
      max_input_tokens, max_output_tokens, max_requests, max_retry_cost_micro) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(b.execution_id, b.organization_id, b.project_id, b.job_id, b.task_id, b.pricing_version, b.max_cost_micro,
        b.max_input_tokens, b.max_output_tokens, b.max_requests, b.max_retry_cost_micro);
  }
  state(executionId) { return this.db.prepare('SELECT * FROM budgets WHERE execution_id=?').get(executionId); }
  reservation(id) { return this.db.prepare('SELECT * FROM reservations WHERE reservation_id=?').get(id); }

  /** r = { reservation_id, execution_id, agent_id, provider_id, model_id, est_input, est_output, is_retry, ttl_sec } */
  reserve(r, now = new Date()) {
    const nowIso = now.toISOString();
    const res = this.#tx(() => {
      const existing = this.reservation(r.reservation_id);
      if (existing) {
        if (existing.execution_id !== r.execution_id) return err('RESERVATION_ID_CONFLICT', 'reservation_id used by another execution');
        return { ok: true, idempotent: true, reservation: existing };
      }
      const b = this.state(r.execution_id);
      if (!b) return err('BUDGET_UNKNOWN', 'no budget for execution');
      if (b.status !== 'ACTIVE') return err('BUDGET_PAUSED', `budget ${b.status}: ${b.pause_reason ?? ''}`);
      const p = this.db.prepare('SELECT * FROM pricing WHERE provider_id=? AND model_id=? AND pricing_version=?').get(r.provider_id, r.model_id, b.pricing_version);
      if (!p) return err('PRICING_UNKNOWN', `no price for ${r.provider_id}/${r.model_id} in ${b.pricing_version}`); // fail-safe
      const est = costMicro(p, r.est_input, r.est_output);
      const checks = [
        ['max_cost_usd', b.consumed_cost_micro + b.reserved_cost_micro + est, b.max_cost_micro],
        ['max_input_tokens', b.consumed_input + b.reserved_input + r.est_input, b.max_input_tokens],
        ['max_output_tokens', b.consumed_output + b.reserved_output + r.est_output, b.max_output_tokens],
        ['max_provider_requests', b.requests + 1, b.max_requests],
      ];
      if (r.is_retry) {
        const heldRetry = this.db.prepare(`SELECT COALESCE(SUM(reserved_cost_micro),0) s FROM reservations WHERE execution_id=? AND is_retry=1 AND status IN ('ACTIVE','RECONCILIATION_REQUIRED')`).get(r.execution_id).s;
        checks.push(['max_retry_cost_usd', b.retry_cost_micro + heldRetry + est, b.max_retry_cost_micro]);
      }
      const over = checks.filter(([, v, max]) => v > max);
      if (over.length) return err('BUDGET_EXCEEDED', 'reservation would exceed a hard limit', { limits: over.map(([n, v, m]) => ({ limit: n, would_be: v, max: m })) });
      const expires = new Date(now.getTime() + (r.ttl_sec ?? 600) * 1000).toISOString();
      this.db.prepare(`INSERT INTO reservations (reservation_id, execution_id, agent_id, provider_id, model_id, is_retry, reserved_input, reserved_output,
        reserved_cost_micro, pricing_version, created_at, expires_at, status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?, 'ACTIVE')`)
        .run(r.reservation_id, r.execution_id, r.agent_id, r.provider_id, r.model_id, r.is_retry ? 1 : 0, r.est_input, r.est_output, est, b.pricing_version, nowIso, expires);
      this.db.prepare(`UPDATE budgets SET reserved_cost_micro=reserved_cost_micro+?, reserved_input=reserved_input+?, reserved_output=reserved_output+?,
        requests=requests+1 WHERE execution_id=?`).run(est, r.est_input, r.est_output, r.execution_id);
      this.#event(`reserve:${r.reservation_id}`, r.execution_id, r.reservation_id, 'RESERVED', { est_cost_micro: est, est_input: r.est_input, est_output: r.est_output, is_retry: !!r.is_retry }, nowIso);
      return { ok: true, idempotent: false, reservation: this.reservation(r.reservation_id) };
    });
    if (res.ok && !res.idempotent) this.#emit({ type: 'RESERVED', reservation_id: r.reservation_id });
    return res;
  }

  /** usage = { input, output, cached }; eventId makes provider-usage delivery idempotent */
  consume(reservationId, usage, eventId, now = new Date(), { assumed = false } = {}) {
    const nowIso = now.toISOString();
    const res = this.#tx(() => {
      if (this.db.prepare('SELECT 1 FROM ledger_events WHERE event_id=?').get(eventId)) return { ok: true, idempotent: true };
      const rv = this.reservation(reservationId);
      if (!rv) return err('RESERVATION_UNKNOWN', 'no such reservation');
      if (!['ACTIVE', 'RECONCILIATION_REQUIRED'].includes(rv.status)) return err('RESERVATION_NOT_ACTIVE', `status ${rv.status}`);
      const p = this.db.prepare('SELECT * FROM pricing WHERE provider_id=? AND model_id=? AND pricing_version=?').get(rv.provider_id, rv.model_id, rv.pricing_version);
      const actual = costMicro(p, usage.input, usage.output, usage.cached ?? 0);
      this.db.prepare(`UPDATE budgets SET reserved_cost_micro=reserved_cost_micro-?, reserved_input=reserved_input-?, reserved_output=reserved_output-?,
        consumed_cost_micro=consumed_cost_micro+?, consumed_input=consumed_input+?, consumed_output=consumed_output+?,
        retry_cost_micro=retry_cost_micro+? WHERE execution_id=?`)
        .run(rv.reserved_cost_micro, rv.reserved_input, rv.reserved_output, actual, usage.input, usage.output, rv.is_retry ? actual : 0, rv.execution_id);
      this.db.prepare(`UPDATE reservations SET status='CONSUMED', actual_input=?, actual_output=?, actual_cached=?, actual_cost_micro=? WHERE reservation_id=?`)
        .run(usage.input, usage.output, usage.cached ?? 0, actual, reservationId);
      this.#event(eventId, rv.execution_id, reservationId, assumed ? 'CONSUMED_ASSUMED' : 'CONSUMED',
        { actual_cost_micro: actual, reserved_cost_micro: rv.reserved_cost_micro, delta_micro: actual - rv.reserved_cost_micro, usage }, nowIso);
      const b = this.state(rv.execution_id);
      const breached = (b.consumed_cost_micro > b.max_cost_micro) || (b.consumed_input > b.max_input_tokens) || (b.consumed_output > b.max_output_tokens)
        || (b.retry_cost_micro > b.max_retry_cost_micro);
      if (breached && b.status === 'ACTIVE') {
        this.db.prepare(`UPDATE budgets SET status='PAUSED', pause_reason='HARD_LIMIT_EXCEEDED_BY_ACTUAL_USAGE' WHERE execution_id=?`).run(rv.execution_id);
        this.#event(`pause:${eventId}`, rv.execution_id, reservationId, 'PAUSED', { reason: 'HARD_LIMIT_EXCEEDED_BY_ACTUAL_USAGE' }, nowIso);
      }
      return { ok: true, idempotent: false, actual_cost_micro: actual };
    });
    if (res.ok && !res.idempotent) this.#emit({ type: 'CONSUMED', reservation_id: reservationId });
    return res;
  }

  release(reservationId, eventId, now = new Date()) {
    return this.#tx(() => {
      if (this.db.prepare('SELECT 1 FROM ledger_events WHERE event_id=?').get(eventId)) return { ok: true, idempotent: true };
      const rv = this.reservation(reservationId);
      if (!rv || rv.status !== 'ACTIVE') return err('RESERVATION_NOT_ACTIVE', `status ${rv?.status}`);
      this.db.prepare(`UPDATE budgets SET reserved_cost_micro=reserved_cost_micro-?, reserved_input=reserved_input-?, reserved_output=reserved_output-?,
        requests=requests-1 WHERE execution_id=?`).run(rv.reserved_cost_micro, rv.reserved_input, rv.reserved_output, rv.execution_id);
      this.db.prepare(`UPDATE reservations SET status='RELEASED' WHERE reservation_id=?`).run(reservationId);
      this.#event(eventId, rv.execution_id, reservationId, 'RELEASED', {}, now.toISOString());
      return { ok: true, idempotent: false };
    });
  }

  /** TTL sweep (V2.1 §32.2, §32.6): an expired ACTIVE reservation keeps its hold and waits for usage. */
  expireStale(now = new Date()) {
    return this.#tx(() => {
      const rows = this.db.prepare(`SELECT reservation_id, execution_id FROM reservations WHERE status='ACTIVE' AND expires_at <= ?`).all(now.toISOString());
      for (const r of rows) {
        this.db.prepare(`UPDATE reservations SET status='RECONCILIATION_REQUIRED' WHERE reservation_id=?`).run(r.reservation_id);
        this.#event(`expire:${r.reservation_id}`, r.execution_id, r.reservation_id, 'RECONCILIATION_REQUIRED', { hold_kept: true }, now.toISOString());
      }
      return rows.map((r) => r.reservation_id);
    });
  }

  /** No usage ever arrived: settle fail-safe at the reserved amount (assume it was spent). */
  settleUnknown(reservationId, now = new Date()) {
    const rv = this.reservation(reservationId);
    if (!rv || rv.status !== 'RECONCILIATION_REQUIRED') return err('RESERVATION_NOT_PENDING', `status ${rv?.status}`);
    return this.consume(reservationId, { input: rv.reserved_input, output: rv.reserved_output, cached: 0 }, `settle:${reservationId}`, now, { assumed: true });
  }

  /** Meter/telemetry of the provider is unreadable → fail-safe pause (pause_on_meter_failure). */
  meterFailure(executionId, reason, now = new Date()) {
    return this.#tx(() => {
      this.db.prepare(`UPDATE budgets SET status='PAUSED', pause_reason=? WHERE execution_id=? AND status='ACTIVE'`).run(`METER_FAILURE: ${reason}`, executionId);
      this.#event(`meter:${executionId}:${now.getTime()}`, executionId, null, 'PAUSED', { reason: 'METER_FAILURE', detail: reason }, now.toISOString());
      return { ok: true };
    });
  }
}
