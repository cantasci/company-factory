// Security incident response (V2.1 §33.7) on Postgres: the SPK-INT3 scenario plus durability, clearance binding,
// one-time use, separate latches, redaction of stored details and fail-closed reads.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { SafetyStore, type ClearanceVerifier, type SafetyState } from '../../src/security/incident.ts';
import { createPool } from '../../src/store/db.ts';
import type { FactoryError } from '../../src/contract/errors.ts';
import { closeAll, freshSchema, pgSkip as skip, conn } from '../support/pg.ts';

after(closeAll);
const isErr = (r: SafetyState | FactoryError): r is FactoryError => 'error' in r;
const codeOf = (r: SafetyState | FactoryError) => (isErr(r) ? r.error.code : r.state);

/** Test verifier: accepts { id, approver, scope:'security.clearance', incident } when it names the current incident. */
const verifier: ClearanceVerifier = async (c, ctx) => {
  const x = c as { id?: string; approver?: string; scope?: string; incident?: number } | undefined;
  if (x?.scope !== 'security.clearance' || !x.id || !x.approver) return { ok: false, reason: 'not a security clearance' };
  if (x.incident !== ctx.incidentSeq) return { ok: false, reason: `clearance is for incident #${x.incident}, hold is for #${ctx.incidentSeq}` };
  return { ok: true, clearance_id: x.id, approver: x.approver };
};

test('incident: tools stop, hold, credentials revoked, audited; no resume without a verified clearance (SPK-INT3 scenario)', { skip }, async () => {
  const s = new SafetyStore((await freshSchema()).pool, { verifyClearance: verifier });
  assert.equal(await s.assertToolsEnabled('exec-1'), null, 'an execution without incidents runs');
  const st = await s.raiseIncident('exec-1', 'prompt_injection', { detail: 'tool call outside plan' }, { credentials: ['tmp-cred-1'] });
  assert.equal(st.state, 'SECURITY_HOLD');
  assert.equal(st.tools_enabled, false);
  assert.equal((await s.assertToolsEnabled('exec-1'))?.error.code, 'EXECUTION_SECURITY_HOLD');
  assert.equal(await s.isRevoked('tmp-cred-1'), true);
  assert.equal(await s.isRevoked('other'), false);
  assert.equal(codeOf(await s.resumeAfterIncident('exec-1', undefined)), 'CLEARANCE_REFUSED');
  assert.equal(codeOf(await s.resumeAfterIncident('exec-1', { id: 'c0', approver: 'alice', scope: 'other' })), 'CLEARANCE_REFUSED');
  const ok = await s.resumeAfterIncident('exec-1', { id: 'c1', approver: 'alice', scope: 'security.clearance', incident: st.hold_incident_seq });
  assert.equal(codeOf(ok), 'RUNNING');
  assert.equal(await s.assertToolsEnabled('exec-1'), null);
  const types = (await s.events('exec-1')).map((e) => e.type);
  assert.deepEqual(types, ['SECURITY_INCIDENT', 'RESUME_REFUSED', 'RESUME_REFUSED', 'SECURITY_CLEARANCE']);
});

test('the default verifier refuses every clearance until approvals exist (S6)', { skip }, async () => {
  const s = new SafetyStore((await freshSchema()).pool);
  const st = await s.raiseIncident('exec-1', 'x');
  const r = await s.resumeAfterIncident('exec-1', { id: 'c1', approver: 'alice', scope: 'security.clearance', incident: st.hold_incident_seq });
  assert.ok(isErr(r));
  assert.match(r.error.details[0]!.reason, /no clearance verifier configured/);
});

test('the hold survives a restart (the prototype kept it in memory)', { skip }, async () => {
  const { schema, pool } = await freshSchema();
  await new SafetyStore(pool).raiseIncident('exec-1', 'secret_in_output');
  const fresh = createPool(conn(), { schema, max: 1 });
  try {
    const again = new SafetyStore(fresh, { verifyClearance: verifier });
    assert.equal((await again.state('exec-1')).state, 'SECURITY_HOLD');
    assert.equal((await again.assertToolsEnabled('exec-1'))?.error.code, 'EXECUTION_SECURITY_HOLD');
  } finally { await fresh.end(); }
});

test('a clearance is bound to the latest incident and used once', { skip }, async () => {
  const s = new SafetyStore((await freshSchema()).pool, { verifyClearance: verifier });
  const first = await s.raiseIncident('exec-1', 'a');
  const second = await s.raiseIncident('exec-1', 'b');
  assert.notEqual(first.hold_incident_seq, second.hold_incident_seq);
  assert.equal(codeOf(await s.resumeAfterIncident('exec-1', { id: 'c1', approver: 'alice', scope: 'security.clearance', incident: first.hold_incident_seq })), 'CLEARANCE_REFUSED');
  assert.equal(codeOf(await s.resumeAfterIncident('exec-1', { id: 'c2', approver: 'alice', scope: 'security.clearance', incident: second.hold_incident_seq })), 'RUNNING');
  const third = await s.raiseIncident('exec-1', 'c');
  const reused = await s.resumeAfterIncident('exec-1', { id: 'c2', approver: 'alice', scope: 'security.clearance', incident: third.hold_incident_seq });
  assert.ok(isErr(reused));
  assert.match(reused.error.details[0]!.reason, /already used/);
});

