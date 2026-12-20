/**
 * Per-Actor dataset mappings for the research pipeline. EVERY field name here is a FIXTURE ASSUMPTION taken from the public
 * Actor READMEs as remembered by the authors; none has been checked against a real dataset (no Apify token, blocker B1). All
 * mappings therefore carry a `-mapping-v0-unverified` version that is stored with every snapshot (UNVERIFIED).
 * Rules shared by all normalizers: null/undefined metric -> value null + reason (never 0); invalid type/negative/float -> quarantine.
 */
import type { Platform } from '../../engines/publishing-engine/platforms.js';
import { normalizeInstagramReel, IG_REEL_MAPPING_VERSION, type ItemResult, type NormalizedPost } from './actor-runs.js';

type M = { value: number | null; nullReason: string | null };
const metric = (v: unknown): M | 'invalid' => {
  if (v === null || v === undefined) return { value: null, nullReason: 'not_exposed' };
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) return 'invalid';
  return { value: v, nullReason: null };
};
const isoOrNull = (v: unknown): string | null | 'invalid' => (v === undefined || v === null ? null : typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : 'invalid');
const obj = (v: unknown): Record<string, unknown> | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

export const TT_MAPPING_VERSION = 'clockworks/tiktok-scraper@mapping-v0-unverified';           // UNVERIFIED
export const YT_MAPPING_VERSION = 'streamers/youtube-scraper@mapping-v0-unverified';           // UNVERIFIED
export const TT_COMMENTS_MAPPING_VERSION = 'clockworks/tiktok-comments-scraper@mapping-v0-unverified'; // UNVERIFIED
export { IG_REEL_MAPPING_VERSION };

export function normalizeTikTokVideo(item: unknown): ItemResult {
  const o = obj(item); if (!o) return { ok: false, reason: 'not_object' };
  const id = o.id; if (typeof id !== 'string' || !/^[0-9]{10,25}$/.test(id)) return { ok: false, reason: 'missing_external_id' };
  const views = metric(o.playCount), likes = metric(o.diggCount), comments = metric(o.commentCount), shares = metric(o.shareCount), saves = metric(o.collectCount);
  if ([views, likes, comments, shares, saves].includes('invalid')) return { ok: false, reason: 'invalid_metric' };
  const vm = obj(o.videoMeta); const dur = vm?.duration;
  if (dur !== undefined && dur !== null && (typeof dur !== 'number' || !Number.isFinite(dur) || dur <= 0)) return { ok: false, reason: 'invalid_duration' };
  const ts = isoOrNull(o.createTimeISO); if (ts === 'invalid') return { ok: false, reason: 'invalid_timestamp' };
  const url = typeof o.webVideoUrl === 'string' && /^https:\/\/www\.tiktok\.com\//.test(o.webVideoUrl) ? o.webVideoUrl : null;
  const post: NormalizedPost = { platform: 'tiktok' as Platform, externalId: id, url, publishedAt: ts, durationMs: typeof dur === 'number' ? Math.round(dur * 1000) : null,
    caption: typeof o.text === 'string' ? o.text.slice(0, 5000) : null,
    metrics: { views: views as M, likes: likes as M, comments: comments as M, shares: shares as M, saves: saves as M } };
  return { ok: true, post };
}

