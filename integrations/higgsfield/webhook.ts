/**
 * Higgsfield webhook verification — Standard Webhooks (contract §4.5): headers `webhook-id`, `webhook-timestamp`, `webhook-signature`
 * (space-separated list of `v1,<base64>`); HMAC-SHA256 over `{id}.{timestamp}.{raw body}` keyed with the base64-decoded secret (strip `whsec_`);
 * reject timestamps more than 5 minutes off; dedupe by `webhook-id`. Pure function: no I/O. The legacy `X-Webhook-Secret-Key` header is
 * deliberately NOT accepted (being retired). Verification only proves the sender; the payload must still be treated as untrusted data.
 */
import crypto from 'node:crypto';
export type WebhookVerdict = { ok: true; id: string } | { ok: false; reason: 'missing_headers' | 'bad_timestamp' | 'stale_timestamp' | 'no_matching_signature' | 'duplicate' | 'bad_secret' };
export function verifyHiggsfieldWebhook(a: { secret: string; headers: Record<string, string | undefined>; rawBody: string | Buffer; nowMs?: number; toleranceMs?: number; seen?: Set<string> }): WebhookVerdict {
  const h = Object.fromEntries(Object.entries(a.headers).map(([k, v]) => [k.toLowerCase(), v]));
  const id = h['webhook-id'], ts = h['webhook-timestamp'], sig = h['webhook-signature'];
  if (!id || !ts || !sig) return { ok: false, reason: 'missing_headers' };
  if (!/^\d{1,12}$/.test(ts)) return { ok: false, reason: 'bad_timestamp' };
  const now = a.nowMs ?? Date.now(), tol = a.toleranceMs ?? 5 * 60_000;
  if (Math.abs(now - Number(ts) * 1000) > tol) return { ok: false, reason: 'stale_timestamp' };
  let key: Buffer; const s = a.secret.startsWith('whsec_') ? a.secret.slice(6) : a.secret;
  if (!/^[A-Za-z0-9+/]+=*$/.test(s)) return { ok: false, reason: 'bad_secret' };
  key = Buffer.from(s, 'base64'); if (key.length === 0) return { ok: false, reason: 'bad_secret' };
  const body = typeof a.rawBody === 'string' ? Buffer.from(a.rawBody, 'utf8') : a.rawBody;
  const expected = crypto.createHmac('sha256', key).update(Buffer.concat([Buffer.from(`${id}.${ts}.`, 'utf8'), body])).digest();
  let match = false;
  for (const part of sig.split(' ')) {
    const [ver, b64] = part.split(',');
    if (ver !== 'v1' || !b64) continue;
    const got = Buffer.from(b64, 'base64');
    if (got.length === expected.length && crypto.timingSafeEqual(got, expected)) match = true;   // no early exit: constant work over the list
  }
  if (!match) return { ok: false, reason: 'no_matching_signature' };
  if (a.seen) { if (a.seen.has(id)) return { ok: false, reason: 'duplicate' }; a.seen.add(id); }
  return { ok: true, id };
}
