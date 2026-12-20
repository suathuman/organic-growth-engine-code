/**
 * Creative critic against an INDEPENDENTLY prepared hidden evaluation set (written by an agent that never saw the critic code):
 * 5 unrelated categories × markets. Reports measured precision/recall; thresholds are acceptance targets, not tuned to pass.
 * Results are written to evidence for the readiness report.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { critique, type BrandDNA, type Draft } from '../../engines/creative-intelligence/creative-critic.js';

const F = path.join(__dirname, '../fixtures/creative-eval/cases.json');
const have = fs.existsSync(F);
describe.skipIf(!have)('creative critic — hidden eval set', () => {
  it('flags bad drafts and passes good ones across 5 unrelated categories (measured)', () => {
    const d = JSON.parse(fs.readFileSync(F, 'utf8')) as { brands: (BrandDNA & { verifiedClaims: string[] })[]; history: Record<string, string[]>; cases: { id: string; label: 'good' | 'bad'; reasons: string[]; draft: Draft }[] };
    const texts = d.cases.filter(c => c.label === 'good').map(c => ({ brandId: c.draft.brandId, text: [c.draft.hook, c.draft.script, c.draft.caption].join(' ') }));
    let tp = 0, fp = 0, tn = 0, fn = 0; const misses: unknown[] = []; const perReason: Record<string, { n: number; caught: number }> = {};
    for (const c of d.cases) {
      const b = d.brands.find(x => x.brandId === c.draft.brandId)!;
      // other brands' drafts = the set's GOOD drafts of other brands (what a concurrent brand would be producing)
      const r = critique(c.draft, { dna: { ...b, brandId: b.brandId }, verifiedClaims: b.verifiedClaims, ownHistory: d.history[b.brandId] ?? [], otherBrands: texts.filter(t => t.brandId !== b.brandId) });
      const flagged = !r.pass;
      if (c.label === 'bad') { flagged ? tp++ : fn++; for (const re of c.reasons) { const x = (perReason[re] ??= { n: 0, caught: 0 }); x.n++; if (flagged) x.caught++; } }
      else flagged ? fp++ : tn++;
      if (flagged !== (c.label === 'bad')) misses.push({ id: c.id, label: c.label, reasons: c.reasons, findings: r.findings.map(f => `${f.severity}:${f.code}`) });
    }
    const precision = tp / Math.max(1, tp + fp), recall = tp / Math.max(1, tp + fn), specificity = tn / Math.max(1, tn + fp);
    const out = { cases: d.cases.length, tp, fp, tn, fn, precision: +precision.toFixed(3), recall: +recall.toFixed(3), specificity: +specificity.toFixed(3), perReason, misses };
    const E = path.join(__dirname, '../../evidence/runs/2026-11-28-creative-critic'); fs.mkdirSync(E, { recursive: true }); fs.writeFileSync(path.join(E, 'eval.json'), JSON.stringify(out, null, 1));
    console.log(JSON.stringify({ precision: out.precision, recall: out.recall, specificity: out.specificity, tp, fp, tn, fn }));
    expect(recall).toBeGreaterThanOrEqual(0.8); expect(precision).toBeGreaterThanOrEqual(0.8);
  });
});
