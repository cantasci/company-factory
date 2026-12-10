// The pinned Ruflo install in the plugin's data folder (D-037): the installed lockfile must be the plugin's own, the
// installed ruflo version the lockfile's pin, and the CLI present. Used by the MCP launcher and by company-factory's commands.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export type RufloInstall = { ok: true; cli: string; version: string } | { ok: false; reason: string };
const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');

/** lockPath: the plugin's vendor/ruflo/package-lock.json; installDir: <data>/ruflo. */
export function verifyRufloInstall(lockPath: string, installDir: string): RufloInstall {
  if (!existsSync(lockPath)) return { ok: false, reason: 'the plugin has no vendor/ruflo lockfile' };
  const pinned = JSON.parse(readFileSync(lockPath, 'utf8')).packages?.['node_modules/ruflo']?.version;
  const installedLock = join(installDir, 'package-lock.json');
  if (!existsSync(installedLock)) return { ok: false, reason: `no Ruflo install in ${installDir}; run the plugin setup step` };
  if (sha(installedLock) !== sha(lockPath)) return { ok: false, reason: 'the installed lockfile is not the plugin\'s pinned lockfile; run the setup step again' };
  const pkg = join(installDir, 'node_modules', 'ruflo', 'package.json');
  const version = existsSync(pkg) ? JSON.parse(readFileSync(pkg, 'utf8')).version : null;
  if (!pinned || version !== pinned) return { ok: false, reason: `installed ruflo is ${version}, pinned ${pinned}` };
  const cli = join(installDir, 'node_modules', '@claude-flow', 'cli', 'bin', 'cli.js');
  if (!existsSync(cli)) return { ok: false, reason: 'the Ruflo CLI is missing from the install' };
  return { ok: true, cli, version };
}
