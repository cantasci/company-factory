// RFC 8785 JSON Canonicalization Scheme (GAP-004). Promoted from the SPK-INT1 prototype (verified there by the RFC sample
// vector). Members sorted by UTF-16 code units, no whitespace, ECMAScript number form; rejects what JCS cannot represent.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export function canonicalize(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError('JCS: non-finite number');
      return JSON.stringify(value);
    case 'string':
      if (LONE_SURROGATE.test(value)) throw new TypeError('JCS: lone surrogate in string');
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']';
      const obj = value as Record<string, unknown>;
      const parts: string[] = [];
      for (const k of Object.keys(obj).sort()) {
        if (obj[k] === undefined) throw new TypeError(`JCS: undefined value at key ${k}`);
        if (LONE_SURROGATE.test(k)) throw new TypeError('JCS: lone surrogate in key');
        parts.push(JSON.stringify(k) + ':' + canonicalize(obj[k]));
      }
      return '{' + parts.join(',') + '}';
    }
    default:
      throw new TypeError(`JCS: unsupported type ${typeof value}`);
  }
}
