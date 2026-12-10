// The adapter's dl driver (lease + fencing, pinned dl, headless), the post-merge decision protocol (D-021) and the preflight
// (D-022, GAP-057, GAP-058), against real DF jobs from the pinned dl and Postgres.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DlDriver, SETTINGS_PIN_EXPR } from '../../../src/adapters/deliver-floor/dl.ts';
import { decidePostMerge, PostMergeStore, UNSURE_BELOW } from '../../../src/adapters/deliver-floor/post-merge.ts';
import { preflight, enforcePreflight } from '../../../src/adapters/deliver-floor/preflight.ts';
import { settingsViolations } from '../../../src/adapters/deliver-floor/pins.ts';
import { readDfState, sha256 } from '../../../src/adapters/deliver-floor/state.ts';
import { branchHead, gitDirOf } from '../../../src/adapters/deliver-floor/git-tree.ts';
import { LeaseManager } from '../../../src/execution/lease.ts';
import { SafetyStore } from '../../../src/security/incident.ts';
import { factoryError } from '../../../src/contract/errors.ts';
import { closeAll, freshSchema, pgSkip } from '../../support/pg.ts';
import { KIT, PIN, dfSkip, dl, dlConfig, git, newDfJob, sandbox } from './support.ts';

after(closeAll);
const skip = dfSkip || pgSkip;
const open = { assertToolsEnabled: async () => null };
const jobJson = (root: string, jobId: string) => readFileSync(join(root, '.work', jobId, 'job.json'));

test('dl driver: applySettingsPin and checkpoint run headless under a live lease; every write is fenced', { skip }, async () => {
  const { pool } = await freshSchema();
  const lease = new LeaseManager(pool);
  const { root, s } = newDfJob();
  const d = new DlDriver(dlConfig(s), lease, open);
  const token = (await lease.acquire('repo-A', 'adapter-1', 60))!;
  const w = { executionId: 'e1', repoId: 'repo-A', holder: 'adapter-1', token };
  const r = await d.applySettingsPin(root, w);
  assert.ok(r.ok, JSON.stringify(r));
  const st = await readDfState(root);
  assert.deepEqual(settingsViolations(st.job), []);
  assert.equal(st.seals.job, 'ok');
  assert.ok((await d.checkpoint(root, w)).ok);
  assert.ok((await d.board(root)).ok);
  const writes = (await pool.query('SELECT holder, fencing_token, what FROM fenced_writes ORDER BY seq')).rows;
  assert.deepEqual(writes, [{ holder: 'adapter-1', fencing_token: token, what: 'dl jobset' }, { holder: 'adapter-1', fencing_token: token, what: 'dl checkpoint' }]);
  assert.match(SETTINGS_PIN_EXPR, /^\.settings\.suite_runs="card" \| \.settings\.merge_verify=true \| \.settings\.qa_verify_full=true \| \.settings\.suite_reuse=false \| \.settings\.gates\.plan=true$/);
});

test('dl driver: a stale lease holder is fenced out before dl runs; a held execution runs nothing', { skip }, async () => {
  const { pool } = await freshSchema();
  const lease = new LeaseManager(pool);
  const { root, jobId, s } = newDfJob();
  const before = sha256(jobJson(root, jobId));
  const old = (await lease.acquire('repo-B', 'a', 1))!;
  await new Promise((r) => setTimeout(r, 1300));
  assert.equal(await lease.acquire('repo-B', 'b', 60), old + 1);
  const d = new DlDriver(dlConfig(s), lease, open);
  const stale = await d.applySettingsPin(root, { executionId: 'e1', repoId: 'repo-B', holder: 'a', token: old });
  assert.ok(!stale.ok && stale.error.code === 'FENCED_OUT', JSON.stringify(stale));
  assert.equal(sha256(jobJson(root, jobId)), before, 'dl did not run');
  const held = new DlDriver(dlConfig(s), lease, { assertToolsEnabled: async () => factoryError('EXECUTION_SECURITY_HOLD', 'conflict', 'held') });
  const h = await held.checkpoint(root, { executionId: 'e1', repoId: 'repo-B', holder: 'b', token: old + 1 });
  assert.ok(!h.ok && h.error.code === 'EXECUTION_SECURITY_HOLD');
});

test('dl driver: a dl that differs from the pin is refused; a timeout kills dl and reports DF_TIMEOUT', { skip: dfSkip }, async () => {
  const { root, s } = newDfJob();
  const wrongPin = new DlDriver({ ...dlConfig(s), dlSha256: '0'.repeat(64) }, {} as LeaseManager, open);
  const p = await wrongPin.board(root);
  assert.ok(!p.ok && p.error.code === 'DF_DL_PIN');
  const slow = new DlDriver(dlConfig(s, 1), {} as LeaseManager, open);
  const t = await slow.board(root);
  assert.ok(!t.ok && t.error.code === 'DF_TIMEOUT', JSON.stringify(t));
  assert.throws(() => new DlDriver({ ...dlConfig(s), pathDirs: ['relative/bin'] }, {} as LeaseManager, open), /absolute/);
});

