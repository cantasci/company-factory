// MCP tool gate (S5, D-035 #3-#6, #8): the attack scenarios the user asked to see refused — unauthorised tool call, altered
// approval, replay, argument manipulation, policy change — plus hold/cancellation, fail-closed and audit. Real Postgres.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { signPlan, type ExecutionPlan, type SigningKey, type VerifyContext } from '../../src/contract/plan.ts';
import { McpGate, parseToolName, isRuflo, type Host } from '../../src/mcp/gate.ts';
import { runGateHook } from '../../src/mcp/hook.ts';
import { PolicyStore, MCP_TOOL_POLICY } from '../../src/policy/store.ts';
import { SafetyStore } from '../../src/security/incident.ts';
import { createPool } from '../../src/store/db.ts';
import { closeAll, freshSchema, pgSkip as skip, conn } from '../support/pg.ts';

after(closeAll);
const NOW = new Date('2026-12-07T10:05:00Z');
const base = JSON.parse(readFileSync(new URL('../fixtures/plan.unsigned.json', import.meta.url), 'utf8')) as ExecutionPlan;
const planner = generateKeyPairSync('ed25519'), stranger = generateKeyPairSync('ed25519');
const registry = new Map<string, SigningKey>([['cf-planner-001', { issuer: 'ruflo', publicKey: planner.publicKey, notBefore: new Date('2026-01-01'), notAfter: new Date('2027-01-01'), revoked: false }]]);
const expected = { organization_id: 'org-001', project_id: 'project-001', repository_id: 'repo-001', job_id: 'JOB-20261207-1000-demo', task_id: 'T-01' };
const ctx: VerifyContext = { registry, now: NOW, expected, repoHeadSha: base.base_commit_sha, policyVersion: '2.1', contextVersion: 'ctx-7', mandatoryTests: ['verify_full', 'gate_verify'] };
let n = 0;
const plan = (mut: (p: ExecutionPlan) => void = () => {}, key = planner) => {
  const p = structuredClone(base); n++;
  p.execution_id = `exec-gate-${n}`; p.plan_id = `plan-gate-${n}`; p.idempotency_key = `idem-gate-${String(n).padStart(10, '0')}`;
  mut(p);
  return signPlan(p, { keyId: 'cf-planner-001', privateKey: key.privateKey });
};
const RULES = {
  'ruflo/system_status': { capability: 'repository_read', side_effects: 'workspace', retry_safe: true, evidence: 'tests/adapters/ruflo/client.test.ts',
    args: { type: 'object', additionalProperties: false, properties: { verbose: { type: 'boolean' }, components: { type: 'array', items: { type: 'string', maxLength: 64 }, maxItems: 8 } } } },
  'ruflo/guidance_recommend': { capability: 'repository_read', side_effects: 'workspace', retry_safe: true, evidence: 'tests/adapters/ruflo/client.test.ts',
    args: { type: 'object', additionalProperties: false, required: ['task'], properties: { task: { type: 'string', maxLength: 2000 } } } },
};
async function setup(rules: object = RULES) {
  const { pool, schema } = await freshSchema({ max: 6 });
  const safety = new SafetyStore(pool), gate = new McpGate(pool, safety), policies = new PolicyStore(pool);
  const v = await policies.set(MCP_TOOL_POLICY, { tools: rules }, { changedBy: 'test', reason: 'tools under test' });
  assert.ok(!('error' in v), JSON.stringify(v));
  return { pool, schema, safety, gate, policies };
}
const names = (t: string): [Host, string][] => [['claude', `mcp__claude-flow__${t}`], ['claude', `mcp__plugin_ruflo-core_ruflo__${t}`], ['codex', `mcp__ruflo__${t}`], ['grok', `ruflo__${t}`]];
const call = (gate: McpGate, exec: string | null, name: string, args: unknown, id: string | null, host: Host = 'claude', now = NOW) =>
  gate.decide({ host, rawName: name, tool: parseToolName(host, name), args, toolUseId: id, executionId: exec }, now);
const errCode = (r: unknown) => (r as { error?: { code: string } }).error?.code;

test('tool names: every one of the 400 real Ruflo 3.84.2 tools is recognised in all host formats', () => {
  const list = JSON.parse(readFileSync(new URL('../../evidence/SKELETON-S5/00-ruflo-tools-list.json', import.meta.url), 'utf8')) as { serverInfo: { version: string }; tools: { name: string }[] };
  assert.equal(list.serverInfo.version, '3.84.2');
  assert.equal(list.tools.length, 400);
  for (const { name } of list.tools) for (const [host, full] of names(name)) {
    const p = parseToolName(host, full);
    assert.ok(p && isRuflo(p) && p.tool === name, `${host} ${full}`);
  }
  assert.equal(parseToolName('claude', 'Bash'), null);
  assert.equal(parseToolName('gemini', 'mcp__ruflo__system_status'), null, 'Gemini is P4: not parsed yet');
});

