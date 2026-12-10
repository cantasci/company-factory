// Trusted git reads for the adapter, and a commit's files copied into a fresh directory from the object store.
// Why not `git checkout`/`worktree add`/`archive`: a checkout runs smudge filters and hooks named in the agent-writable
// repository config, and `git archive` honours `export-ignore` in .gitattributes — an agent could hide its test files from
// the copy the adapter verifies. `ls-tree` + `cat-file` read objects only: no attributes, filters or hooks.
// Every path from the tree is checked before anything is written ('..', '.git', absolute, duplicates on a case-insensitive
// file system); files are created with O_EXCL in an empty directory; symlinks may only point inside the copy and are
// created last, so no write ever passes through one. Gitlinks (submodules) are skipped and reported.
// Fixes from the independent review (S4 notes, R2/R3/R4/R12): a chain of in-tree symlinks could climb out of the copy
// (d/l1 -> .., l2 -> d/l1/..) — every link is now resolved component by component after all links exist; the size limit
// counted each distinct blob once although it is written once per path; replace refs (refs/replace/*) changed what was
// read, and a missing object could trigger a lazy fetch through repository-configured transports — both are switched off;
// the case-collision key is Unicode-normalised (NFC) as well as lower-cased.
import { execFile } from 'node:child_process';
import { lstatSync, mkdirSync, symlinkSync, writeFileSync, readdirSync } from 'node:fs';
import { dirname, join, posix, sep } from 'node:path';
import { realpathDeep } from '../../security/workspace.ts';
import { promisify } from 'node:util';

const run = promisify(execFile);
const GIT_ENV = { PATH: '/usr/bin:/bin', HOME: '/nonexistent', LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'none' };
const GIT_C = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.pager=cat', '-c', 'protocol.allow=never'];
export const SHA = /^[0-9a-f]{40}$/;
export const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/;

export class GitTreeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(`${code}: ${message}`); this.name = 'GitTreeError'; this.code = code; }
}

/** The repository's git directory; it must be a real directory (a .git file could point anywhere). */
export function gitDirOf(root: string): string {
  const d = join(root, '.git');
  let st;
  try { st = lstatSync(d); } catch { throw new GitTreeError('NOT_A_REPO', `${root} has no .git`); }
  if (!st.isDirectory() || st.isSymbolicLink()) throw new GitTreeError('NOT_A_REPO', `${d} is not a real directory`);
  return d;
}

export async function trustedGit(gitDir: string, args: readonly string[], o: { input?: string; maxBuffer?: number } = {}): Promise<Buffer> {
  const p = run('/usr/bin/git', [...GIT_C, `--git-dir=${gitDir}`, ...args], { env: GIT_ENV, encoding: 'buffer', maxBuffer: o.maxBuffer ?? 64 << 20, timeout: 60_000 });
  if (o.input !== undefined) p.child.stdin!.end(o.input); else p.child.stdin?.end();
  return (await p).stdout as Buffer;
}

