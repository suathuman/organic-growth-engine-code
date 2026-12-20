/**
 * Initial visual benchmark specifications (Extension 002 §8): ≥100 distinct specs across product categories × creative scenarios ×
 * tasks. Each spec = a SceneSpec + the evaluation dimensions that decide pass/fail + a cost tier for progressive (cheap-first)
 * execution. These are SPECIFICATIONS, not results: nothing here has been generated (paid runs need an approved budget, B2).
 * Distinctness is enforced by test (unique ids and unique compiled prompts).
 */
import type { SceneSpec, Task } from './prompt-compiler.js';
import { get } from './visual-library.js';

export type Dimension = 'product_fidelity' | 'character_consistency' | 'human_anatomy' | 'motion_smoothness' | 'physical_plausibility' | 'temporal_flicker'
  | 'material_realism' | 'camera_lighting_continuity' | 'prompt_adherence' | 'audio_sync' | 'composition_aesthetic' | 'commercial_suitability';
export interface BenchmarkSpec { id: string; category: string; scenario: string; task: Task; costTier: 'image_low' | 'video_low' | 'video_mid'; spec: SceneSpec; dimensions: Dimension[]; machineChecks: string[] }

const CATEGORIES: { id: string; subject: string; preserve: string[]; material: string }[] = [
  { id: 'fashion', subject: 'a cropped knit cardigan', preserve: ['knit pattern', 'button count', 'exact colour'], material: 'fab.knit' },
  { id: 'footwear', subject: 'a white leather sneaker', preserve: ['sole shape', 'logo placement', 'lace count'], material: 'mat.specular_edge' },
  { id: 'cosmetics', subject: 'a frosted glass serum bottle with a dropper', preserve: ['label text', 'bottle shape', 'liquid colour'], material: 'mat.glass' },
  { id: 'fragrance', subject: 'a faceted perfume flacon', preserve: ['cap shape', 'label', 'glass facets'], material: 'mat.glass' },
  { id: 'electronics', subject: 'compact wireless earbuds in an open charging case', preserve: ['case shape', 'LED position', 'finish'], material: 'mat.metal' },
  { id: 'accessories', subject: 'a gold-tone chain bracelet', preserve: ['link geometry', 'clasp', 'tone'], material: 'mat.metal' },
  { id: 'home', subject: 'a ceramic table lamp with a linen shade', preserve: ['base glaze', 'shade shape', 'cable'], material: 'fab.drape' },
  { id: 'kitchen', subject: 'a matte black pour-over kettle', preserve: ['spout curve', 'handle', 'matte finish'], material: 'mat.metal' },
  { id: 'sports', subject: 'a reactive water-colour-changing jacket (claim requires real demo)', preserve: ['colour before change', 'zip', 'hood shape'], material: 'fab.flowing' },
];
type Scn = { id: string; task: Task; tier: BenchmarkSpec['costTier']; dims: Dimension[]; build: (c: (typeof CATEGORIES)[number]) => Partial<SceneSpec> };
const ref = (role: NonNullable<SceneSpec['references']>[number]['role'], n = 1) => ({ role, assetId: `fixture-${role}-${n}` });
const SCENARIOS: Scn[] = [
  { id: 'catalog_front', task: 'image', tier: 'image_low', dims: ['product_fidelity', 'material_realism', 'composition_aesthetic', 'prompt_adherence'],
    build: c => ({ subject: { kind: 'product', description: c.subject }, camera: { shot: 'centred product shot', angle: 'eye-level' }, lighting: { setup: get('light.soft_large').fragment, fill: 'bounce' }, style: { look: get('comm.clean_catalog').fragment } }) },
  { id: 'macro_detail', task: 'image', tier: 'image_low', dims: ['product_fidelity', 'material_realism', 'prompt_adherence'],
    build: c => ({ subject: { kind: 'product', description: `${c.subject}, ${get(c.material).fragment}` }, camera: { shot: 'macro close-up', lens: get('lens.macro').fragment }, lighting: { setup: get('light.hard_small').fragment, direction: 'a low side angle' } }) },
  { id: 'lowkey_hero', task: 'image', tier: 'image_low', dims: ['product_fidelity', 'composition_aesthetic', 'commercial_suitability'],
    build: c => ({ subject: { kind: 'product', description: c.subject }, camera: { shot: 'hero shot', angle: 'slightly low' }, lighting: { setup: get('light.lowkey').fragment, rim: true }, style: { look: get('comm.luxury_dark').fragment } }) },
  { id: 'ugc_in_hand', task: 'image', tier: 'image_low', dims: ['product_fidelity', 'human_anatomy', 'commercial_suitability'],
    build: c => ({ subject: { kind: 'person', description: `a person holding ${c.subject} towards the phone camera` }, camera: { shot: 'selfie framing' }, style: { look: get('ugc.raw').fragment }, realism: { skin: get('skin.unretouched').fragment } }) },
  { id: 'palette_lock', task: 'image', tier: 'image_low', dims: ['product_fidelity', 'prompt_adherence', 'composition_aesthetic'],
    build: c => ({ subject: { kind: 'product', description: c.subject }, camera: { shot: 'flat lay', angle: 'top-down' }, style: { look: get('col.hex_lock').fragment, palette: ['#E8E4DA', '#2B2B2B', '#4A5B70'] } }) },
  { id: 'turntable', task: 'image_to_video', tier: 'video_low', dims: ['product_fidelity', 'motion_smoothness', 'temporal_flicker', 'physical_plausibility'],
    build: () => ({ camera: { movement: 'stays locked off' }, beats: [{ text: 'the product turns slowly through 180 degrees on a rotating platform' }], references: [ref('first_frame')], constraints: { avoid: ['morphing', 'camera movement'] } }) },
  { id: 'dolly_reveal', task: 'image_to_video', tier: 'video_low', dims: ['product_fidelity', 'motion_smoothness', 'camera_lighting_continuity'],
    build: () => ({ camera: { movement: 'performs a slow dolly in on the subject' }, beats: [{ text: 'a soft highlight travels across the surface' }], references: [ref('first_frame')] }) },
  { id: 'hand_interaction', task: 'image_to_video', tier: 'video_mid', dims: ['product_fidelity', 'human_anatomy', 'physical_plausibility', 'motion_smoothness'],
    build: () => ({ camera: { movement: 'stays locked off' }, beats: [{ text: 'a hand enters, picks up the product and turns it to show the side' }], references: [ref('first_frame')], realism: { physics: get('move.cause_effect').fragment } }) },
  { id: 'seamless_loop', task: 'keyframe_animation', tier: 'video_mid', dims: ['product_fidelity', 'temporal_flicker', 'motion_smoothness', 'camera_lighting_continuity'],
    build: () => ({ camera: { movement: 'performs a slow orbit around the subject' }, beats: [{ text: 'gentle ambient motion around the product' }], references: [ref('first_frame')], output: { aspect: '9:16', durationS: 8, loop: true } }) },
  { id: 'ugc_t2v_review', task: 'text_to_video', tier: 'video_mid', dims: ['human_anatomy', 'character_consistency', 'audio_sync', 'commercial_suitability'],
    build: c => ({ subject: { kind: 'person', description: 'a woman in her late twenties with shoulder-length hair' }, camera: { shot: 'handheld medium', movement: 'moves with natural micro-shake' },
      beats: [{ text: `she shows ${c.subject} to the camera` }, { text: 'she smiles and points at one detail' }], scene: { location: 'a bright home interior', timeOfDay: 'morning' },
      audio: { dialogue: [{ speaker: 'The woman', line: 'Look at this detail up close.' }], ambient: ['quiet room tone'] } }) },
  { id: 'multi_ref_scene', task: 'multi_reference_edit', tier: 'image_low', dims: ['product_fidelity', 'character_consistency', 'camera_lighting_continuity'],
    build: () => ({ references: [ref('product'), ref('subject', 2), ref('location', 3)], scene: { location: 'the referenced location' }, camera: { shot: 'medium shot' }, lighting: { setup: get('light.window').fragment } }) },
  { id: 'repair_logo', task: 'defect_repair', tier: 'image_low', dims: ['product_fidelity', 'prompt_adherence'],
    build: () => ({ references: [ref('product')], defect: { category: 'logo distortion', region: 'front panel' } }) },
];