test('ATTACK unauthorised tool call: outside an execution, unknown tools and servers, missing capability, unbound execution, unsupported host', { skip }, async () => {
  const { gate } = await setup();
  for (const [host, full] of names('system_status')) assert.equal((await call(gate, null, full, {}, 'x', host)).code, 'MCP_NO_EXECUTION', full);
  assert.equal((await call(gate, null, 'mcp__github__create_issue', {}, 'x')).decision, 'none', 'other servers outside an execution are the host\'s business');
  const p = plan();
  assert.ok((await gate.bindExecution(p, ctx, 'test', NOW)).ok);
  for (const t of ['terminal_execute', 'hooks_fast-apply', 'github_pr_manage', 'config_set', 'agentdb_store'])
    assert.equal((await call(gate, p.execution_id, `mcp__claude-flow__${t}`, {}, `id-${t}`)).code, 'MCP_TOOL_NOT_ALLOWED', t);
  assert.equal((await call(gate, p.execution_id, 'mcp__evil-server__system_status', {}, 'id-evil')).code, 'MCP_TOOL_NOT_ALLOWED', 'unknown server');
  const narrow = plan((q) => { q.required_capabilities = ['test_execution']; });
  assert.ok((await gate.bindExecution(narrow, ctx, 'test', NOW)).ok);
  assert.equal((await call(gate, narrow.execution_id, 'mcp__claude-flow__system_status', {}, 'id-cap')).code, 'MCP_CAPABILITY_NOT_GRANTED');
  assert.equal((await call(gate, 'exec-never-bound', 'mcp__claude-flow__system_status', {}, 'id-x')).code, 'MCP_EXECUTION_UNKNOWN');
  assert.equal((await runGateHook('gemini', JSON.stringify({ tool_name: 'mcp__ruflo__system_status' }), p.execution_id, gate)).exitCode, 2);
  for (const [host, full] of names('system_status')) assert.equal((await call(gate, p.execution_id, full, { verbose: true }, `ok-${host}-${full}`, host)).decision, 'allow', full);
});

test('ATTACK altered approval or plan: changed after signing, foreign key, approval required, tampered approval reference', { skip }, async () => {
  const { gate } = await setup();
  const p = plan();
  const widened = { ...p, required_capabilities: [...p.required_capabilities, 'secret_read_scoped'] };
  assert.equal(errCode(await gate.bindExecution(widened as ExecutionPlan, ctx, 'test', NOW)), 'PLAN_HASH_MISMATCH');
  assert.equal(errCode(await gate.bindExecution(plan(() => {}, stranger), ctx, 'test', NOW)), 'PLAN_SIGNATURE_INVALID');
  const needsApproval = plan((q) => { q.approval_requirement = { required: true, reason: 'high-risk change' }; });
  assert.equal(errCode(await gate.bindExecution(needsApproval, ctx, 'test', NOW)), 'MCP_APPROVAL_REQUIRED');
  const fakeApproval = { ...needsApproval, approval_reference: 'approval-forged-0001' };
  assert.equal(errCode(await gate.bindExecution(fakeApproval as ExecutionPlan, ctx, 'test', NOW)), 'PLAN_HASH_MISMATCH');
  assert.equal((await call(gate, needsApproval.execution_id, 'mcp__claude-flow__system_status', {}, 'id-a')).code, 'MCP_EXECUTION_UNKNOWN', 'nothing was bound');
});

test('ATTACK replay: the same call id, a second bind, calls after the end, a finished plan, an expired plan', { skip }, async () => {
  const { gate } = await setup();
  const p = plan();
  assert.ok((await gate.bindExecution(p, ctx, 'test', NOW)).ok);
  assert.equal((await call(gate, p.execution_id, 'mcp__claude-flow__system_status', {}, 'call-1')).decision, 'allow');
  assert.equal((await call(gate, p.execution_id, 'mcp__claude-flow__system_status', {}, 'call-1')).code, 'MCP_REPLAY');
  assert.equal(errCode(await gate.bindExecution(p, ctx, 'test', NOW)), 'MCP_ALREADY_BOUND');
  assert.equal((await call(gate, p.execution_id, 'mcp__claude-flow__system_status', {}, null)).code, 'MCP_CALL_ID_MISSING');
  await gate.endExecution(p.execution_id, 'job closed', 'COMPLETED', NOW);
  assert.equal((await call(gate, p.execution_id, 'mcp__claude-flow__system_status', {}, 'call-2')).code, 'MCP_EXECUTION_ENDED');
  assert.equal(errCode(await gate.bindExecution(p, ctx, 'test', NOW)), 'PLAN_REPLAY');
  const q = plan();
  assert.ok((await gate.bindExecution(q, ctx, 'test', NOW)).ok);
  assert.equal((await call(gate, q.execution_id, 'mcp__claude-flow__system_status', {}, 'late', 'claude', new Date('2026-12-07T10:20:00Z'))).code, 'MCP_PLAN_EXPIRED');
});

