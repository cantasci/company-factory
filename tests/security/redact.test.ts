// Secret redaction (V2.1 §33.5): logs, telemetry and error responses. SPK-INT3 vectors plus the promotion findings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact, redactDeep, MIN_SECRET_LENGTH } from '../../src/security/redact.ts';

const SECRET = 'my-db-password-123';

/** Independent oracle: decode every base64-looking run (at every start offset within a 4-char group) and search for the secret. */
function base64Leaks(text: string, secret: string): boolean {
  for (const run of text.match(/[A-Za-z0-9+/]{8,}={0,2}/g) ?? []) {
    for (let k = 0; k < 4; k++) if (Buffer.from(run.slice(k), 'base64').toString('latin1').includes(secret)) return true;
  }
  return false;
}

test('known secret values and their encodings are removed (SPK-INT3 vector)', () => {
  const b = Buffer.from(SECRET);
  const text = `pw=${SECRET} b64=${b.toString('base64')} url=${encodeURIComponent(SECRET)} hex=${b.toString('hex')} HEX=${b.toString('hex').toUpperCase()} b64url=${b.toString('base64url')}`;
  const r = redact(text, { secrets: [SECRET] });
  for (const leak of [SECRET, b.toString('base64'), b.toString('hex'), b.toString('hex').toUpperCase()]) assert.equal(r.text.includes(leak), false, leak);
  assert.ok(r.count >= 5);
  assert.equal(r.ignored, 0);
});

test('promotion finding 9: a secret inside a longer base64 value (any alignment) is removed — e.g. Basic auth user:secret', () => {
  for (const prefix of ['', 'a', 'ab', 'abc', 'user:', 'postgres://u:']) {
    for (const suffix of ['', 'x', '@db:5432/app']) {
      const blob = Buffer.from(`${prefix}${SECRET}${suffix}`).toString('base64');
      assert.equal(base64Leaks(blob, SECRET), true, 'oracle sanity: the unredacted blob leaks');
      const out = redact(`payload ${blob} end`, { secrets: [SECRET] }).text;
      assert.equal(base64Leaks(out, SECRET), false, `prefix=${JSON.stringify(prefix)} suffix=${JSON.stringify(suffix)}: ${out}`);
    }
  }
});

