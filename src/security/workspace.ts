// Workspace boundary (V2.1 §33.6). Promoted from SPK-INT3 (workspace.mjs) with three fixes found while promoting (S3 notes):
// '..' segments are refused (the prototype resolved them lexically before following symlinks), the sensitive-file patterns
// are case-insensitive (APFS is case-insensitive by default, so '.GIT/CONFIG' is '.git/config'), and all of '.git/' is
// protected. Every path component, including the last, is resolved, so a symlink out of the workspace is caught
// (the class of bug found in the Deliver Floor write-guard, SPK-DF4 F7).
// A check is a point in time: a path can change after it was checked. The sandbox is the boundary; this check is the
// policy layer in front of it.
import { realpathSync, lstatSync, readlinkSync, type Stats } from 'node:fs';
import { resolve, dirname, sep, isAbsolute } from 'node:path';

export const SENSITIVE: readonly RegExp[] = [
  /(^|\/)\.git(\/|$)/i,
  /(^|\/)\.env(\.[^/]*)?(\/|$)/i,
  /(^|\/)\.envrc$/i,
  /(^|\/)\.ssh(\/|$)/i,
  /(^|\/)\.(npmrc|netrc|gitconfig)$/i,
  /(^|\/)\.work\/[^/]+\/(job|board)\.json$/i,
  /(^|\/)\.seal-/i,
  /(^|\/)\.claude\/settings(\.local)?\.json$/i,
];

export type PathCheck = { ok: true; path: string; rel: string } | { ok: false; reason: string };

const lstatOrNull = (p: string): Stats | null => { try { return lstatSync(p); } catch { return null; } };

/**
 * Real path of an absolute path p, even if its tail does not exist yet. Components are walked one by one like realpath(3):
 * a symlink's target is spliced into the remaining components and resolved from the REAL directory that holds the link,
 * and '..' steps up from a real directory. (Review R2: the first product version resolved a link target lexically against
 * an unresolved parent, so ws/a → /T with /T/link → ../secret was judged as ws/secret.)
 */
export function realpathDeep(p: string): string {
  let base = '/', links = 0;
  const rest = p.split('/');
  while (rest.length) {
    const c = rest.shift()!;
    if (c === '' || c === '.') continue;
    if (c === '..') { base = dirname(base); continue; }
    const next = base === '/' ? `/${c}` : `${base}/${c}`;
    const st = lstatOrNull(next);
    if (st?.isSymbolicLink()) {
      if (++links > 40) throw new Error('symlink loop');
      const target = readlinkSync(next);
      if (isAbsolute(target)) base = '/';
      rest.unshift(...target.split('/'));
      continue;
    }
    base = next;
  }
  return base;
}

export function resolveInWorkspace(workspace: string, candidate: unknown): PathCheck {
  if (typeof candidate !== 'string' || candidate.length === 0 || candidate.length > 4096 || candidate.includes('\0')) return { ok: false, reason: 'invalid path' };
  if (candidate.split(/[/\\]/).includes('..')) return { ok: false, reason: "'..' segments are not allowed" };
  const root = realpathSync(workspace);
  const abs = isAbsolute(candidate) ? candidate : resolve(root, candidate);
  let real: string;
  try { real = realpathDeep(abs); } catch (e) { return { ok: false, reason: (e as Error).message }; }
  if (real !== root && !real.startsWith(root + sep)) return { ok: false, reason: `outside workspace: ${real}` };
  const rel = real === root ? '' : real.slice(root.length + 1);
  if (SENSITIVE.some((re) => re.test(rel))) return { ok: false, reason: `sensitive file: ${rel}` };
  return { ok: true, path: real, rel };
}
