// Test support for the Deliver Floor adapter: real DF jobs made by the pinned `dl` (refs.lock: deliver-floor 081a352) in an
// isolated sandbox (own HOME and DELIVER_HOME under the OS temp dir). Real DF state is changed only through `dl` commands;
// tests that need tampered state build their own synthetic directories, which `dl` never touches (the operator's DF
// bash-guard refused a direct job.json edit on 2026-12-08, and that refusal is respected here too).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SETTINGS_PIN_EXPR, type DlConfig } from '../../../src/adapters/deliver-floor/dl.ts';
import type { DfPin } from '../../../src/adapters/deliver-floor/pins.ts';
import type { JobPin } from '../../../src/adapters/deliver-floor/job-pin.ts';
import type { DfState } from '../../../src/adapters/deliver-floor/state.ts';
import { tempDir } from '../../support/tmp.ts';

export const KIT = fileURLToPath(new URL('../../../.refs/deliver-floor/kit/', import.meta.url));
export const DL = join(KIT, 'skills', 'deliver', 'bin', 'dl');
export const PIN = JSON.parse(readFileSync(new URL('../../../config/df-pin.json', import.meta.url), 'utf8')) as DfPin & { dl_sha256: string };
const which = (b: string) => { try { return execFileSync('/usr/bin/which', [b]).toString().trim(); } catch { return ''; } };
const jq = which('jq');
export const dfSkip: false | string = !existsSync(DL) ? 'the pinned Deliver Floor checkout (.refs/deliver-floor) is missing' : !jq ? 'jq is not installed' : false;
export const PATH_DIRS = [...new Set(['/usr/bin', '/bin', dirname(jq || '/usr/bin/jq'), dirname(process.execPath)])];

export function sandbox(): { base: string; home: string; deliverHome: string } {
  const base = tempDir('cf-s4-');
  const home = join(base, 'home'), deliverHome = join(home, '.deliver');
  mkdirSync(deliverHome, { recursive: true });
  return { base, home, deliverHome };
}

const GIT_ENV = (home: string) => ({ PATH: '/usr/bin:/bin', HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });
export const git = (dir: string, home: string, ...args: string[]) => execFileSync('/usr/bin/git', ['-C', dir, ...args], { env: GIT_ENV(home), stdio: 'pipe' }).toString();

/** A git repository on `main` with the given files committed (executable when the name ends in .sh). */
export function repoWith(dir: string, home: string, files: Record<string, string | Buffer>): void {
  mkdirSync(dir, { recursive: true });
  git(dir, home, 'init', '-q', '-b', 'main');
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), body);
    if (p.endsWith('.sh')) chmodSync(join(dir, p), 0o755);
  }
  git(dir, home, 'add', '-A');
  git(dir, home, 'commit', '-q', '--allow-empty', '-m', 'init');
}

export function dlConfig(s: { home: string; deliverHome: string }, timeoutMs?: number): DlConfig {
  return { dlPath: DL, dlSha256: PIN.dl_sha256, pathDirs: PATH_DIRS, home: s.home, deliverHome: s.deliverHome, ...(timeoutMs ? { timeoutMs } : {}) };
}

/** Run the pinned dl directly (headless, isolated) — for test setup only. */
export function dl(root: string, s: { home: string; deliverHome: string }, ...args: string[]): string {
  return execFileSync(DL, ['-C', root, ...args], { env: { PATH: PATH_DIRS.join(':'), HOME: s.home, DELIVER_HOME: s.deliverHome, DELIVER_HEADLESS: '1', LANG: 'C' }, stdio: 'pipe' }).toString();
}

/** A real DF job (`dl new`) on a repository holding `files`. */
export function newDfJob(files: Record<string, string | Buffer> = { 'README.md': 'x\n' }): { root: string; jobId: string; s: ReturnType<typeof sandbox> } {
  const s = sandbox();
  const root = join(s.base, 'repo');
  repoWith(root, s.home, files);
  const out = dl(root, s, 'new', 'probe', 'probe request').trim().split('\n');
  return { root, jobId: out.at(-1)!, s };
}

/** The pin an approval would record for this state (tests only: in the product the pin comes from the approval step). */
export const pinOf = (st: DfState): JobPin => ({ job_id: st.job.id, repo: st.root, branch: st.job.branch, verify_full: String(st.job.settings.verify_full ?? ''), pinned_by: 'test' });

