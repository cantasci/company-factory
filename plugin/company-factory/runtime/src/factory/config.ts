// company-factory's local configuration (D-023: everything on the person's machine), written by the plugin's setup step:
// <data>/config.json — database, the planning key (D-035 #7: only company-factory signs plans), the organisation/project ids
// and the delivery budget. Interim key custody until S6: a 0600 file in the data folder (D-023's fallback); S6 moves it to
// the Keychain. Secrets are read from files named in the config, never from the config itself.
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { PgConn } from '../store/db.ts';
import type { SigningKey } from '../contract/plan.ts';
import type { FlowConfig } from './flow.ts';

export interface CfConfig {
  pg: Omit<PgConn, 'password'> & { password_file: string; schema?: string };
  signer: { key_id: string; private_key_file: string; public_key_file: string; not_before: string; not_after: string };
  organization_id: string;
  project_id: string;
  policy_version: string;
  context_version: string;
  mandatory_tests: string[];
  budget: FlowConfig['budget'];
}

const privateFile = (p: string): string => {
  const mode = statSync(p).mode & 0o777;
  if (mode & 0o077) throw new Error(`${p} must be readable by its owner only (mode ${mode.toString(8)})`);
  return readFileSync(p, 'utf8');
};

/** The database only (the MCP gate hook and the setup step need no signing key). */
export function loadDbConfig(dataDir: string): { conn: PgConn; schema: string } {
  const cfg = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8')) as CfConfig;
  return { conn: { host: cfg.pg.host, port: cfg.pg.port, user: cfg.pg.user, database: cfg.pg.database, password: privateFile(cfg.pg.password_file).trim() }, schema: cfg.pg.schema ?? 'public' };
}

export function loadConfig(dataDir: string): { cfg: CfConfig; conn: PgConn; schema: string; signer: FlowConfig['signer']; registry: Map<string, SigningKey> } {
  const cfg = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8')) as CfConfig;
  const { conn } = loadDbConfig(dataDir);
  const s = cfg.signer;
  const signer = { keyId: s.key_id, privateKey: createPrivateKey(privateFile(s.private_key_file)) };
  const registry = new Map<string, SigningKey>([[s.key_id, { issuer: 'ruflo', publicKey: createPublicKey(readFileSync(s.public_key_file, 'utf8')), notBefore: new Date(s.not_before), notAfter: new Date(s.not_after), revoked: false }]]);
  return { cfg, conn, schema: cfg.pg.schema ?? 'public', signer, registry };
}
