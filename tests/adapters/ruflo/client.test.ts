// The adapter's Ruflo client against the REAL pinned Ruflo 3.84.2 MCP server (D-035 #1, #2, #6): version pin, gated calls,
// a denied tool never reaching the server, timeout with bounded retry, cancellation and audit. Ruflo runs only under
// .sandbox/ with its own HOME and workspace and the guardrail environment profile. Needs Postgres and the sandbox install.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signPlan, type ExecutionPlan, type SigningKey } from '../../../src/contract/plan.ts';
import { McpGate } from '../../../src/mcp/gate.ts';
import { PolicyStore, MCP_TOOL_POLICY } from '../../../src/policy/store.ts';
import { SafetyStore } from '../../../src/security/incident.ts';
import { RufloClient } from '../../../src/adapters/ruflo/client.ts';
import { closeAll, freshSchema, pgSkip } from '../../support/pg.ts';

after(closeAll);
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const CLI = join(ROOT, '.sandbox/r1/install/node_modules/@claude-flow/cli/bin/cli.js');
const skip = pgSkip || (existsSync(CLI) ? false : 'the pinned Ruflo sandbox install (.sandbox/r1/install) is missing');
const base = JSON.parse(readFileSync(new URL('../../fixtures/plan.unsigned.json', import.meta.url), 'utf8')) as ExecutionPlan;
const key = generateKeyPairSync('ed25519');
const registry = new Map<string, SigningKey>([['cf-planner-001', { issuer: 'ruflo', publicKey: key.publicKey, notBefore: new Date('2026-01-01'), notAfter: new Date('2028-01-01'), revoked: false }]]);
const expected = { organization_id: 'org-001', project_id: 'project-001', repository_id: 'repo-001', job_id: 'JOB-20261207-1000-demo', task_id: 'T-01' };
const RULES = {
  'ruflo/system_status': { capability: 'repository_read', side_effects: 'workspace', retry_safe: true, evidence: 'tests/adapters/ruflo/client.test.ts; evidence/SKELETON-S5/01-advice-tools-side-effects.log',
    args: { type: 'object', additionalProperties: false, properties: { verbose: { type: 'boolean' } } } },
  'ruflo/guidance_recommend': { capability: 'repository_read', side_effects: 'workspace', retry_safe: false, evidence: 'tests/adapters/ruflo/client.test.ts; evidence/SKELETON-S5/01-advice-tools-side-effects.log',
    args: { type: 'object', additionalProperties: false, required: ['task'], properties: { task: { type: 'string', maxLength: 2000 } } } },
};

async function setup() {
  const { pool, schema } = await freshSchema({ max: 6 });
  const gate = new McpGate(pool, new SafetyStore(pool));
  assert.ok(!('error' in (await new PolicyStore(pool).set(MCP_TOOL_POLICY, { tools: RULES }, { changedBy: 'test', reason: 'tools proven in this file' }))));
  const p = structuredClone(base);
  const t = Date.now(), iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
  p.issued_at = iso(t - 60_000); p.expires_at = iso(t + 600_000);
  p.execution_id = `exec-ruflo-${randomBytes(4).toString('hex')}`; p.plan_id = `plan-${p.execution_id}`; p.idempotency_key = `idem-${randomBytes(8).toString('hex')}`;
  const signed = signPlan(p, { keyId: 'cf-planner-001', privateKey: key.privateKey });
  const bound = await gate.bindExecution(signed, { registry, now: new Date(), expected, repoHeadSha: base.base_commit_sha, policyVersion: '2.1', contextVersion: 'ctx-7', mandatoryTests: ['verify_full', 'gate_verify'] }, 'test');
  assert.ok(bound.ok, JSON.stringify(bound));
  const run = join(ROOT, '.sandbox/s5', `run-${randomBytes(4).toString('hex')}`);
  mkdirSync(join(run, 'ws'), { recursive: true }); mkdirSync(join(run, 'home'), { recursive: true });
  return { pool, schema, gate, exec: signed.execution_id, maxRetries: Number(signed.budget.max_retries ?? 0), ws: join(run, 'ws'), home: join(run, 'home') };
}

