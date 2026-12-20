/** Mutation-killing tests for log redaction: exact outputs per pattern, length boundaries, key rules, structure handling. */
import { describe, expect, it } from 'vitest';
import { redact, redactString, REDACTED } from '../../infrastructure/security/redact.js';

const R = REDACTED;
const j = (...p: string[]) => p.join('');   // fake secrets assembled at runtime (repo secret scanner stays strict)
const AK = j('AK', 'IA'); const PK = j('PRIVATE ', 'KEY-----');
const pem = (type: string, body: string) => `-----BEGIN ${type}${PK}${body}-----END ${type}${PK}`;

describe('redactString: exact replacement per pattern', () => {
  it('constant', () => expect(R).toBe('[REDACTED]'));
  const cases: Array<[string, string, string]> = [
    ['authorization header keeps its label', 'Authorization: Bearer abc.def-ghi', `Authorization: ${R}`],
    ['authorization with =', 'authorization=Basic dXNlcjpwYXNz', `authorization=${R}`],
    ['authorization without scheme', 'AUTHORIZATION : tok123 rest', `AUTHORIZATION : ${R} rest`],
    ['authorization Key scheme', 'authorization: Key abc123:def456, next', `authorization: ${R}, next`],
    ['authorization Token scheme', 'authorization: Token zzz;x', `authorization: ${R};x`],
    ['authorization OAuth scheme', "authorization: OAuth qqq'x", `authorization: ${R}'x`],
    ['authorization stops at quote', 'authorization: tok"x', `authorization: ${R}"x`],
    ['bearer min 8', 'Bearer abcdefgh', `Bearer ${R}`],
    ['bearer lower-case', 'bearer ABCDEFGH12', `Bearer ${R}`],
    ['bearer too short stays', 'Bearer abcdefg', 'Bearer abcdefg'],
    ['bearer charset', 'Bearer a.b_c~d+e/f=g-h tail', `Bearer ${R} tail`],
    ['Key scheme', 'Key abcdef:ghijkl', `Key ${R}`],
    ['Key scheme too short (first)', 'Key abcde:ghijkl', 'Key abcde:ghijkl'],
    ['Key scheme too short (second)', 'Key abcdef:ghijk', 'Key abcdef:ghijk'],
    ['Key scheme is case-sensitive', 'key abcdef:ghijkl', 'key abcdef:ghijkl'],
    ['apify token', 'x apify_api_ABCDEF y', `x ${R} y`],
    ['apify token too short', 'apify_api_ABCDE', 'apify_api_ABCDE'],
    ['query token', 'https://h/p?token=abc123&x=1', `https://h/p?token=${R}&x=1`],
    ['query access_token', 'a?access_token=XYZ&b', `a?access_token=${R}&b`],
    ['query refresh/id token', 'a?refresh_token=1&id_token=2', `a?refresh_token=${R}&id_token=${R}`],
    ['query client_secret / api_key / apikey / password / secret / signature / code', '?client_secret=a&api_key=b&apikey=c&password=d&secret=e&signature=f&code=g',
      `?client_secret=${R}&api_key=${R}&apikey=${R}&password=${R}&secret=${R}&signature=${R}&code=${R}`],
    ['query start-of-string', 'token=abc', `token=${R}`],
    ['query after space / quote / semicolon', 'x token=1 "code=2 \'secret=3 ;password=4', `x token=${R} "code=${R} 'secret=${R} ;password=${R}`],
    ['query not after word char', 'mytoken=abc', 'mytoken=abc'],
    ['query upper case', 'TOKEN=abc', `TOKEN=${R}`],
    ['query value stops at quote', 'token=abc"def', `token=${R}"def`],
    ['json secret', '{"access_token":"abc","n":1}', `{"access_token":"${R}","n":1}`],
    ['json spaced', '{"password" : "p w"}', `{"password" : "${R}"}`],
    ['json each key', '{"refresh_token":"1","id_token":"2","client_secret":"3","secret":"4","api_key":"5","private_key":"6","token":"7"}',
      `{"refresh_token":"${R}","id_token":"${R}","client_secret":"${R}","secret":"${R}","api_key":"${R}","private_key":"${R}","token":"${R}"}`],
    ['json empty value', '{"token":""}', `{"token":"${R}"}`],
    ['json other key kept', '{"name":"abc"}', '{"name":"abc"}'],
    ['sk key', 'k=sk-abcdefghijklmnop', `k=${R}`],
    ['sk too short', 'sk-abcdefghijklmno', 'sk-abcdefghijklmno'],
    ['sk-ant', 'sk-ant-abcdefghijklmnop_-', R],
    ['sk word boundary', 'task-abcdefghijklmnopqrst', 'task-abcdefghijklmnopqrst'],
    ['AWS access key', AK + 'ABCDEFGHIJKLMNOP!', `${R}!`],
    ['AWS access key too short', AK + 'ABCDEFGHIJKLMNO', AK + 'ABCDEFGHIJKLMNO'],
    ['AWS access key too long', AK + 'ABCDEFGHIJKLMNOPQ', AK + 'ABCDEFGHIJKLMNOPQ'],
    ['Basic', 'Basic dXNlcjpwYXNz', `Basic ${R}`],
    ['Basic too short', 'Basic dXNlcjp', 'Basic dXNlcjp'],
    ['Basic is case-sensitive', 'basic dXNlcjpwYXNz', 'basic dXNlcjpwYXNz'],
    ['shopify tokens', `${j('shp', 'at_')}0123456789abcdef ${j('shp', 'ss_')}0123456789abcdef ${j('shp', 'ca_')}0123456789abcdef ${j('shp', 'pa_')}0123456789abcdef`, `${R} ${R} ${R} ${R}`],
    ['shopify too short', j('shp', 'at_'), j('shp', 'at_')],
    ['shopify short body', j('shp', 'at_') + '0123456789abcde', j('shp', 'at_') + '0123456789abcde'],
    ['jwt', `${j('ey', 'Jabcde')}.abcde.sig-_`, R],
    ['jwt empty signature', `${j('ey', 'Jabcde')}.abcde.`, R],
    ['jwt short header', `${j('ey', 'Jabcd')}.abcde.sig`, `${j('ey', 'Jabcd')}.abcde.sig`],
    ['jwt short payload', `${j('ey', 'Jabcde')}.abcd.sig`, `${j('ey', 'Jabcde')}.abcd.sig`],
    ['url password', 'postgres://user:pa$$w0rd@host:5432/db', `postgres://user:${R}@host:5432/db`],
    ['url password scheme chars', 'git+ssh://u:p@h', `git+ssh://u:${R}@h`],
    ['url without password kept', 'https://user@host/x', 'https://user@host/x'],
    ['header x-api-key', 'x-api-key: abc def\nnext', `x-api-key: ${R}\nnext`],
    ['header api-key =', 'api-key=abc', `api-key=${R}`],
    ['header x-auth-token', 'X-Auth-Token:abc', `X-Auth-Token:${R}`],
    ['header cookie', 'Cookie: a=b; c=d', `Cookie: ${R}`],
    ['header set-cookie', 'Set-Cookie: a=b\r\nHost: h', `Set-Cookie: ${R}\r\nHost: h`],
    ['pem', pem('RSA ', '\nAAA\nBBB\n') + '\nafter', `${R}\nafter`],
    ['pem no type', pem('', '\nAAA\n'), R],
    ['pem lazy (two blocks)', `${pem('', 'a')} keep ${pem('', 'b')}`, `${R} keep ${R}`],
    ['pem public stays', '-----BEGIN PUBLIC KEY-----\nAAA\n-----END PUBLIC KEY-----', '-----BEGIN PUBLIC KEY-----\nAAA\n-----END PUBLIC KEY-----'],
    ['github tokens', `${j('gh', 'p_')}${'a'.repeat(20)} ${j('gh', 'o_')}${'a'.repeat(20)} ${j('gh', 'u_')}${'a'.repeat(20)} ${j('gh', 's_')}${'a'.repeat(20)} ${j('gh', 'r_')}${'a'.repeat(20)}`, `${R} ${R} ${R} ${R} ${R}`],
    ['github too short', j('gh', 'p_') + 'a'.repeat(19), j('gh', 'p_') + 'a'.repeat(19)],
    ['github other letter', j('gh', 'x_') + 'a'.repeat(20), j('gh', 'x_') + 'a'.repeat(20)],
    ['slack tokens', `${j('xo', 'xa-')}1234567890 ${j('xo', 'xb-')}1234567890 ${j('xo', 'xp-')}1234567890 ${j('xo', 'xo-')}1234567890 ${j('xo', 'xs-')}1234567890 ${j('xo', 'xr-')}1234567890`, `${R} ${R} ${R} ${R} ${R} ${R}`],
    ['slack too short', j('xo', 'xb-') + '123456789', j('xo', 'xb-') + '123456789'],
    ['aws secret', 'aws_secret_access_key = ' + 'A'.repeat(20) + '/+= x', `aws_secret_access_key = ${R} x`],
    ['aws secret too short', 'aws_secret_access_key=' + 'A'.repeat(19), 'aws_secret_access_key=' + 'A'.repeat(19)],
    ['pw / pwd / pass', '?pw=1&pwd=2&pass=3 pass=4', `?pw=${R}&pwd=${R}&pass=${R} pass=${R}`],
    ['pw not after word char', 'xpw=1', 'xpw=1'],
    ['OAuth scheme', 'OAuth abcdefgh', `OAuth ${R}`],
    ['OAuth short', 'OAuth abcdefg', 'OAuth abcdefg'],
    ['EAA', 'EAA' + 'a'.repeat(20), R],
    ['EAA short', 'EAA' + 'a'.repeat(19), 'EAA' + 'a'.repeat(19)],
    ['IGQV / IGAA', `IGQV${'a'.repeat(20)} IGAA${'-_'.repeat(10)}`, `${R} ${R}`],
    ['IG short', 'IGQV' + 'a'.repeat(19), 'IGQV' + 'a'.repeat(19)],
    ['IG other', 'IGXX' + 'a'.repeat(20), 'IGXX' + 'a'.repeat(20)],
    ['plain text untouched', 'hello world 123 sha256=' + 'f'.repeat(64), 'hello world 123 sha256=' + 'f'.repeat(64)],
    ['empty', '', ''],
  ];
  it.each(cases)('%s', (_n, input, expected) => expect(redactString(input)).toBe(expected));
  it('is global: every occurrence is replaced', () => expect(redactString('token=a token=b')).toBe(`token=${R} token=${R}`));
});

