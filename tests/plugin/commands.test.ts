// The person's commands in the BUILT plugin (D-041), end to end: skills/<command>/run.sh → runtime/scripts/cf.ts → the REAL
// pinned Ruflo (advice through the MCP gate) → the signed plan → approval → the REAL pinned dl starts the Deliver Floor job →
// DF plans (simulated with dl commands, support.ts toPlanGate) → approve at DF's plan gate through DF's own slash.sh → pin.
// The setup step is simulated: the runtime's node_modules and the Ruflo install are linked from this repository's (Ruflo only
// under .sandbox/); the data folder, keys, Deliver Floor HOME and repository are throw-away.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PolicyStore, MCP_TOOL_POLICY } from '../../src/policy/store.ts';
import { readDfState } from '../../src/adapters/deliver-floor/state.ts';
import { closeAll, conn, freshSchema, pgSkip } from '../support/pg.ts';
import { dfSkip, NODE_REPO, PATH_DIRS, repoWith, sandbox, toPlanGate } from '../adapters/deliver-floor/support.ts';
import { tempDir } from '../support/tmp.ts';

after(closeAll);
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const RUFLO = join(ROOT, '.sandbox/r1/install');
const skip = pgSkip || dfSkip || (existsSync(RUFLO) ? false : 'the pinned Ruflo sandbox install (.sandbox/r1/install) is missing')
  || (existsSync(join(ROOT, '.refs/deliver-floor/.git')) ? false : 'the pinned Deliver Floor checkout is missing');

test('the person\'s commands: start shows Ruflo\'s advice and a signed plan; approve starts the DF job; status shows it', { skip }, async () => {
  const out = join(tempDir('cf-cmd-'), 'dist');
  execFileSync(process.execPath, ['--no-warnings', join(ROOT, 'scripts/build-plugin.ts'), '--host', 'claude', '--out', out], { cwd: ROOT });
  const plugin = join(out, 'company-factory');
  symlinkSync(join(ROOT, 'node_modules'), join(plugin, 'runtime', 'node_modules'));

  const { pool, schema } = await freshSchema({ max: 2 });
  assert.ok(!('error' in (await new PolicyStore(pool).set(MCP_TOOL_POLICY, { tools: { 'ruflo/guidance_recommend': { capability: 'repository_read', side_effects: 'workspace', retry_safe: false,
    evidence: 'tests/plugin/commands.test.ts', args: { type: 'object', additionalProperties: false, required: ['task'], properties: { task: { type: 'string', maxLength: 4000 } } } } } }, { changedBy: 'test', reason: 'advice tool for the command test' }))));
  const data = join(ROOT, '.sandbox/s5', `cmd-${randomBytes(4).toString('hex')}`);
  mkdirSync(join(data, 'keys'), { recursive: true });
  symlinkSync(RUFLO, join(data, 'ruflo'));
  const key = generateKeyPairSync('ed25519');
  writeFileSync(join(data, 'keys', 'planner.key'), key.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  writeFileSync(join(data, 'keys', 'planner.pub'), key.publicKey.export({ type: 'spki', format: 'pem' }));
  writeFileSync(join(data, 'pg.password'), conn().password, { mode: 0o600 });
  const c = conn();
  writeFileSync(join(data, 'config.json'), JSON.stringify({
    pg: { host: c.host, port: c.port, user: c.user, database: c.database, password_file: join(data, 'pg.password'), schema },
    signer: { key_id: 'cf-planner-cmd', private_key_file: join(data, 'keys', 'planner.key'), public_key_file: join(data, 'keys', 'planner.pub'), not_before: '2026-01-01T00:00:00Z', not_after: '2028-01-01T00:00:00Z' },
    organization_id: 'local', project_id: 'local', policy_version: '2.1', context_version: 'ctx-1', mandatory_tests: ['verify_full', 'gate_verify'],
    budget: { max_cost_usd: 5, max_tokens: 100000, max_requests: 200, max_duration_seconds: 3600 },
  }));

  const s = sandbox();
  const repo = join(s.base, 'repo');
  repoWith(repo, s.home, { 'README.md': 'demo\n', ...NODE_REPO });
  const env = { PATH: PATH_DIRS.join(':'), HOME: s.home, DELIVER_HOME: s.deliverHome, CF_DATA_DIR: data, CF_PERSON: 'tester', LANG: 'C' };
  const run = (cmd: string, typed = '', dataDir = data) => {
    const r = spawnSync('bash', [join(plugin, 'skills', cmd, 'run.sh'), cmd], { cwd: repo, input: typed, encoding: 'utf8', env: { ...env, CF_DATA_DIR: dataDir }, timeout: 120_000 });
    assert.equal(r.status, 0, `${cmd} always exits 0 (Claude Code drops a failing command's output): ${r.stderr}`);
    return r.stdout;
  };

  assert.match(run('start', 'x', join(data, 'nope')), /company-factory is not set up/);
  const started = run('start', 'Add input validation to the login form');
  assert.match(started, /^PLAN CF-\S+: waiting for your approval until \d{4}-/m, started);
  assert.match(started, /Ruflo's advice:\n.*recommendations/s);
  assert.match(started, /plan hash: sha256:[0-9a-f]{64}/);
  assert.match(started, /approve: \/company-factory:approve/);
  assert.equal(existsSync(join(repo, '.work')), false, 'nothing reaches Deliver Floor before the approval');
  assert.match(run('status'), /^waiting for your decision: CF-/m);

  const approved = run('approve', 'go');
  const dfJob = /DF JOB STARTED (\S+)/.exec(approved)?.[1];
  assert.ok(dfJob, approved);
  assert.equal((await readDfState(repo)).job.id, dfJob);
  assert.match(run('status'), new RegExp(`started -> Deliver Floor job ${dfJob}`));
  assert.match(run('approve', 'again'), /^no plan is waiting for a decision/, 'no plan is waiting: the decision cannot be reused, DF is not asked');
  const decided = (await pool.query(`SELECT decision, decided_by FROM ${schema}.factory_decisions`)).rows;
  assert.deepEqual(decided, [{ decision: 'approved', decided_by: 'tester' }]);

  // Deliver Floor plans the job and stops at its plan gate; the person approves it with the same command
  toPlanGate(repo, s, dfJob);
  const dfApproved = run('approve', 'the plan is right');
  assert.match(dfApproved, new RegExp(`^DF PLAN APPROVED ${dfJob}$`, 'm'), dfApproved);
  assert.match(dfApproved, /^plan\.md sha256:[0-9a-f]{64}$/m);
  assert.match(dfApproved, /^pinned for the independent verification: branch \S+; tests: node --test; install: none$/m);
  assert.match(dfApproved, /Deliver Floor says:\nplan: approved/);
  const st = await readDfState(repo);
  assert.equal((st.job.gates as { plan: { status: string } }).plan.status, 'approved');
  assert.deepEqual((await pool.query(`SELECT job_id, branch, verify_full, pinned_by FROM ${schema}.df_job_pins`)).rows,
    [{ job_id: dfJob, branch: st.job.branch, verify_full: 'node --test', pinned_by: 'tester' }]);
  assert.match(run('approve', 'again'), /^REFUSED DF_PLAN_ALREADY_DECIDED/m);
  assert.deepEqual((await pool.query(`SELECT decision, decided_by, note FROM ${schema}.df_plan_decisions`)).rows,
    [{ decision: 'approved', decided_by: 'tester', note: 'the plan is right' }]);
});
