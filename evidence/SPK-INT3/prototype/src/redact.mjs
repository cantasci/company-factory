// SPK-INT3 — secret redaction for logs, telemetry and error responses (V2.1 §33.5).
// Two layers: (1) exact values of secrets the runtime handed out, incl. common encodings; (2) known token patterns.
const PATTERNS = [
  ['anthropic_key', /sk-ant-[A-Za-z0-9_-]{20,}/g],
  ['openai_key', /sk-(?:proj-)?[A-Za-z0-9_-]{32,}/g],
  ['github_token', /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/g],
  ['github_pat', /\bgithub_pat_[A-Za-z0-9_]{60,}\b/g],
  ['aws_access_key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ['private_key', /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g],
  ['jwt', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g],
  ['bearer', /\b(Bearer)\s+[A-Za-z0-9._~+/-]{16,}=*/g],
  ['url_credentials', /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s:/@]+:[^\s@/]+@/gi],
];

export function redact(text, { secrets = [] } = {}) {
  let out = String(text), count = 0;
  const sub = (re, rep) => { out = out.replace(re, (...m) => { count++; return typeof rep === 'function' ? rep(...m) : rep; }); };
  for (const s of secrets.filter((x) => typeof x === 'string' && x.length >= 6)) {
    for (const v of new Set([s, Buffer.from(s).toString('base64'), encodeURIComponent(s), Buffer.from(s).toString('hex')])) {
      sub(new RegExp(v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), '[REDACTED:secret]');
    }
  }
  for (const [name, re] of PATTERNS) {
    if (name === 'bearer') sub(re, (_m, b) => `${b} [REDACTED:${name}]`);
    else if (name === 'url_credentials') sub(re, (_m, scheme) => `${scheme}[REDACTED:${name}]@`);
    else sub(re, `[REDACTED:${name}]`);
  }
  return { text: out, count };
}

export function redactDeep(value, opts) {
  if (typeof value === 'string') return redact(value, opts).text;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, opts));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v, opts)]));
  return value;
}
