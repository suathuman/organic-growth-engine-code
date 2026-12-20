/**
 * Successful vs unsuccessful content (Extension 004: "study both; identify the mechanisms, do not copy videos").
 * Matching: per ACCOUNT, and both groups come from the same matched-baseline classification (same age window), so a difference
 * is not an age or account artefact. Features are binary, mechanism-level (hook form, sound origin, length, caption shape) —
 * never the content itself. A finding needs both groups to be non-trivially populated; confidence is capped for small samples
 * and counter-examples (successes WITHOUT the feature) are always carried.
 */
import type { CollectedPost, OutlierFinding } from '../trend-intelligence/research-signals.js';

export interface Features { povHook: boolean; questionHook: boolean; listHook: boolean; originalSound: boolean | null; shortForm: boolean | null; longCaption: boolean; manyHashtags: boolean }
export const FEATURE_LABELS: Record<keyof Features, string> = { povHook: 'opens with a POV hook', questionHook: 'opens with a question', listHook: 'opens with a numbered/list hook', originalSound: 'uses an original sound', shortForm: 'is short (<= 18 s)', longCaption: 'has a long caption (> 80 chars)', manyHashtags: 'uses many hashtags (>= 5)' };
export function featuresOf(p: CollectedPost): Features {
  const cap = (p.attrs.caption ?? '').trim().replace(/#[\p{L}\p{N}_]+/gu, '').trim(); const head = cap.slice(0, 40).toLowerCase();
  return { povHook: /^pov\b/.test(head), questionHook: /^(?:why|how|what|who|did you|have you|do you|is it|can)\b/.test(head) || /\?/.test(cap.slice(0, 60)), listHook: /^(?:\d+\s|top\s?\d+|\d+\.)/.test(head),
    originalSound: p.attrs.soundOriginal, shortForm: p.durationMs === null ? null : p.durationMs <= 18_000, longCaption: cap.length > 80, manyHashtags: p.attrs.hashtags.length >= 5 };
}
export interface ComparisonFinding { account: string; feature: keyof Features; direction: 'success' | 'failure'; description: string; successRate: number; failureRate: number; nSuccess: number; nFailure: number; effect: number; confidence: number; lowSample: boolean;
  supportInventoryIds: string[]; contrastInventoryIds: string[]; counterExampleInventoryIds: string[] }
export interface ComparisonOptions { minPerGroup?: number; minEffect?: number }
export function compareSuccessFailure(findings: OutlierFinding[], o: ComparisonOptions = {}): ComparisonFinding[] {
  const minN = o.minPerGroup ?? 2, minEffect = o.minEffect ?? 0.5; const out: ComparisonFinding[] = [];
  const accounts = new Set(findings.map(f => f.post.attrs.author ?? '?'));
  for (const acc of accounts) {
    const S = findings.filter(f => f.verdict === 'outlier_success' && (f.post.attrs.author ?? '?') === acc).map(f => f.post);
    const F = findings.filter(f => f.verdict === 'underperformer' && (f.post.attrs.author ?? '?') === acc).map(f => f.post);
    if (S.length < minN || F.length < minN) continue;
    for (const feat of Object.keys(FEATURE_LABELS) as Array<keyof Features>) {
      const sv = S.map(p => featuresOf(p)[feat]).filter((v): v is boolean => v !== null), fv = F.map(p => featuresOf(p)[feat]).filter((v): v is boolean => v !== null);   // unknown is excluded, not false
      if (sv.length < minN || fv.length < minN) continue;
      const sr = sv.filter(Boolean).length / sv.length, fr = fv.filter(Boolean).length / fv.length, effect = sr - fr;
      if (Math.abs(effect) < minEffect) continue;
      const dir = effect > 0 ? 'success' : 'failure'; const nMin = Math.min(sv.length, fv.length); const low = nMin < 5;
      const conf = Math.min(low ? 0.6 : 0.9, (1 - 1 / (1 + nMin)) * Math.abs(effect));
      const has = (p: CollectedPost) => featuresOf(p)[feat] === true; const ids = (ps: CollectedPost[]) => ps.map(p => p.inventoryId).filter((x): x is string => !!x);
      out.push({ account: acc, feature: feat, direction: dir, description: FEATURE_LABELS[feat], successRate: sr, failureRate: fr, nSuccess: sv.length, nFailure: fv.length, effect, confidence: Number(conf.toFixed(3)), lowSample: low,
        supportInventoryIds: ids(dir === 'success' ? S.filter(has) : F.filter(has)), contrastInventoryIds: ids(dir === 'success' ? F.filter(p => !has(p)) : S.filter(p => !has(p))),
        counterExampleInventoryIds: ids(dir === 'success' ? S.filter(p => !has(p)) : F.filter(p => !has(p))) });
    }
  }
  return out.sort((a, b) => b.confidence - a.confidence);
}