test('ATTACK argument manipulation: extra keys, wrong types, oversize, prototype keys, huge payloads — refused; raw arguments never stored', { skip }, async () => {
  const { gate, pool, schema } = await setup();
  const p = plan();
  assert.ok((await gate.bindExecution(p, ctx, 'test', NOW)).ok);
  const bad: [string, unknown][] = [
    ['extra key', { task: 'x', command: 'rm -rf /' }],
    ['wrong type', { task: 42 }],
    ['missing required', {}],
    ['oversize string', { task: 'a'.repeat(2001) }],
    ['prototype key', JSON.parse('{"task":"x","__proto__":{"admin":true}}')],
    ['constructor key', { task: 'x', constructor: { prototype: {} } }],
    ['nested object', { task: { $gt: '' } }],
    ['huge payload', { task: 'x', pad: 'y'.repeat(20_000) }],
    ['array instead of object', ['task']],
  ];
  for (const [label, args] of bad) assert.equal((await call(gate, p.execution_id, 'mcp__claude-flow__guidance_recommend', args, `bad-${label}`)).code, 'MCP_ARGS_INVALID', label);
  const secret = 'sk-ant-api03-supersecretsupersecretsupersecret';
  await call(gate, p.execution_id, 'mcp__claude-flow__guidance_recommend', { task: 'x', token: secret }, 'bad-secret');
  const rows = (await pool.query(`SELECT * FROM ${schema}.mcp_gate_decisions`)).rows;
  assert.equal(JSON.stringify(rows).includes(secret), false, 'only a hash of the arguments is kept');
  assert.equal((await call(gate, p.execution_id, 'mcp__claude-flow__guidance_recommend', { task: 'add input validation' }, 'good')).decision, 'allow');
});

test('ATTACK policy change: widening does not reach a running execution; changes need who and why; bad rules and tampering refused', { skip }, async () => {
  const { gate, policies, pool, schema } = await setup();
  const p = plan();
  assert.ok((await gate.bindExecution(p, ctx, 'test', NOW)).ok);
  const wide = { ...RULES, 'ruflo/terminal_execute': { capability: 'repository_read', side_effects: 'workspace', retry_safe: false, evidence: 'none', args: { type: 'object', additionalProperties: false, properties: { command: { type: 'string', maxLength: 4096 } } } } };
  assert.ok(!('error' in (await policies.set(MCP_TOOL_POLICY, { tools: wide }, { changedBy: 'mallory', reason: 'need a shell' }))));
  assert.equal((await call(gate, p.execution_id, 'mcp__claude-flow__terminal_execute', { command: 'id' }, 'w1')).code, 'MCP_TOOL_NOT_ALLOWED', 'the running execution keeps its pinned policy');
  const later = plan();
  assert.ok((await gate.bindExecution(later, ctx, 'test', NOW)).ok);
  assert.equal((await call(gate, later.execution_id, 'mcp__claude-flow__terminal_execute', { command: 'id' }, 'w2')).decision, 'allow', 'a new execution gets the new version — which is why a change needs who and why, kept in the audit');
  assert.equal((await policies.history(MCP_TOOL_POLICY)).at(-1)!.changed_by, 'mallory');
  assert.equal(errCode(await policies.set(MCP_TOOL_POLICY, { tools: RULES }, { changedBy: '', reason: 'silent' })), 'POLICY_INVALID');
  for (const rule of [
    { ...RULES['ruflo/guidance_recommend'], args: { type: 'object', properties: { task: { type: 'string', maxLength: 10 } } } },
    { ...RULES['ruflo/guidance_recommend'], args: { type: 'object', additionalProperties: false, properties: { task: { type: 'string' } } } },
    { ...RULES['ruflo/guidance_recommend'], capability: 'root' },
  ]) assert.equal(errCode(await policies.set(MCP_TOOL_POLICY, { tools: { 'ruflo/guidance_recommend': rule } }, { changedBy: 'a', reason: 'r' })), 'POLICY_INVALID');
  for (const sql of [`UPDATE ${schema}.policy_versions SET value='{"tools":{}}'`, `DELETE FROM ${schema}.mcp_gate_decisions`, `UPDATE ${schema}.mcp_executions SET tool_policy_version=99`, `TRUNCATE ${schema}.mcp_gate_decisions`])
    await assert.rejects(() => pool.query(sql), /append-only/, sql);
});

