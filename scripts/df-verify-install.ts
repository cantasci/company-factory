// Read-only check of the Deliver Floor install in a Claude Code config directory against config/df-pin.json (D-022, D-032).
// Prints the installed deliver plugin entries and the guard-hooks check. Writes nothing; exit 0 only when the check passes.
// Usage: node scripts/df-verify-install.ts [claude config dir (default: $CLAUDE_CONFIG_DIR or ~/.claude)] [repo]
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkGuardHooks, computeKitPin, type DfPin } from '../src/adapters/deliver-floor/pins.ts';
import { sha256 } from '../src/adapters/deliver-floor/state.ts';

const cfg = resolve(process.argv[2] ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'));
const repo = resolve(process.argv[3] ?? process.cwd());
const pin = JSON.parse(readFileSync(new URL('../config/df-pin.json', import.meta.url), 'utf8')) as DfPin & { dl_sha256: string; df_version: string };
const installedPath = join(cfg, 'plugins', 'installed_plugins.json');
const installed = existsSync(installedPath) ? JSON.parse(readFileSync(installedPath, 'utf8')) : { plugins: {} };
const entries = Object.entries((installed.plugins ?? {}) as Record<string, any[]>)
  .filter(([k]) => k.startsWith(`${pin.plugin_name}@`))
  .flatMap(([key, list]) => (Array.isArray(list) ? list : []).map((e) => {
    const hooks = typeof e.installPath === 'string' ? join(e.installPath, 'hooks', 'deliver') : null;
    const dl = typeof e.installPath === 'string' ? join(e.installPath, 'skills', 'deliver', 'bin', 'dl') : null;
    const manifest = typeof e.installPath === 'string' ? join(e.installPath, '.claude-plugin', 'plugin.json') : null;
    return {
      key, scope: e.scope, version: e.version ?? null, gitCommitSha: e.gitCommitSha ?? null, installPath: e.installPath,
      plugin_json_version: manifest && existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')).version : null,
      guard_files_match_pin: hooks && existsSync(join(hooks, 'run.mjs')) ? JSON.stringify(computeKitPin(hooks, pin.df_commit).files) === JSON.stringify(pin.files) : false,
      dl_matches_pin: dl && existsSync(dl) ? sha256(readFileSync(dl)) === pin.dl_sha256 : false,
    };
  }));
const check = checkGuardHooks({ claudeConfigDir: cfg, repo, pin });
const report = { at: new Date().toISOString(), pin: { df_commit: pin.df_commit, df_version: pin.df_version }, claude_config_dir: cfg, repo, installed: entries,
  guard_hooks: { ok: check.ok, modes: check.modes, violations: check.violations, registrations: check.registrations } };
console.log(JSON.stringify(report, null, 2));
process.exit(check.ok ? 0 : 1);
