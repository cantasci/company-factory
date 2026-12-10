// Deliver Floor pins checked before every execution (guardrails, docs/FEATURE-FLAGS.md):
//  - factory.df.settings_pin (SPK-DF3 §4, GAP-058): the job's settings that decide which suites run may not drift from
//    suite_runs=card, merge_verify=true, qa_verify_full=true, suite_reuse=false (reuse is the forgeable skip path, DF2 F4),
//    and gates.plan=true (D-041 step 4: the person approves Deliver Floor's plan, and the job pin is written at that moment;
//    DF's default is off, and before execution `dl jobset` may still turn it off, so it is checked like the others).
//  - factory.df.guard_hooks_pin (D-022): DF's bash-guard, write-guard and agent-guard must be registered and unchanged in
//    the effective Claude Code settings, in every DF install mode (plugin, copied kit in the user or the project settings).
//    A registration counts only when its command has the exact form DF installs, its matcher is the kit's, and every file
//    the guard runs (run.mjs, bash-path.mjs, lib.sh, the guard script) matches the pinned sha256. `disableAllHooks` in any
//    settings layer, or an installed but disabled plugin, does not count.
// Pins come from a DF checkout the operator trusts (config/df-pin.json, made by scripts/df-pin.mjs); a DF update needs a
// re-pin. Known limit: run.mjs lets the action through when it cannot find bash (it says so on stderr) — not checkable here.
// Fixes from the independent review (S4 notes, R5/R10): a registration counts only when the whole handler object is DF's
// (type, command and timeout equal to the kit's, no other keys: a tiny timeout or `async` turns a guard into a non-blocking
// hook); a settings layer may not set env variables that change how the guard runs (PATH — run.mjs lets the action
// through without bash —, NODE_*, BASH_ENV, ENV, LD_*, DYLD_*); `allowManagedHooksOnly` anywhere fails; a plugin
// installPath outside the Claude config's plugins/ directory does not count; malformed shapes are violations, not crashes.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import { sha256, type DfJob, type Violation } from './state.ts';

/** Keys are paths under job.settings ("gates.plan" is settings.gates.plan). */
export const SETTINGS_PIN = Object.freeze({ suite_runs: 'card', merge_verify: true, qa_verify_full: true, suite_reuse: false, 'gates.plan': true });

const settingAt = (s: Record<string, unknown>, path: string): unknown =>
  path.split('.').reduce<unknown>((o, k) => (o !== null && typeof o === 'object' && !Array.isArray(o) ? (o as Record<string, unknown>)[k] : undefined), s);

/** Settings drift (an absent key counts: DF's defaults are suite_runs=batch, suite_reuse=true and gates.plan=false). */
export function settingsViolations(job: Pick<DfJob, 'settings'>): Violation[] {
  const s = job.settings ?? {};
  return Object.entries(SETTINGS_PIN)
    .filter(([k, v]) => settingAt(s, k) !== v)
    .map(([k, v]) => ({ check: 'settings_pin', detail: `settings.${k} is ${JSON.stringify(settingAt(s, k))}, pinned ${JSON.stringify(v)}` }));
}

export const GUARD_FILES = ['run.mjs', 'bash-path.mjs', 'lib.sh', 'bash-guard.sh', 'write-guard.sh', 'agent-guard.sh'] as const;
export const GUARDS = [
  { name: 'bash-guard', matcher: 'Bash', timeout: 10 },
  { name: 'write-guard', matcher: 'Edit|Write|MultiEdit|NotebookEdit', timeout: 10 },
  { name: 'agent-guard', matcher: 'Agent|Task', timeout: 10 },
] as const;
const ENV_THAT_CHANGES_GUARDS = /^(PATH|NODE_.*|BASH_ENV|ENV|SHELL|LD_.*|DYLD_.*|CLAUDE_CODE_GIT_BASH_PATH)$/;

