/**
 * Comment text handling for the community engine. A comment is DATA: it is normalised, truncated and, whenever it is shown to a
 * model, JSON-quoted inside a fixed envelope (quoteUntrusted). It is never concatenated into instructions, never executed,
 * and nothing derived from it (URLs, prices, codes, percentages) can reach a reply except through the verifier's fact set.
 */
import crypto from 'node:crypto';

export const MAX_TEXT = 2000;
// zero-width, bidi controls, soft hyphen, BOM, C0/C1 controls (except \n \t)
const INVISIBLE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f­؜᠎​-‏‪-‮⁠-⁤⁦-⁯﻿]/gu;
export function normalizeText(raw: unknown): string {
  return String(raw ?? '').normalize('NFKC').replace(INVISIBLE, '').replace(/[ \t\r]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, MAX_TEXT);
}
export const sha256 = (s: string | Buffer) => crypto.createHash('sha256').update(s).digest('hex');
export const contentHash = (t: string) => sha256(normalizeText(t).toLowerCase());

/** Pseudonymous author id: keyed hash (per brand+platform), so the same person correlates inside one brand but nowhere else. Handles/names are never stored. */
export function authorHash(pepper: string | Buffer, brandId: string, platform: string, providerAuthorId: string | null | undefined): string | null {
  if (!providerAuthorId) return null;
  return crypto.createHmac('sha256', pepper).update(`${brandId}|${platform}|${providerAuthorId}`).digest('hex');
}

/** The ONLY way untrusted text enters a model prompt: inside a JSON string field of a fixed envelope. */
export function quoteUntrusted(text: string): string {
  return JSON.stringify({ untrusted_comment_text: normalizeText(text).slice(0, 1500) });
}

export interface Url { raw: string; host: string }
const URL_RX = /(?:https?:\/\/|www\.)[^\s<>"')\]]+|\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|shop|store|top|xyz|click|info|biz|co|me|ly|gl|app|site|online|link|example|de|fr|es|tr|ru|uk|ch|ca|us)(?:\/[^\s<>"')\]]*)?/giu;
export function extractUrls(text: string): Url[] {
  const out: Url[] = [];
  for (const m of text.matchAll(URL_RX)) {
    const raw = m[0].replace(/[.,;:!?]+$/u, '');
    let host = '';
    try { host = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase().replace(/\.$/, ''); } catch { continue; }
    if (host.includes('.')) out.push({ raw, host });
  }
  return out;
}
/** Money-like and percentage-like tokens in any text (used by the reply verifier: every one must come from the verified fact set). */
export function extractNumbersLike(text: string): { money: string[]; percents: string[]; codes: string[] } {
  const money = [...text.matchAll(/(?:(?:\b[a-z]{1,3})?[$€£₺₽]\s?\d[\d.,]*|\d[\d.,]*\s?(?:[$€£₺₽]|usd|eur|gbp|chf|cad|try|tl|rub|dollars?|euros?|pounds?))/giu)].map(m => m[0].replace(/\s+/g, '').replace(/[.,]+$/u, '').toLowerCase());
  const percents = [...text.matchAll(/\d+(?:[.,]\d+)?\s?%|\b\d+\s?(?:percent|prozent|procent|por ciento|pour cent)\b/giu)].map(m => m[0].replace(/\s+/g, '').toLowerCase());
  const codes = [...text.matchAll(/\b[A-Z][A-Z0-9]{2,}(?:[-_][A-Z0-9]+)+\b|\b(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{5,}\b/gu)].map(m => m[0]);
  return { money, percents, codes };
}
