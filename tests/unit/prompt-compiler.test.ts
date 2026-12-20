/** Prompt Compiler 2.0 + visual library + benchmark specs: rule tests (synthetic — no generation is executed). */
import { describe, expect, it } from 'vitest';
import { compile, ROUTES, validateSpec, type SceneSpec } from '../../engines/creative-intelligence/prompt-compiler.js';
import { LIBRARY, search } from '../../engines/creative-intelligence/visual-library.js';
import { buildBenchmarks } from '../../engines/creative-intelligence/benchmarks.js';

const base = (over: Partial<SceneSpec> = {}): SceneSpec => ({ schema: 'oge.scene.v1', task: 'image_to_video', intent: { objective: 'reveal the product slowly' }, productCategory: 'cosmetics',
  subject: { kind: 'product', description: 'a frosted serum bottle', wardrobe: 'n/a' }, lighting: { setup: 'large soft key' }, style: { look: 'clean catalog' },
  camera: { movement: 'performs a slow dolly in' }, beats: [{ text: 'a highlight travels across the glass' }], references: [{ role: 'first_frame', assetId: 'a1' }],
  product: { productId: 'p', revision: 1, mustPreserve: ['label text'] }, constraints: { avoid: ['camera movement', 'morphing', 'text', 'lens flare'] }, output: { aspect: '9:16', durationS: 8 }, ...over });

describe('Prompt Compiler 2.0', () => {
  it('image→video compiles MOTION only: no wardrobe/lighting/style re-description; product preservation kept', () => {
    const c = compile(base(), 'veo-3.1', { dryRun: true });
    expect(c.prompt).toContain('The camera performs a slow dolly in'); expect(c.prompt).toContain('Keep the product exactly as in the reference: label text');
    expect(c.prompt).not.toMatch(/frosted serum|large soft key|clean catalog/); expect(c.warnings.join()).toMatch(/ignored on purpose/);
    expect(c.params).toMatchObject({ image: 'a1', aspectRatio: '9:16', durationSeconds: 8 });
  });
  it('negatives: Veo → negativePrompt field, no "no …" in text; Higgsfield → inline exclusions; Runway → positive phrasing, unknown dropped', () => {
    const v = compile(base(), 'veo-3.1', { dryRun: true });
    expect(v.params.negativePrompt).toBe('camera movement, morphing, text, lens flare'); expect(v.prompt).not.toMatch(/\bno\b/i);
    const h = compile(base(), 'higgsfield-cinema-4.0-api', { dryRun: true });
    expect(h.prompt).toMatch(/No camera movement, no morphing, no text, no lens flare\./); expect(h.prompt.startsWith('Start from @image_1.')).toBe(true);
    const r = compile(base(), 'runway-gen4.5', { dryRun: true });
    expect(r.prompt).toContain('The locked-off camera remains perfectly still.'); expect(r.prompt).toContain('Objects keep their exact shape throughout.');
    expect(r.dropped).toEqual(['avoid:lens flare']); expect(r.prompt).not.toMatch(/\bno\b/i);
  });
  it('unverified routes refuse production compilation (capability discovery first)', () => {
    expect(() => compile(base(), 'veo-3.1')).toThrow(/DOC_VERIFIED: capability not verified/);
    expect(ROUTES.every(r => r.status !== 'LIVE_VERIFIED' && r.status !== 'SANDBOX_VERIFIED')).toBe(true); // nothing exercised yet
  });
  it('Veo dialogue syntax: speaker says: line, quotes stripped; audio dropped on routes without audio', () => {
    const s = base({ task: 'text_to_video', references: [], audio: { dialogue: [{ speaker: 'The woman', line: '"It really works."' }], ambient: ['soft room tone'] } });
    expect(compile(s, 'veo-3.1', { dryRun: true }).prompt).toContain('The woman says: It really works.');
    expect(compile(s, 'runway-gen4.5', { dryRun: true }).dropped).toContain('audio (route has no audio)');
  });
  it('keyframe loop uses first frame as last frame; route without first/last control is refused', () => {
    const s = base({ task: 'keyframe_animation', output: { aspect: '9:16', durationS: 8, loop: true } });
    expect(compile(s, 'veo-3.1', { dryRun: true }).params).toMatchObject({ image: 'a1', lastFrame: 'a1' });
    expect(() => compile(s, 'runway-gen4.5', { dryRun: true })).toThrow(/does not support keyframe_animation|first\/last/);
  });
  it('spec validation: one focused moment (≤3 beats), HEX palette format, product must declare what to preserve, refs per task', () => {
    expect(validateSpec(base({ beats: [1, 2, 3, 4].map(i => ({ text: `b${i}` })) }))).toContain('one focused moment per clip: ≤3 beats');
    expect(validateSpec(base({ style: { palette: ['red'] } }))).toContain('style.palette (HEX #RRGGBB)');
    expect(validateSpec(base({ product: { productId: 'p', revision: 1, mustPreserve: [] } }))).toContain('product.mustPreserve (what must stay exact)');
    expect(validateSpec(base({ references: [] }))).toContain('image_to_video needs a first_frame reference');
    expect(() => compile(base({ references: Array.from({ length: 4 }, (_, i) => ({ role: 'subject' as const, assetId: `r${i}` })), task: 'multi_reference_edit' }), 'veo-3.1', { dryRun: true })).toThrow(/at most 3/);
  });
});

describe('visual library + benchmarks', () => {
  it('library: unique ids, every group populated, sources + status on every entry, fashion never implicit', () => {
    expect(new Set(LIBRARY.map(x => x.id)).size).toBe(LIBRARY.length);
    expect(new Set(LIBRARY.map(x => x.group)).size).toBe(18);
    for (const x of LIBRARY) { expect(x.source.length).toBeGreaterThan(2); expect(['documented', 'observed', 'hypothesis']).toContain(x.status); }
    expect(search({ group: 'fashion_editorial', category: 'electronics' })).toEqual([]);           // fashion styles don't leak into electronics
    expect(search({ group: 'lighting', category: 'electronics' }).length).toBeGreaterThan(5);
  });
  it('≥100 distinct benchmark specs across ≥9 categories; all compile (dry run) on a route supporting the task; distinct prompts', () => {
    const b = buildBenchmarks();
    expect(b.length).toBeGreaterThanOrEqual(100);
    expect(new Set(b.map(x => x.id)).size).toBe(b.length); expect(new Set(b.map(x => x.category)).size).toBeGreaterThanOrEqual(9);
    const prompts = b.map(x => compile(x.spec, 'dry-run', { dryRun: true }).prompt);
    expect(new Set(prompts).size).toBe(prompts.length);
    for (const x of b) { expect(validateSpec(x.spec)).toEqual([]); expect(x.dimensions.length).toBeGreaterThan(1); }
    expect(b.filter(x => x.costTier === 'image_low').length).toBeGreaterThan(40); // cheap-first progression
  });
});
