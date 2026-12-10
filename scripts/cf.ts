// The person's commands in the combined plugin (D-041): /company-factory:start | approve | reject | status.
// Run by Claude Code before the model sees the command (the skill's `!` block), with what the person typed on stdin — never
// parsed by a shell. Like Deliver Floor's slash.sh it always exits 0 and prints its own words, because Claude Code drops the
// output of a command that fails.
//   start <request>   Ruflo's advice → the signed plan, waiting for the person's approval
//   approve [note]    the waiting company-factory plan → the Deliver Floor job starts; otherwise DF's own plan gate:
//                     the decision is recorded bound to plan.md/board.json, DF records it, the job pin is written (df-gate.ts)
//   reject <why>      the waiting company-factory plan is rejected; otherwise DF's own plan gate (recorded the same way)
//   status            the waiting plan, the jobs started from this repository, DF's status
// Data folder: $CF_DATA_DIR (default ~/.company-factory) with config.json and the Ruflo install, made by the setup step.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { createPool } from '../src/store/db.ts';
import { loadConfig } from '../src/factory/config.ts';
import { FactoryFlow, type Advisor } from '../src/factory/flow.ts';
import { DfPlanGate } from '../src/factory/df-gate.ts';
import { JobPinStore } from '../src/adapters/deliver-floor/job-pin.ts';
import { McpGate } from '../src/mcp/gate.ts';
import { SafetyStore } from '../src/security/incident.ts';
import { RufloClient } from '../src/adapters/ruflo/client.ts';
import { verifyRufloInstall } from '../src/adapters/ruflo/install.ts';
import { DlDriver } from '../src/adapters/deliver-floor/dl.ts';
import { LeaseManager } from '../src/execution/lease.ts';
import type { FactoryError } from '../src/contract/errors.ts';

const plugin = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const data = process.env.CF_DATA_DIR ?? join(homedir(), '.company-factory');
const slash = join(plugin, 'skills', 'deliver', 'bin', 'slash.sh');
/** Deliver Floor's own human command, exactly as DF's skill runs it (the person typed it). */
const dfCommand = (c: string, args: string) => spawnSync('bash', [slash, c], { input: args, encoding: 'utf8' }).stdout ?? '';
const fail = (e: FactoryError) => `REFUSED ${e.error.code}: ${e.error.message}${e.error.details.length ? '\n' + e.error.details.map((d) => `  ${d.field}: ${d.reason}`).join('\n') : ''}`;
const which = (b: string) => { try { return execFileSync('/usr/bin/which', [b], { encoding: 'utf8' }).trim(); } catch { return ''; } };

let pool: pg.Pool | null = null;
let ruflo: RufloClient | null = null;

