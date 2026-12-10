// Repository lease with a fencing token (V2.1 §34.1, GAP-027). Promoted from SPK-INT2 F13.
// One writer per Deliver Floor repository. Every write the adapter records carries the token, and the token is re-checked
// under a row lock in the same transaction as the write, so a holder whose lease was taken over cannot commit.
import type pg from 'pg';
import { withTx } from '../store/db.ts';

export type FencedResult = { ok: true } | { ok: false; code: 'FENCED_OUT'; current_token: number | null };

export class LeaseManager {
  readonly pool: pg.Pool;
  constructor(pool: pg.Pool) { this.pool = pool; }

  /** Returns the new fencing token, or null if the lease is held and live. */
  async acquire(repo: string, holder: string, ttlSec: number): Promise<number | null> {
    await this.pool.query('INSERT INTO repo_leases (repository_id) VALUES ($1) ON CONFLICT DO NOTHING', [repo]);
    const { rows } = await this.pool.query<{ fencing_token: number }>(`UPDATE repo_leases
      SET holder=$2, fencing_token=fencing_token+1, expires_at=now() + make_interval(secs => $3)
      WHERE repository_id=$1 AND (holder IS NULL OR expires_at < now()) RETURNING fencing_token`, [repo, holder, ttlSec]);
    return rows[0]?.fencing_token ?? null;
  }

  async renew(repo: string, holder: string, token: number, ttlSec: number): Promise<boolean> {
    const { rowCount } = await this.pool.query(`UPDATE repo_leases SET expires_at=now() + make_interval(secs => $4)
      WHERE repository_id=$1 AND holder=$2 AND fencing_token=$3 AND expires_at >= now()`, [repo, holder, token, ttlSec]);
    return rowCount === 1;
  }

  async release(repo: string, holder: string, token: number): Promise<boolean> {
    const { rowCount } = await this.pool.query(`UPDATE repo_leases SET holder=NULL, expires_at=NULL
      WHERE repository_id=$1 AND holder=$2 AND fencing_token=$3`, [repo, holder, token]);
    return rowCount === 1;
  }

  /** Record a write only if the caller still holds the current token (checked in the write's own transaction). */
  async fencedWrite(repo: string, holder: string, token: number, what: string): Promise<FencedResult> {
    return withTx(this.pool, async (c) => {
      const cur = (await c.query<{ holder: string | null; fencing_token: number; live: boolean }>(
        'SELECT holder, fencing_token, expires_at >= now() AS live FROM repo_leases WHERE repository_id=$1 FOR UPDATE', [repo])).rows[0];
      if (!cur || cur.fencing_token !== token || cur.holder !== holder || !cur.live) return { ok: false as const, code: 'FENCED_OUT' as const, current_token: cur?.fencing_token ?? null };
      await c.query('INSERT INTO fenced_writes (repository_id, fencing_token, holder, what, at) VALUES ($1,$2,$3,$4,now())', [repo, token, holder, what]);
      return { ok: true as const };
    });
  }
}
