// verify_full as an argv: words of [A-Za-z0-9_./:@%+,=-] only — no quotes, variables, globs, redirection or separators.
// company-factory never runs a shell string (guardrail factory.command.shell_allowed = false); anything else needs a human.
import type { Command } from '../../security/argv.ts';

const WORD = /^[A-Za-z0-9_./:@%+,=-]+$/;

/** verify_full as an argv, or a reason why it is not a simple command. */
export function parseSimpleCommand(cmd: unknown): { ok: true; command: Command } | { ok: false; reason: string } {
  if (typeof cmd !== 'string' || cmd.trim() === '') return { ok: false, reason: 'verify_full is not set' };
  if (cmd.length > 1000) return { ok: false, reason: 'verify_full is too long' };
  const words = cmd.trim().split(/[ \t]+/);
  const bad = words.find((w) => !WORD.test(w));
  if (bad !== undefined) return { ok: false, reason: `not a simple command (word ${JSON.stringify(bad)}): shell syntax is never run (factory.command.shell_allowed=false)` };
  if (words[0]!.includes('=')) return { ok: false, reason: 'environment assignments are not allowed' };
  return { ok: true, command: { executable: words[0]!, args: words.slice(1) } };
}