const ytDuration = (s: unknown): number | null | 'invalid' => {
  if (s === undefined || s === null) return null; if (typeof s !== 'string') return 'invalid';
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})$/.exec(s); if (!m) return 'invalid';
  const ms = ((Number(m[1] ?? 0) * 60 + Number(m[2])) * 60 + Number(m[3])) ; return ms > 0 ? ms * 1000 : 'invalid';
};
export function normalizeYouTubeShort(item: unknown): ItemResult {
  const o = obj(item); if (!o) return { ok: false, reason: 'not_object' };
  const id = o.id; if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(id)) return { ok: false, reason: 'missing_external_id' };
  const views = metric(o.viewCount), likes = metric(o.likes), comments = metric(o.commentsCount);
  if ([views, likes, comments].includes('invalid')) return { ok: false, reason: 'invalid_metric' };
  const dur = ytDuration(o.duration); if (dur === 'invalid') return { ok: false, reason: 'invalid_duration' };
  const ts = isoOrNull(o.date); if (ts === 'invalid') return { ok: false, reason: 'invalid_timestamp' };
  return { ok: true, post: { platform: 'youtube' as Platform, externalId: id, url: typeof o.url === 'string' && /^https:\/\/www\.youtube\.com\//.test(o.url) ? o.url : null, publishedAt: ts, durationMs: dur,
    caption: typeof o.title === 'string' ? o.title.slice(0, 5000) : null, metrics: { views: views as M, likes: likes as M, comments: comments as M } } };
}

export type Normalizer = (item: unknown) => ItemResult;
export const MAPPINGS: Record<string, { platform: Platform; normalize: Normalizer; version: string }> = {
  'clockworks/tiktok-scraper': { platform: 'tiktok' as Platform, normalize: normalizeTikTokVideo, version: TT_MAPPING_VERSION },
  'streamers/youtube-scraper': { platform: 'youtube' as Platform, normalize: normalizeYouTubeShort, version: YT_MAPPING_VERSION },
  'apify/instagram-reel-scraper': { platform: 'instagram' as Platform, normalize: normalizeInstagramReel, version: IG_REEL_MAPPING_VERSION },
};

