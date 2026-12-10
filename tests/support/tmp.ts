// Temporary folders for tests, removed when the test file's process exits. Before this, every run left its folders in
// the OS temp dir; on 2026-12-09 they (with an npx install test's Ruflo copy, about 1 GB a run) filled the disk.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const made: string[] = [];
process.on('exit', () => {
  for (const d of made) { try { rmSync(d, { recursive: true, force: true }); } catch { /* a folder another process still holds is left */ } }
});

/** A new folder under the OS temp dir (real path), removed at exit. */
export function tempDir(prefix: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(d);
  return d;
}