async function main(cmd: string, typed: string): Promise<string> {
  if (!['start', 'approve', 'reject', 'status'].includes(cmd)) return `unknown command: ${cmd}`;
  let root: string;
  try { root = realpathSync(execFileSync('/usr/bin/git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()); }
  catch { return 'company-factory: run this inside the git repository the work is for.'; }
  let loaded: ReturnType<typeof loadConfig>;
  try { loaded = loadConfig(data); } catch (e) { return `company-factory is not set up (${(e as Error).message}); run the plugin setup step first.`; }
  const { cfg, conn, schema, signer, registry } = loaded;
  pool = createPool(conn, { schema, max: 3 });
  const safety = new SafetyStore(pool);
  const gate = new McpGate(pool, safety);
  const lease = new LeaseManager(pool);
  const pathDirs = [...new Set(['/usr/bin', '/bin', ...['jq', 'git', 'bash'].map(which).filter(Boolean).map((p) => dirname(p)), dirname(process.execPath)])];
  const pin = JSON.parse(readFileSync(join(plugin, 'runtime', 'config', 'df-pin.json'), 'utf8')) as { dl_sha256: string };
  const df = new DlDriver({ dlPath: join(plugin, 'skills', 'deliver', 'bin', 'dl'), dlSha256: pin.dl_sha256, pathDirs, home: homedir(), deliverHome: process.env.DELIVER_HOME ?? join(homedir(), '.deliver') }, lease, safety);
  const advisor: Advisor = {
    async call(tool, args, o) {
      const install = verifyRufloInstall(join(plugin, 'vendor', 'ruflo', 'package-lock.json'), join(data, 'ruflo'));
      if (!install.ok) return { ok: false, error: { code: 'RUFLO_NOT_INSTALLED', category: 'infrastructure', message: install.reason, details: [], retryable: false } };
      for (const d of ['workspace', 'home']) mkdirSync(join(data, 'ruflo-run', d), { recursive: true });
      ruflo = new RufloClient({ cliPath: install.cli, workspace: join(data, 'ruflo-run', 'workspace'), home: join(data, 'ruflo-run', 'home') }, gate);
      const started = await ruflo.start();
      return started.ok ? ruflo.call(tool, args, o) : started;
    },
  };
  const repositoryId = `repo-${createHash('sha256').update(root).digest('hex').slice(0, 16)}`;
  const flow = new FactoryFlow(pool, {
    target: { organizationId: cfg.organization_id, projectId: cfg.project_id, repositoryId, root },
    signer, registry, policyVersion: cfg.policy_version, contextVersion: cfg.context_version, mandatoryTests: cfg.mandatory_tests,
    holder: `cf-${process.pid}`, budget: cfg.budget,
  }, { gate, advisor, df, lease });
  const person = process.env.CF_PERSON ?? userInfo().username;

  if (cmd === 'start') {
    if (!typed) return 'usage: /company-factory:start <what you want done>';
    const p = await flow.propose(typed, person);
    if (!p.ok) return fail(p);
    const pl = p.plan;
    return [
      `PLAN ${p.jobId}: waiting for your approval until ${pl.expires_at}`,
      `request: ${typed}`, '', 'Ruflo\'s advice:', p.advice.slice(0, 3000), '',
      `stages: ${pl.stages.map((s) => `${s.stage_id} (${s.role})`).join(' -> ')}; the implementing roles are chosen by Deliver Floor and shown at its plan gate`,
      `tests that must pass: ${pl.test_plan.required_tests.join(', ')}`,
      `budget: $${pl.budget.max_cost_usd}, ${pl.budget.max_tokens} tokens, ${pl.budget.max_requests} requests, ${pl.budget.max_duration_seconds}s`,
      `plan hash: ${pl.plan_hash}`, '',
      'approve: /company-factory:approve [note]    reject: /company-factory:reject <why>',
    ].join('\n');
  }
  if (cmd === 'approve' || cmd === 'reject') {
    if (!(await flow.pending())) {
      const dfGate = new DfPlanGate(pool, { root, repositoryId, holder: `cf-${process.pid}` }, { lease, pins: new JobPinStore(pool), runDf: async (c, t) => dfCommand(c, t) });
      if (!(await dfGate.waiting())) return 'no plan is waiting for a decision (start work with /company-factory:start <request>).';
      const d = await dfGate.decide(cmd === 'approve' ? 'approved' : 'rejected', person, typed);
      if (!d.ok) return fail(d);
      const files = `plan.md sha256:${d.files.plan_md_sha256}\nboard.json sha256:${d.files.board_sha256}`;
      return d.decision === 'approved'
        ? `DF PLAN APPROVED ${d.dfJobId}\n${files}\npinned for the independent verification: branch ${d.pin.branch}; tests: ${d.pin.verify_full}; install: ${d.pin.install ?? 'none'}\n\nDeliver Floor says:\n${d.dfSays.trim()}`
        : `DF PLAN REJECTED ${d.dfJobId}\n${files}\n\nDeliver Floor says:\n${d.dfSays.trim()}`;
    }
    if (cmd === 'reject' && !typed) return 'usage: /company-factory:reject <why>';
    const d = await flow.decide(cmd === 'approve' ? 'approved' : 'rejected', person, typed || 'approved');
    if (!d.ok) return fail(d);
    return d.decision === 'approved' ? `APPROVED ${d.jobId}\nDF JOB STARTED ${d.dfJobId}` : `REJECTED ${d.jobId}: nothing was started.`;
  }
  const p = await flow.pending();
  const jobs = (await pool.query(`SELECT p.job_id, s.df_job_id, s.outcome, s.at FROM factory_job_starts s JOIN factory_proposals p USING (plan_hash)
    WHERE p.repo_root = $1 ORDER BY s.at DESC LIMIT 5`, [root])).rows as { job_id: string; df_job_id: string | null; outcome: string; at: Date }[];
  return [
    p ? `waiting for your decision: ${p.job_id} (${p.request.slice(0, 80)}), until ${p.plan.expires_at}` : 'no plan waiting for a decision',
    ...jobs.map((j) => `${j.job_id}: ${j.outcome}${j.df_job_id ? ` -> Deliver Floor job ${j.df_job_id}` : ''} (${j.at.toISOString()})`),
    '', dfCommand('status', ''),
  ].join('\n');
}

let text: string;
try { text = await main(process.argv[2] ?? '', readFileSync(0, 'utf8').trim()); }
catch (e) { text = `company-factory: ${(e as Error).message}`; }
finally { (ruflo as RufloClient | null)?.close(); await (pool as pg.Pool | null)?.end().catch(() => {}); }
process.stdout.write(text!.endsWith('\n') ? text! : text! + '\n');
process.exit(0);
