// Deep secret redaction for logs (spec §4.3). Pure: never mutates input; cycle-safe.
// Key-based redaction is deliberately broad (fail closed): e.g. `max_tokens` is redacted too.
// Plain long hex strings (e.g. SHA-256 hashes) under non-secret keys are intentionally kept,
// because content hashes are required in logs; any value under a secret-ish key is redacted whole.

export const REDACTED = '[REDACTED]';
const SECRET_KEY = /token|secret|password|passwd|passphrase|authorization|api[-_]?key|private[-_]?key|credential|cookie|signature|^auth$/i;
const MAX_DEPTH = 64;

const VALUE_PATTERNS: Array<[RegExp, string | ((...a: string[]) => string)]> = [
  [/(authorization\s*[:=]\s*)(?:(?:Bearer|Basic|Key|Token|OAuth)\s+)?[^\s,;"']+/gi, (_m, p1) => `${p1}${REDACTED}`],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, `Bearer ${REDACTED}`],
  [/\bKey\s+[A-Za-z0-9_-]{6,}:[A-Za-z0-9_-]{6,}/g, `Key ${REDACTED}`],
  [/\bapify_api_[A-Za-z0-9]{6,}/g, REDACTED],
  [/([?&;\s"']|^)((?:access_|refresh_|id_)?token|client_secret|api_key|apikey|password|secret|signature|code)=([^&\s"']+)/gi, (_m, p, k) => `${p}${k}=${REDACTED}`],
  [/("(?:access_token|refresh_token|id_token|client_secret|password|secret|api_key|private_key|token)"\s*:\s*")[^"]*(")/gi, (_m, a, b) => `${a}${REDACTED}${b}`],
  [/\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}/g, REDACTED],
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED],
  [/\bBasic\s+[A-Za-z0-9+/=]{8,}/g, `Basic ${REDACTED}`],
  [/\bshp(?:at|ss|ca|pa)_[A-Za-z0-9]{16,}/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, REDACTED],
  // Audit M-6: URL credentials, API-key/cookie headers, PEM blocks, GitHub/Slack tokens, AWS secret keys, short pw= params.
  [/([a-z][a-z0-9+.-]*:\/\/[^:\/\s@]+:)[^@\s\/]+@/gi, (_m, p1) => `${p1}${REDACTED}@`],
  [/((?:x-api-key|api-key|x-auth-token|cookie|set-cookie)\s*[:=]\s*)[^\r\n]+/gi, (_m, p1) => `${p1}${REDACTED}`],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, REDACTED],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, REDACTED],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/(aws_secret_access_key\s*[:=]\s*)[A-Za-z0-9/+=]{20,}/gi, (_m, p1) => `${p1}${REDACTED}`],
  [/([?&;\s"']|^)(pw|pwd|pass)=([^&\s"']+)/gi, (_m, p, k) => `${p}${k}=${REDACTED}`],
  // Extension 001: Meta user/Page tokens (EAA…), Instagram Basic tokens (IGQV…/IGAA…), the Graph "OAuth <token>" header scheme.
  [/\bOAuth\s+[A-Za-z0-9._~+/=-]{8,}/g, `OAuth ${REDACTED}`],
  [/\bEAA[A-Za-z0-9]{20,}/g, REDACTED],
  [/\bIG(?:QV|AA)[A-Za-z0-9_-]{20,}/g, REDACTED],
];

export function redactString(s: string): string {
  let out = s;
  for (const [re, rep] of VALUE_PATTERNS) out = out.replace(re, rep as string);
  return out;
}

export function redact<T>(value: T): unknown {
  return walk(value, new WeakMap<object, unknown>(), 0);
}

function walk(v: unknown, seen: WeakMap<object, unknown>, depth: number): unknown {
  if (typeof v === 'string') return redactString(v);
  if (typeof v === 'function') return '[Function]';
  if (typeof v === 'symbol') return '[Symbol]';
  if (typeof v !== 'object' || v === null) return v;
  if (seen.has(v)) return seen.get(v);
  if (depth >= MAX_DEPTH) return '[MaxDepth]';
  if (v instanceof Date) return new Date(v.getTime());
  if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer) return `[Binary ${(v as ArrayBufferView).byteLength} bytes]`;
  if (Array.isArray(v)) {
    const out: unknown[] = [];
    seen.set(v, out);
    for (const x of v) out.push(walk(x, seen, depth + 1));
    return out;
  }
  if (v instanceof Map) {
    const out = new Map<unknown, unknown>();
    seen.set(v, out);
    for (const [k, x] of v) {
      const key = typeof k === 'string' ? redactString(k) : k;
      out.set(key, typeof k === 'string' && SECRET_KEY.test(k) ? REDACTED : walk(x, seen, depth + 1));
    }
    return out;
  }
  if (v instanceof Set) {
    const out = new Set<unknown>();
    seen.set(v, out);
    for (const x of v) out.add(walk(x, seen, depth + 1));
    return out;
  }
  const out: Record<string, unknown> = {};
  seen.set(v, out);
  if (v instanceof Error) {
    out.name = v.name;
    out.message = redactString(v.message);
    if (v.stack) out.stack = redactString(v.stack);
  }
  for (const k of Object.keys(v)) {
    let x: unknown;
    try { x = (v as Record<string, unknown>)[k]; } catch { x = '[Unreadable]'; }
    const safeKey = redactString(k);
    Object.defineProperty(out, safeKey, {
      value: SECRET_KEY.test(k) ? REDACTED : walk(x, seen, depth + 1),
      enumerable: true, writable: true, configurable: true,
    });
  }
  return out;
}