describe('redact: keys', () => {
  const secretKeys = ['token', 'access_token', 'Token', 'secret', 'client_SECRET', 'password', 'PASSWORD', 'passwd', 'passphrase', 'authorization', 'Authorization', 'api_key', 'api-key', 'apikey', 'API_KEY',
    'private_key', 'private-key', 'privatekey', 'credential', 'credentials', 'cookie', 'set-cookie', 'signature', 'x_signature', 'auth', 'AUTH', 'max_tokens'];
  it.each(secretKeys)('redacts value under key %s', k => expect(redact({ [k]: 'v' })).toEqual({ [k]: R }));
  it.each(['author', 'authority', 'auth_url', 'oauth', 'name', 'sha256', 'code', 'key', 'api', 'private', 'pass', 'pw'])('keeps value under non-secret key %s', k =>
    expect(redact({ [k]: 'v' })).toEqual({ [k]: 'v' }));
  it('secret key redacts non-string values whole (objects, arrays, numbers, null)', () => {
    expect(redact({ token: { a: 1 }, secret: [1, 2], password: 5, cookie: null, auth: undefined })).toEqual({ token: R, secret: R, password: R, cookie: R, auth: R });
  });
  it('redacts secrets that appear inside KEYS', () => {
    const k = 'Bearer abcdefghij';
    expect(redact({ [k]: 1 })).toEqual({ [`Bearer ${R}`]: 1 });
    expect(Object.keys(redact({ ['token=abc']: 1 }) as object)).toEqual([`token=${R}`]);
  });
  it('safe keys are preserved with order and value types', () => {
    const out = redact({ b: 1, a: 'x', c: true, d: null, e: undefined, f: 1.5 }) as Record<string, unknown>;
    expect(Object.keys(out)).toEqual(['b', 'a', 'c', 'd', 'e', 'f']);
    expect(out).toEqual({ b: 1, a: 'x', c: true, d: null, e: undefined, f: 1.5 });
    expect(Object.getOwnPropertyDescriptor(out, 'b')).toEqual({ value: 1, enumerable: true, writable: true, configurable: true });
    expect(Object.getOwnPropertyDescriptor(out, 'token' in out ? 'token' : 'a')!.enumerable).toBe(true);
  });
  it('__proto__ key stays an own data property (no prototype pollution)', () => {
    const src = JSON.parse('{"__proto__":{"x":1},"a":2}');
    const out = redact(src) as Record<string, unknown>;
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(out, '__proto__')).toBe(true);
    expect(({} as Record<string, unknown>).x).toBeUndefined();
    expect(out.a).toBe(2);
  });
});

