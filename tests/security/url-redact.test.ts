/** SSRF / path traversal / log redaction (T17 local). */
import { describe, expect, it } from 'vitest';
import { checkOutboundUrl, checkResolvedAddress, safeJoin } from '../../infrastructure/security/url-guard.js';
import { redact, REDACTED } from '../../infrastructure/security/redact.js';

const allow = { allowlist: ['api.higgsfield.ai', 'api.apify.com', 'myshopify.com'] };

describe('outbound URL guard', () => {
  it.each([
    'https://api.higgsfield.ai/v1/x', 'https://api.apify.com/v2/acts', 'https://shop-1.myshopify.com/admin',
  ])('allows %s', u => expect(checkOutboundUrl(u, allow).ok).toBe(true));
  it.each([
    'http://api.higgsfield.ai/x',              // plain http
    'https://evil.com/x',                      // not allowlisted
    'https://api.higgsfield.ai.evil.com/',     // suffix trick
    'https://evilmyshopify.com/',              // label boundary
    'https://user:pw@api.apify.com/',          // userinfo
    'https://127.0.0.1/', 'https://[::1]/', 'http://2130706433/', 'http://0x7f.1/', 'http://0177.0.0.1/',
    'https://169.254.169.254/latest/meta-data', 'https://localhost/', 'https://printer.local/', 'https://db.internal/',
    'https://api.apify.com:8443/',             // non-default port
    'file:///etc/passwd', 'gopher://api.apify.com/', 'https://api.apify.com\\@evil.com/', 'https://api.apify.com/\tx',
  ])('rejects %s', u => expect(checkOutboundUrl(u, allow).ok).toBe(false));
  it.each(['10.0.0.1', '172.16.5.4', '192.168.1.1', '127.0.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fe80::1', 'fc00::1', '::ffff:127.0.0.1', '::ffff:0:127.0.0.1', '0:0:0:0:ffff:0:7f00:1', '64:ff9b:1::7f00:1'])
    ('post-DNS check rejects private address %s (DNS rebinding)', ip => expect(checkResolvedAddress(ip).ok).toBe(false));
  it('post-DNS check accepts a public address', () => expect(checkResolvedAddress('93.184.216.34').ok).toBe(true));
  it('safeJoin blocks traversal, absolute paths and NUL', () => {
    expect(safeJoin('/data/media', 'a/b.mp4').ok).toBe(true);
    for (const r of ['../x', 'a/../../x', '/etc/passwd', 'a\u0000b']) expect(safeJoin('/data/media', r).ok).toBe(false);
  });
});

// Fake secrets assembled at runtime so the repo secret scanner stays strict (scripts/ci.sh).
const FAKE_APIFY = 'apify_' + 'api_ABCDEFGHIJKL';
const FAKE_SHOPIFY = 'shp' + 'at_0123456789abcdef0123';
describe('log redaction', () => {
  it('redacts secret-named keys and secret-looking values deeply, without mutating input', () => {
    const input = {
      headers: { Authorization: 'Bearer abcdefghijklmnop', 'x-api-key': 'k-123' },
      nested: [{ password: 'hunter2' }, 'token=' + FAKE_APIFY],
      shopify: FAKE_SHOPIFY, jwt: 'eyJhbGciOi.eyJzdWIiOi.sig',
      higgs: 'Authorization: Key abcdef123:secret456', safe: 'hello',
    };
    const copy = JSON.parse(JSON.stringify(input));
    const out = JSON.stringify(redact(input));
    for (const secret of ['abcdefghijklmnop', 'k-123', 'hunter2', FAKE_APIFY, FAKE_SHOPIFY, 'eyJhbGciOi', 'secret456'])
      expect(out).not.toContain(secret);
    expect(out).toContain('hello'); expect(out).toContain(REDACTED);
    expect(input).toEqual(copy);
  });
  it('review #11: URL/JSON-embedded tokens, provider key formats and secret-ish key names are redacted', () => {
    const fakes = ['EAAB' + 'xyz1234567890', 'sk-' + 'ant-abcdefghijklmnopqrstu', 'AKIA' + 'ABCDEFGHIJKLMNOP', 'cHJpdmF0ZTpwYXNz', 'cs-' + 'secret-value-9'];
    const input = {
      url: `https://graph.example.com/me?access_token=${fakes[0]}&fields=id`,
      body: `{"access_token":"${fakes[0]}","client_secret":"${fakes[4]}"}`,
      err: `anthropic key ${fakes[1]} aws ${fakes[2]} hdr Basic ${fakes[3]}`,
      passphrase: 'p1', private_key: 'p2', credentials: { user: 'u', pass: 'p3' }, auth: 'p4',
    };
    const out = JSON.stringify(redact(input));
    for (const x of [...fakes, 'p1', 'p2', 'p3', 'p4']) expect(out).not.toContain(x);
  });
  it('handles cycles', () => {
    const a: Record<string, unknown> = { token: 'x' }; a.self = a;
    expect(() => redact(a)).not.toThrow();
  });
});

describe('audit M-6: additional secret shapes are redacted', async () => {
  const { redactString } = await import('../../infrastructure/security/redact.js');
  const j = (...p: string[]) => p.join(''); // assembled at runtime so the CI secret scan stays strict
  it.each([
    ['postgres URL password', j('postgres://oge_app:', 'S3cr3tPassw0rd', '@127.0.0.1:55432/oge'), 'S3cr3tPassw0rd'],
    ['x-api-key header', j('x-api-key: ', 'abcd1234efgh5678ijkl'), 'abcd1234efgh5678ijkl'],
    ['Set-Cookie', j('Set-Cookie: session=', 'q1w2e3r4t5y6u7i8; HttpOnly'), 'q1w2e3r4t5y6u7i8'],
    ['PEM private key', j('-----BEGIN ', 'PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END ', 'PRIVATE KEY-----'), 'MIIEvQIBADANBg'],
    ['GitHub token', j('ghp', '_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4'), 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4'],
    ['Slack token', j('xo', 'xb-', '123456789012-abcdefghijkl'), '123456789012-abcdefghijkl'],
    ['AWS secret', j('aws_secret_access_key=', 'wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY'), 'wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY'],
    ['pw= param', j('https://x.test/login?user=a&pw=', 'hunter2hunter2'), 'hunter2hunter2'],
  ])('%s', (_n, input, secret) => expect(redactString(input)).not.toContain(secret));
});