test('hold and cancellation, fail closed, audit, and the real hook process (exit 2 blocks, 0 continues)', { skip }, async () => {
  const { gate, safety, pool, schema } = await setup();
  const p = plan();
  assert.ok((await gate.bindExecution(p, ctx, 'test', NOW)).ok);
  await safety.raiseIncident(p.execution_id, 'prompt_injection', { detail: 'odd tool use' });
  assert.equal((await call(gate, p.execution_id, 'mcp__claude-flow__system_status', {}, 'h1')).code, 'EXECUTION_SECURITY_HOLD');
  const dead = createPool({ host: '127.0.0.1', port: 1, user: 'x', password: 'x', database: 'x' }, { max: 1 });
  try {
    const d = await new McpGate(dead, new SafetyStore(dead)).decide({ host: 'claude', rawName: 'mcp__claude-flow__system_status', tool: parseToolName('claude', 'mcp__claude-flow__system_status'), args: {}, toolUseId: 'z', executionId: 'e' });
    assert.equal(d.decision, 'deny', 'no database: denied');
  } finally { await dead.end(); }
  const q = plan();
  assert.ok((await gate.bindExecution(q, ctx, 'test', NOW)).ok);
  const hook = (payload: object, env: Record<string, string>) => new Promise<{ code: number; stderr: string }>((resolve) => {
    const c = spawn(process.execPath, ['--no-warnings', 'scripts/mcp-gate-hook.ts', 'claude'], {
      env: { PATH: process.env.PATH!, CF_PG_HOST: conn().host, CF_PG_PORT: String(conn().port), CF_PG_USER: conn().user, CF_PG_PASSWORD: conn().password, CF_PG_DB: conn().database, CF_PG_SCHEMA: schema, ...env },
    });
    let err = ''; c.stderr.on('data', (d) => { err += d; });
    c.on('close', (code) => resolve({ code: code ?? -1, stderr: err }));
    c.stdin.end(JSON.stringify(payload));
  });
  // The plan in the fixture is valid at NOW (10:05); the hook process decides at real time, so it is bound with a fresh plan.
  const fresh = plan((r) => { const t = Date.now(); r.issued_at = new Date(t - 60_000).toISOString().replace(/\.\d+Z$/, 'Z'); r.expires_at = new Date(t + 600_000).toISOString().replace(/\.\d+Z$/, 'Z'); });
  assert.ok((await gate.bindExecution(fresh, { ...ctx, now: new Date() }, 'test', new Date())).ok);
  const allowed = await hook({ tool_name: 'mcp__plugin_ruflo-core_ruflo__system_status', tool_input: {}, tool_use_id: 'toolu_01' }, { CF_EXECUTION_ID: fresh.execution_id });
  assert.deepEqual([allowed.code, allowed.stderr], [0, '']);
  const denied = await hook({ tool_name: 'mcp__plugin_ruflo-core_ruflo__terminal_execute', tool_input: { command: 'id' }, tool_use_id: 'toolu_02' }, { CF_EXECUTION_ID: fresh.execution_id });
  assert.equal(denied.code, 2);
  assert.match(denied.stderr, /MCP_TOOL_NOT_ALLOWED/);
  assert.equal((await hook({ tool_name: 'mcp__claude-flow__system_status', tool_input: {}, tool_use_id: 'toolu_03' }, { CF_EXECUTION_ID: fresh.execution_id, CF_PG_PASSWORD: 'wrong' })).code, 2, 'no database: blocked');
  assert.equal((await hook({ nope: 1 }, { CF_EXECUTION_ID: fresh.execution_id })).code, 2, 'unreadable payload: blocked');
  const decisions = (await pool.query(`SELECT decision, code FROM ${schema}.mcp_gate_decisions WHERE execution_id = $1 ORDER BY seq`, [fresh.execution_id])).rows;
  assert.deepEqual(decisions, [{ decision: 'allow', code: 'MCP_ALLOWED' }, { decision: 'deny', code: 'MCP_TOOL_NOT_ALLOWED' }]);
  void q;
});