export interface DfPin {
  df_commit: string;
  plugin_name: string;
  files: Record<(typeof GUARD_FILES)[number], string>;
  /** sha256 of the kit's bin/dl (DlConfig.dlSha256) */
  dl_sha256?: string;
}

/** Pin the guard files of a DF hooks directory (…/hooks/deliver). */
export function computeKitPin(hooksDir: string, dfCommit: string, pluginName = 'deliver'): DfPin {
  const files = Object.fromEntries(GUARD_FILES.map((f) => [f, sha256(readFileSync(join(hooksDir, f)))])) as DfPin['files'];
  return { df_commit: dfCommit, plugin_name: pluginName, files };
}

export interface GuardRegistration { guard: string; source: string; dir: string; valid: boolean; problem?: string }
export interface GuardCheck { ok: boolean; modes: string[]; registrations: GuardRegistration[]; violations: Violation[] }
export interface GuardCheckInput {
  claudeConfigDir: string;
  repo: string;
  pin: DfPin;
  /** Further settings files, e.g. managed settings, in addition to user, project and local. */
  extraSettings?: readonly string[];
}

const COMMAND = /^node "([^"]+)"\/run\.mjs (bash-guard|write-guard|agent-guard)$/;
type Json = Record<string, any>;

function readJson(path: string): { ok: true; value: Json | null } | { ok: false; error: string } {
  if (!existsSync(path)) return { ok: true, value: null };
  try { return { ok: true, value: JSON.parse(readFileSync(path, 'utf8')) }; } catch (e) { return { ok: false, error: (e as Error).message }; }
}

function filesMatch(dir: string, pin: DfPin): string | null {
  for (const f of GUARD_FILES) {
    const p = join(dir, f);
    if (!existsSync(p)) return `${f} missing`;
    if (sha256(readFileSync(p)) !== pin.files[f]) return `${f} differs from the pin (DF ${pin.df_commit.slice(0, 7)})`;
  }
  return null;
}

/** Hook registrations of DF guards in one hooks object. `expand` maps the quoted directory to a real path (or null). */
function collect(hooks: Json | undefined, source: string, expand: (dir: string) => string | null, pin: DfPin): GuardRegistration[] {
  const out: GuardRegistration[] = [];
  const pre = hooks && typeof hooks === 'object' ? hooks.PreToolUse : undefined;
  for (const group of (Array.isArray(pre) ? pre : []) as Json[]) {
    for (const h of (Array.isArray(group?.hooks) ? group.hooks : []) as Json[]) {
      const m = typeof h?.command === 'string' ? COMMAND.exec(h.command) : null;
      if (!m) continue;
      const guard = m[2]!, expected = GUARDS.find((g) => g.name === guard)!;
      const dir = expand(m[1]!);
      const extraKeys = Object.keys(h).filter((k) => !['type', 'command', 'timeout'].includes(k));
      const problem = h.type !== 'command' ? 'not a command hook'
        : extraKeys.length ? `handler has extra keys ${extraKeys.join(',')}`
        : h.timeout !== expected.timeout ? `timeout ${JSON.stringify(h.timeout)} is not ${expected.timeout}`
        : group.matcher !== expected.matcher ? `matcher ${JSON.stringify(group.matcher)} is not ${JSON.stringify(expected.matcher)}`
        : dir === null ? `directory ${JSON.stringify(m[1])} cannot be resolved here`
        : filesMatch(dir, pin);
      out.push({ guard, source, dir: dir ?? m[1]!, valid: problem === null, ...(problem ? { problem } : {}) });
    }
  }
  return out;
}

