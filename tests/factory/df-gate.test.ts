// Deliver Floor's own plan gate through company-factory (D-041 step 4), against the REAL pinned dl and Postgres.
// Each job is a throw-away sandbox job brought to its plan gate the way DF gets there (support.ts toPlanGate: dl commands
// plus the files DF's agents write; job.json and board.json only through dl). The decision goes through DF's real
// `dl approve plan` / `dl reject plan` as the person runs them. The tampered case uses a synthetic copy that dl never touches.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { appendFileSync, cpSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type pg from 'pg';
import { DfPlanGate, type DfHumanCommand } from '../../src/factory/df-gate.ts';
import { JobPinStore } from '../../src/adapters/deliver-floor/job-pin.ts';
import { readDfState, sha256 } from '../../src/adapters/deliver-floor/state.ts';
import { LeaseManager } from '../../src/execution/lease.ts';
import { closeAll, freshSchema, pgSkip } from '../support/pg.ts';
import { NODE_REPO, dfSkip, dl, human, jobFile, newDfJob, sandbox, toPlanGate } from '../adapters/deliver-floor/support.ts';

after(closeAll);
const skip = pgSkip || dfSkip;
/** The company-factory records that say this DF job was started from an approved plan (flow.test.ts makes them for real). */
async function startedByFactory(pool: pg.Pool, dfJobId: string, root: string): Promise<string> {
  const h = `sha256:${randomBytes(32).toString('hex')}`, id = randomBytes(4).toString('hex');
  await pool.query('INSERT INTO factory_proposals VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
    [h, `CF-${id}`, `exec-${id}`, 'repo-t', root, 'probe request', {}, '', `advice-${id}`, 'person', new Date()]);
  await pool.query('INSERT INTO factory_decisions VALUES ($1,$2,$3,$4,$5)', [h, 'approved', 'person', 'ok', new Date()]);
  await pool.query('INSERT INTO factory_job_starts VALUES ($1,$2,$3,$4,$5)', [h, dfJobId, 'started', 'test', new Date()]);
  return h;
}

async function setup(o: { verifyFull?: string; fromFactory?: boolean; settingsPin?: boolean; runDf?: (real: DfHumanCommand, root: string, jobId: string) => DfHumanCommand } = {}) {
  const { pool } = await freshSchema({ max: 4 });
  const { root, jobId, s } = newDfJob(NODE_REPO);
  toPlanGate(root, s, jobId, o);
  if (o.verifyFull !== undefined) dl(root, s, 'jobset', `.settings.verify_full=${JSON.stringify(o.verifyFull)}`);
  const planHash = o.fromFactory === false ? null : await startedByFactory(pool, jobId, root);
  const real: DfHumanCommand = async (cmd, typed) => {
    try { return human(root, s, cmd, 'plan', cmd === 'approve' ? (typed || 'approved') : typed); }
    catch (e) { return String((e as { stderr?: Buffer }).stderr ?? e); }
  };
  const lease = new LeaseManager(pool), pins = new JobPinStore(pool);
  const repositoryId = `repo-${randomBytes(3).toString('hex')}`;
  const gate = new DfPlanGate(pool, { root, repositoryId, holder: 'cf-test' }, { lease, pins, runDf: o.runDf ? o.runDf(real, root, jobId) : real });
  const rows = async () => ({
    decisions: (await pool.query('SELECT df_job_id, plan_hash, plan_md_sha256, board_sha256, decision, decided_by, note FROM df_plan_decisions ORDER BY seq')).rows,
    results: (await pool.query('SELECT outcome, plan_unchanged FROM df_plan_decision_results ORDER BY seq')).rows,
    pins: (await pool.query('SELECT job_id, branch, verify_full, install, pinned_by FROM df_job_pins')).rows,
  });
  return { pool, root, jobId, s, planHash, gate, lease, pins, repositoryId, rows };
}
const fileHashes = (root: string, jobId: string) => ({
  plan_md_sha256: sha256(readFileSync(jobFile(root, jobId, 'plan.md'))), board_sha256: sha256(readFileSync(jobFile(root, jobId, 'board.json'))),
});
const planGate = async (root: string) => ((await readDfState(root)).job.gates as { plan: { status: string; by: string } | null }).plan;

