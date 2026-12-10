// Git under the command policy. Found while promoting SPK-INT3 (S3 notes, probe 2026-12-08, git 2.50.1): the repository
// config lives in the agent-writable workspace, and git runs programs named there — core.fsmonitor (git status),
// diff.external (git diff) and a clean filter (git diff --stat, with a .gitattributes entry). That is a shell behind the
// argv policy. Two layers close it:
//  1. fixed -c overrides and diff flags on every call (command-line config beats repository config);
//  2. a fail-closed preflight: the repository config (local + worktree scope, includes not followed) may contain only
//     allowlisted keys; anything else — filter.*, include.*, core.hooksPath, gpg.*, alias.*, … — refuses the command.
// Global and system config are switched off by the environment (HOME is the workspace, so ~/.gitconfig would be agent-writable).
import type { SubcommandsSpec } from './argv.ts';

export const GIT_ENV: Readonly<Record<string, string>> = Object.freeze({
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
});
const OVERRIDES = { 'core.fsmonitor': 'false', 'core.hooksPath': '/dev/null', 'log.showSignature': 'false', 'core.pager': 'cat' } as const;
export const GIT_FIXED_ARGS: readonly string[] = Object.freeze(Object.entries(OVERRIDES).flatMap(([k, v]) => ['-c', `${k}=${v}`]));
export const GIT_CONFIG_CHECK_ARGS: readonly string[] = Object.freeze([...GIT_FIXED_ARGS, 'config', '--list', '--no-includes', '--show-scope', '--name-only', '-z']);

/** Repository config keys that do not make git run anything for the allowed subcommands (git prints names lowercased). */
export const GIT_CONFIG_ALLOWED: readonly RegExp[] = [
  /^core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|autocrlf|eol|safecrlf|quotepath)$/,
  /^extensions\.(worktreeconfig|objectformat|refstorage)$/,
  /^remote\..+\.(url|pushurl|fetch)$/,
  /^branch\..+\.(remote|merge|rebase)$/,
  /^user\.(name|email)$/,
  /^init\.defaultbranch$/,
];
const OWN_OVERRIDES = new Set(Object.keys(OVERRIDES).map((k) => k.toLowerCase()));

/** Read-only git: the SPK-INT3 allowlist, with the hardening above. */
export function gitSpec(path = '/usr/bin/git'): SubcommandsSpec {
  return {
    kind: 'subcommands', path, configCheck: 'git', env: GIT_ENV, fixedArgs: GIT_FIXED_ARGS,
    // Review R9: a nested repository (a gitlink in the agent-writable index) is inspected by a child git that reads the nested
    // repository's own config, which the preflight never saw (reproduced: its clean filter ran). Submodules are ignored.
    subcommandArgs: { status: ['--ignore-submodules=all'], diff: ['--no-ext-diff', '--no-textconv', '--ignore-submodules=all'] },
    subcommands: {
      status: ['--porcelain', '-s', '--short'],
      diff: ['--stat', '--name-only', '--cached'],
      log: ['--oneline', /^-[0-9]{1,4}$/],
      'rev-parse': ['HEAD', '--verify'],
    },
  };
}

export type GitConfigCheck = { ok: true } | { ok: false; reason: string; keys: string[] };

/** Judge the output of `git <GIT_CONFIG_CHECK_ARGS>` (NUL-separated scope, name pairs). */
export function checkGitConfigListing(listing: string): GitConfigCheck {
  const parts = listing.split('\0');
  if (parts.at(-1) === '') parts.pop();
  if (parts.length % 2 !== 0) return { ok: false, reason: 'unparseable git config listing', keys: [] };
  const bad: string[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const scope = parts[i]!, name = parts[i + 1]!;
    if (scope === 'command' ? !OWN_OVERRIDES.has(name) : !(scope === 'local' || scope === 'worktree') || !GIT_CONFIG_ALLOWED.some((re) => re.test(name)))
      bad.push(`${scope}:${name}`);
  }
  return bad.length ? { ok: false, reason: `repository git config has keys outside the allowlist: ${bad.join(', ')}`, keys: bad } : { ok: true };
}