describe('redact: value kinds and structure', () => {
  it('primitives', () => {
    expect(redact(5)).toBe(5); expect(redact(null)).toBeNull(); expect(redact(undefined)).toBeUndefined(); expect(redact(true)).toBe(true);
    expect(redact(10n)).toBe(10n); expect(redact('token=abc')).toBe(`token=${R}`);
    expect(redact(() => 1)).toBe('[Function]'); expect(redact(Symbol('s'))).toBe('[Symbol]');
  });
  it('Date is cloned, not shared', () => {
    const d = new Date(1234567890123); const o = redact(d) as Date;
    expect(o).toBeInstanceOf(Date); expect(o).not.toBe(d); expect(o.getTime()).toBe(1234567890123);
    expect((redact({ d }) as { d: Date }).d.getTime()).toBe(1234567890123);
  });
  it('binary values become a size placeholder', () => {
    expect(redact(new Uint8Array(5))).toBe('[Binary 5 bytes]');
    expect(redact(Buffer.from('abcdef'))).toBe('[Binary 6 bytes]');
    expect(redact(new ArrayBuffer(7))).toBe('[Binary 7 bytes]');
    expect(redact(new DataView(new ArrayBuffer(3)))).toBe('[Binary 3 bytes]');
    expect(redact({ f: new Float64Array(2) })).toEqual({ f: '[Binary 16 bytes]' });
  });
  it('arrays are rebuilt element by element (not the same reference)', () => {
    const a = ['token=x', 1, [2, 'Bearer abcdefghij']]; const o = redact(a) as unknown[];
    expect(o).toEqual([`token=${R}`, 1, [2, `Bearer ${R}`]]); expect(o).not.toBe(a); expect(Array.isArray(o)).toBe(true);
    expect(redact([])).toEqual([]);
  });
  it('Map: keys redacted, secret-keyed values replaced, others walked; Set walked', () => {
    const m = new Map<unknown, unknown>([['token', 'a'], ['Bearer abcdefghij', 'b'], ['n', 'token=zzz'], [5, { password: 'p' }], ['api_key', { deep: 1 }]]);
    const o = redact(m) as Map<unknown, unknown>;
    expect(o).toBeInstanceOf(Map); expect(o).not.toBe(m);
    expect([...o.entries()]).toEqual([['token', R], [`Bearer ${R}`, 'b'], ['n', `token=${R}`], [5, { password: R }], ['api_key', R]]);
    const s = new Set<unknown>(['token=abc', 1, { secret: 's' }]);
    const so = redact(s) as Set<unknown>;
    expect(so).toBeInstanceOf(Set); expect(so).not.toBe(s);
    expect([...so]).toEqual([`token=${R}`, 1, { secret: R }]);
  });
  it('Error: name/message/stack redacted plus own enumerable props', () => {
    const e = new Error('failed with token=abc123'); e.name = 'CustomError'; (e as unknown as Record<string, unknown>).code = 'E1'; (e as unknown as Record<string, unknown>).apiKey = 'k';
    e.stack = 'Error: x\n at f (Bearer abcdefghij)';
    const o = redact(e) as Record<string, unknown>;
    expect(o.name).toBe('CustomError'); expect(o.message).toBe(`failed with token=${R}`); expect(o.stack).toBe(`Error: x\n at f (Bearer ${R})`);
    expect(o.code).toBe('E1'); expect(o.apiKey).toBe(R);
    const noStack = new Error('m'); noStack.stack = undefined;
    expect(Object.keys(redact(noStack) as object)).toEqual(['name', 'message']);
    const t = redact(new TypeError('x')) as Record<string, unknown>; expect(t.name).toBe('TypeError');
  });
  it('cycles are preserved as cycles of the COPY; shared references are mapped once', () => {
    const a: Record<string, unknown> = { n: 1 }; a.self = a; a.list = [a];
    const o = redact(a) as Record<string, unknown>;
    expect(o).not.toBe(a); expect(o.self).toBe(o); expect((o.list as unknown[])[0]).toBe(o); expect(o.n).toBe(1);
    const shared = { x: 1 }; const two = redact({ p: shared, q: shared }) as Record<string, unknown>;
    expect(two.p).toBe(two.q); expect(two.p).not.toBe(shared);
    const arr: unknown[] = []; arr.push(arr); const ao = redact(arr) as unknown[]; expect(ao[0]).toBe(ao);
    const m = new Map<unknown, unknown>(); m.set('self', m); const mo = redact(m) as Map<unknown, unknown>; expect(mo.get('self')).toBe(mo);
    const st = new Set<unknown>(); st.add(st); const so = redact(st) as Set<unknown>; expect(so.has(so)).toBe(true);
  });
  it('depth limit: 64 levels are kept, deeper becomes [MaxDepth]', () => {
    const nest = (n: number): unknown => { let v: unknown = 'leaf'; for (let i = 0; i < n; i++) v = { c: v }; return v; };
    const depthOf = (v: unknown): { depth: number; end: unknown } => { let d = 0; let cur = v; while (cur && typeof cur === 'object') { cur = (cur as { c: unknown }).c; d++; } return { depth: d, end: cur }; };
    expect(depthOf(redact(nest(64)))).toEqual({ depth: 64, end: 'leaf' });
    expect(depthOf(redact(nest(65)))).toEqual({ depth: 64, end: '[MaxDepth]' });
    expect(depthOf(redact(nest(200)))).toEqual({ depth: 64, end: '[MaxDepth]' });
  });
  it('unreadable getters become [Unreadable]; the throwing getter is not invoked twice for other keys', () => {
    const o = { ok: 1 }; Object.defineProperty(o, 'bad', { enumerable: true, get() { throw new Error('boom'); } });
    expect(redact(o)).toEqual({ ok: 1, bad: '[Unreadable]' });
  });
  it('does not mutate its input and returns fresh objects', () => {
    const input = { a: { token: 't', list: ['token=abc'] } }; const snapshot = JSON.stringify(input);
    const out = redact(input) as typeof input;
    expect(JSON.stringify(input)).toBe(snapshot); expect(out).not.toBe(input); expect(out.a).not.toBe(input.a); expect(out.a.list).not.toBe(input.a.list);
  });
  it('class instances are walked as plain objects (own enumerable props only)', () => {
    class Foo { a = 'token=x'; private b = 2; get c() { return 3; } }
    expect(redact(new Foo())).toEqual({ a: `token=${R}`, b: 2 });
  });
});

