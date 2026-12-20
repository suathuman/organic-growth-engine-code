/** Mutation-killing tests for the SSRF guard (exact reasons / boundaries; pure, no network, no DNS). */
import { describe, expect, it } from 'vitest';
import { checkOutboundUrl, checkResolvedAddress, safeJoin } from '../../infrastructure/security/url-guard.js';

const A = { allowlist: ['example.com'] };
const why = (u: unknown, allowlist: unknown = ['example.com']) => { const r = checkOutboundUrl(u, { allowlist }); return r.ok ? 'OK' : r.reason; };
const ip = (s: unknown) => { const r = checkResolvedAddress(s); return r.ok ? 'OK' : r.reason; };

describe('checkOutboundUrl exact outcomes', () => {
  it('returns normalised success payload', () => {
    expect(checkOutboundUrl('https://Example.COM/a?b=1#c', A)).toEqual({ ok: true, url: 'https://example.com/a?b=1#c', scheme: 'https', host: 'example.com', port: 443 });
    expect(checkOutboundUrl('https://example.com:443/', A)).toEqual({ ok: true, url: 'https://example.com/', scheme: 'https', host: 'example.com', port: 443 });
    expect(checkOutboundUrl('https://sub.deep.example.com./', A)).toEqual({ ok: true, url: 'https://sub.deep.example.com./', scheme: 'https', host: 'sub.deep.example.com', port: 443 });
  });
  it('input type / size guards', () => {
    for (const v of [undefined, null, 5, {}, '']) expect(why(v)).toBe('invalid_url');
    const pad = 'https://example.com/' ;
    expect(why(pad + 'a'.repeat(2048 - pad.length))).toBe('OK');           // exactly 2048 allowed
    expect(why(pad + 'a'.repeat(2049 - pad.length))).toBe('invalid_url');  // 2049 rejected
  });
  it('rejects every control char, space, DEL..0x9f and backslash, but not printable ascii / latin1 from 0xa0', () => {
    for (const c of [0, 1, 9, 10, 13, 31, 32, 0x7f, 0x80, 0x9f, 0x5c]) expect(why('https://example.com/a' + String.fromCharCode(c) + 'b')).toBe('control_or_space_or_backslash');
    expect(why('https://example.com/a!b')).toBe('OK');                      // 0x21 just above the space
    expect(why('https://example.com/a~b')).toBe('OK');                      // 0x7e just below DEL
    expect(why('https://example.com/a\u00a0b')).toBe('OK');                 // 0xa0 just above range
  });
  it('unparseable / scheme / userinfo / empty host', () => {
    expect(why('not a url')).toBe('control_or_space_or_backslash');
    expect(why('notaurl')).toBe('unparseable');
    expect(why('ftp://example.com/')).toBe('scheme_not_allowed');
    expect(why('javascript:alert(1)')).toBe('scheme_not_allowed');
    expect(why('https://u@example.com/')).toBe('userinfo_not_allowed');
    expect(why('https://:p@example.com/')).toBe('userinfo_not_allowed');
    expect(why('https://u:p@example.com/')).toBe('userinfo_not_allowed');
    expect(why('http://example.com/', ['http://example.com'])).toBe('OK');
  });
  it('ip literals in every notation', () => {
    for (const u of ['https://[::1]/', 'https://[2001:db8::1]/', 'https://1.2.3.4/', 'https://1.2.3/', 'https://1.2/', 'https://1/', 'http://0x7f.1/', 'http://0177.0.0.1/',
      'http://2130706433/', 'https://8.8.8.8/']) expect(why(u, ['1.2.3.4', 'example.com'])).toBe('ip_literal');
  });
  it('digit-led or hex-looking last label is not mistaken for a name', () => {
    expect(why('https://example.123/', ['example.123'])).toBe('unparseable');   // WHATWG: numeric last label -> invalid IPv4
    expect(why('https://a.0xg/', ['a.0xg'])).toBe('invalid_host');
    expect(why('https://a.example.com/')).toBe('OK');
    expect(why('https://example.com4/', ['example.com4'])).toBe('OK');
  });
  it('a bare or dot-only host is an empty host', () => {
    for (const u of ['https://./', 'http://.', 'https://./x?y=1']) expect(why(u, ['example.com', '.'])).toBe('empty_host');
    expect(why('https://.example.com/')).toBe('invalid_host');
  });
  it('local names', () => {
    for (const h of ['localhost', 'a.localhost', 'x.local', 'x.internal', 'x.localdomain', 'x.lan', 'x.home', 'x.corp', 'x.intranet'])
      expect(why(`https://${h}/`, [h, 'example.com', 'local'])).toBe('local_hostname');
    expect(why('https://localhost./', ['localhost'])).toBe('local_hostname');
    // suffix match must not misfire on lookalikes
    expect(why('https://mylocalx.example.com/')).toBe('OK');
    expect(why('https://notlocal.example.com/')).toBe('OK');
    expect(why('https://xlan.example.com/')).toBe('OK');
    expect(why('https://homepage.example.com/')).toBe('OK');
    expect(why('https://localhost.example.com/')).toBe('OK');
  });
  it('HOST_RE anchors and label rules', () => {
    expect(why('https://_evil.example.com/')).toBe('invalid_host');          // ^ anchor
    expect(why('https://evil_.example.com/')).toBe('invalid_host');
    expect(why('https://a.example.com-/', ['example.com-'])).toBe('invalid_host'); // $ anchor / last label cannot end with -
    expect(why('https://a.example.c_m/', ['example.c_m'])).toBe('invalid_host');
    expect(why('https://-a.example.com/')).toBe('invalid_host');
    expect(why('https://a-.example.com/')).toBe('invalid_host');
    expect(why('https://a--b.example.com/')).toBe('OK');
    expect(why('https://exa%6Dple.com/')).toBe('OK');                        // percent-decoded by WHATWG
    expect(why('https://' + 'a'.repeat(63) + '.example.com/')).toBe('OK');
    expect(why('https://' + 'a'.repeat(64) + '.example.com/')).toBe('invalid_host'); // WHATWG accepts, label > 63
    expect(why('https://a.example.' + 'b'.repeat(63) + '/', ['example.' + 'b'.repeat(63)])).toBe('OK');
    expect(why('https://a.example.' + 'b'.repeat(64) + '/', ['example.' + 'b'.repeat(64)])).toBe('invalid_host');
    expect(why('https://a.b-c.example.com/')).toBe('OK');                    // middle label with inner hyphen
    expect(why('https://a.example.co-m/', ['example.co-m'])).toBe('OK');     // last label with inner hyphen
    expect(why('https://a1.example.com/')).toBe('OK');
    expect(why('https://1a.example.com/')).toBe('OK');                       // first label may start with digit
    expect(why('https://x.1a.example.com/')).toBe('OK');
    expect(why('https://a.b.c.d.e.f.example.com/')).toBe('OK');
    expect(why('https://a.z/', ['a.z'])).toBe('OK');                         // 1-char TLD
    expect(why('https://a.z9/', ['a.z9'])).toBe('OK');
    expect(why('https://a.9z/', ['a.9z'])).toBe('invalid_host');
    expect(why('https://example/', ['example'])).toBe('invalid_host');       // single label
    // total length bound 253
    const lab = 'a'.repeat(63);
    const h253 = [lab, lab, lab, 'a'.repeat(253 - 63 * 3 - 4 + 0)].join('.');
    expect(h253.length).toBeLessThanOrEqual(253);
    const fits = `${'a'.repeat(61)}.${lab}.${lab}.${lab}.com`;              // 61+1+63*3+1+... compute below
    expect(fits.length).toBe(61 + 1 + 63 + 1 + 63 + 1 + 63 + 1 + 3);
    const l253 = (n: number) => { const parts: string[] = []; let len = 0; while (len + 64 < n) { parts.push(lab); len += 64; } parts.push('b'.repeat(Math.max(1, n - len - 4)), 'com'); return parts.join('.'); };
    const ok253 = l253(253), bad254 = l253(254);
    expect(ok253.length).toBe(253); expect(bad254.length).toBe(254);
    expect(why(`https://${ok253}/`, ['com'.length ? ok253 : ''])).toBe('OK');
    expect(why(`https://${bad254}/`, [bad254])).toBe('invalid_host');
  });
});

