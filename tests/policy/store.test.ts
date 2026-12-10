// Versioned policies with audit (D-031) and the post-merge threshold rules the user set:
// confidence < 0.80 → UNSURE; >= 0.80 → the other rules apply; missing, invalid or uncomputable confidence → UNSURE;
// a threshold change is a new policy version with an audit record, and decisions record the version they used.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { PolicyStore, POST_MERGE_POLICY, type PostMergePolicy } from '../../src/policy/store.ts';
import { decidePostMerge } from '../../src/adapters/deliver-floor/post-merge.ts';
import { closeAll, freshSchema, pgSkip as skip } from '../support/pg.ts';

after(closeAll);
const sha = 'a'.repeat(40);
const v1 = { version: 1, unsure_below: 0.8 };
const outcome = (michael: unknown, ruflo: unknown = undefined, rufloEnabled = false, policy = v1) =>
  decidePostMerge({ mergeSha: sha, michael, ruflo, rufloEnabled, policy }).outcome;

test('D-031 rules: < 0.80 unsure, >= 0.80 decides; missing, invalid or uncomputable confidence is unsure', () => {
  assert.equal(outcome({ extra_round: true, confidence: 0.8 }), 'EXTRA_ROUND', 'exactly 0.80 is not unsure');
  assert.equal(outcome({ extra_round: true, confidence: 0.7999 }), 'ASK_HUMAN');
  for (const c of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY, -0.1, 1.0001, '0.9', {}, [0.9]])
    assert.equal(outcome({ extra_round: false, confidence: c }), 'ASK_HUMAN', `confidence ${String(c)}`);
  assert.equal(outcome({ extra_round: false, confidence: 0.95 }, { extra_round: false, confidence: Number.NaN }, true), 'ASK_HUMAN', 'Ruflo uncomputable');
  for (const bad of [{ version: 9, unsure_below: 0 }, { version: 9, unsure_below: 2 }, { version: 9, unsure_below: Number.NaN }])
    assert.equal(outcome({ extra_round: false, confidence: 1 }, undefined, false, bad), 'ASK_HUMAN', `invalid policy ${JSON.stringify(bad)}`);
  assert.equal(decidePostMerge({ mergeSha: sha, michael: { extra_round: false, confidence: 1 }, ruflo: null, rufloEnabled: false, policy: { version: 7, unsure_below: 0.8 } }).policy_version, 7);
});

test('policy store: version 1 is the confirmed 0.80; a change is a new version with who, why and the previous value', { skip }, async () => {
  const { pool } = await freshSchema();
  const store = new PolicyStore(pool);
  const cur = await store.current<PostMergePolicy>(POST_MERGE_POLICY);
  assert.ok(!('error' in cur), JSON.stringify(cur));
  assert.deepEqual([cur.version, cur.value, cur.changed_by], [1, { unsure_below: 0.8 }, 'user (D-031)']);
  const next = await store.set<PostMergePolicy>(POST_MERGE_POLICY, { unsure_below: 0.9 }, { changedBy: 'alice', reason: 'stricter for release' });
  assert.ok(!('error' in next));
  assert.deepEqual([next.version, next.value, next.previous, next.changed_by, next.reason], [2, { unsure_below: 0.9 }, { unsure_below: 0.8 }, 'alice', 'stricter for release']);
  const now = await store.current<PostMergePolicy>(POST_MERGE_POLICY);
  assert.ok(!('error' in now) && now.version === 2);
  assert.equal(outcome({ extra_round: false, confidence: 0.85 }, undefined, false, { version: now.version, unsure_below: now.value.unsure_below }), 'ASK_HUMAN', '0.85 is unsure under v2');
  assert.deepEqual((await store.history(POST_MERGE_POLICY)).map((h) => h.version), [1, 2]);
});

test('policy store: invalid values and changes without who/why are refused and write nothing; history is append-only', { skip }, async () => {
  const { pool, schema } = await freshSchema();
  const store = new PolicyStore(pool);
  for (const value of [{ unsure_below: 0 }, { unsure_below: 1.5 }, { unsure_below: '0.9' }, { unsure_below: 0.9, extra: 1 }, null, 0.9])
    assert.equal((await store.set(POST_MERGE_POLICY, value, { changedBy: 'a', reason: 'r' }) as { error?: { code: string } }).error?.code, 'POLICY_INVALID', JSON.stringify(value));
  assert.equal((await store.set(POST_MERGE_POLICY, { unsure_below: 0.9 }, { changedBy: ' ', reason: 'r' }) as { error?: { code: string } }).error?.code, 'POLICY_INVALID');
  assert.equal((await store.set('no.such.policy', {}, { changedBy: 'a', reason: 'r' }) as { error?: { code: string } }).error?.code, 'POLICY_UNKNOWN');
  assert.equal((await store.history(POST_MERGE_POLICY)).length, 1, 'nothing was written');
  for (const sql of [`UPDATE ${schema}.policy_versions SET value='{"unsure_below":0.1}'`, `DELETE FROM ${schema}.policy_versions`, `TRUNCATE ${schema}.policy_versions`])
    await assert.rejects(() => pool.query(sql), /append-only/, sql);
});

test('policy store: concurrent changes get distinct consecutive versions; each records the value before it', { skip }, async () => {
  const { pool } = await freshSchema({ max: 6 });
  const store = new PolicyStore(pool);
  const values = [0.81, 0.82, 0.83, 0.84, 0.85];
  await Promise.all(values.map((v) => store.set(POST_MERGE_POLICY, { unsure_below: v }, { changedBy: 'ops', reason: `set ${v}` })));
  const h = await store.history(POST_MERGE_POLICY);
  assert.deepEqual(h.map((x) => x.version), [1, 2, 3, 4, 5, 6]);
  for (let i = 1; i < h.length; i++) assert.deepEqual(h[i]!.previous, h[i - 1]!.value, `v${i + 1}.previous`);
});
