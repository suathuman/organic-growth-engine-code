/**
 * Canonical JSON (spec §12.1): deterministic key order (UTF-16 code unit sort), no whitespace,
 * rejects NaN/±Infinity, -0, undefined, functions, symbols, bigint, non-plain objects, sparse arrays.
 * parseStrict additionally rejects duplicate keys (JSON.parse silently keeps the last one).
 */
export class CanonicalError extends Error { constructor(m: string) { super(m); this.name = 'CanonicalError'; } }

export function canonicalJson(v: unknown): string { return enc(v, '$'); }

function enc(v: unknown, at: string): string {
  if (v === null) return 'null';
  switch (typeof v) {
    case 'boolean': return v ? 'true' : 'false';
    case 'string': return JSON.stringify(v);
    case 'number':
      if (!Number.isFinite(v)) throw new CanonicalError(`non-finite number at ${at}`);
      if (Object.is(v, -0)) throw new CanonicalError(`negative zero at ${at}`);
      return JSON.stringify(v);
    case 'object': {
      if (Array.isArray(v)) {
        const parts: string[] = [];
        for (let i = 0; i < v.length; i++) { if (!(i in v)) throw new CanonicalError(`sparse array at ${at}`); parts.push(enc(v[i], `${at}[${i}]`)); }
        return `[${parts.join(',')}]`;
      }
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) throw new CanonicalError(`non-plain object at ${at}`);
      const keys = Object.keys(v as object).sort();
      return `{${keys.map(k => `${JSON.stringify(k)}:${enc((v as Record<string, unknown>)[k], `${at}.${k}`)}`).join(',')}}`;
    }
    default: throw new CanonicalError(`unsupported ${typeof v} at ${at}`);
  }
}

/** Strict parser: standard JSON grammar, duplicate keys rejected, returns plain values. */
export function parseStrict(text: string): unknown {
  let i = 0;
  const ws = () => { while (i < text.length && ' \t\n\r'.includes(text[i]!)) i++; };
  const fail = (m: string): never => { throw new CanonicalError(`${m} at offset ${i}`); };
  // Copy to a plain object with own DATA properties: `{...o}` / Object.assign would run the `__proto__` setter (dropping the key or
  // swapping the result's prototype), diverging from JSON.parse.
  const plain = (o: Record<string, unknown>): Record<string, unknown> => {
    const r: Record<string, unknown> = {};
    for (const k of Object.keys(o)) Object.defineProperty(r, k, { value: o[k], enumerable: true, writable: true, configurable: true });
    return r;
  };
  const val = (): unknown => {
    ws(); const ch = text[i];
    if (ch === '{') {
      i++; const o: Record<string, unknown> = Object.create(null); const seen = new Set<string>(); ws();
      if (text[i] === '}') { i++; return plain(o); }
      for (;;) {
        ws(); if (text[i] !== '"') fail('expected key'); const k = str();
        if (seen.has(k)) fail(`duplicate key ${JSON.stringify(k)}`); seen.add(k);
        ws(); if (text[i++] !== ':') fail('expected colon'); o[k] = val(); ws();
        const n = text[i++]; if (n === '}') return plain(o); if (n !== ',') fail('expected , or }');
      }
    }
    if (ch === '[') {
      i++; const a: unknown[] = []; ws(); if (text[i] === ']') { i++; return a; }
      for (;;) { a.push(val()); ws(); const n = text[i++]; if (n === ']') return a; if (n !== ',') fail('expected , or ]'); }
    }
    if (ch === '"') return str();
    const m = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i));
    if (!m) return fail('unexpected token');
    i += m[0].length; return JSON.parse(m[0]);
  };
  const str = (): string => {
    const start = i; i++;
    while (i < text.length && text[i] !== '"') { if (text[i] === '\\') i++; else if (text.charCodeAt(i) < 0x20) fail('control char in string'); i++; }
    if (text[i] !== '"') fail('unterminated string'); i++;
    return JSON.parse(text.slice(start, i));
  };
  const out = val(); ws(); if (i !== text.length) fail('trailing data');
  return out;
}
