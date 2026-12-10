// Builds the npm package behind `npx company-factory install` (D-044) from this source tree.
// Usage: node scripts/build-npm.ts --out <empty or new directory>      then: (cd <out> && npm pack)
// Contents: bin/company-factory.mjs (the installer, plain JavaScript), plugin/ (the built Claude Code plugin with its
// marketplace.json and manifest, exactly as scripts/build-plugin.ts makes it), package.json, README.md, LICENSE. No dependencies:
// the installer uses Node's own modules only, so `npx` fetches nothing but this package.
// Publishing is scripts/release.ts (a release commit for GitHub); pushing it needs the user's go (D-044, D-045).
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const i = process.argv.indexOf('--out'), out = i > 0 ? process.argv[i + 1] : undefined;
if (!out) { console.error('usage: node scripts/build-npm.ts --out <dir>'); process.exit(2); }
if (existsSync(out) && readdirSync(out).length) { console.error(`refusing: ${out} is not empty`); process.exit(2); }
mkdirSync(join(out, 'bin'), { recursive: true });

execFileSync(process.execPath, ['--no-warnings', join(ROOT, 'scripts', 'build-plugin.ts'), '--host', 'claude', '--out', join(out, 'plugin')], { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'] });
cpSync(join(ROOT, 'installer', 'company-factory.mjs'), join(out, 'bin', 'company-factory.mjs'));
cpSync(join(ROOT, 'LICENSE'), join(out, 'LICENSE'));
chmodSync(join(out, 'bin', 'company-factory.mjs'), 0o755);

const root = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string; engines: Record<string, string> };
const manifest = JSON.parse(readFileSync(join(out, 'plugin', 'company-factory', 'company-factory.manifest.json'), 'utf8'));
writeFileSync(join(out, 'package.json'), JSON.stringify({
  name: 'company-factory',
  version: root.version,
  description: 'Governed, AI-driven software delivery for Claude Code: installer and plugin.',
  license: 'Apache-2.0',
  type: 'module',
  bin: { 'company-factory': 'bin/company-factory.mjs' },
  files: ['bin', 'plugin', 'README.md', 'LICENSE'],
  engines: root.engines,
  os: ['darwin', 'linux'],
}, null, 2) + '\n');
cpSync(join(ROOT, 'README.md'), join(out, 'README.md'));
console.log(JSON.stringify({ out, version: root.version, plugin_files: Object.keys(manifest.files).length }));
