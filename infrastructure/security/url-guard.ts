// Outbound URL guard (spec §4.3): SSRF, DNS rebinding (post-resolution check), path traversal.
// Pure: performs no DNS and no network I/O. Callers MUST resolve DNS themselves, run
// checkResolvedAddress() on every returned address, and connect to the checked IP.
import path from 'node:path';

export type UrlCheck =
  | { ok: true; url: string; scheme: 'https' | 'http'; host: string; port: number }
  | { ok: false; reason: string };

interface Entry { host: string; allowHttp: boolean; port: number | null }

const HOST_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** Entry syntax: `[http://|https://]host[:port]`. `http://` permits http AND https. Invalid entries never match. */
function parseEntry(raw: unknown): Entry | null {
  if (typeof raw !== 'string') return null;
  let s = raw.trim().toLowerCase();
  let allowHttp = false;
  if (s.startsWith('http://')) { allowHttp = true; s = s.slice(7); } else if (s.startsWith('https://')) s = s.slice(8);
  let port: number | null = null;
  const m = /^(.*):(\d{1,5})$/.exec(s);
  if (m) { s = m[1]!; port = Number(m[2]); if (port < 1 || port > 65535) return null; }
  if (s.endsWith('.')) s = s.slice(0, -1);
  if (!HOST_RE.test(s)) return null; // also rejects IP literals (last label must start with a letter)
  return { host: s, allowHttp, port };
}

const BAD_SUFFIXES = ['.local', '.internal', '.localhost', '.localdomain', '.lan', '.home', '.corp', '.intranet'];

