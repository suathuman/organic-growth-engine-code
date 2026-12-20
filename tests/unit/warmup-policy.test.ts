/** ADR-029: policy file validity, provenance on every value, fail-closed loading. DB-free. */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { DEFAULT_POLICY_PATH, EVIDENCE, loadWarmupPolicy, parsePolicy } from '../../engines/warmup/policy.js';

const raw = () => JSON.parse(fs.readFileSync(DEFAULT_POLICY_PATH, 'utf8'));
describe('warmup policy config', () => {
  it('the shipped config validates and covers the four platforms', () => {
    const l = loadWarmupPolicy(); expect(l.ok).toBe(true);
    if (l.ok) expect(Object.keys(l.policy.platforms).sort()).toEqual(['facebook', 'instagram', 'tiktok', 'youtube']);
  });
  it('playbook defaults: 3 quiet days, 1/day days 4-7, 2/day days 8-14, CET windows', () => {
    const l = loadWarmupPolicy(); if (!l.ok) throw new Error(l.error); const ig = l.policy.platforms.instagram!;
    expect(ig.quietDays.value).toBe(3); expect(ig.ramp.value.map(s => [s.fromDay, s.toDay, s.maxPostsPerDay])).toEqual([[4, 7, 1], [8, 14, 2], [15, 30, 3]]);
    expect(ig.windows.value[0]).toEqual({ from: '08:00', to: '10:00' });
  });
  it('every value carries an evidence status and a source', () => {
    const walk = (o: unknown, path: string, bad: string[]) => {
      if (o && typeof o === 'object' && 'value' in (o as object)) { const x = o as { status?: string; source?: string }; if (!x.status || !(EVIDENCE as readonly string[]).includes(x.status) || !x.source || x.source.length < 5) bad.push(path); return; }
      if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) if (!['schema', 'version', 'note'].includes(k)) walk(v, `${path}.${k}`, bad);
    };
    const bad: string[] = []; walk(raw(), '$', bad); expect(bad).toEqual([]);
  });
  it('invalid policies fail closed: bad ramp continuity, missing file', () => {
    const r = raw(); r.platforms.instagram.ramp.value[1].fromDay = 9; expect(parsePolicy(r).ok).toBe(false);
    const r2 = raw(); r2.platforms.tiktok.windows.value[0] = { from: '10:00', to: '09:00' }; expect(parsePolicy(r2).ok).toBe(false);
    const r3 = raw(); delete r3.slowdown; expect(parsePolicy(r3).ok).toBe(false);
    expect(loadWarmupPolicy('/nonexistent/warmup.json').ok).toBe(false);
  });
});
