// Secret redaction for logs, telemetry and error responses (V2.1 §33.5). Promoted from SPK-INT3 (redact.mjs).
// Two layers: (1) the exact values of secrets the runtime handed out, with common encodings; (2) known token patterns.
// Fixes found while promoting (S3 notes): a secret inside a longer base64 string (e.g. Basic auth "user:secret") was missed —
// base64 is now matched at all three byte alignments; upper-case hex was missed; 'bearer'/'basic' were case-sensitive;
// redactDeep lost Error messages (not enumerable) and overflowed the stack on cycles.
// Fixes from the independent review (S3 notes, R3/R4/R11): key=value secrets with '_'/'-' in the key (DB_PASSWORD=…,
// access_token=…) and JSON form ("password":"…") were missed; a private key without its END line (e.g. cut by the output
// limit) was not redacted and repeated BEGIN lines made the scan quadratic; lower-case percent-encoding was missed;
// redactDeep had no depth limit and kept keys unredacted. Every pattern uses bounded quantifiers so the scan stays linear
// on attacker-controlled output (tested on ~1-2 MB adversarial inputs). Purely numeric values (e.g. input_tokens=1500)
// are not treated as secrets, so token counts in telemetry survive.
// Limits (stated, not hidden): other encodings (gzip, URL-safe base64 of a fragment, …) and secrets shorter than
// MIN_SECRET_LENGTH are not caught by layer 1; `ignored` reports how many secrets were too short.
export const MIN_SECRET_LENGTH = 6;

const PATTERNS: readonly [name: string, re: RegExp, replace?: (m: string, ...g: string[]) => string][] = [
  ['anthropic_key', /sk-ant-[A-Za-z0-9_-]{20,}/g],
  ['openai_key', /sk-(?:proj-)?[A-Za-z0-9_-]{32,}/g],
  ['github_token', /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/g],
  ['github_pat', /\bgithub_pat_[A-Za-z0-9_]{60,}\b/g],
  ['npm_token', /\bnpm_[A-Za-z0-9]{36}\b/g],
  ['slack_token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/g],
  ['google_api_key', /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ['aws_access_key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ['jwt', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g],
  ['bearer', /\b(bearer|basic)\s+(?!\[REDACTED)[A-Za-z0-9._~+/-]{8,}=*/gi, (_m, scheme) => `${scheme} [REDACTED:auth]`],
  ['url_credentials', /(\b[a-z][a-z0-9+.-]{0,30}:\/\/)[^\s:/@]{1,256}:[^\s@/]{1,256}@/gi, (_m, scheme) => `${scheme}[REDACTED:url_credentials]@`],
  ['key_value',
    /(?<![A-Za-z0-9])([A-Za-z0-9_-]{0,40}(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?|authorization)[A-Za-z0-9_-]{0,40})(["']?\s{0,8}[=:]\s{0,8})(["']?)(?!\[REDACTED)(?![0-9]{1,40}(?![^\s"'&,;}]))[^\s"'&,;}]{4,}/gi,
    (_m, k, sep, q) => `${k}${sep}${q}[REDACTED:key_value]`],
];

const BEGIN_KEY = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/g;
const END_KEY = /-----END [A-Z ]{0,40}PRIVATE KEY-----/g;

/** PEM private keys, in one linear pass; a key without its END line is redacted to the end of the text. */
function redactPrivateKeys(text: string): { text: string; count: number } {
  let out = '', from = 0, count = 0;
  BEGIN_KEY.lastIndex = 0;
  for (let m = BEGIN_KEY.exec(text); m; m = BEGIN_KEY.exec(text)) {
    out += text.slice(from, m.index) + '[REDACTED:private_key]';
    count++;
    END_KEY.lastIndex = BEGIN_KEY.lastIndex;
    const end = END_KEY.exec(text);
    if (!end) return { text: out, count };
    from = BEGIN_KEY.lastIndex = END_KEY.lastIndex;
  }
  return { text: out + text.slice(from), count };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Base64 fragments that appear whenever the secret is base64-encoded inside a longer value, at any of the 3 alignments. */
function base64Fragments(secret: Buffer): string[] {
  const out: string[] = [];
  for (let k = 0; k < 3; k++) {
    const enc = Buffer.concat([Buffer.alloc(k), secret, Buffer.alloc(3)]).toString('base64');
    const start = k === 0 ? 0 : 4;                              // the first group mixes in the unknown prefix
    const end = Math.floor((k + secret.length) / 3) * 4;          // groups after that mix in the unknown suffix
    const frag = enc.slice(start, end);
    if (frag.length >= 8) out.push(frag);
  }
  return out;
}

function variants(s: string): string[] {
  const b = Buffer.from(s);
  const hex = b.toString('hex');
  const pct = encodeURIComponent(s);
  return [...new Set([s, b.toString('base64'), b.toString('base64url'), pct, pct.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()), hex, hex.toUpperCase(), ...base64Fragments(b)])]
    .sort((x, y) => y.length - x.length);
}

export interface RedactOptions { secrets?: readonly string[] }
export interface Redacted { text: string; count: number; ignored: number }

export function redact(text: unknown, { secrets = [] }: RedactOptions = {}): Redacted {
  let out = String(text), count = 0, ignored = 0;
  const usable = [...new Set(secrets.filter((x) => typeof x === 'string'))].sort((a, b) => b.length - a.length);
  for (const s of usable) {
    if (s.length < MIN_SECRET_LENGTH) { ignored++; continue; }
    for (const v of variants(s)) out = out.replace(new RegExp(escapeRe(v), 'g'), () => { count++; return '[REDACTED:secret]'; });
  }
  const keys = redactPrivateKeys(out);
  out = keys.text; count += keys.count;
  for (const [name, re, rep] of PATTERNS) {
    out = out.replace(re, (m: string, ...g: unknown[]) => { count++; return rep ? rep(m, ...(g as string[])) : `[REDACTED:${name}]`; });
  }
  return { text: out, count, ignored };
}

export const MAX_DEPTH = 64;

/** Redact every string and key in a value (objects, arrays, Error objects); cycles become '[Circular]', nesting deeper
 * than MAX_DEPTH becomes '[Depth limit]'. BigInt becomes a string (it cannot be serialised as JSON). */
export function redactDeep(value: unknown, opts?: RedactOptions, seen = new WeakSet<object>(), depth = 0): unknown {
  if (typeof value === 'string') return redact(value, opts).text;
  if (typeof value === 'bigint') return value.toString();
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return '[Depth limit]';
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (value instanceof Error) {
    const own = Object.fromEntries(Object.entries(value));
    return redactDeep({ name: value.name, message: value.message, ...own, ...(value.cause !== undefined ? { cause: value.cause } : {}) }, opts, seen, depth);
  }
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, opts, seen, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [redact(k, opts).text, redactDeep(v, opts, seen, depth + 1)]));
}