export function checkOutboundUrl(url: unknown, opts: { allowlist: unknown }): UrlCheck {
  if (typeof url !== 'string' || url.length === 0 || url.length > 2048) return { ok: false, reason: 'invalid_url' };
  // URL parser silently strips tabs/newlines and trims spaces; refuse them outright.
  if (/[\u0000- \u007f-\u009f\\]/.test(url)) return { ok: false, reason: 'control_or_space_or_backslash' };
  let u: URL;
  try { u = new URL(url); } catch { return { ok: false, reason: 'unparseable' }; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { ok: false, reason: 'scheme_not_allowed' };
  if (u.username !== '' || u.password !== '') return { ok: false, reason: 'userinfo_not_allowed' };
  let host = u.hostname.toLowerCase();
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (host === '') return { ok: false, reason: 'empty_host' };
  if (host.startsWith('[') || host.includes(':')) return { ok: false, reason: 'ip_literal' };
  // WHATWG parsing already canonicalised decimal/octal/hex IPv4 forms into dotted quad.
  if (/^\d+(\.\d+){0,3}$/.test(host) || /^(0x[0-9a-f]*|\d+)$/.test(host.split('.').pop() ?? '')) return { ok: false, reason: 'ip_literal' };
  if (host === 'localhost' || BAD_SUFFIXES.some((s) => host.endsWith(s))) return { ok: false, reason: 'local_hostname' };
  if (!HOST_RE.test(host)) return { ok: false, reason: 'invalid_host' };

  const list = Array.isArray(opts?.allowlist) ? (opts.allowlist as unknown[]) : [];
  const scheme = u.protocol === 'https:' ? 'https' : 'http';
  const port = u.port === '' ? (scheme === 'https' ? 443 : 80) : Number(u.port);
  const defaultPort = scheme === 'https' ? 443 : 80;
  let hostMatched = false;
  for (const raw of list) {
    const e = parseEntry(raw);
    if (!e) continue;
    if (!(host === e.host || host.endsWith('.' + e.host))) continue;
    hostMatched = true;
    if (scheme === 'http' && !e.allowHttp) continue;
    if (e.port === null ? port !== defaultPort : port !== e.port) continue;
    return { ok: true, url: u.href, scheme, host, port };
  }
  return { ok: false, reason: hostMatched ? 'scheme_or_port_not_allowed' : 'host_not_allowlisted' };
}

// ---- post-DNS address check ----

function parseV4(s: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const o = m.slice(1).map((x) => { if (x.length > 1 && x.startsWith('0')) return NaN; return Number(x); });
  return o.every((x) => x >= 0 && x <= 255) ? o : null;
}

function parseV6(s: string): number[] | null {
  if (s.includes('%') || s.length > 45) return null;
  let tail: number[] = [];
  let str = s;
  const lastColon = str.lastIndexOf(':');
  if (lastColon >= 0 && str.slice(lastColon + 1).includes('.')) {
    const v4 = parseV4(str.slice(lastColon + 1));
    if (!v4) return null;
    tail = [(v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!];
    str = str.slice(0, lastColon + 1) + '0:0';
  }
  const dbl = str.split('::');
  if (dbl.length > 2) return null;
  const parse = (part: string): number[] | null => {
    if (part === '') return [];
    const out: number[] = [];
    for (const g of part.split(':')) { if (!/^[0-9a-f]{1,4}$/i.test(g)) return null; out.push(parseInt(g, 16)); }
    return out;
  };
  const head = parse(dbl[0]!);
  if (!head) return null;
  let groups: number[];
  if (dbl.length === 2) {
    const rest = parse(dbl[1]!);
    if (!rest || head.length + rest.length > 7) return null;
    groups = [...head, ...new Array<number>(8 - head.length - rest.length).fill(0), ...rest];
  } else {
    if (head.length !== 8) return null;
    groups = head;
  }
  if (tail.length) { groups[6] = tail[0]!; groups[7] = tail[1]!; }
  return groups;
}

function blockedV4(o: number[]): string | null {
  const [a, b, c] = o as [number, number, number, number];
  if (a === 0) return 'this_network';
  if (a === 10) return 'private_10';
  if (a === 100 && b >= 64 && b <= 127) return 'cgnat';
  if (a === 127) return 'loopback';
  if (a === 169 && b === 254) return 'link_local_or_metadata';
  if (a === 172 && b >= 16 && b <= 31) return 'private_172';
  if (a === 192 && b === 0 && c === 0) return 'ietf_protocol';
  if (a === 192 && b === 0 && c === 2) return 'documentation';
  if (a === 192 && b === 88 && c === 99) return '6to4_relay';
  if (a === 192 && b === 168) return 'private_192';
  if (a === 198 && (b === 18 || b === 19)) return 'benchmark';
  if (a === 198 && b === 51 && c === 100) return 'documentation';
  if (a === 203 && b === 0 && c === 113) return 'documentation';
  if (a >= 224) return 'multicast_or_reserved';
  return null;
}

export type AddrCheck = { ok: true; ip: string } | { ok: false; reason: string };

/** Post-DNS check: every resolved address must pass before connecting (DNS-rebinding defense). */
export function checkResolvedAddress(ip: unknown): AddrCheck {
  if (typeof ip !== 'string' || ip === '') return { ok: false, reason: 'invalid_ip' };
  const v4 = parseV4(ip);
  if (v4) { const r = blockedV4(v4); return r ? { ok: false, reason: r } : { ok: true, ip }; }
  const g = parseV6(ip.toLowerCase());
  if (!g) return { ok: false, reason: 'invalid_ip' };
  const embedded = (hi: number, lo: number) => blockedV4([hi >> 8, hi & 255, lo >> 8, lo & 255]);
  if (g.slice(0, 5).every((x) => x === 0)) {
    if (g[5] === 0xffff) { const r = embedded(g[6]!, g[7]!); return r ? { ok: false, reason: `v4_mapped_${r}` } : { ok: true, ip }; }
    if (g[5] === 0) return { ok: false, reason: 'unspecified_loopback_or_v4_compatible' };
  }
  // Review #15: SIIT-translated ::ffff:0:a.b.c.d (RFC 6052/7915) and local-use NAT64 64:ff9b:1::/48 (RFC 8215).
  if (g.slice(0, 4).every((x) => x === 0) && g[4] === 0xffff && g[5] === 0) { const r = embedded(g[6]!, g[7]!); return r ? { ok: false, reason: `siit_${r}` } : { ok: true, ip }; }
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return { ok: false, reason: 'nat64_local_use' };
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) {
    const r = embedded(g[6]!, g[7]!); return r ? { ok: false, reason: `nat64_${r}` } : { ok: true, ip };
  }
  if (g[0] === 0x2002) { const r = embedded(g[1]!, g[2]!); return r ? { ok: false, reason: `6to4_${r}` } : { ok: true, ip }; }
  if (g[0] === 0x2001 && g[1] === 0) return { ok: false, reason: 'teredo' };
  if (g[0] === 0x2001 && g[1] === 0xdb8) return { ok: false, reason: 'documentation' };
  if (g[0] === 0x100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return { ok: false, reason: 'discard' };
  if ((g[0]! & 0xffc0) === 0xfe80) return { ok: false, reason: 'link_local' };
  if ((g[0]! & 0xffc0) === 0xfec0) return { ok: false, reason: 'site_local' };
  if ((g[0]! & 0xfe00) === 0xfc00) return { ok: false, reason: 'unique_local' };
  if ((g[0]! & 0xff00) === 0xff00) return { ok: false, reason: 'multicast' };
  return { ok: true, ip };
}

// ---- path traversal ----

export type JoinResult = { ok: true; path: string } | { ok: false; reason: string };

/**
 * Lexical path-traversal guard. Does NOT resolve symlinks (symlink escape is out of scope; callers
 * that accept untrusted content must open files with O_NOFOLLOW / realpath-check separately).
 */
export function safeJoin(root: unknown, rel: unknown): JoinResult {
  if (typeof root !== 'string' || !path.isAbsolute(root)) return { ok: false, reason: 'root_not_absolute' };
  if (typeof rel !== 'string' || rel === '') return { ok: false, reason: 'invalid_relative' };
  if (rel.includes('\0') || root.includes('\0')) return { ok: false, reason: 'nul_byte' };
  if (rel.startsWith('/') || rel.startsWith('\\') || /^[A-Za-z]:/.test(rel)) return { ok: false, reason: 'absolute_path' };
  if (rel.split(/[\\/]+/).some((seg) => seg === '..')) return { ok: false, reason: 'parent_segment' };
  const base = path.resolve(root);
  const full = path.resolve(base, rel);
  if (full !== base && !full.startsWith(base.endsWith(path.sep) ? base : base + path.sep)) return { ok: false, reason: 'escapes_root' };
  return { ok: true, path: full };
}
