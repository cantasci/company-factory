// SPK-INT1 spike prototype — approval records bound to plan_hash + requested_action_hash (V2.1 §35).
import { createHash, sign, verify } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { canonicalize } from './jcs.mjs';
import { planError } from './plan.mjs';

export const APPROVAL_DOMAIN = 'company-factory/approval/v1\n';
const BOUND_FIELDS = ['approval_id', 'organization_id', 'project_id', 'job_id', 'task_id', 'execution_id', 'plan_id',
  'plan_hash', 'requested_action_hash', 'approval_scope', 'approver_identity', 'decision', 'issued_at', 'expires_at',
  'nonce', 'policy_version'];

export function actionHash(action) {
  // action = { action_type, execution_id, plan_hash, parameters }
  return 'sha256:' + createHash('sha256').update(canonicalize(action), 'utf8').digest('hex');
}

function approvalMessage(record) {
  const bound = Object.fromEntries(BOUND_FIELDS.map((k) => [k, record[k]]));
  return Buffer.from(APPROVAL_DOMAIN + canonicalize(bound), 'utf8');
}

export function signApproval(record, { keyId, privateKey }) {
  const value = sign(null, approvalMessage(record), privateKey).toString('base64');
  return { ...record, signature: { algorithm: 'Ed25519', key_id: keyId, value } };
}

export class ApprovalStore {
  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path);
    this.db.exec(`CREATE TABLE IF NOT EXISTS approval_use (nonce TEXT PRIMARY KEY, approval_id TEXT NOT NULL UNIQUE, consumed_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS approval_revoked (approval_id TEXT PRIMARY KEY, revoked_at TEXT NOT NULL);`);
  }
  revoke(id, nowIso) { this.db.prepare('INSERT OR IGNORE INTO approval_revoked VALUES (?,?)').run(id, nowIso); }
  isRevoked(id) { return !!this.db.prepare('SELECT 1 FROM approval_revoked WHERE approval_id=?').get(id); }
  isUsed(nonce) { return !!this.db.prepare('SELECT 1 FROM approval_use WHERE nonce=?').get(nonce); }
  // One-time use (V2.1 §35.3): the UNIQUE constraints make a second consume fail atomically.
  consume(record, nowIso) {
    try { this.db.prepare('INSERT INTO approval_use VALUES (?,?,?)').run(record.nonce, record.approval_id, nowIso); return true; }
    catch { return false; }
  }
}

/**
 * ctx = { plan, action, now: Date, approvers: Map<identity,{keyId, publicKey, scopes: string[], revoked}>, store: ApprovalStore }
 * Validation order follows V2.1 §35.2; consumption happens only after every check passed.
 */
export function validateAndConsumeApproval(rec, ctx) {
  const fail = (code, reason, field) => planError(code, 'authorization', 'Approval rejected', [{ field, reason }]);
  const missing = BOUND_FIELDS.filter((k) => rec[k] === undefined || rec[k] === null || rec[k] === '');
  if (missing.length) return fail('APPROVAL_INVALID', `missing ${missing.join(', ')}`, 'approval');
  const approver = ctx.approvers.get(rec.approver_identity);
  if (!approver || approver.revoked) return fail('APPROVER_UNKNOWN', 'approver not authorized', 'approver_identity');
  if (!rec.signature || rec.signature.algorithm !== 'Ed25519' || rec.signature.key_id !== approver.keyId) return fail('APPROVAL_SIGNATURE_INVALID', 'wrong key or algorithm', 'signature');
  if (!verify(null, approvalMessage(rec), approver.publicKey, Buffer.from(rec.signature.value, 'base64'))) return fail('APPROVAL_SIGNATURE_INVALID', 'signature does not verify', 'signature');
  if (!approver.scopes.includes(rec.approval_scope)) return fail('APPROVAL_SCOPE_DENIED', `approver lacks scope ${rec.approval_scope}`, 'approval_scope');
  if (rec.decision !== 'APPROVED') return fail('APPROVAL_NOT_GRANTED', `decision ${rec.decision}`, 'decision');
  const p = ctx.plan;
  for (const k of ['organization_id', 'project_id', 'job_id', 'task_id', 'execution_id', 'plan_id', 'plan_hash', 'policy_version']) {
    if (rec[k] !== p[k]) return fail('APPROVAL_BINDING_MISMATCH', `bound to a different ${k}`, k);
  }
  if (rec.requested_action_hash !== actionHash(ctx.action)) return fail('APPROVAL_BINDING_MISMATCH', 'bound to a different action', 'requested_action_hash');
  const now = ctx.now.getTime();
  if (now >= Date.parse(rec.expires_at) || now < Date.parse(rec.issued_at) - 120000) return fail('APPROVAL_EXPIRED', 'outside validity window', 'expires_at');
  if (ctx.store.isRevoked(rec.approval_id)) return fail('APPROVAL_REVOKED', 'revoked', 'approval_id');
  if (ctx.store.isUsed(rec.nonce)) return fail('APPROVAL_REPLAY', 'nonce already used', 'nonce');
  if (!ctx.store.consume(rec, ctx.now.toISOString())) return fail('APPROVAL_REPLAY', 'nonce consumed concurrently', 'nonce');
  return { ok: true, status: 'CONSUMED' };
}