// ---------- attributes needed for discovery / music / geo (read from the stored raw body, per platform) ----------
export interface PostAttrs { author: string | null; hashtags: string[]; mentions: string[]; soundId: string | null; soundTitle: string | null; soundOriginal: boolean | null; country: string | null; sponsored: boolean; caption: string | null }
const tag = (s: string) => s.replace(/^#/, '').toLowerCase();
export function extractPostAttrs(platform: string, body: unknown): PostAttrs {
  const o = obj(body) ?? {}; const empty: PostAttrs = { author: null, hashtags: [], mentions: [], soundId: null, soundTitle: null, soundOriginal: null, country: null, sponsored: false, caption: null };
  if (platform === 'tiktok') {
    const a = obj(o.authorMeta), m = obj(o.musicMeta);
    const tags = Array.isArray(o.hashtags) ? o.hashtags.map(h => (typeof h === 'string' ? h : typeof obj(h)?.name === 'string' ? (obj(h)!.name as string) : '')).filter(Boolean).map(tag) : [];
    const ct = typeof o.locationCreated === 'string' && /^[A-Za-z]{2}$/.test(o.locationCreated) ? o.locationCreated.toUpperCase() : null;      // UNVERIFIED field
    return { author: typeof a?.name === 'string' ? a.name.toLowerCase() : null, hashtags: [...new Set(tags)], mentions: Array.isArray(o.mentions) ? o.mentions.filter((x): x is string => typeof x === 'string').map(x => x.replace(/^@/, '').toLowerCase()) : [],
      soundId: typeof m?.musicId === 'string' ? m.musicId : null, soundTitle: typeof m?.musicName === 'string' ? m.musicName : null, soundOriginal: typeof m?.musicOriginal === 'boolean' ? m.musicOriginal : null,
      country: ct, sponsored: o.isAd === true, caption: typeof o.text === 'string' ? o.text : null };
  }
  if (platform === 'youtube') return { ...empty, author: typeof o.channelName === 'string' ? o.channelName.toLowerCase() : null, hashtags: Array.isArray(o.hashtags) ? o.hashtags.filter((x): x is string => typeof x === 'string').map(tag) : [], caption: typeof o.title === 'string' ? o.title : null };
  if (platform === 'instagram') {
    const cap = typeof o.caption === 'string' ? o.caption : null;
    return { ...empty, author: typeof o.ownerUsername === 'string' ? o.ownerUsername.toLowerCase() : null, caption: cap, hashtags: cap ? [...new Set([...cap.matchAll(/#([\p{L}\p{N}_]+)/gu)].map(m => m[1]!.toLowerCase()))] : [], mentions: cap ? [...new Set([...cap.matchAll(/@([A-Za-z0-9_.]+)/g)].map(m => m[1]!.toLowerCase()))] : [] };
  }
  return empty;
}

// ---------- schema coverage / drift (used by the evaluation harness AND by live drift detection) ----------
export interface FieldSpec { name: string; paths: string[][]; numeric?: boolean; countMetric?: boolean }
export const FIELD_SPECS: Record<string, FieldSpec[]> = {
  'clockworks/tiktok-scraper': [
    { name: 'id', paths: [['id']] }, { name: 'caption', paths: [['text']] }, { name: 'published', paths: [['createTimeISO']] }, { name: 'url', paths: [['webVideoUrl']] }, { name: 'author', paths: [['authorMeta', 'name']] },
    { name: 'views', paths: [['playCount']], numeric: true, countMetric: true }, { name: 'likes', paths: [['diggCount']], numeric: true, countMetric: true }, { name: 'comments', paths: [['commentCount']], numeric: true, countMetric: true },
    { name: 'sound', paths: [['musicMeta', 'musicId']] }, { name: 'hashtags', paths: [['hashtags']] }],
  'streamers/youtube-scraper': [
    { name: 'id', paths: [['id']] }, { name: 'caption', paths: [['title']] }, { name: 'published', paths: [['date']] }, { name: 'url', paths: [['url']] }, { name: 'author', paths: [['channelName']] },
    { name: 'views', paths: [['viewCount']], numeric: true, countMetric: true }, { name: 'likes', paths: [['likes']], numeric: true, countMetric: true }, { name: 'comments', paths: [['commentsCount']], numeric: true, countMetric: true }],
  'apify/instagram-reel-scraper': [
    { name: 'id', paths: [['shortCode'], ['id']] }, { name: 'caption', paths: [['caption']] }, { name: 'published', paths: [['timestamp']] }, { name: 'url', paths: [['url']] }, { name: 'author', paths: [['ownerUsername']] },
    { name: 'views', paths: [['videoPlayCount'], ['videoViewCount']], numeric: true, countMetric: true }, { name: 'likes', paths: [['likesCount']], numeric: true, countMetric: true }, { name: 'comments', paths: [['commentsCount']], numeric: true, countMetric: true }],
  'clockworks/tiktok-comments-scraper': [{ name: 'id', paths: [['cid']] }, { name: 'text', paths: [['text']] }, { name: 'posted', paths: [['createTimeISO']] }, { name: 'post', paths: [['videoWebUrl']] }, { name: 'author', paths: [['uniqueId']] }, { name: 'likes', paths: [['diggCount']], numeric: true, countMetric: true }],
};
const hasKey = (o: unknown, path: string[]): boolean => { let cur: unknown = o; for (const k of path) { const c = obj(cur); if (!c || !(k in c)) return false; cur = c[k]; } return true; };
const getPath = (o: unknown, path: string[]): unknown => { let cur: unknown = o; for (const k of path) { const c = obj(cur); if (!c) return undefined; cur = c[k]; } return cur; };

export interface CoverageReport {
  items: number; coverage: number; perField: Record<string, number>; missingFields: string[];
  /** null-vs-zero audit over count metrics */
  nullZero: { fieldsAllZero: string[]; impossibleZeros: number; sentinelNegatives: number; stringNumbers: number; nullsObserved: Record<string, number>; ok: boolean };
}
/** Fraction of items exposing each required field (a present key counts even when its value is null — null is an honest answer). */
export function schemaCoverage(items: unknown[], spec: FieldSpec[]): CoverageReport {
  const n = items.length; const perField: Record<string, number> = {}; const nulls: Record<string, number> = {}; const zeros: Record<string, number> = {}; let neg = 0, str = 0;
  for (const f of spec) { let present = 0, z = 0, nl = 0;
    for (const it of items) {
      const path = f.paths.find(p => hasKey(it, p)); if (!path) continue; present++;
      const v = getPath(it, path);
      if (v === null) nl++; if (v === 0) z++;
      if (f.numeric) { if (typeof v === 'number' && v < 0) neg++; if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim())) str++; }
    }
    perField[f.name] = n ? present / n : 0; nulls[f.name] = nl; zeros[f.name] = z; }
  const coverage = spec.length ? Object.values(perField).reduce((a, b) => a + b, 0) / spec.length : 0;
  // Cross-field invariant: a post with likes/comments cannot have 0 views. Any such item means "unknown reported as 0".
  const val = (it: unknown, name: string): unknown => { const f = spec.find(x => x.name === name); const path = f?.paths.find(p => hasKey(it, p)); return path ? getPath(it, path) : undefined; };
  let impossibleZeros = 0;
  for (const it of items) { const v = val(it, 'views'), l = val(it, 'likes'), c = val(it, 'comments'); if (v === 0 && ((typeof l === 'number' && l > 0) || (typeof c === 'number' && c > 0))) impossibleZeros++; }
  // a count metric that is 0 on EVERY item (with enough items) while sibling counts are non-zero is the same signature
  const countFields = spec.filter(f => f.countMetric).map(f => f.name);
  const fieldsAllZero = n >= 8 ? countFields.filter(f => zeros[f] === n) : [];
  const someNonZero = countFields.some(f => (perField[f] ?? 0) > 0 && zeros[f] !== n);
  const allZero = someNonZero ? fieldsAllZero : [];
  return { items: n, coverage, perField, missingFields: spec.filter(f => (perField[f.name] ?? 0) < 0.5).map(f => f.name),
    nullZero: { fieldsAllZero: allZero, impossibleZeros, sentinelNegatives: neg, stringNumbers: str, nullsObserved: nulls, ok: allZero.length === 0 && impossibleZeros === 0 && neg === 0 && str === 0 } };
}

// ---------- comments ----------
export interface NormalizedComment { platform: Platform; externalId: string; postExternalId: string | null; text: string; authorRef: string | null; likeCount: number | null; replyCount: number | null; postedAt: string | null; country: string | null }
export function normalizeTikTokComment(item: unknown, salt: string): { ok: true; comment: NormalizedComment } | { ok: false; reason: string } {
  const o = obj(item); if (!o) return { ok: false, reason: 'not_object' };
  if (typeof o.cid !== 'string' || !/^[A-Za-z0-9_-]{3,64}$/.test(o.cid)) return { ok: false, reason: 'missing_external_id' };
  if (typeof o.text !== 'string' || o.text.trim() === '') return { ok: false, reason: 'empty_text' };
  const likes = metric(o.diggCount), replies = metric(o.replyCommentTotal); if (likes === 'invalid' || replies === 'invalid') return { ok: false, reason: 'invalid_metric' };
  const ts = isoOrNull(o.createTimeISO); if (ts === 'invalid') return { ok: false, reason: 'invalid_timestamp' };
  const pm = typeof o.videoWebUrl === 'string' ? /\/video\/([0-9]{10,25})/.exec(o.videoWebUrl) : null;
  const region = typeof o.region === 'string' && /^[A-Za-z]{2}$/.test(o.region) ? o.region.toUpperCase() : null;                 // UNVERIFIED field
  const author = typeof o.uniqueId === 'string' ? o.uniqueId.toLowerCase() : null;
  return { ok: true, comment: { platform: 'tiktok' as Platform, externalId: o.cid, postExternalId: pm?.[1] ?? null, text: o.text.slice(0, 8000), likeCount: likes.value, replyCount: replies.value, postedAt: ts, country: region,
    // pseudonymised: commenter handles are not stored in clear
    authorRef: author ? sha(`${salt}|${author}`) : null } };
}
import crypto from 'node:crypto';
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