/** The commit a branch points to (refs/heads/<branch> only — never a tag or a remote ref of the same name). */
export async function branchHead(gitDir: string, branch: string): Promise<string> {
  if (!BRANCH.test(branch) || branch.split('/').some((c) => c === '..' || c === '' || c.startsWith('.') || c.endsWith('.lock')))
    throw new GitTreeError('BAD_BRANCH', JSON.stringify(branch));
  let sha = '';
  try { sha = (await trustedGit(gitDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`])).toString('utf8').trim(); } catch { /* not found */ }
  if (!SHA.test(sha)) throw new GitTreeError('BAD_BRANCH', `${branch} does not resolve to a commit`);
  return sha;
}

interface Entry { mode: string; type: string; sha: string; path: string }

function checkPath(p: string): string | null {
  if (!p || p.length > 4096 || p.startsWith('/') || p.includes('\\') || p.includes('\0')) return 'invalid path';
  for (const c of p.split('/')) {
    if (c === '' || c === '.' || c === '..') return 'invalid component';
    if (c.toLowerCase() === '.git') return '.git component';
  }
  return null;
}

/** Parse `git cat-file --batch` output for the given entries (in order). */
function parseBatch(out: Buffer, entries: readonly Entry[]): Map<string, Buffer> {
  const blobs = new Map<string, Buffer>();
  let pos = 0;
  for (const e of entries) {
    const nl = out.indexOf(0x0a, pos);
    const header = out.subarray(pos, nl).toString('utf8');
    const [sha, type, size] = header.split(' ');
    if (sha !== e.sha || type !== 'blob' || size === undefined) throw new GitTreeError('TREE_READ', `unexpected object header ${JSON.stringify(header)}`);
    const n = Number(size);
    blobs.set(e.sha, out.subarray(nl + 1, nl + 1 + n));
    pos = nl + 1 + n + 1;
  }
  return blobs;
}

export interface Materialized { files: number; symlinks: number; skippedGitlinks: string[]; bytes: number }

/** Copy the files of commit `sha` into the empty directory `dest`. */
export async function materializeCommit(gitDir: string, sha: string, dest: string, limits = { maxEntries: 50_000, maxBytes: 512 << 20 }): Promise<Materialized> {
  if (!SHA.test(sha)) throw new GitTreeError('BAD_SHA', sha);
  if (readdirSync(dest).length !== 0) throw new GitTreeError('DEST_NOT_EMPTY', dest);
  const listing = (await trustedGit(gitDir, ['ls-tree', '-r', '-z', '--full-tree', sha])).toString('utf8').split('\0').filter(Boolean);
  if (listing.length > limits.maxEntries) throw new GitTreeError('TREE_TOO_LARGE', `${listing.length} entries`);
  const entries: Entry[] = [], skippedGitlinks: string[] = [], seen = new Set<string>();
  for (const line of listing) {
    const tab = line.indexOf('\t');
    const [mode, type, objSha] = line.slice(0, tab).split(' ');
    const path = line.slice(tab + 1);
    const bad = checkPath(path);
    if (bad) throw new GitTreeError('TREE_PATH_REFUSED', `${JSON.stringify(path)}: ${bad}`);
    const key = path.normalize('NFC').toLowerCase();
    if (seen.has(key)) throw new GitTreeError('TREE_PATH_REFUSED', `${JSON.stringify(path)}: duplicate on a case-insensitive file system`);
    seen.add(key);
    if (mode === '160000') { skippedGitlinks.push(path); continue; }
    if (type !== 'blob' || !['100644', '100755', '120000'].includes(mode!) || !SHA.test(objSha ?? '')) throw new GitTreeError('TREE_PATH_REFUSED', `${path}: unsupported entry ${mode} ${type}`);
    entries.push({ mode: mode!, type: type!, sha: objSha!, path });
  }
  const unique = [...new Map(entries.map((e) => [e.sha, e])).values()];
  const sizes = (await trustedGit(gitDir, ['cat-file', '--batch-check'], { input: unique.map((e) => e.sha).join('\n') + '\n' })).toString('utf8');
  const sizeOf = new Map(sizes.split('\n').filter(Boolean).map((l) => [l.split(' ')[0]!, Number(l.split(' ')[2])]));
  const readBytes = unique.reduce((a, e) => a + (sizeOf.get(e.sha) ?? 0), 0);
  const total = entries.reduce((a, e) => a + (sizeOf.get(e.sha) ?? 0), 0);   // what lands on disk: once per path
  if (total > limits.maxBytes || readBytes > limits.maxBytes) throw new GitTreeError('TREE_TOO_LARGE', `${total} bytes`);
  const blobs = parseBatch(await trustedGit(gitDir, ['cat-file', '--batch'], { input: unique.map((e) => e.sha).join('\n') + '\n', maxBuffer: readBytes + unique.length * 128 + (1 << 20) }), unique);

  let files = 0, symlinks = 0;
  const links: Entry[] = [];
  for (const e of entries) {
    if (e.mode === '120000') { links.push(e); continue; }
    const target = join(dest, e.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, blobs.get(e.sha)!, { flag: 'wx', mode: e.mode === '100755' ? 0o755 : 0o644 });
    files++;
  }
  for (const e of links) {
    const to = blobs.get(e.sha)!.toString('utf8');
    const resolved = posix.normalize(posix.join(posix.dirname(e.path), to));
    if (to.startsWith('/') || to.includes('\0') || resolved === '..' || resolved.startsWith('../')) throw new GitTreeError('TREE_PATH_REFUSED', `${e.path}: symlink leaves the tree (${to})`);
    mkdirSync(dirname(join(dest, e.path)), { recursive: true });
    symlinkSync(to, join(dest, e.path));
    symlinks++;
  }
  // All links exist now: resolve each one as the OS would (component by component, links inside links included).
  const root = realpathDeep(dest);
  for (const e of links) {
    const real = realpathDeep(join(root, e.path));
    if (real !== root && !real.startsWith(root + sep)) throw new GitTreeError('TREE_PATH_REFUSED', `${e.path}: symlink leaves the copy (resolves to ${real})`);
  }
  return { files, symlinks, skippedGitlinks, bytes: total };
}