describe('allowlist entry parsing', () => {
  it('scheme / port / case / trailing dot / whitespace in entries', () => {
    const u = 'https://api.example.com/x';
    expect(why(u, ['https://example.com'])).toBe('OK');
    expect(why(u, ['HTTPS://EXAMPLE.COM'])).toBe('OK');
    expect(why(u, ['  example.com  '])).toBe('OK');
    expect(why(u, ['example.com.'])).toBe('OK');
    expect(why(u, ['http://example.com'])).toBe('OK');                         // http:// entry permits https too
    expect(why('http://example.com/', ['example.com'])).toBe('scheme_or_port_not_allowed');
    expect(why('http://example.com/', ['https://example.com'])).toBe('scheme_or_port_not_allowed');
    expect(why('http://example.com/', ['http://example.com'])).toBe('OK');
    expect(why('http://example.com:80/', ['http://example.com'])).toBe('OK');
    expect(why('http://example.com:8080/', ['http://example.com'])).toBe('scheme_or_port_not_allowed');
    expect(why('http://example.com:8080/', ['http://example.com:8080'])).toBe('OK');
    expect(why('https://example.com:8443/', ['example.com:8443'])).toBe('OK');
    expect(why('https://example.com:8443/', ['example.com:8444'])).toBe('scheme_or_port_not_allowed');
    expect(why('https://example.com/', ['example.com:8443'])).toBe('scheme_or_port_not_allowed');
    expect(why('https://example.com:443/', ['example.com:443'])).toBe('OK');
    expect(why('https://example.com:8443/', ['example.com'])).toBe('scheme_or_port_not_allowed');
    expect(why('https://example.com:80/', ['example.com'])).toBe('scheme_or_port_not_allowed');
    expect(why('http://example.com:443/', ['http://example.com'])).toBe('scheme_or_port_not_allowed');
    expect(why('http://example.com:443/', ['http://example.com:443'])).toBe('OK');
    expect(checkOutboundUrl('http://example.com/', { allowlist: ['http://example.com'] })).toEqual({ ok: true, url: 'http://example.com/', scheme: 'http', host: 'example.com', port: 80 });
    expect(checkOutboundUrl('http://example.com:81/', { allowlist: ['http://example.com:81'] })).toEqual({ ok: true, url: 'http://example.com:81/', scheme: 'http', host: 'example.com', port: 81 });
  });
  it('port range in entries (1..65535, up to 5 digits)', () => {
    expect(why('https://example.com:1/', ['example.com:1'])).toBe('OK');
    expect(why('https://example.com:65535/', ['example.com:65535'])).toBe('OK');
    expect(why('https://example.com:65535/', ['example.com:65536'])).toBe('host_not_allowlisted');
    expect(why('https://example.com/', ['example.com:0'])).toBe('host_not_allowlisted');
    expect(why('https://example.com/', ['example.com:123456'])).toBe('host_not_allowlisted');
    expect(why('https://example.com:8080/', ['example.com:08080'])).toBe('OK');
    expect(why('https://example.com/', ['example.com:'])).toBe('host_not_allowlisted');
  });
  it('an entry with an embedded newline is not parsed by its last line', () => {
    expect(why('https://example.com:8443/', ['evil\nexample.com:8443'])).toBe('host_not_allowlisted');
    expect(why('https://example.com/', ['evil\nexample.com'])).toBe('host_not_allowlisted');
  });
  it('invalid / non-string / ip / single-label entries never match; valid later entries still do', () => {
    for (const bad of [5, null, undefined, {}, '', ' ', 'com', 'localhost', '1.2.3.4', '*.example.com', 'exa mple.com', '-example.com', 'example.com-', '_example.com'])
      expect(why('https://example.com/', [bad])).toBe('host_not_allowlisted');
    expect(why('https://example.com/', [5, null, 'example.com'])).toBe('OK');
    expect(why('https://a.example.com/', ['com'])).toBe('host_not_allowlisted');   // single label suffix would allow every .com
    expect(why('https://a.example.com/', ['xample.com'])).toBe('host_not_allowlisted');
    expect(why('https://example.com/', ['a.example.com'])).toBe('host_not_allowlisted');
    expect(why('https://evilexample.com/', ['example.com'])).toBe('host_not_allowlisted');
  });
  it('allowlist must be an array; a host match with bad scheme gives a different reason than no match', () => {
    for (const a of [undefined, null, 'example.com', {}, 5]) expect(checkOutboundUrl('https://example.com/', { allowlist: a })).toEqual({ ok: false, reason: 'host_not_allowlisted' });
    expect(checkOutboundUrl('https://example.com/', undefined as never)).toEqual({ ok: false, reason: 'host_not_allowlisted' });
    expect(why('http://example.com/', ['example.com'])).toBe('scheme_or_port_not_allowed');
    expect(why('http://example.com/', ['other.com'])).toBe('host_not_allowlisted');
    // hostMatched survives later non-matching entries; first acceptable entry wins even after a non-matching port entry
    expect(why('http://example.com/', ['example.com', 'other.com'])).toBe('scheme_or_port_not_allowed');
    expect(why('https://example.com:8443/', ['example.com', 'example.com:8443'])).toBe('OK');
    expect(why('https://example.com/', ['example.com:8443', 'example.com'])).toBe('OK');
    expect(why('http://example.com/', ['example.com', 'http://example.com'])).toBe('OK');
  });
});