test('an incident raised while a clearance is being verified wins (the clearance names the older incident)', { skip }, async () => {
  const { pool } = await freshSchema();
  let raceSeq = 0;
  const slowVerifier: ClearanceVerifier = async (c, ctx) => {
    raceSeq = (await new SafetyStore(pool).raiseIncident('exec-1', 'during-verification')).hold_incident_seq!;
    return verifier(c, ctx);
  };
  const s = new SafetyStore(pool, { verifyClearance: slowVerifier });
  const st = await s.raiseIncident('exec-1', 'first');
  const r = await s.resumeAfterIncident('exec-1', { id: 'c1', approver: 'alice', scope: 'security.clearance', incident: st.hold_incident_seq });
  assert.ok(isErr(r));
  assert.match(r.error.details[0]!.reason, /newer incident/);
  assert.equal((await s.state('exec-1')).hold_incident_seq, raceSeq);
});

test('meter failure pauses; recovery needs a healthy meter and never clears a security hold', { skip }, async () => {
  const s = new SafetyStore((await freshSchema()).pool, { verifyClearance: verifier });
  assert.equal((await s.meterFailure('exec-1', 'usage envelope unreadable')).state, 'PAUSED');
  assert.equal((await s.assertToolsEnabled('exec-1'))?.error.code, 'EXECUTION_PAUSED');
  assert.equal(codeOf(await s.meterRecovered('exec-1', { healthy: false, checked_at: new Date().toISOString() })), 'METER_UNHEALTHY');
  const inc = await s.raiseIncident('exec-1', 'x');
  assert.equal(codeOf(await s.meterRecovered('exec-1', { healthy: true, checked_at: new Date().toISOString() })), 'SECURITY_HOLD', 'meter recovery leaves the hold');
  await s.meterFailure('exec-1', 'again');
  assert.equal(codeOf(await s.resumeAfterIncident('exec-1', { id: 'c1', approver: 'a', scope: 'security.clearance', incident: inc.hold_incident_seq })), 'PAUSED', 'clearance leaves the meter pause');
  assert.equal(codeOf(await s.meterRecovered('exec-1', { healthy: true, checked_at: new Date().toISOString() })), 'RUNNING');
});

test('stored incident details are redacted; the audit and revocation tables are append-only', { skip }, async () => {
  const { pool, schema } = await freshSchema();
  const s = new SafetyStore(pool, { secrets: () => ['db-password-xyz'], verifyClearance: verifier });
  const st = await s.raiseIncident('exec-1', 'secret_in_output', { output: 'leaked db-password-xyz and sk-ant-api03-abcdefghijklmnopqrstuvwxyz' }, { credentials: ['cred-1'] });
  assert.equal(codeOf(await s.resumeAfterIncident('exec-1', { id: 'c1', approver: 'alice', scope: 'security.clearance', incident: st.hold_incident_seq })), 'RUNNING');
  for (const t of ['safety_events', 'revoked_credentials', 'used_clearances'])
    assert.ok(Number((await pool.query(`SELECT count(*) AS n FROM ${schema}.${t}`)).rows[0].n) > 0, `${t} has rows, so a row trigger can fire`);
  const stored = JSON.stringify((await s.events('exec-1'))[0]!.detail);
  assert.equal(stored.includes('db-password-xyz'), false);
  assert.equal(stored.includes('sk-ant-api03-abc'), false);
  for (const sql of [`DELETE FROM ${schema}.safety_events`, `UPDATE ${schema}.safety_events SET type='X'`, `TRUNCATE ${schema}.safety_events`,
    `DELETE FROM ${schema}.revoked_credentials`, `TRUNCATE ${schema}.revoked_credentials`, `DELETE FROM ${schema}.used_clearances`,
    `UPDATE ${schema}.used_clearances SET approver='mallory'`, `TRUNCATE ${schema}.used_clearances`])
    await assert.rejects(() => pool.query(sql), /append-only/, sql);
});

test('review R7: details that Postgres or JSON cannot store (NUL byte, BigInt) do not stop the hold; the hold row cannot be deleted', { skip }, async () => {
  const { pool, schema } = await freshSchema();
  const s = new SafetyStore(pool);
  const st = await s.raiseIncident('exec-1', 'odd_output', { output: 'before\u0000after', size: 10n ** 20n, nested: { e: new Error('x\u0000y') } });
  assert.equal(st.state, 'SECURITY_HOLD');
  const detail = JSON.stringify((await s.events('exec-1'))[0]!.detail);
  assert.match(detail, /before.after/);
  assert.match(detail, /100000000000000000000/);
  for (const sql of [`DELETE FROM ${schema}.execution_safety`, `TRUNCATE ${schema}.execution_safety`])
    await assert.rejects(() => pool.query(sql), /append-only|cannot be deleted/, sql);
  assert.equal((await s.state('exec-1')).state, 'SECURITY_HOLD');
});

test('fail closed: when the safety state cannot be read, tools stay stopped', async () => {
  const dead = createPool({ host: '127.0.0.1', port: 1, user: 'x', password: 'x', database: 'x' }, { max: 1 });
  try {
    const r = await new SafetyStore(dead).assertToolsEnabled('exec-1');
    assert.equal(r?.error.code, 'SAFETY_STATE_UNAVAILABLE');
    assert.equal(r?.error.retryable, true);
  } finally { await dead.end(); }
});