/** dl as the person runs it (not headless) — DF's human commands (`approve plan`, `reject plan`) in a sandbox job only. */
export const human = (root: string, s: { home: string; deliverHome: string }, ...args: string[]) => execFileSync(DL, ['-C', root, ...args],
  { env: { PATH: PATH_DIRS.join(':'), HOME: s.home, DELIVER_HOME: s.deliverHome, DELIVER_APPROVER: 'person', LANG: 'C' }, stdio: 'pipe' }).toString();
export const jobFile = (root: string, jobId: string, f: string) => join(root, '.work', jobId, f);

/** A repository whose suite DF can run (the baseline before planning). */
export const NODE_REPO: Record<string, string> = {
  'package.json': '{"name":"probe","version":"1.0.0","scripts":{"test":"node --test"}}\n',
  'probe.test.mjs': "import test from 'node:test';\ntest('probe', () => {});\n",
};

/** Bring a real DF job to its plan gate the way DF gets there — only dl commands, plus the files DF's agents write
 *  (readiness.json and plan.md by the BA, the card's spec, the Lead's card file). job.json and board.json are changed only
 *  by dl. Shaping (BMad) is off; the roles are the kit's; every product decision is recorded as the human's.
 *  `settingsPin: false` sets only the plan gate (company-factory's other settings left at DF's defaults). */
export function toPlanGate(root: string, s: { home: string; deliverHome: string; base: string }, jobId: string, o: { settingsPin?: boolean } = {}): void {
  const roles = [['ba', 'business-analyst'], ['qa', 'qa-tester'], ['backend', 'backend-dev'], ['backend-lead', 'ecc:architect'], ['reviewer-node', 'ecc:typescript-reviewer']]
    .map(([role, agent]) => ({ role, agent }));
  dl(root, s, 'jobset', `${o.settingsPin === false ? '.settings.gates.plan=true' : SETTINGS_PIN_EXPR} | .settings.verify_full="node --test" | .settings.upstream.engine="none" | .stack=["node"] | .roles=${JSON.stringify(roles)}`);
  dl(root, s, 'phase', 'readiness');
  const dir = join(root, '.work', jobId);
  const items = JSON.parse(execFileSync(process.execPath, [join(KIT, 'skills', 'deliver', 'bin', 'readiness.mjs'), 'applicable', dir]).toString()) as { id: string }[];
  writeFileSync(join(dir, 'readiness.json'), JSON.stringify({
    items: items.map((i) => i.id.startsWith('NFR-') || i.id === 'DEL-docs' || i.id === 'DEL-inputs'
      ? { id: i.id, status: 'n_a', answer: 'does not apply to the probe', source: 'request' }
      : { id: i.id, status: 'decided', answer: 'as the probe needs', source: 'human: person 2026-12-09' }),
    architecture: { style: 'library', components: [{ id: 'probe', kind: 'library', stack: ['node'], path: './', owner: 'backend', reviewer: 'reviewer-node' }] },
  }, null, 2));
  dl(root, s, 'readiness');
  dl(root, s, 'phase', 'planning');
  writeFileSync(join(dir, 'plan.md'), '# Plan\n\n## Acceptance criteria\n\n- AC-1 [P3] Given the probe, when it runs, then it answers.\n');
  mkdirSync(join(dir, 'specs'), { recursive: true });
  writeFileSync(join(dir, 'specs', 'T-01.md'), '# T-01\n\n## Acceptance criteria\n\nAC-1: Given the probe, when it runs, then it answers.\n\n## Test design\n\nAC-1 P3 unit: the probe answers.\n');
  const card = join(s.base, 'card.json');
  writeFileSync(card, JSON.stringify({ title: 'probe answers', role: 'backend', agent: 'backend-dev', component: 'probe', scope: ['probe.mjs'], verify: 'node --test',
    acceptance: ['AC-1'], spec: 'make the probe answer', depends_on: [], qa_scope: ['test/'], qa_verify: 'node --test', context: 'a probe for the plan gate test' }));
  dl(root, s, 'card', 'add', card, 'the Lead cut it');
  dl(root, s, 'phase', 'awaiting_plan_approval');
}
