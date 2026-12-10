// RFC 8785 JSON Canonicalization Scheme (JCS) — SPK-INT1 spike prototype.
// Object members sorted by UTF-16 code units (JS default string order), no whitespace,
// numbers in ECMAScript shortest form (JSON.stringify), strings escaped as JSON.stringify.
// Rejects input JCS cannot represent: non-finite numbers, lone surrogates, undefined, functions, BigInt.

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export function canonicalize(value) {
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
      const keys = Object.keys(value).sort();
      const parts = [];
      for (const k of keys) {
        if (value[k] === undefined) throw new TypeError(`JCS: undefined value at key ${k}`);
        if (LONE_SURROGATE.test(k)) throw new TypeError('JCS: lone surrogate in key');
        parts.push(JSON.stringify(k) + ':' + canonicalize(value[k]));
      }
      return '{' + parts.join(',') + '}';
    }
    default:
      throw new TypeError(`JCS: unsupported type ${typeof value}`);
  }
}