export function buildBenchmarks(): BenchmarkSpec[] {
  const out: BenchmarkSpec[] = [];
  for (const c of CATEGORIES) for (const s of SCENARIOS) {
    const b = s.build(c);
    const spec: SceneSpec = {
      schema: 'oge.scene.v1', task: s.task, intent: { objective: `${s.id.replace(/_/g, ' ')} benchmark for ${c.id}: ${c.subject}` }, productCategory: c.id,
      product: { productId: `bench-${c.id}`, revision: 1, mustPreserve: c.preserve }, output: { aspect: '9:16', ...(s.task === 'image' ? {} : { durationS: 8 }) }, ...b,
    } as SceneSpec;
    if (b.output) spec.output = b.output;
    const machineChecks = ['aspect_and_resolution', ...(s.task === 'image' || s.task === 'multi_reference_edit' || s.task === 'defect_repair' ? ['sharpness', 'exposure_clipping'] : ['temporal_flicker', 'scene_cuts_expected_0', 'duration']),
      ...(spec.style?.palette ? ['palette_distance'] : []), ...(spec.audio ? ['audio_present', 'speech_onset'] : [])];
    out.push({ id: `bm-${c.id}-${s.id}`, category: c.id, scenario: s.id, task: s.task, costTier: s.tier, spec, dimensions: s.dims, machineChecks });
  }
  return out;
}