test('DF plan gate: the approval is bound to the plan files, DF records it, the job pin is written once', { skip }, async () => {
  const t = await setup();
  assert.ok(await t.gate.waiting(), 'the job waits at its plan gate');
  const files = fileHashes(t.root, t.jobId);
  const d = await t.gate.decide('approved', 'person', 'looks right');
  assert.ok(d.ok, JSON.stringify(d));
  assert.equal(d.decision, 'approved');
  assert.deepEqual(d.files, files);
  const g = await planGate(t.root);
  assert.equal(g!.status, 'approved');
  assert.equal(g!.by, 'person');
  const st = await readDfState(t.root);
  const r = await t.rows();
  assert.deepEqual(r.decisions, [{ df_job_id: t.jobId, plan_hash: t.planHash, ...files, decision: 'approved', decided_by: 'person', note: 'looks right' }]);
  assert.deepEqual(r.results, [{ outcome: 'approved_and_pinned', plan_unchanged: true }]);
  assert.deepEqual(r.pins, [{ job_id: t.jobId, branch: st.job.branch, verify_full: 'node --test', install: null, pinned_by: 'person' }]);
  // used once: DF would record a second approval in the same phase; company-factory does not ask it to
  const again = await t.gate.decide('approved', 'person', 'again');
  assert.ok(!again.ok && again.error.code === 'DF_PLAN_ALREADY_DECIDED', JSON.stringify(again));
  assert.equal((await t.rows()).decisions.length, 1);
  await assert.rejects(t.pool.query("UPDATE df_plan_decisions SET decision = 'rejected'"), /append-only/);
  await assert.rejects(t.pool.query("UPDATE df_plan_decision_results SET outcome = 'x'"), /append-only/);
});

test('DF plan gate: a rejection needs words, is recorded and passed to DF, and pins nothing', { skip }, async () => {
  const t = await setup();
  const empty = await t.gate.decide('rejected', 'person', '  ');
  assert.ok(!empty.ok && empty.error.code === 'REJECT_REASON_REQUIRED');
  const d = await t.gate.decide('rejected', 'person', 'split card C1');
  assert.ok(d.ok && d.decision === 'rejected', JSON.stringify(d));
  assert.equal((await planGate(t.root))!.status, 'rejected');
  const r = await t.rows();
  assert.deepEqual(r.decisions.map((x) => [x.decision, x.note]), [['rejected', 'split card C1']]);
  assert.deepEqual(r.results, [{ outcome: 'rejected', plan_unchanged: true }]);
  assert.deepEqual(r.pins, []);
});

test('DF plan gate: nothing is approved when the test command cannot be pinned, the job is foreign, drifted or tampered', { skip }, async () => {
  for (const [o, code] of [
    [{ verifyFull: '' }, 'JOB_PIN_INVALID'],
    [{ verifyFull: 'npm test && rm -rf /' }, 'JOB_PIN_INVALID'],
    [{ fromFactory: false }, 'DF_JOB_NOT_FROM_FACTORY'],
    [{ settingsPin: false }, 'DF_SETTINGS_DRIFT'],
  ] as const) {
    const t = await setup(o);
    const d = await t.gate.decide('approved', 'person', 'ok');
    assert.ok(!d.ok && d.error.code === code, `${JSON.stringify(o)} → ${JSON.stringify(d)}`);
    assert.match(d.error.message, /nothing was decided/);
    assert.equal(await planGate(t.root), null, 'DF was not asked');
    assert.deepEqual(await t.rows(), { decisions: [], results: [], pins: [] });
  }
  // tampered: a synthetic copy of a job at its gate, job.json changed outside dl; DF is never asked
  const t = await setup();
  const copy = join(sandbox().base, 'copy');
  cpSync(t.root, copy, { recursive: true });
  appendFileSync(jobFile(copy, t.jobId, 'job.json'), ' ');
  let asked = false;
  const g = new DfPlanGate(t.pool, { root: copy, repositoryId: 'repo-copy', holder: 'cf-test' }, { lease: t.lease, pins: t.pins, runDf: async () => { asked = true; return ''; } });
  const d = await g.decide('approved', 'person', 'ok');
  assert.ok(!d.ok && d.error.code === 'DF_STATE_TAMPERED', JSON.stringify(d));
  assert.equal(asked, false);
  assert.deepEqual((await t.rows()).decisions, []);
});