export function checkGuardHooks(i: GuardCheckInput): GuardCheck {
  const violations: Violation[] = [], registrations: GuardRegistration[] = [];
  const layers: [string, string][] = [
    ['user', join(i.claudeConfigDir, 'settings.json')],
    ['project', join(i.repo, '.claude', 'settings.json')],
    ['local', join(i.repo, '.claude', 'settings.local.json')],
    ...(i.extraSettings ?? []).map((p, n) => [`extra${n}`, p] as [string, string]),
  ];
  const parsed: [string, Json][] = [];
  for (const [name, path] of layers) {
    const r = readJson(path);
    if (!r.ok) { violations.push({ check: 'guard_hooks', detail: `${name} settings unreadable (${path}): ${r.error}` }); continue; }
    if (r.value) parsed.push([name, r.value]);
  }
  for (const [name, s] of parsed) {
    if (s.disableAllHooks === true) violations.push({ check: 'guard_hooks', detail: `${name} settings set disableAllHooks` });
    if (s.allowManagedHooksOnly === true) violations.push({ check: 'guard_hooks', detail: `${name} settings set allowManagedHooksOnly` });
    const env = s.env && typeof s.env === 'object' ? Object.keys(s.env) : [];
    for (const k of env.filter((k) => ENV_THAT_CHANGES_GUARDS.test(k))) violations.push({ check: 'guard_hooks', detail: `${name} settings set env ${k}, which changes how the guards run` });
  }

  // Copied kit: hook entries in the settings layers. ${CLAUDE_PROJECT_DIR} is the repository; other paths must be absolute.
  const settingsExpand = (d: string) => (d.startsWith('${CLAUDE_PROJECT_DIR}/') ? join(i.repo, d.slice('${CLAUDE_PROJECT_DIR}/'.length))
    : d.startsWith('/') && !d.includes('$') ? d : null);
  for (const [name, s] of parsed) registrations.push(...collect(s.hooks, `settings:${name}`, settingsExpand, i.pin));

  // Plugin: installed (installed_plugins.json), enabled in some layer and disabled in none, hooks from its hooks.json.
  const installed = readJson(join(i.claudeConfigDir, 'plugins', 'installed_plugins.json'));
  if (!installed.ok) violations.push({ check: 'guard_hooks', detail: `installed_plugins.json unreadable: ${installed.error}` });
  else for (const [key, entries] of Object.entries((installed.value?.plugins && typeof installed.value.plugins === 'object' ? installed.value.plugins : {}) as Record<string, Json[]>)) {
    if (!key.startsWith(`${i.pin.plugin_name}@`)) continue;
    const flags = parsed.map(([, s]) => s.enabledPlugins?.[key]);
    if (!flags.includes(true) || flags.includes(false)) continue;
    for (const e of Array.isArray(entries) ? entries : []) {
      if (typeof e?.installPath !== 'string' || !e.installPath.startsWith('/')) continue;
      let real: string;
      try { real = realpathSync(e.installPath); } catch { continue; }
      const pluginsDir = realpathSync(join(i.claudeConfigDir, 'plugins'));
      if (!real.startsWith(pluginsDir + sep)) {
        violations.push({ check: 'guard_hooks', detail: `plugin ${key} installPath ${e.installPath} is outside ${pluginsDir} (not counted)` });
        continue;
      }
      const manifest = readJson(join(e.installPath, 'hooks', 'hooks.json'));
      if (!manifest.ok) { violations.push({ check: 'guard_hooks', detail: `plugin ${key} hooks.json unreadable: ${manifest.error}` }); continue; }
      const root = e.installPath as string;
      registrations.push(...collect(manifest.value?.hooks, `plugin:${key}`, (d) => (d === '${CLAUDE_PLUGIN_ROOT}/hooks/deliver' ? join(root, 'hooks', 'deliver') : null), i.pin));
    }
  }

  for (const g of GUARDS) {
    if (!registrations.some((r) => r.guard === g.name && r.valid)) {
      const seen = registrations.filter((r) => r.guard === g.name).map((r) => `${r.source}: ${r.problem}`);
      violations.push({ check: 'guard_hooks', detail: `${g.name} is not registered with pinned files${seen.length ? ` (${seen.join('; ')})` : ''}` });
    }
  }
  const modes = [...new Set(registrations.filter((r) => r.valid).map((r) => (r.source.startsWith('plugin:') ? 'plugin' : 'copied-kit')))];
  return { ok: violations.length === 0, modes, registrations, violations };
}
