// Standard error contract (V2.1 §31.6). Every adapter error has this shape; secrets are redacted before it leaves the
// process (V2.1 §33.5 — the redaction module is promoted from SPK-INT3 in a later slice).
export type ErrorCategory =
  | 'validation' | 'authentication' | 'authorization' | 'conflict' | 'rate_limit'
  | 'provider' | 'budget' | 'infrastructure' | 'internal';

export interface ErrorDetail { field: string; reason: string }

export interface FactoryError {
  ok: false;
  error: { code: string; message: string; category: ErrorCategory; retryable: boolean; correlation_id?: string; details: ErrorDetail[] };
}

export function factoryError(code: string, category: ErrorCategory, message: string, details: ErrorDetail[] = [], retryable = false): FactoryError {
  return { ok: false, error: { code, message, category, retryable, details } };
}