test('real Ruflo: the pinned version is checked; an allowed tool answers; a denied tool never reaches the server', { skip }, async () => {
  const s = await setup();
  const wrong = new RufloClient({ cliPath: CLI, workspace: s.ws, home: s.home, expectVersion: '9.9.9' }, s.gate);
  assert.equal(((await wrong.start()) as { error?: { code: string } }).error?.code, 'RUFLO_VERSION_MISMATCH');
  const ruflo = new RufloClient({ cliPath: CLI, workspace: s.ws, home: s.home }, s.gate);
  try {
    assert.deepEqual(await ruflo.start(), { ok: true, version: '3.84.2' });
    const status = await ruflo.call('system_status', {}, { executionId: s.exec, toolUseId: 'status-1' });
    assert.ok(status.ok, JSON.stringify(status));
    assert.match(status.text, /"version": "3\.84\.2"/);
    const advice = await ruflo.call('guidance_recommend', { task: 'add input validation to the login form' }, { executionId: s.exec, toolUseId: 'advice-1' });
    assert.ok(advice.ok && /recommendations/.test(advice.text), JSON.stringify(advice).slice(0, 300));
    const shell = await ruflo.call('terminal_execute', { command: 'id' }, { executionId: s.exec, toolUseId: 'shell-1' });
    assert.ok(!shell.ok && shell.error.code === 'MCP_DENIED' && /MCP_TOOL_NOT_ALLOWED/.test(shell.error.message));
    assert.equal(existsSync(join(s.ws, '.claude-flow/terminals/store.json')), false, 'terminal_execute never ran (it records every command there, SPK-R4 F4)');
    const smuggled = await ruflo.call('guidance_recommend', { task: 'x', command: 'rm -rf /' }, { executionId: s.exec, toolUseId: 'advice-2' });
    assert.ok(!smuggled.ok && /MCP_ARGS_INVALID/.test(smuggled.error.message));
  } finally { ruflo.close(); }
});

test('real Ruflo: timeout cancels and retries only retry-safe tools within the plan budget; cancellation; audit', { skip }, async () => {
  const s = await setup();
  const ruflo = new RufloClient({ cliPath: CLI, workspace: s.ws, home: s.home }, s.gate);
  try {
    assert.ok((await ruflo.start()).ok);
    const slow = await ruflo.call('system_status', {}, { executionId: s.exec, toolUseId: 'slow', timeoutMs: 1 });
    assert.ok(!slow.ok && slow.error.code === 'RUFLO_TIMEOUT', JSON.stringify(slow));
    assert.equal(slow.error.details[0]!.reason, `attempts ${s.maxRetries + 1}`, 'retry-safe: retried up to max_retries');
    const once = await ruflo.call('guidance_recommend', { task: 'x' }, { executionId: s.exec, toolUseId: 'once', timeoutMs: 1 });
    assert.ok(!once.ok && once.error.code === 'RUFLO_TIMEOUT' && once.error.details[0]!.reason === 'attempts 1', 'not retry-safe: one attempt');
    const ac = new AbortController();
    const pending = ruflo.call('guidance_recommend', { task: 'a longer task to think about' }, { executionId: s.exec, toolUseId: 'cancel-me', timeoutMs: 30_000, signal: ac.signal });
    setTimeout(() => ac.abort(), 0);
    const cancelled = await pending;
    assert.ok(!cancelled.ok && cancelled.error.code === 'RUFLO_CANCELLED', JSON.stringify(cancelled));
    const later = await ruflo.call('system_status', {}, { executionId: s.exec, toolUseId: 'after' });
    assert.ok(later.ok, 'the client is still healthy after timeouts and a cancellation');
    const rows = (await s.pool.query(`SELECT tool_use_id, decision FROM ${s.schema}.mcp_gate_decisions WHERE execution_id = $1 ORDER BY seq`, [s.exec])).rows;
    assert.deepEqual(rows.map((r: { tool_use_id: string }) => r.tool_use_id), ['slow', ...Array.from({ length: s.maxRetries }, (_, i) => `slow#retry${i + 1}`), 'once', 'cancel-me', 'after']);
    assert.ok(rows.every((r: { decision: string }) => r.decision === 'allow'));
  } finally { ruflo.close(); }
});