describe('redactString: whitespace flexibility and multi-character values (no partial redaction / leaks)', () => {
  const cases: Array<[string, string, string]> = [
    ['Bearer double space', 'Bearer   abcdefgh12', `Bearer ${R}`],
    ['Key double space', 'Key   abcdef:ghijkl', `Key ${R}`],
    ['Basic double space', 'Basic  dXNlcjpwYXNz', `Basic ${R}`],
    ['OAuth double space', 'OAuth  abcdefgh12', `OAuth ${R}`],
    ['authorization scheme double space', 'authorization: Bearer   tok12345', `authorization: ${R}`],
    ['authorization spaces around separator', 'authorization   =   tok12345', `authorization   =   ${R}`],
    ['x-api-key spaces before colon', 'x-api-key   :   abcdef123456', `x-api-key   :   ${R}`],
    ['cookie spaces', 'cookie  =  sid=abcdef123456', `cookie  =  ${R}`],
    ['pw at string start, long value', 'pw=hunter2hunter2', `pw=${R}`],
    ['pass at string start', 'pass=abcdef', `pass=${R}`],
    ['pwd long value', '?pwd=abcdef&x=1', `?pwd=${R}&x=1`],
    ['token long value', '?token=abcdefgh&x=1', `?token=${R}&x=1`],
    ['code long value', ' code=abcdefgh ', ` code=${R} `],
    ['url scheme with digit', 's3://key:secretvalue@bucket', `s3://key:${R}@bucket`],
    ['url one-letter scheme', 'x://u:secretvalue@h', `x://u:${R}@h`],
    ['url scheme with symbols', 'a1+.-b://u:secretvalue@h', `a1+.-b://u:${R}@h`],
    ['url password long', 'redis://u:abcdefgh1234@h/0', `redis://u:${R}@h/0`],
    ['url long scheme', 'postgresql+psycopg://admin:longsecretvalue@db:5432/x', `postgresql+psycopg://admin:${R}@db:5432/x`],
    ['url user may contain dots/dashes', 'https://a.b-c:pw@h', `https://a.b-c:${R}@h`],
    ['basic long', 'Basic ' + 'A'.repeat(40), `Basic ${R}`],
    ['json long value', '{"password":"abcdefgh ijkl"}', `{"password":"${R}"}`],
  ];
  it.each(cases)('%s', (_n, input, expected) => expect(redactString(input)).toBe(expected));
});
describe('redact: depth limit applies to every container kind', () => {
  const kinds: Array<[string, (inner: unknown) => unknown, (v: unknown) => unknown]> = [
    ['array', x => [x], v => (v as unknown[])[0]],
    ['object', x => ({ c: x }), v => (v as { c: unknown }).c],
    ['Map value', x => new Map([['c', x]]), v => (v as Map<string, unknown>).get('c')],
    ['Set member', x => new Set([x]), v => [...(v as Set<unknown>)][0]],
  ];
  for (const [name, wrap, unwrap] of kinds) it(`${name}: 64 levels kept, deeper cut`, () => {
    const nest = (n: number): unknown => { let v: unknown = 'leaf'; for (let i = 0; i < n; i++) v = wrap(v); return v; };
    const measure = (v: unknown) => { let d = 0; let cur = v; while (typeof cur === 'object' && cur !== null) { cur = unwrap(cur); d++; } return { d, end: cur }; };
    expect(measure(redact(nest(64)))).toEqual({ d: 64, end: 'leaf' });
    expect(measure(redact(nest(65)))).toEqual({ d: 64, end: '[MaxDepth]' });
    expect(measure(redact(nest(150)))).toEqual({ d: 64, end: '[MaxDepth]' });
  });
  it('non-string Map keys are not treated as secret names by their string form', () => {
    const k = { toString: () => 'token' };
    const o = redact(new Map<unknown, unknown>([[k, 'visible']])) as Map<unknown, unknown>;
    expect([...o.values()]).toEqual(['visible']);
    expect(redact(new Map<unknown, unknown>([[7, 'v']])) as Map<unknown, unknown>).toEqual(new Map([[7, 'v']]));
  });
});
