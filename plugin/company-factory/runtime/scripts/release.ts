// Makes a GitHub release of the installable package (D-045): the package that scripts/build-npm.ts builds is committed on
// the branch `release` (its own history, no source files) and tagged `v<version>`, so that
//   npx github:cantasci/company-factory#v<version> install
// installs exactly that commit. It writes git objects and refs only; it never pushes (pushing is the owner's step).
// Usage: node scripts/release.ts [--into <git dir>] [--allow-dirty]
//   --into         the repository that receives the commit (default: this one); tests use a throw-away bare repository
//   --allow-dirty  build from a working tree with uncommitted changes (tests only; the commit then says so)
// Refuses: uncommitted changes (the release must be built from a commit), a tag v<version> that already names another
// commit, and a package whose plugin files do not match its manifest.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const i = process.argv.indexOf('--into');
const into = i > 0 ? process.argv[i + 1]! : join(ROOT, '.git');
const allowDirty = process.argv.includes('--allow-dirty');
const die = (m: string): never => { throw new Error(`release: ${m}`); };
const git = (args: string[], env: Record<string, string> = {}) => execFileSync('/usr/bin/git', args, { encoding: 'utf8', env: { ...process.env, ...env } }).trim();
const tryGit = (args: string[]) => { try { return git(args); } catch { return null; } };

const version = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string }).version;
const tag = `v${version}`;
const dirty = git(['-C', ROOT, 'status', '--porcelain']);
const source = tryGit(['-C', ROOT, 'rev-parse', 'HEAD']);
if ((dirty || !source) && !allowDirty) die('commit the source first: a release is built from a commit (git status shows uncommitted changes, or there is no commit yet)');

const work = mkdtempSync(join(tmpdir(), 'cf-release-'));
function release(): void {
  const pkg = join(work, 'pkg');
  execFileSync(process.execPath, ['--no-warnings', join(ROOT, 'scripts', 'build-npm.ts'), '--out', pkg], { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'] });
  const verified = execFileSync(process.execPath, [join(pkg, 'bin', 'company-factory.mjs'), 'verify'], { encoding: 'utf8' }).trim();
  if (!verified.startsWith('✓')) die(verified);
  const manifestSha = git(['hash-object', join(pkg, 'plugin', 'company-factory', 'company-factory.manifest.json')]);

  const index = join(work, 'index');
  const env = { GIT_INDEX_FILE: index, GIT_DIR: into, GIT_WORK_TREE: pkg };
  git(['add', '-A', '.'], env);
  const tree = git(['write-tree'], env);
  const parent = tryGit(['--git-dir', into, 'rev-parse', '--verify', '-q', 'refs/heads/release']);
  if (parent && git(['--git-dir', into, 'rev-parse', `${parent}^{tree}`]) === tree) {
    const tagged = tryGit(['--git-dir', into, 'rev-parse', '--verify', '-q', `refs/tags/${tag}`]);
    if (tagged && tagged !== parent) die(`${tag} already names ${tagged.slice(0, 12)}, not the release commit with this content`);
    if (!tagged) git(['--git-dir', into, 'tag', tag, parent]);
    console.log(JSON.stringify({ release: parent, tag, unchanged: true }));
    return;
  }
  if (tryGit(['--git-dir', into, 'rev-parse', '--verify', '-q', `refs/tags/${tag}`])) die(`${tag} already exists with other content: raise the version in package.json first`);
  const message = `company-factory ${tag}\n\nInstallable package built from ${dirty || !source ? `uncommitted changes${source ? ` on ${source}` : ''}` : `source commit ${source}`}.\nPlugin manifest (git blob): ${manifestSha}\n\nInstall: npx github:cantasci/company-factory#${tag} install\n`;
  const commit = execFileSync('/usr/bin/git', ['--git-dir', into, 'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-F', '-'], { input: message, encoding: 'utf8' }).trim();
  git(['--git-dir', into, 'update-ref', 'refs/heads/release', commit, ...(parent ? [parent] : [])]);
  git(['--git-dir', into, 'tag', tag, commit]);
  console.log(JSON.stringify({ release: commit, tag, source: source ?? null, dirty: Boolean(dirty), push: `git push origin release ${tag}` }));
}
try { release(); } finally { rmSync(work, { recursive: true, force: true }); }
