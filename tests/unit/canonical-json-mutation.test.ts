/** Mutation-killing tests for canonical JSON: exact byte output, error messages with paths, strict parser grammar. */
import { describe, expect, it } from 'vitest';
import { canonicalJson, parseStrict, CanonicalError } from '../../libraries/canonical/canonical-json.js';

const err = (f: () => unknown) => { try { f(); } catch (e) { return e as Error; } throw new Error('did not throw'); };

describe('canonicalJson', () => {
  it('scalars', () => {
    expect(canonicalJson(null)).toBe('null'); expect(canonicalJson(true)).toBe('true'); expect(canonicalJson(false)).toBe('false');
    expect(canonicalJson(0)).toBe('0'); expect(canonicalJson(-1.5)).toBe('-1.5'); expect(canonicalJson(1e21)).toBe('1e+21'); expect(canonicalJson(Number.MAX_SAFE_INTEGER)).toBe('9007199254740991');
    expect(canonicalJson('a"b\\c\n\u2028')).toBe(JSON.stringify('a"b\\c\n\u2028')); expect(canonicalJson('')).toBe('""');
  });
  it('sorts keys by UTF-16 code unit, recursively, no whitespace', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: null }, B: 2, '': 3, 10: 'x', 9: 'y' })).toBe('{"":3,"10":"x","9":"y","B":2,"a":{"c":null,"d":[1,{"y":2,"z":1}]},"b":1}');
    expect(canonicalJson({ '\u{1F600}': 1, '\uFFFF': 2 })).toBe('{"\u{1F600}":1,"\uFFFF":2}');   // surrogate 0xD83D < 0xFFFF
    expect(canonicalJson({})).toBe('{}'); expect(canonicalJson([])).toBe('[]'); expect(canonicalJson([[], {}, [[]]])).toBe('[[],{},[[]]]');
    expect(canonicalJson({ a: 1, b: 2 })).toBe(canonicalJson({ b: 2, a: 1 }));
  });
  it('object with null prototype is plain; keys with quotes are escaped', () => {
    const o = Object.create(null); o.b = 1; o.a = 2; expect(canonicalJson(o)).toBe('{"a":2,"b":1}');
    expect(canonicalJson({ 'a"b': 1 })).toBe('{"a\\"b":1}');
  });
  it('only own enumerable string keys are encoded', () => {
    const o = Object.create({ inherited: 1 }); expect(() => canonicalJson(o)).toThrow('non-plain object at $');
    const p = { a: 1 }; Object.defineProperty(p, 'hidden', { value: 2, enumerable: false }); expect(canonicalJson(p)).toBe('{"a":1}');
    expect(canonicalJson({ [Symbol('s')]: 1, a: 1 })).toBe('{"a":1}');
  });
  it('errors are CanonicalError with exact paths', () => {
    const e = err(() => canonicalJson({ a: [1, NaN] }));
    expect(e).toBeInstanceOf(CanonicalError); expect(e).toBeInstanceOf(Error); expect(e.name).toBe('CanonicalError'); expect(e.message).toBe('non-finite number at $.a[1]');
    expect(err(() => canonicalJson(Infinity)).message).toBe('non-finite number at $');
    expect(err(() => canonicalJson(-Infinity)).message).toBe('non-finite number at $');
    expect(err(() => canonicalJson({ x: { y: -0 } })).message).toBe('negative zero at $.x.y');
    expect(err(() => canonicalJson([[1, , 3]])).message).toBe('sparse array at $[0]');
    expect(err(() => canonicalJson(new Array(2))).message).toBe('sparse array at $');
    expect(err(() => canonicalJson([undefined])).message).toBe('unsupported undefined at $[0]');
    expect(err(() => canonicalJson(undefined)).message).toBe('unsupported undefined at $');
    expect(err(() => canonicalJson({ f() {} })).message).toBe('unsupported function at $.f');
    expect(err(() => canonicalJson(Symbol('s'))).message).toBe('unsupported symbol at $');
    expect(err(() => canonicalJson(1n)).message).toBe('unsupported bigint at $');
    expect(err(() => canonicalJson(new Date(0))).message).toBe('non-plain object at $');
    expect(err(() => canonicalJson({ m: new Map() })).message).toBe('non-plain object at $.m');
    expect(err(() => canonicalJson(new (class A {})())).message).toBe('non-plain object at $');
    expect(err(() => canonicalJson(Buffer.alloc(1))).message).toBe('non-plain object at $');
    expect(err(() => canonicalJson([[{ k: [Symbol('x')] }]])).message).toBe('unsupported symbol at $[0][0].k[0]');
  });
  it('dense arrays with explicit undefined holes are not "sparse"; 0 and 0.0 fine; -0 rejected only as negative zero', () => {
    expect(canonicalJson([0, 0.0, 1e-7])).toBe('[0,0,1e-7]'); expect(() => canonicalJson([-0])).toThrow('negative zero at $[0]');
    expect(canonicalJson([1, 2, 3])).toBe('[1,2,3]');
  });
});

