// Feature-flag registry (V2.0 §30.9, V2.1 §39.16, D-008).
// Rules enforced here, not by convention:
//  - a module flag can be turned on only if the registry marks it `verified` (its spikes and acceptance tests passed);
//  - module flags are effective only while the master switch `factory.optimization_layer.enabled` is on;
//  - guardrails are fixed: any override attempt is an error, even one that repeats the current value;
//  - settings accept only their allowed values; unknown flags are errors (no silent typos, cf. SPK-R1 F6).
import { readFileSync } from 'node:fs';

export type FlagValue = boolean | string | string[];
export type FlagKind = 'module' | 'guardrail' | 'setting';

export interface FlagDef {
  name: string;
  kind: FlagKind;
  default: FlagValue;
  verified?: boolean;
  immutable?: boolean;
  allowed?: FlagValue[];
  source: string;
}

export const MASTER_SWITCH = 'factory.optimization_layer.enabled';

export class FlagError extends Error {
  readonly code: 'FLAG_UNKNOWN' | 'FLAG_IMMUTABLE' | 'FLAG_NOT_VERIFIED' | 'FLAG_BAD_VALUE' | 'FLAG_REGISTRY_INVALID';
  readonly flag: string;
  constructor(code: FlagError['code'], flag: string, message: string) {
    super(`${code}: ${flag}: ${message}`);
    this.code = code;
    this.flag = flag;
  }
}

export function loadRegistry(path: string | URL = new URL('../../config/flags.json', import.meta.url)): FlagDef[] {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as { flags: FlagDef[] };
  const seen = new Set<string>();
  for (const f of raw.flags) {
    if (seen.has(f.name)) throw new FlagError('FLAG_REGISTRY_INVALID', f.name, 'duplicate flag');
    seen.add(f.name);
    if (f.kind === 'module' && (f.default !== false || typeof f.verified !== 'boolean'))
      throw new FlagError('FLAG_REGISTRY_INVALID', f.name, 'a module flag must default to false and state `verified`');
    if (f.kind === 'guardrail' && f.immutable !== true)
      throw new FlagError('FLAG_REGISTRY_INVALID', f.name, 'a guardrail must be immutable');
  }
  if (!seen.has(MASTER_SWITCH)) throw new FlagError('FLAG_REGISTRY_INVALID', MASTER_SWITCH, 'master switch missing');
  return raw.flags;
}

export interface ResolvedFlags {
  readonly values: ReadonlyMap<string, FlagValue>;
  readonly defs: ReadonlyMap<string, FlagDef>;
}

const same = (a: FlagValue, b: FlagValue) => JSON.stringify(a) === JSON.stringify(b);

/** Apply operator overrides to the registry defaults. Throws FlagError on any rule violation (fail closed). */
export function resolveFlags(registry: FlagDef[], overrides: Record<string, FlagValue> = {}): ResolvedFlags {
  const defs = new Map(registry.map((f) => [f.name, f]));
  const values = new Map<string, FlagValue>(registry.map((f) => [f.name, f.default]));
  for (const [name, value] of Object.entries(overrides)) {
    const def = defs.get(name);
    if (!def) throw new FlagError('FLAG_UNKNOWN', name, 'not in the registry');
    if (def.kind === 'guardrail') throw new FlagError('FLAG_IMMUTABLE', name, 'guardrails cannot be overridden');
    if (def.kind === 'module') {
      if (typeof value !== 'boolean') throw new FlagError('FLAG_BAD_VALUE', name, 'boolean expected');
      if (value && !def.verified) throw new FlagError('FLAG_NOT_VERIFIED', name, 'capability not verified (D-008)');
    }
    if (def.kind === 'setting') {
      if (def.allowed && !def.allowed.some((a) => same(a, value))) throw new FlagError('FLAG_BAD_VALUE', name, `allowed: ${JSON.stringify(def.allowed)}`);
      if (Array.isArray(def.default) !== Array.isArray(value)) throw new FlagError('FLAG_BAD_VALUE', name, 'type differs from the default');
    }
    values.set(name, value);
  }
  return Object.freeze({ values, defs });
}

/** Effective on/off of a module flag: its own value AND the master switch (the master itself is just its value). */
export function isEnabled(flags: ResolvedFlags, name: string): boolean {
  const def = flags.defs.get(name);
  if (!def) throw new FlagError('FLAG_UNKNOWN', name, 'not in the registry');
  if (def.kind !== 'module') throw new FlagError('FLAG_BAD_VALUE', name, `${def.kind} is not an on/off capability; use valueOf`);
  if (name === MASTER_SWITCH) return flags.values.get(name) === true;
  return flags.values.get(MASTER_SWITCH) === true && flags.values.get(name) === true;
}

export function valueOf(flags: ResolvedFlags, name: string): FlagValue {
  if (!flags.defs.has(name)) throw new FlagError('FLAG_UNKNOWN', name, 'not in the registry');
  return flags.values.get(name) as FlagValue;
}