test('token patterns: provider keys, tokens, JWT, private keys, auth headers (any case), URL credentials, key=value', () => {
  const samples: [string, string][] = [
    ['anthropic', 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123'],
    ['openai', 'sk-proj-' + 'A1b2'.repeat(10)],
    ['github', 'ghp_' + 'a'.repeat(36)],
    ['github_pat', 'github_pat_' + 'B'.repeat(70)],
    ['npm', 'npm_' + 'c'.repeat(36)],
    ['slack', 'xoxb-1234567890-abcdefghij'],
    ['google', 'AIza' + 'd'.repeat(35)],
    ['aws', 'AKIAABCDEFGHIJKLMNOP'],
    ['jwt', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'],
    ['pem', '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----'],
  ];
  for (const [name, value] of samples) assert.equal(redact(`x ${value} y`).text.includes(value), false, name);
  for (const header of ['Authorization: Bearer abcdefghijklmnopqrstuvwxyz', 'authorization: bearer abcdefghijklmnopqrstuvwxyz', 'Authorization: Basic dXNlcjpodW50ZXIycGFzcw=='])
    assert.equal(/abcdefghijklmnop|dXNlcjpodW50/.test(redact(header).text), false, header);
  const url = redact('git=https://user:hunter2pass@github.com/x.git').text;
  assert.equal(url.includes('hunter2pass'), false);
  assert.match(url, /https:\/\/\[REDACTED:url_credentials\]@github\.com/);
  for (const kv of ['password=hunter2pass', 'API_KEY: "zzzz9999"', 'client_secret=abcd1234', "token='q1w2e3r4'"]) assert.equal(/hunter2pass|zzzz9999|abcd1234|q1w2e3r4/.test(redact(kv).text), false, kv);
  assert.equal(redact('the token count was high').text, 'the token count was high', 'prose without a value is kept');
});

test('short secrets are reported, not silently dropped', () => {
  const r = redact('pin 1234 here', { secrets: ['1234'] });
  assert.equal(r.ignored, 1);
  assert.ok(MIN_SECRET_LENGTH > 4);
});

test('redactDeep: error responses, nested data, Error objects (promotion finding 10) and cycles', () => {
  const errorResponse = redactDeep({ error: { code: 'X', message: `failed with ${SECRET}`, details: [{ reason: 'token sk-ant-api03-zzzzzzzzzzzzzzzzzzzzzzzz' }] } }, { secrets: [SECRET] });
  assert.equal(JSON.stringify(errorResponse).includes(SECRET), false);
  assert.equal(JSON.stringify(errorResponse).includes('sk-ant-api03-zzz'), false);
  const e = new Error(`connect failed for postgres://app:${SECRET}@db/app`, { cause: new Error(`inner ${SECRET}`) });
  const out = redactDeep({ e }, { secrets: [SECRET] }) as { e: { message: string; cause: { message: string } } };
  assert.match(out.e.message, /connect failed/);
  assert.equal(JSON.stringify(out).includes(SECRET), false);
  assert.match(out.e.cause.message, /inner \[REDACTED/);
  const cyclic: Record<string, unknown> = { a: SECRET };
  cyclic.self = cyclic;
  assert.deepEqual(redactDeep(cyclic, { secrets: [SECRET] }), { a: '[REDACTED:secret]', self: '[Circular]' });
  assert.deepEqual(redactDeep([1, null, true, undefined]), [1, null, true, undefined]);
});

test('review R3: env-style and JSON-style secrets are redacted (DB_PASSWORD=…, {"password":"…"})', () => {
  const lines = ['DB_PASSWORD=supersecret1', 'GITHUB_TOKEN=abcd1234efgh', 'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENGbPx', 'access_token=zzzzyyyyxxxx',
    '{"password":"hunter2hunter2"}', '"api_key": "kkkk1111jjjj"', 'auth_token: tttt5555', 'refresh_token=rrrr6666', 'private_key=pppp7777', 'client-credential=cccc8888',
    "export SESSION_SECRET='ssss9999'"];
  const secrets = /supersecret1|abcd1234efgh|wJalrXUtnFEMIK7MDENGbPx|zzzzyyyyxxxx|hunter2hunter2|kkkk1111jjjj|tttt5555|rrrr6666|pppp7777|cccc8888|ssss9999/;
  for (const l of lines) assert.equal(secrets.test(redact(l).text), false, `${l} → ${redact(l).text}`);
  assert.equal(redact('{"password":"hunter2hunter2","user":"bob"}').text.includes('"user":"bob"'), true, 'neighbouring fields survive');
});

test('review R4: a private key without its END line is redacted to the end; adversarial input stays linear', () => {
  const cut = 'log line\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ';
  const out = redact(cut).text;
  assert.equal(out.includes('b3BlbnNzaC1rZXkt'), false, out);
  assert.match(out, /^log line\n\[REDACTED:private_key\]/);
  const adversarial = [
    '-----BEGIN PRIVATE KEY-----\n'.repeat(40_000),
    'a://'.repeat(250_000),
    'x://u:'.repeat(160_000),
    'Bearer '.repeat(140_000),
    'password='.repeat(110_000),
    'eyJaaaaaaaaa.'.repeat(80_000),
  ];
  for (const text of adversarial) {
    const t0 = performance.now();
    redact(text, { secrets: ['my-db-password-123'] });
    const ms = performance.now() - t0;
    assert.ok(ms < 2000, `${JSON.stringify(text.slice(0, 20))}… (${text.length} chars) took ${ms.toFixed(0)} ms`);
  }
});

test('review R11: lower-case percent-encoding, key redaction and a depth limit in redactDeep', () => {
  const s = 'a/b:c@d-secret';
  assert.equal(redact(`q=${encodeURIComponent(s).toLowerCase()}`, { secrets: [s] }).text.includes('a%2fb'), false);
  assert.deepEqual(redactDeep({ [`k-${SECRET}`]: 1 }, { secrets: [SECRET] }), { 'k-[REDACTED:secret]': 1 });
  let deep: unknown = SECRET;
  for (let i = 0; i < 100_000; i++) deep = { d: deep };
  assert.doesNotThrow(() => redactDeep(deep, { secrets: [SECRET] }));
  assert.equal(JSON.stringify(redactDeep(deep, { secrets: [SECRET] })).includes(SECRET), false);
});

test('numbers next to token-like keys are kept (telemetry token counts are not secrets)', () => {
  for (const t of ['input_tokens=1500', '"max_tokens": 4096', 'output_tokens: 23}', 'tokens: 12345']) assert.equal(redact(t).text, t);
  assert.equal(redact('pin_token=12ab').text.includes('12ab'), false, 'a mixed value is still redacted');
});