describe('checkResolvedAddress', () => {
  it('invalid input', () => {
    for (const v of [undefined, null, 5, '', 'abc', '1.2.3', '1.2.3.4.5', '256.1.1.1', '01.2.3.4', '1.2.3.04', '1.2.3.-4', ' 1.2.3.4', '1.2.3.4 ', 'fe80::1%eth0', 'g::1', '1:2:3:4:5:6:7', '1:2:3:4:5:6:7:8:9', ':::', '1::2::3', '1:2:3:4:5:6:7:8::::', '1:2:3:4:5:6:7:8::', '12345::1', '::1.2.3', '::ffff:1.2.3.256', '1:2:3:4:5:6:7::8'])
      expect(ip(v)).toBe('invalid_ip');
    expect(ip('1:2:3:4:5:6:7:8:'.padEnd(46, '0'))).toBe('invalid_ip');       // > 45 chars
    expect(ip('0:0:0:0:0:ffff:' + '1.2.3.4')).toBe('OK');
  });
  it('plain IPv4: every blocked range with both edges, and neighbours that must pass', () => {
    const blocked: Array<[string, string]> = [
      ['0.0.0.0', 'this_network'], ['0.255.255.255', 'this_network'], ['10.0.0.0', 'private_10'], ['10.255.255.255', 'private_10'],
      ['100.64.0.0', 'cgnat'], ['100.127.255.255', 'cgnat'], ['127.0.0.1', 'loopback'], ['127.255.255.255', 'loopback'],
      ['169.254.0.0', 'link_local_or_metadata'], ['169.254.169.254', 'link_local_or_metadata'], ['172.16.0.0', 'private_172'], ['172.31.255.255', 'private_172'],
      ['192.0.0.0', 'ietf_protocol'], ['192.0.0.255', 'ietf_protocol'], ['192.0.2.1', 'documentation'], ['192.88.99.1', '6to4_relay'], ['192.168.0.0', 'private_192'], ['192.168.255.255', 'private_192'],
      ['198.18.0.0', 'benchmark'], ['198.19.255.255', 'benchmark'], ['198.51.100.7', 'documentation'], ['203.0.113.7', 'documentation'],
      ['224.0.0.0', 'multicast_or_reserved'], ['239.1.1.1', 'multicast_or_reserved'], ['240.0.0.1', 'multicast_or_reserved'], ['255.255.255.255', 'multicast_or_reserved'],
    ];
    for (const [a, r] of blocked) expect(checkResolvedAddress(a)).toEqual({ ok: false, reason: r });
    const open = ['1.0.0.1', '9.255.255.255', '11.0.0.0', '100.63.255.255', '100.128.0.0', '126.255.255.255', '128.0.0.1', '169.253.1.1', '169.255.1.1', '172.15.255.255', '172.32.0.0',
      '192.0.1.1', '192.0.3.1', '192.88.98.1', '192.88.100.1', '192.167.1.1', '192.169.1.1', '198.17.255.255', '198.20.0.0', '198.51.99.1', '198.51.101.1', '203.0.112.1', '203.0.114.1', '223.255.255.255', '93.184.216.34', '8.8.8.8',
      '11.1.1.1', '100.1.1.1', '169.1.1.1', '172.1.1.1', '192.1.1.1', '198.1.1.1', '203.1.1.1', '192.0.0.1'.replace('192.0.0.1', '192.1.0.1')];
    for (const a of open) expect(checkResolvedAddress(a)).toEqual({ ok: true, ip: a });
  });
  it('IPv6 classes', () => {
    const cases: Array<[string, string]> = [
      ['::1', 'unspecified_loopback_or_v4_compatible'], ['::', 'unspecified_loopback_or_v4_compatible'], ['::7f00:1', 'unspecified_loopback_or_v4_compatible'], ['::8.8.8.8', 'unspecified_loopback_or_v4_compatible'],
      ['::ffff:127.0.0.1', 'v4_mapped_loopback'], ['::ffff:7f00:1', 'v4_mapped_loopback'], ['::ffff:10.1.2.3', 'v4_mapped_private_10'], ['0:0:0:0:0:ffff:192.168.1.1', 'v4_mapped_private_192'],
      ['::ffff:0:127.0.0.1', 'siit_loopback'], ['0:0:0:0:ffff:0:7f00:1', 'siit_loopback'], ['64:ff9b:1::1', 'nat64_local_use'], ['64:ff9b:1:ffff::1', 'nat64_local_use'], ['64:ff9b::127.0.0.1', 'nat64_loopback'], ['64:ff9b::a9fe:a9fe', 'nat64_link_local_or_metadata'],
      ['2002:7f00:1::', '6to4_loopback'], ['2002:a00:1::', '6to4_private_10'], ['2001::1', 'teredo'], ['2001:0:1:2::3', 'teredo'], ['2001:db8::1', 'documentation'], ['2001:db8:ffff::1', 'documentation'],
      ['100::', 'discard'], ['100::1', 'discard'], ['fe80::1', 'link_local'], ['febf::1', 'link_local'], ['fec0::1', 'site_local'], ['feff::1', 'site_local'], ['fc00::1', 'unique_local'], ['fd12::1', 'unique_local'], ['fdff::1', 'unique_local'],
      ['ff00::1', 'multicast'], ['ff02::1', 'multicast'], ['FF02::1', 'multicast'], ['FE80::1', 'link_local'],
    ];
    for (const [a, r] of cases) expect(checkResolvedAddress(a)).toEqual({ ok: false, reason: r });
    const open = ['2606:4700:4700::1111', '2001:4860:4860::8888', '2001:1::1', '2001:db9::1', '2001:dba::1', '2000::1', '::ffff:8.8.8.8', '::ffff:0808:0808', '::ffff:0:8.8.8.8', '64:ff9b::8.8.8.8', '64:ff9b::808:808', '2002:808:808::', '100:0:0:1::1', '100:1::', '101::1',
      'fe7f::1', 'fe00::1', 'fbff::1', 'fe00::', 'feff:ffff::1'.replace('feff:ffff::1', '1::1'), '64:ff9a::1', '64:ff9c::1', '64:ff9b:2::1', '64:ff9b:0:1::1', '63:ff9b::1', '65:ff9b::1', '1:0:0:0:ffff::1'];
    for (const a of open) { const r = checkResolvedAddress(a); expect([a, r.ok]).toEqual([a, true]); expect(r).toEqual({ ok: true, ip: a }); }
  });
  it('IPv6 parsing structure', () => {
    expect(ip('2606:4700:4700:0:0:0:0:1111')).toBe('OK');
    expect(ip('2606:4700:4700::1111')).toBe('OK');
    expect(ip('1:2:3:4:5:6:7::')).toBe('OK');                             // :: standing for exactly one group... head 7
    expect(ip('::2:3:4:5:6:7:8')).toBe('OK');                                // :: replaces exactly one group
    expect(ip('1::2:3:4:5:6:7:8')).toBe('invalid_ip');                       // 8 explicit groups + :: is too many
  });
  it('safeJoin exact outcomes', () => {
    expect(safeJoin('/data/media', 'a/b.mp4')).toEqual({ ok: true, path: '/data/media/a/b.mp4' });
    expect(safeJoin('/data/media/', 'a')).toEqual({ ok: true, path: '/data/media/a' });
    expect(safeJoin('/data/../data/media', 'a')).toEqual({ ok: true, path: '/data/media/a' });
    expect(safeJoin('/', 'a')).toEqual({ ok: true, path: '/a' });
    expect(safeJoin('/data/media', 'a/./b')).toEqual({ ok: true, path: '/data/media/a/b' });
    expect(safeJoin('/data/media', '..a/b..')).toEqual({ ok: true, path: '/data/media/..a/b..' });
    expect(safeJoin('/data/media', '.')).toEqual({ ok: true, path: '/data/media' });
    expect(safeJoin('relative', 'a')).toEqual({ ok: false, reason: 'root_not_absolute' });
    expect(safeJoin(5, 'a')).toEqual({ ok: false, reason: 'root_not_absolute' });
    for (const r of ['', 5, null, undefined]) expect(safeJoin('/d', r)).toEqual({ ok: false, reason: 'invalid_relative' });
    expect(safeJoin('/d', 'a\0b')).toEqual({ ok: false, reason: 'nul_byte' });
    expect(safeJoin('/d\0x', 'a')).toEqual({ ok: false, reason: 'nul_byte' });
    for (const r of ['/etc', '\\etc', 'C:\\x', 'c:/x', 'Z:x']) expect(safeJoin('/d', r)).toEqual({ ok: false, reason: 'absolute_path' });
    expect(safeJoin('/d', '1:x')).toEqual({ ok: true, path: '/d/1:x' });
    for (const r of ['..', '../x', 'a/..', 'a/../b', 'a\\..\\b', 'a//../b', 'a/..\\b']) expect(safeJoin('/d', r)).toEqual({ ok: false, reason: 'parent_segment' });
    expect(safeJoin('/d', '...')).toEqual({ ok: true, path: '/d/...' });
  });
});