test('post-merge decision table (D-021): the suite always reruns; unsure or disagreeing → ask the human', () => {
  const sha = 'c'.repeat(40);
  const sure = (extra_round: boolean) => ({ extra_round, confidence: 0.95 });
  const unsure = (extra_round: boolean) => ({ extra_round, confidence: UNSURE_BELOW - 0.01 });
  const cases: [unknown, unknown, boolean, string][] = [
    [sure(true), undefined, false, 'EXTRA_ROUND'],
    [sure(false), undefined, false, 'NO_EXTRA_ROUND'],
    [unsure(false), undefined, false, 'ASK_HUMAN'],
    [undefined, sure(true), false, 'ASK_HUMAN'],
    [sure(true), sure(true), true, 'EXTRA_ROUND'],
    [sure(false), sure(false), true, 'NO_EXTRA_ROUND'],
    [sure(true), sure(false), true, 'ASK_HUMAN'],
    [sure(false), unsure(false), true, 'ASK_HUMAN'],
    [unsure(true), sure(true), true, 'ASK_HUMAN'],
    [sure(false), undefined, true, 'ASK_HUMAN'],
    [sure(false), { extra_round: 'no', confidence: 1 }, true, 'ASK_HUMAN'],
    [{ extra_round: false, confidence: 1.5 }, sure(false), true, 'ASK_HUMAN'],
    [{ extra_round: false, confidence: Number.NaN }, undefined, false, 'ASK_HUMAN'],
    [sure(false), sure(true), false, 'NO_EXTRA_ROUND'],
  ];
  for (const [michael, ruflo, rufloEnabled, want] of cases) {
    const d = decidePostMerge({ mergeSha: sha, michael, ruflo, rufloEnabled, policy: { version: 1, unsure_below: UNSURE_BELOW } });
    assert.equal(d.outcome, want, JSON.stringify({ michael, ruflo, rufloEnabled, reason: d.reason }));
    assert.equal(d.suite_rerun, true);
  }
});

test('post-merge decisions are bound to the job branch head read from git, stored once and append-only', { skip }, async () => {
  const { pool, schema } = await freshSchema();
  const store = new PostMergeStore(pool);
  const { root, jobId, s } = newDfJob();
  const branch = { gitDir: gitDirOf(root), name: `job/${jobId}` };
  const head = await branchHead(branch.gitDir, branch.name);
  const d = decidePostMerge({ mergeSha: head, michael: { extra_round: false, confidence: 0.9 }, ruflo: null, rufloEnabled: false, policy: { version: 1, unsure_below: 0.8 } });
  const ok = await store.record(jobId, branch, d);
  assert.ok(ok.ok, JSON.stringify(ok));
  assert.deepEqual(await store.get(jobId, head), { outcome: 'NO_EXTRA_ROUND', reason: d.reason, policy_version: 1 });
  const again = await store.record(jobId, branch, { ...d, outcome: 'EXTRA_ROUND' });
  assert.ok(!again.ok && again.error.code === 'POST_MERGE_ALREADY_DECIDED');
  // review S4-R9: the head moves on (another merge); a decision for the old SHA is stale, whatever the caller claims
  const later = git(root, s.home, 'commit-tree', `${head}^{tree}`, '-p', head, '-m', 'later merge').trim();
  git(root, s.home, 'update-ref', `refs/heads/${branch.name}`, later, head);
  const stale = await store.record(jobId, branch, { ...d, merge_sha: head });
  assert.ok(!stale.ok && stale.error.code === 'POST_MERGE_STALE', JSON.stringify(stale));
  const bad = await store.record(jobId, branch, { ...d, merge_sha: 'zz' });
  assert.ok(!bad.ok && bad.error.code === 'POST_MERGE_BAD_SHA');
  const gone = await store.record(jobId, { gitDir: branch.gitDir, name: 'job/none' }, { ...d, merge_sha: 'e'.repeat(40) });
  assert.ok(!gone.ok && gone.error.code === 'POST_MERGE_HEAD_UNKNOWN');
  for (const sql of [`DELETE FROM ${schema}.post_merge_decisions`, `UPDATE ${schema}.post_merge_decisions SET outcome='EXTRA_ROUND'`, `TRUNCATE ${schema}.post_merge_decisions`])
    await assert.rejects(() => pool.query(sql), /append-only/, sql);
});

function pluginConfig(base: string) {
  const cfg = join(base, 'claude'), install = join(cfg, 'plugins', 'cache', 'deliver-floor', 'deliver', '0.25.1');
  mkdirSync(join(cfg, 'plugins'), { recursive: true });
  cpSync(KIT, install, { recursive: true });
  writeFileSync(join(cfg, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'deliver@deliver-floor': [{ installPath: install }] } }));
  writeFileSync(join(cfg, 'settings.json'), JSON.stringify({ enabledPlugins: { 'deliver@deliver-floor': true } }));
  return cfg;
}

