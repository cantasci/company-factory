// The entry flow (D-041) against the REAL pinned Ruflo 3.84.2 (advice through the MCP gate), the REAL pinned dl (the DF job)
// and Postgres. Ruflo runs only under .sandbox/ with its own HOME and workspace; DF only in a throw-away sandbox repository.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FactoryFlow, titleOf, type Advisor, type FlowConfig } from '../../src/factory/flow.ts';
import { McpGate } from '../../src/mcp/gate.ts';
import { PolicyStore, MCP_TOOL_POLICY } from '../../src/policy/store.ts';
import { SafetyStore } from '../../src/security/incident.ts';
import { RufloClient } from '../../src/adapters/ruflo/client.ts';
import { DlDriver } from '../../src/adapters/deliver-floor/dl.ts';
import { readDfState } from '../../src/adapters/deliver-floor/state.ts';
import { settingsViolations } from '../../src/adapters/deliver-floor/pins.ts';
import { LeaseManager } from '../../src/execution/lease.ts';
import type { SigningKey } from '../../src/contract/plan.ts';
import { closeAll, freshSchema, pgSkip } from '../support/pg.ts';
import { dfSkip, dlConfig, git, repoWith, sandbox } from '../adapters/deliver-floor/support.ts';

after(closeAll);
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CLI = join(ROOT, '.sandbox/r1/install/node_modules/@claude-flow/cli/bin/cli.js');
const skip = pgSkip || dfSkip;
const rufloSkip = skip || (existsSync(CLI) ? false : 'the pinned Ruflo sandbox install (.sandbox/r1/install) is missing');
const ADVICE_RULE = { 'ruflo/guidance_recommend': { capability: 'repository_read', side_effects: 'workspace', retry_safe: false,
  evidence: 'tests/adapters/ruflo/client.test.ts; tests/factory/flow.test.ts',
  args: { type: 'object', additionalProperties: false, required: ['task'], properties: { task: { type: 'string', maxLength: 4000 } } } } };
const okAdvisor: Advisor = { call: async () => ({ ok: true, text: '{"recommendations":["test advice"]}', attempts: 1 }) };

async function setup(o: { allowAdvice: boolean; advisor?: (gate: McpGate, run: string) => Advisor }) {
  const { pool, schema } = await freshSchema({ max: 6 });
  const gate = new McpGate(pool, new SafetyStore(pool));
  if (o.allowAdvice) assert.ok(!('error' in (await new PolicyStore(pool).set(MCP_TOOL_POLICY, { tools: ADVICE_RULE }, { changedBy: 'test', reason: 'advice tool proven in client.test.ts' }))));
  const s = sandbox();
  const root = join(s.base, 'repo');
  repoWith(root, s.home, { 'README.md': 'demo\n' });
  const key = generateKeyPairSync('ed25519');
  const registry = new Map<string, SigningKey>([['cf-planner-test', { issuer: 'ruflo', publicKey: key.publicKey, notBefore: new Date('2026-01-01'), notAfter: new Date('2028-01-01'), revoked: false }]]);
  const lease = new LeaseManager(pool);
  const df = new DlDriver(dlConfig(s), lease, new SafetyStore(pool));
  const cfg: FlowConfig = {
    target: { organizationId: 'org-1', projectId: 'proj-1', repositoryId: `repo-${randomBytes(3).toString('hex')}`, root },
    signer: { keyId: 'cf-planner-test', privateKey: key.privateKey }, registry, policyVersion: '2.1', contextVersion: 'ctx-1',
    mandatoryTests: ['verify_full', 'gate_verify'], holder: 'cf-test', budget: { max_cost_usd: 5, max_tokens: 100000, max_requests: 200, max_duration_seconds: 3600 },
  };
  const run = join(ROOT, '.sandbox/s5', `flow-${randomBytes(4).toString('hex')}`);
  mkdirSync(join(run, 'ws'), { recursive: true }); mkdirSync(join(run, 'home'), { recursive: true });
  const advisor = o.advisor ? o.advisor(gate, run) : okAdvisor;
  return { pool, schema, gate, lease, root, s, cfg, flow: new FactoryFlow(pool, cfg, { gate, advisor, df, lease }) };
}
const rufloFor = (gate: McpGate, run: string) => new RufloClient({ cliPath: CLI, workspace: join(run, 'ws'), home: join(run, 'home') }, gate);

