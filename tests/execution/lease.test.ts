// Repository lease + fencing token (V2.1 §34.1, §34.5; GAP-027). Same scenario as SPK-INT2 F13, plus release.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { LeaseManager } from '../../src/execution/lease.ts';
import { closeAll, freshSchema, pgSkip as skip } from '../support/pg.ts';

after(closeAll);

test('one holder; takeover only after expiry with a new token; a stale holder is fenced out', { skip }, async () => {
  const { pool } = await freshSchema({ max: 12 });
  const lease = new LeaseManager(pool);
  // Concurrency with a long lease: on a heavily loaded machine (load average above 700 on 2026-12-10) ten acquirers spread
  // over more than a 1-second lease, the first lease expired and a second acquirer took it over with token 2 — correct
  // behaviour (takeover after expiry, new token), but not what this check is about.
  const grabs = await Promise.all(Array.from({ length: 10 }, (_, i) => lease.acquire('repo-c', `w${i}`, 60)));
  assert.deepEqual(grabs.filter((t) => t !== null), [1], 'exactly one of 10 concurrent acquirers wins');
  // Expiry and fencing with one holder and a short lease.
  const a = 'a';
  assert.equal(await lease.acquire('repo-1', a, 3), 1);
  assert.deepEqual(await lease.fencedWrite('repo-1', a, 1, 'card T-01 merge'), { ok: true });
  assert.equal(await lease.acquire('repo-1', 'b', 3), null, 'no takeover while the lease is live');
  await new Promise((r) => setTimeout(r, 3300));
  assert.equal(await lease.acquire('repo-1', 'b', 30), 2);
  assert.equal(await lease.renew('repo-1', a, 1, 30), false);
  assert.deepEqual(await lease.fencedWrite('repo-1', a, 1, 'late write from A'), { ok: false, code: 'FENCED_OUT', current_token: 2 });
  assert.deepEqual(await lease.fencedWrite('repo-1', 'b', 2, 'card T-02 merge'), { ok: true });
  const writes = (await pool.query('SELECT holder, fencing_token FROM fenced_writes ORDER BY seq')).rows;
  assert.deepEqual(writes, [{ holder: a, fencing_token: 1 }, { holder: 'b', fencing_token: 2 }]);
});
test('release frees the lease for the next holder (new token); a stale release is ignored; write log is append-only', { skip }, async () => {
  const { pool, schema } = await freshSchema();
  const lease = new LeaseManager(pool);
  assert.equal(await lease.acquire('repo-2', 'a', 60), 1);
  assert.equal(await lease.release('repo-2', 'a', 99), false, 'wrong token');
  assert.equal(await lease.release('repo-2', 'a', 1), true);
  assert.equal(await lease.acquire('repo-2', 'b', 60), 2);
  assert.deepEqual(await lease.fencedWrite('repo-2', 'a', 1, 'after release'), { ok: false, code: 'FENCED_OUT', current_token: 2 });
  await lease.fencedWrite('repo-2', 'b', 2, 'x');
  await assert.rejects(() => pool.query(`DELETE FROM ${schema}.fenced_writes`), /append-only/);
});