test('preflight: pinned settings + guard hooks + intact seals pass; any violation puts the execution on SECURITY_HOLD', { skip }, async () => {
  const { pool } = await freshSchema();
  const safety = new SafetyStore(pool);
  const { root, s } = newDfJob();
  const cfg = pluginConfig(sandbox().base);
  const drift = await preflight({ root, claudeConfigDir: cfg, pin: PIN });
  assert.deepEqual(drift.violations.map((v) => v.detail.split(' ')[0]), ['settings.suite_runs', 'settings.suite_reuse', 'settings.gates.plan'], 'a fresh DF job is not pinned yet');
  dl(root, s, 'jobset', SETTINGS_PIN_EXPR);
  const good = await enforcePreflight({ root, claudeConfigDir: cfg, pin: PIN }, safety, 'exec-pf');
  assert.ok(good.ok, JSON.stringify(good));
  assert.equal(await safety.assertToolsEnabled('exec-pf'), null);
  const noHooks = sandbox().base;
  const bad = await enforcePreflight({ root, claudeConfigDir: noHooks, pin: PIN }, safety, 'exec-pf');
  assert.ok(!bad.ok && bad.error.code === 'DF_PREFLIGHT_FAILED');
  assert.deepEqual(bad.error.details.map((x) => x.field), ['guard_hooks', 'guard_hooks', 'guard_hooks']);
  assert.equal((await safety.assertToolsEnabled('exec-pf'))?.error.code, 'EXECUTION_SECURITY_HOLD');
  const events = await safety.events('exec-pf');
  assert.equal(events.at(-1)!.type, 'SECURITY_INCIDENT');
  assert.equal((events.at(-1)!.detail as { kind: string }).kind, 'df_preflight');
  const notDf = await preflight({ root: sandbox().base, claudeConfigDir: cfg, pin: PIN });
  assert.deepEqual(notDf.violations.map((v) => v.check), ['df_state']);
});

test('review S4-R6: a dl that leaves a detached child holding its pipes still returns on timeout', { skip: dfSkip }, async () => {
  const { base } = sandbox();
  const pidFile = join(base, 'child.pid');
  const fake = join(base, 'fake-dl'), spawner = join(base, 'spawn.mjs');
  writeFileSync(spawner, `import { spawn } from 'node:child_process'; import { writeFileSync } from 'node:fs';
const c = spawn('/bin/sleep', ['30'], { detached: true, stdio: 'inherit' }); writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); c.unref();\n`);
  writeFileSync(fake, `#!/bin/bash\n'${process.execPath}' '${spawner}'\nsleep 100\n`, { mode: 0o755 });
  // 2 s: the fake dl must start node and its detached child before the timeout, also on a loaded machine (a 500 ms limit
  // failed once while the npx installer test ran in parallel: evidence/P1/03-tests-full-npx-installer.log)
  const d = new DlDriver({ ...dlConfig(sandbox(), 2000), dlPath: fake, dlSha256: sha256(readFileSync(fake)) }, {} as LeaseManager, open);
  const t0 = Date.now();
  const r = await d.board(base);
  assert.ok(!r.ok && r.error.code === 'DF_TIMEOUT', JSON.stringify(r));
  assert.ok(Date.now() - t0 < 8000, `returned after ${Date.now() - t0} ms`);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  let alive = true;
  try { process.kill(pid, 0); } catch { alive = false; }
  assert.equal(alive, true, 'the detached child really was holding the pipes (the scenario happened)');
  process.kill(pid, 'SIGKILL');
});

test('review S4-R7: repository git config that can run code refuses the dl call before dl runs', { skip }, async () => {
  const { pool } = await freshSchema();
  const lease = new LeaseManager(pool);
  const { root, jobId, s } = newDfJob();
  const before = sha256(jobJson(root, jobId));
  git(root, s.home, 'config', 'core.fsmonitor', '/bin/echo');
  const d = new DlDriver(dlConfig(s), lease, open);
  const token = (await lease.acquire('repo-C', 'a', 60))!;
  const r = await d.applySettingsPin(root, { executionId: 'e1', repoId: 'repo-C', holder: 'a', token });
  assert.ok(!r.ok && r.error.code === 'DF_GIT_CONFIG_REFUSED', JSON.stringify(r));
  assert.equal(sha256(jobJson(root, jobId)), before, 'dl did not run');
  git(root, s.home, 'config', '--unset', 'core.fsmonitor');
  assert.ok((await d.applySettingsPin(root, { executionId: 'e1', repoId: 'repo-C', holder: 'a', token })).ok);
});

test('review S4-R8: a lease lost while dl ran is reported (the write is then not covered by the lease)', { skip: dfSkip }, async () => {
  const { root, s } = newDfJob();
  let renewals = 0;
  const flaky = { renew: async () => ++renewals === 1, fencedWrite: async () => ({ ok: true as const }) } as unknown as LeaseManager;
  const d = new DlDriver(dlConfig(s), flaky, open);
  const r = await d.checkpoint(root, { executionId: 'e1', repoId: 'repo-D', holder: 'a', token: 1 });
  assert.ok(!r.ok && r.error.code === 'LEASE_LOST_DURING_DL', JSON.stringify(r));
  assert.equal(renewals, 2, 'checked before and after the call');
});