test('entry flow: Ruflo advises through the gate, the plan waits for the person, approval starts the DF job once', { skip: rufloSkip }, async () => {
  let ruflo: RufloClient | undefined;
  const t = await setup({ allowAdvice: true, advisor: (g, run) => (ruflo = rufloFor(g, run)) });
  try {
    assert.ok((await ruflo!.start()).ok);
    const p = await t.flow.propose('Add input validation to the login form', 'person');
    assert.ok(p.ok, JSON.stringify(p));
    assert.match(p.advice, /recommendations/);
    assert.equal(p.plan.approval_requirement.required, true);
    assert.deepEqual(p.plan.test_plan.required_tests, ['verify_full', 'gate_verify']);
    const reg = (await t.pool.query(`SELECT status FROM ${t.schema}.plan_registrations WHERE execution_id = $1`, [p.plan.execution_id])).rows[0];
    assert.equal(reg.status, 'AWAITING_APPROVAL');
    const calls = (await t.pool.query(`SELECT tool, decision FROM ${t.schema}.mcp_gate_decisions`)).rows;
    assert.deepEqual(calls, [{ tool: 'guidance_recommend', decision: 'allow' }], 'exactly one gated advice call');
    assert.equal(existsSync(join(t.root, '.work')), false, 'nothing reaches Deliver Floor before the approval');
    const d = await t.flow.decide('approved', 'person', 'looks right');
    assert.ok(d.ok && d.decision === 'approved', JSON.stringify(d));
    const st = await readDfState(t.root);
    assert.equal(st.job.id, d.dfJobId);
    assert.deepEqual(settingsViolations(st.job), [], 'settings pin applied');
    assert.equal((await t.pool.query(`SELECT status FROM ${t.schema}.plan_registrations WHERE execution_id = $1`, [p.plan.execution_id])).rows[0].status, 'RUNNING');
    const again = await t.flow.decide('approved', 'person', 'twice');
    assert.ok(!again.ok && again.error.code === 'NO_PENDING_PLAN', 'an approval is used once');
    await assert.rejects(t.pool.query(`UPDATE ${t.schema}.factory_decisions SET decision = 'rejected'`), /append-only/);
    await assert.rejects(t.pool.query(`UPDATE ${t.schema}.factory_proposals SET request = 'something else'`), /append-only/);
  } finally { ruflo?.close(); }
});

test('entry flow: with the production tool policy (no tools) Ruflo is refused, so no plan is made', { skip: rufloSkip }, async () => {
  let ruflo: RufloClient | undefined;
  const t = await setup({ allowAdvice: false, advisor: (g, run) => (ruflo = rufloFor(g, run)) });
  try {
    assert.ok((await ruflo!.start()).ok);
    const p = await t.flow.propose('Add input validation to the login form', 'person');
    assert.ok(!p.ok && p.error.code === 'RUFLO_ADVICE_UNAVAILABLE' && /MCP_TOOL_NOT_ALLOWED/.test(p.error.details[0]!.reason), JSON.stringify(p));
    assert.equal((await t.pool.query(`SELECT count(*)::int AS n FROM ${t.schema}.factory_proposals`)).rows[0].n, 0);
    assert.ok(!(await t.flow.decide('approved', 'person', '')).ok);
  } finally { ruflo?.close(); }
});

test('entry flow: rejection, expiry, a moved repository head, a held lease and bad requests approve nothing', { skip }, async () => {
  const t = await setup({ allowAdvice: false });
  for (const bad of ['', '--force everything', 'a\u0000b', 'x'.repeat(4001)]) {
    const r = await t.flow.propose(bad, 'person');
    assert.ok(!r.ok && r.error.code === 'REQUEST_INVALID', JSON.stringify(bad.slice(0, 20)));
  }
  assert.ok((await t.flow.propose('first request', 'person')).ok);
  const rej = await t.flow.decide('rejected', 'person', 'not now');
  assert.ok(rej.ok && rej.decision === 'rejected');
  assert.ok(!(await t.flow.decide('approved', 'person', '')).ok, 'a rejected plan cannot be approved afterwards');

  const now = new Date();
  assert.ok((await t.flow.propose('second request', 'person', now)).ok);
  const late = await t.flow.decide('approved', 'person', '', new Date(now.getTime() + 16 * 60_000));
  assert.ok(!late.ok && late.error.code === 'PLAN_EXPIRED', JSON.stringify(late));
  assert.ok(!late.ok && /start again/.test(late.error.message));
  assert.equal(existsSync(join(t.root, '.work')), false, 'no DF job from an expired plan');

  assert.ok((await t.flow.propose('third request', 'person')).ok);
  writeFileSync(join(t.root, 'README.md'), 'moved\n');
  git(t.root, t.s.home, 'commit', '-qam', 'moved');
  const moved = await t.flow.decide('approved', 'person', '');
  assert.ok(!moved.ok && moved.error.code === 'BASE_COMMIT_MISMATCH', JSON.stringify(moved));

  assert.ok((await t.flow.propose('fourth request', 'person')).ok);
  assert.ok(await t.lease.acquire(t.cfg.target.repositoryId, 'someone-else', 60));
  const held = await t.flow.decide('approved', 'person', '');
  assert.ok(!held.ok && held.error.code === 'LEASE_HELD');
  const start = (await t.pool.query(`SELECT outcome, df_job_id FROM ${t.schema}.factory_job_starts`)).rows;
  assert.deepEqual(start, [{ outcome: 'LEASE_HELD', df_job_id: null }], 'the failed start is recorded');
  assert.equal(existsSync(join(t.root, '.work')), false);
});

test('titleOf keeps only safe words for dl', () => {
  assert.equal(titleOf('Add input-validation to the "login" form, please now'), 'Add input validation to the login');
  assert.equal(titleOf('ğüş çö'), 'gus co');
  assert.equal(titleOf('!!!'), 'job');
});
