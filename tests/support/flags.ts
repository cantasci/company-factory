// Test fixture: resolved flags with chosen modules switched on. The real registry keeps every module unverified (D-008),
// so this marks the named modules and the master switch verified in memory only. Product code never does this; a test in
// tests/security checks that the real defaults refuse execution.
import { loadRegistry, resolveFlags, MASTER_SWITCH, type FlagValue, type ResolvedFlags } from '../../src/flags/flags.ts';

export function flagsWith(modules: readonly string[], settings: Record<string, FlagValue> = {}): ResolvedFlags {
  const registry = loadRegistry().map((f) => (modules.includes(f.name) || f.name === MASTER_SWITCH ? { ...f, verified: true } : f));
  return resolveFlags(registry, { [MASTER_SWITCH]: true, ...Object.fromEntries(modules.map((m) => [m, true])), ...settings });
}