describe('checkResolvedAddress: conjunction terms (each rule must need ALL its conditions)', () => {
  it('neighbouring addresses sharing only SOME octets of a blocked range stay open', () => {
    const open = ['8.0.0.8', '192.5.0.1', '8.0.2.8', '192.5.2.1', '8.88.99.1', '192.5.99.1', '192.88.5.1', '8.168.1.1', '8.18.1.1', '8.19.1.1', '8.51.100.1', '198.5.100.1', '198.51.5.1',
      '8.0.113.1', '203.5.113.1', '203.0.5.1', '8.254.1.1', '8.64.1.1', '8.127.1.1', '8.16.1.1', '8.31.1.1', '5.5.0.5', '5.0.0.5', '8.8.8.0', '8.0.9.9', '9.254.9.9'];
    for (const a of open) expect(checkResolvedAddress(a)).toEqual({ ok: true, ip: a });
  });
  it('IPv6 look-alikes that match only part of a blocked pattern stay open', () => {
    const open = ['::1:2:3', '::1:0:7f00:1', '::ffff:1:7f00:1', '1:ff9b::127.0.0.1', '64:1::127.0.0.1', '2600:0:1::1', '3000:0::1', '100:0:5::1', '0:0:0:1:ffff:0:7f00:1', '::2:0:0', '1::1', '1:ff9b:1::1', '64:1:1::1', '2600:db8::1', '2001:db9:0::1'];
    for (const a of open) expect([a, checkResolvedAddress(a)]).toEqual([a, { ok: true, ip: a }]);
  });
  it('a 45-char v4-embedded literal is parsed (length limit is exclusive of 45)', () => {
    const a = '0000:0000:0000:0000:0000:ffff:255.255.255.255'; expect(a).toHaveLength(45);
    expect(checkResolvedAddress(a)).toEqual({ ok: false, reason: 'v4_mapped_multicast_or_reserved' });
    expect(ip(a + '0')).toBe('invalid_ip');
  });
  it('safeJoin: a colon after the first segment is not a Windows drive', () => {
    expect(safeJoin('/d', 'a/b:c')).toEqual({ ok: true, path: '/d/a/b:c' });
    expect(safeJoin('/d', 'dir/c:/x')).toEqual({ ok: true, path: '/d/dir/c:/x' });
    expect(safeJoin('/d', 'ab:c')).toEqual({ ok: true, path: '/d/ab:c' });
  });
});
