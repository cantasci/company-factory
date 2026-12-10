import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadRegistry, resolveFlags, isEnabled, valueOf, MASTER_SWITCH, type FlagDef } from '../../src/flags/flags.ts';
import { tempDir } from '../support/tmp.ts';

const registry = loadRegistry();

test('the registry and docs/FEATURE-FLAGS.md list the same flags', () => {
  const doc = readFileSync(new URL('../../docs/FEATURE-FLAGS.md', import.meta.url), 'utf8');
  const docRows = [...doc.matchAll(/^\| `([a-z_.]+)` \|(.*)$/gm)];
  const inDoc = new Set(docRows.map((m) => m[1]!));
  const inCode = new Set(registry.map((f) => f.name));
  assert.deepEqual([...inDoc].filter((n) => !inCode.has(n)), [], 'in the doc but not in config/flags.json');
  assert.deepEqual([...inCode].filter((n) => !inDoc.has(n)), [], 'in config/flags.json but not in the doc');
  const docImmutable = docRows.filter((m) => /immutable|always on/i.test(m[2]!.split('|')[0]!)).map((m) => m[1]!);
  for (const n of docImmutable) assert.equal(registry.find((f) => f.name === n)?.kind, 'guardrail', `${n} is immutable in the doc`);
});
test('defaults: every capability is off, so the deterministic Deliver Floor flow runs (D-008)', () => {
  const flags = resolveFlags(registry);
  for (const f of registry.filter((d) => d.kind === 'module')) assert.equal(isEnabled(flags, f.name), false, f.name);
  assert.equal(registry.filter((d) => d.kind === 'module' && d.verified).length, 0, 'nothing is verified for production yet');
});
test('a capability cannot be turned on before it is verified', () => {
  assert.throws(() => resolveFlags(registry, { 'factory.budget.ledger': true }), /FLAG_NOT_VERIFIED/);
  assert.throws(() => resolveFlags(registry, { [MASTER_SWITCH]: true }), /FLAG_NOT_VERIFIED/);
  assert.doesNotThrow(() => resolveFlags(registry, { 'factory.budget.ledger': false }));
});
test('guardrails cannot be overridden, not even with their own value', () => {
  for (const g of registry.filter((d) => d.kind === 'guardrail'))
    assert.throws(() => resolveFlags(registry, { [g.name]: g.default }), /FLAG_IMMUTABLE/, g.name);
});
test('unknown flags and bad values are errors, never ignored (cf. SPK-R1 F6 typo fail-open)', () => {
  assert.throws(() => resolveFlags(registry, { 'factory.budget.ledgr': false }), /FLAG_UNKNOWN/);
  assert.throws(() => resolveFlags(registry, { 'factory.budget.ledger': 'yes' }), /FLAG_BAD_VALUE/);
  assert.throws(() => resolveFlags(registry, { 'ruflo.install.mode': 'cli' }), /FLAG_BAD_VALUE/);
  assert.throws(() => resolveFlags(registry, { 'ruflo.mcp.tool_allowlist': 'terminal_execute' }), /FLAG_BAD_VALUE/);
  assert.deepEqual(valueOf(resolveFlags(registry, { 'ruflo.mcp.tool_allowlist': ['memory_search'] }), 'ruflo.mcp.tool_allowlist'), ['memory_search']);
});
test('a verified module is effective only while the master switch is on', () => {
  const reg: FlagDef[] = registry.map((f) => (f.name === MASTER_SWITCH || f.name === 'factory.budget.ledger' ? { ...f, verified: true } : f));
  assert.equal(isEnabled(resolveFlags(reg, { 'factory.budget.ledger': true }), 'factory.budget.ledger'), false);
  assert.equal(isEnabled(resolveFlags(reg, { 'factory.budget.ledger': true, [MASTER_SWITCH]: true }), 'factory.budget.ledger'), true);
});
test('the registry file itself is checked: module defaulting to on, mutable guardrail, duplicate, missing master', () => {
  const dir = tempDir('cf-flags-');
  const load = (flags: unknown[]) => { const p = join(dir, `f${Math.random()}.json`); writeFileSync(p, JSON.stringify({ flags })); return () => loadRegistry(p); };
  const master = { name: MASTER_SWITCH, kind: 'module', default: false, verified: false, source: 't' };
  assert.throws(load([master, { name: 'x', kind: 'module', default: true, verified: false, source: 't' }]), /FLAG_REGISTRY_INVALID/);
  assert.throws(load([master, { name: 'g', kind: 'guardrail', default: false, source: 't' }]), /FLAG_REGISTRY_INVALID/);
  assert.throws(load([master, master]), /FLAG_REGISTRY_INVALID/);
  assert.throws(load([{ name: 'x', kind: 'module', default: false, verified: false, source: 't' }]), /FLAG_REGISTRY_INVALID/);
});
