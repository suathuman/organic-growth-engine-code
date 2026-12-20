/**
 * New-account warm-up policy (ADR-029). Data, not constants: `config/warmup-policy.json`. Every value carries `status` (the evidence tag of
 * the research playbook: R / R-ö / REP / Y / FOLKLOR / HEURISTIC / UNVERIFIED) and `source`. The policy only RESTRICTS what OGE itself
 * publishes; UNVERIFIED and HEURISTIC limits therefore still enforce. A missing or invalid policy, or a platform without an entry, fails
 * closed (the gate returns HOLD codes), never open.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod/v4';

export const EVIDENCE = ['R', 'R-ö', 'REP', 'Y', 'FOLKLOR', 'HEURISTIC', 'UNVERIFIED'] as const;
const sourced = <T extends z.ZodType>(t: T) => z.object({ value: t, status: z.enum(EVIDENCE), source: z.string().min(5) });
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const phrases = z.array(z.string().min(2).max(60)).max(500);

const Platform = z.object({
  quietDays: sourced(z.number().int().min(0).max(14)),
  ramp: sourced(z.array(z.object({ fromDay: z.number().int().min(1), toDay: z.number().int().min(1), maxPostsPerDay: z.number().int().min(1).max(10) })).min(1)),
  warmupEndsDay: sourced(z.number().int().min(1).max(120)),
  minSpacingMinutes: sourced(z.number().int().min(0).max(1440)),
  windows: sourced(z.array(z.object({ from: z.string().regex(HHMM), to: z.string().regex(HHMM) })).max(12)),
  content: z.object({
    forbidLinks: sourced(z.boolean()), forbidCta: sourced(z.boolean()), forbidBioLinkCta: sourced(z.boolean()), forbidHealthClaims: sourced(z.boolean()),
    maxHashtags: sourced(z.number().int().min(0).max(30)),
    ctaPhrases: sourced(phrases), bioLinkPhrases: sourced(phrases), healthClaimPhrases: sourced(phrases),
  }),
});
export const PolicySchema = z.object({
  schema: z.literal('oge.warmup_policy.v1'), version: z.number().int().min(1), note: z.string(),
  platforms: z.record(z.string(), Platform),
  slowdown: z.object({ cadenceFactor: sourced(z.number().gt(0).lt(1)), extendDays: sourced(z.number().int().min(0).max(14)), maxLevel: sourced(z.number().int().min(1).max(10)),
    cooldownHours: sourced(z.number().int().min(0).max(720)), minHoursBetween: sourced(z.number().int().min(1).max(720)) }),
  health: z.object({
    views: z.object({ minBaselinePosts: sourced(z.number().int().min(3)), consecutive: sourced(z.number().int().min(2)), ratio: sourced(z.number().gt(0).lt(1)), maturityHours: sourced(z.number().int().min(1)) }),
    forYouShareMin: sourced(z.number().min(0).max(1)), nonFollowerReachShareMin: sourced(z.number().min(0).max(1)),
    publishErrors7dMax: sourced(z.number().int().min(1)), restrictionLookbackDays: sourced(z.number().int().min(1).max(90)),
  }),
});
export type WarmupPolicy = z.infer<typeof PolicySchema>;
export type PlatformPolicy = z.infer<typeof Platform>;

/** Cross-field checks the schema cannot express: ramp segments ordered/contiguous after the quiet days; windows have from < to. */
export function policyProblems(p: WarmupPolicy): string[] {
  const e: string[] = [];
  for (const [name, pl] of Object.entries(p.platforms)) {
    const q = pl.quietDays.value; const r = pl.ramp.value;
    r.forEach((s, i) => {
      if (s.toDay < s.fromDay) e.push(`${name}:ramp[${i}] toDay<fromDay`);
      if (i === 0 && s.fromDay !== q + 1) e.push(`${name}:ramp must start at quietDays+1 (${q + 1})`);
      if (i > 0 && s.fromDay !== r[i - 1]!.toDay + 1) e.push(`${name}:ramp[${i}] not contiguous`);
    });
    if (r.at(-1)!.toDay !== pl.warmupEndsDay.value) e.push(`${name}:last ramp segment must end at warmupEndsDay`);
    pl.windows.value.forEach((w, i) => { if (w.from >= w.to) e.push(`${name}:windows[${i}] from>=to`); });
  }
  return e;
}

export type PolicyLoad = { ok: true; policy: WarmupPolicy } | { ok: false; error: string };
export function parsePolicy(raw: unknown): PolicyLoad {
  const r = PolicySchema.safeParse(raw);
  if (!r.success) return { ok: false, error: r.error.issues.slice(0, 3).map(i => `${i.path.join('.')}:${i.message}`).join('; ') };
  const pr = policyProblems(r.data); if (pr.length) return { ok: false, error: pr.slice(0, 3).join('; ') };
  return { ok: true, policy: r.data };
}
export const DEFAULT_POLICY_PATH = fileURLToPath(new URL('../../config/warmup-policy.json', import.meta.url));
let cached: { path: string; mtimeMs: number; load: PolicyLoad } | null = null;
/** Reads and validates the policy file (cached by mtime). Never throws: an unreadable or invalid file is `{ok:false}` and the gate HOLDs. */
export function loadWarmupPolicy(path: string = DEFAULT_POLICY_PATH): PolicyLoad {
  try {
    const st = fs.statSync(path);
    if (cached && cached.path === path && cached.mtimeMs === st.mtimeMs) return cached.load;
    const load = parsePolicy(JSON.parse(fs.readFileSync(path, 'utf8')));
    cached = { path, mtimeMs: st.mtimeMs, load }; return load;
  } catch (e) { return { ok: false, error: `unreadable:${(e as Error).message.slice(0, 80)}` }; }
}
