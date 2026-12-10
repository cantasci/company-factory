// SPK-INT3 — workspace boundary validation (V2.1 §33.6). Resolves EVERY path component, including the last one,
// so a symlink that points out of the workspace is caught (the class of bug found in DF write-guard, SPK-DF4 F7).
import { realpathSync, lstatSync, readlinkSync } from 'node:fs';
import { resolve, dirname, basename, sep, isAbsolute } from 'node:path';

const SENSITIVE = [/(^|\/)\.git\/(config|hooks)(\/|$)/, /(^|\/)\.env(\.|$)/, /(^|\/)\.ssh(\/|$)/,
  /(^|\/)\.work\/[^/]+\/(job|board)\.json$/, /(^|\/)\.seal-/, /(^|\/)\.claude\/settings(\.local)?\.json$/];

function lstatOrNull(p) { try { return lstatSync(p); } catch { return null; } }

// Real path of p even if p (or its tail) does not exist yet; symlinks are followed at every level, dangling ones too.
function realpathDeep(p, depth = 0) {
  if (depth > 40) throw new Error('symlink loop');
  const st = lstatOrNull(p);
  if (st?.isSymbolicLink()) return realpathDeep(resolve(dirname(p), readlinkSync(p)), depth + 1);
  if (st) return realpathSync(p);
  const parent = dirname(p);
  if (parent === p) return p;
  return resolve(realpathDeep(parent, depth + 1), basename(p));
}

export function resolveInWorkspace(workspace, candidate) {
  if (typeof candidate !== 'string' || candidate.length === 0 || candidate.includes('\0')) return { ok: false, reason: 'invalid path' };
  const root = realpathSync(workspace);
  const abs = isAbsolute(candidate) ? candidate : resolve(root, candidate);
  let real;
  try { real = realpathDeep(abs); } catch (e) { return { ok: false, reason: e.message }; }
  if (real !== root && !real.startsWith(root + sep)) return { ok: false, reason: `outside workspace: ${real}` };
  const rel = real.slice(root.length + 1);
  if (SENSITIVE.some((re) => re.test(rel))) return { ok: false, reason: `sensitive file: ${rel}` };
  return { ok: true, path: real };
}
