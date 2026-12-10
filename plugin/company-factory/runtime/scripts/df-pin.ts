// Prints the Deliver Floor pin (config/df-pin.json) for a DF kit the operator trusts. A DF update needs a new pin, reviewed
// like code: the guard-hooks check (factory.df.guard_hooks_pin) and DlDriver refuse anything else.
// Usage: node scripts/df-pin.ts <kit dir (…/kit or a plugin install path)> <df commit>
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { computeKitPin } from '../src/adapters/deliver-floor/pins.ts';
import { sha256 } from '../src/adapters/deliver-floor/state.ts';

const [kit, commit] = process.argv.slice(2);
if (!kit || !commit || !/^[0-9a-f]{40}$/.test(commit)) { console.error('usage: node scripts/df-pin.ts <kit dir> <40-hex df commit>'); process.exit(2); }
const plugin = JSON.parse(readFileSync(join(kit, '.claude-plugin', 'plugin.json'), 'utf8')) as { name: string; version: string };
const pin = { ...computeKitPin(join(kit, 'hooks', 'deliver'), commit, plugin.name), dl_sha256: sha256(readFileSync(join(kit, 'skills', 'deliver', 'bin', 'dl'))), df_version: plugin.version };
console.log(JSON.stringify(pin, null, 2));