describe('parseStrict', () => {
  const ok: Array<[string, unknown]> = [
    ['null', null], ['1.25', 1.25], ['-10.125', -10.125], ['1e10', 1e10], ['2.5E+25', 2.5e25], ['1e-12', 1e-12], ['123456789012', 123456789012], ['true', true], ['false', false], ['0', 0], ['-0', -0], ['12', 12], ['-12.5e+2', -1250], ['1E3', 1000], ['0.5', 0.5], ['"a"', 'a'], ['"\\n\\u0041\\"\\\\"', 'n'.replace('n', '\nA"\\')],
    ['[]', []], ['{}', {}], [' [ 1 , 2 ] ', [1, 2]], ['{"a":1,"b":[true,null]}', { a: 1, b: [true, null] }], ['\t\r\n{ "a" : { "b" : [ ] } }\n', { a: { b: [] } }],
    ['{"__proto__":1}', JSON.parse('{"__proto__":1}')], ['[[[]]]', [[[]]]], ['"é😀"', 'é😀'], ['{"a":{}}', { a: {} }], ['[{},[]]', [{}, []]],
  ];
  it.each(ok)('accepts %s', (text, value) => expect(parseStrict(text)).toEqual(value));
  it('returns plain objects (Object.prototype) with own keys, empty and non-empty', () => {
    for (const t of ['{}', '{"a":1}']) { const o = parseStrict(t) as object; expect(Object.getPrototypeOf(o)).toBe(Object.prototype); }
    const o = parseStrict('{"__proto__":{"x":1}}') as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(o, '__proto__')).toBe(true); expect(({} as Record<string, unknown>).x).toBeUndefined();
    expect(Object.is(parseStrict('-0'), -0)).toBe(true);
  });
  it('parsed members are ordinary data properties (writable, enumerable, configurable) like JSON.parse', () => {
    for (const t of ['{"a":1}', '{"__proto__":{"x":1}}']) {
      const o = parseStrict(t) as Record<string, unknown>; const k = Object.keys(o)[0]!;
      expect(Object.getOwnPropertyDescriptor(o, k)).toEqual({ value: o[k], writable: true, enumerable: true, configurable: true });
    }
    const o = parseStrict('{"a":1}') as Record<string, number>; o.a = 2; o.b = 3; delete (o as Record<string, unknown>).a; expect(o).toEqual({ b: 3 });
    expect(Object.keys(parseStrict('{"b":1,"a":2,"c":3}') as object)).toEqual(['b', 'a', 'c']);
  });
  it('round trip: canonicalJson(parseStrict(x)) is stable', () => {
    const v = { z: [1, { b: 'x', a: null }], a: 'é' }; expect(parseStrict(canonicalJson(v))).toEqual(v);
  });
  const bad: Array<[string, string]> = [
    ['', 'unexpected token at offset 0'], ['   ', 'unexpected token at offset 3'], ['x', 'unexpected token at offset 0'], ['nul', 'unexpected token at offset 0'], ['01', 'trailing data at offset 1'], ['+1', 'unexpected token at offset 0'],
    ['1.', 'trailing data at offset 1'], ['.5', 'unexpected token at offset 0'], ['1e', 'trailing data at offset 1'], ['-', 'unexpected token at offset 0'], ['NaN', 'unexpected token at offset 0'], ['Infinity', 'unexpected token at offset 0'],
    ['1 2', 'trailing data at offset 2'], ['[1,2] x', 'trailing data at offset 6'], ['{"a":1} {}', 'trailing data at offset 8'],
    ['{"a":1,"a":2}', 'duplicate key "a" at offset 10'], ['{"a":1,"b":2,"a":3}', 'duplicate key "a" at offset 16'], ['{"a":{"b":1,"b":2}}', 'duplicate key "b" at offset 15'],
    ['{a:1}', 'expected key at offset 1'], ['{"a" 1}', 'expected colon at offset 6'], ['{"a":1 "b":2}', 'expected , or } at offset 8'], ['{"a":1,}', 'expected key at offset 7'], ['{', 'expected key at offset 1'], ['{"a"', 'expected colon at offset 5'], ['{"a":', 'unexpected token at offset 5'], ["{'a':1}", 'expected key at offset 1'],
    ['[1 2]', 'expected , or ] at offset 4'], ['[1,]', 'unexpected token at offset 3'], ['[', 'unexpected token at offset 1'], ['[1', 'expected , or ] at offset 3'], ['[,1]', 'unexpected token at offset 1'],
    ['"abc', 'unterminated string at offset 4'], ['"a\nb"', 'control char in string at offset 2'], ['"a\tb"', 'control char in string at offset 2'], ['"a\u0000b"', 'control char in string at offset 2'], ['"a\u001fb"', 'control char in string at offset 2'],
    ['{"a\nb":1}', 'control char in string at offset 3'],
  ];
  it.each(bad)('rejects %j', (text, msg) => { const e = err(() => parseStrict(text)); expect(e).toBeInstanceOf(CanonicalError); expect(e.message).toBe(msg); });
  it('a control char at 0x20 (space) inside strings is fine; DEL fine', () => { expect(parseStrict('"a b\u007f"')).toBe('a b\u007f'); });
  it('whitespace set is exactly space, tab, LF, CR', () => {
    expect(parseStrict(' \t\n\r1 \t\n\r')).toBe(1);
    for (const w of ['\f', '\v', '\u00a0', '\u2028', '\ufeff']) expect(() => parseStrict(w + '1')).toThrow(CanonicalError);
    expect(() => parseStrict('1' + '\f')).toThrow(CanonicalError);
  });
  it('escaped quote does not end a string; escaped backslash then quote does', () => {
    expect(parseStrict('"a\\"b"')).toBe('a"b'); expect(parseStrict('"a\\\\"')).toBe('a\\'); expect(() => parseStrict('"a\\"')).toThrow('unterminated string at offset 4');
    expect(parseStrict('{"k\\"":1}')).toEqual({ 'k"': 1 });
  });
  it('duplicate detection is by decoded key', () => { expect(() => parseStrict('{"a":1,"\\u0061":2}')).toThrow(/duplicate key "a"/); });
  it('invalid escapes are rejected by the string decoder', () => { expect(() => parseStrict('"\\x"')).toThrow(); });
});