test('DF plan gate: a conflicting pin, a held lease or another phase decide nothing', { skip }, async () => {
  const t = await setup();
  assert.ok((await t.pins.pin({ job_id: t.jobId, repo: t.root, branch: 'other', verify_full: 'node --test', pinned_by: 'operator' })).ok);
  const c = await t.gate.decide('approved', 'person', 'ok');
  assert.ok(!c.ok && c.error.code === 'JOB_PIN_CONFLICT', JSON.stringify(c));

  const u = await setup();
  const token = await u.lease.acquire(u.repositoryId, 'someone-else', 60);
  assert.ok(token);
  const l = await u.gate.decide('approved', 'person', 'ok');
  assert.ok(!l.ok && l.error.code === 'LEASE_HELD', JSON.stringify(l));
  assert.equal(await planGate(u.root), null);
  assert.deepEqual((await u.rows()).decisions, []);

  const v = newDfJob();
  const { pool } = await freshSchema({ max: 2 });
  const g = new DfPlanGate(pool, { root: v.root, repositoryId: 'repo-x', holder: 'h' }, { lease: new LeaseManager(pool), pins: new JobPinStore(pool), runDf: async () => 'x' });
  assert.equal(await g.waiting(), null);
  const n = await g.decide('approved', 'person', 'ok');
  assert.ok(!n.ok && n.error.code === 'NO_DF_PLAN_WAITING', JSON.stringify(n));
});

test('DF plan gate: DF refusing, or the plan files changing while the decision is recorded, leaves no pin', { skip }, async () => {
  const refused = await setup({ runDf: () => async () => 'dl: REFUSED — simulated' });
  const r = await refused.gate.decide('approved', 'person', 'ok');
  assert.ok(!r.ok && r.error.code === 'DF_REFUSED', JSON.stringify(r));
  assert.deepEqual(r.error.details, [{ field: 'deliver_floor', reason: 'dl: REFUSED — simulated' }]);
  let rows = await refused.rows();
  assert.equal(rows.decisions.length, 1, 'the decision was recorded before DF was asked');
  assert.deepEqual(rows.results, [{ outcome: 'DF_REFUSED', plan_unchanged: true }]);
  assert.deepEqual(rows.pins, []);

  const changed = await setup({ runDf: (real, root, jobId) => async (cmd, typed) => {
    const out = await real(cmd, typed);
    appendFileSync(jobFile(root, jobId, 'plan.md'), 'AC-2 added while the person was deciding\n');
    return out;
  } });
  const c = await changed.gate.decide('approved', 'person', 'ok');
  assert.ok(!c.ok && c.error.code === 'DF_PLAN_CHANGED', JSON.stringify(c));
  assert.match(c.error.message, /No job pin was written/);
  assert.equal((await planGate(changed.root))!.status, 'approved', 'DF recorded it; company-factory says so');
  rows = await changed.rows();
  assert.deepEqual(rows.results, [{ outcome: 'DF_PLAN_CHANGED', plan_unchanged: false }]);
  assert.deepEqual(rows.pins, [], 'no pin: the independent verification refuses this job');
});
