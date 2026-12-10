// Execution Plan replay / idempotency store on Postgres (V2.1 §31.4). Logic promoted from SPK-INT1 (SQLite).
// A registration binds issuer+plan_id, plan_hash, execution_id and idempotency_key together. Exactly the same plan again
// is idempotent; any partial overlap is a conflict; a plan for a finished execution is a replay. Registrations are
// serialised with a transaction-scoped advisory lock; the UNIQUE constraints are the backstop.
import type pg from 'pg';
import { withTx } from '../store/db.ts';
import { factoryError, type FactoryError } from './errors.ts';
import type { ExecutionPlan } from './plan.ts';

export type RegistrationStatus = 'VALIDATED' | 'AWAITING_APPROVAL' | 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
const FINISHED: RegistrationStatus[] = ['COMPLETED', 'FAILED', 'CANCELLED'];
type Row = { issuer: string; plan_id: string; plan_hash: string; execution_id: string; idempotency_key: string; status: RegistrationStatus };
type RegisteredPlan = Pick<ExecutionPlan, 'issuer' | 'plan_id' | 'execution_id' | 'idempotency_key'> & { plan_hash: string };

export class ReplayStore {
  readonly pool: pg.Pool;
  constructor(pool: pg.Pool) { this.pool = pool; }

  async register(plan: RegisteredPlan, status: RegistrationStatus, now = new Date()):
    Promise<{ ok: true; idempotent: boolean; status: RegistrationStatus } | FactoryError> {
    return withTx(this.pool, async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(hashtext('company-factory/plan_registrations'))");
      const { rows } = await c.query<Row>(`SELECT * FROM plan_registrations
        WHERE (issuer=$1 AND plan_id=$2) OR plan_hash=$3 OR execution_id=$4 OR idempotency_key=$5`,
        [plan.issuer, plan.plan_id, plan.plan_hash, plan.execution_id, plan.idempotency_key]);
      const same = rows.find((r) => r.issuer === plan.issuer && r.plan_id === plan.plan_id && r.plan_hash === plan.plan_hash
        && r.execution_id === plan.execution_id && r.idempotency_key === plan.idempotency_key);
      if (same && rows.length === 1) {
        if (FINISHED.includes(same.status)) return factoryError('PLAN_REPLAY', 'conflict', 'Plan resubmitted for a finished execution', [{ field: 'execution_id', reason: same.status }]);
        return { ok: true as const, idempotent: true, status: same.status };
      }
      if (rows.length) {
        const details: { field: string; reason: string }[] = [];
        for (const r of rows) {
          if (r.plan_hash === plan.plan_hash) details.push({ field: 'plan_hash', reason: `already bound to execution ${r.execution_id}` });
          if (r.issuer === plan.issuer && r.plan_id === plan.plan_id && r.plan_hash !== plan.plan_hash) details.push({ field: 'plan_id', reason: 'reused with different content' });
          if (r.execution_id === plan.execution_id && r.plan_hash !== plan.plan_hash) details.push({ field: 'execution_id', reason: 'already has another plan' });
          if (r.idempotency_key === plan.idempotency_key && r.plan_hash !== plan.plan_hash) details.push({ field: 'idempotency_key', reason: 'reused with different content' });
        }
        return factoryError('PLAN_CONFLICT', 'conflict', 'Plan conflicts with an existing registration', details);
      }
      await c.query('INSERT INTO plan_registrations VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [plan.issuer, plan.plan_id, plan.plan_hash, plan.execution_id, plan.idempotency_key, status, now.toISOString()]);
      return { ok: true as const, idempotent: false, status };
    });
  }

  async setStatus(executionId: string, status: RegistrationStatus): Promise<void> {
    await this.pool.query('UPDATE plan_registrations SET status=$1 WHERE execution_id=$2', [status, executionId]);
  }
}
