/**
 * Visual Intelligence library v1 (Extension 002 §5). Structured, searchable, versioned building blocks in OUR OWN wording.
 * Every entry names its source and evidence status:
 *  - 'documented'  = stated in official vendor/craft docs (docs/research/visual-generation-research.md)
 *  - 'observed'    = seen working in the Ai MODA corpus review (docs/research/ai-moda-corpus.md) — not yet benchmarked by OGE
 *  - 'hypothesis'  = craft knowledge, to be benchmarked
 * `categories` lists product categories the entry suits; ['any'] = category-neutral. Fashion is never an implicit default.
 * Status only moves to 'benchmarked' through the Prompt Learning Lab with recorded runs.
 */
export const LIBRARY_VERSION = 'visual-library.v1';
export type Status = 'documented' | 'observed' | 'hypothesis' | 'benchmarked';
export type Group = 'camera' | 'lens' | 'lighting' | 'exposure_texture' | 'skin' | 'movement_anatomy' | 'fabric_material' | 'color' | 'fashion_editorial'
  | 'premium_commercial' | 'smartphone_ugc' | 'product_demo' | 'consistency' | 'environment' | 'camera_motion' | 'transition' | 'audio' | 'defect_repair';
export interface Entry { id: string; group: Group; label: string; fragment: string; categories: string[]; tasks: string[]; source: string; status: Status }

const G = 'google video prompt guide', R = 'runway prompting guide', H = 'higgsfield blogs/help', A = 'ARRI lighting handbook 4th ed.', M = 'Ai MODA corpus';
const ALL = ['any'];
const IMG = ['image', 'multi_reference_edit'], VID = ['image_to_video', 'text_to_video', 'keyframe_animation'], BOTH = [...IMG, ...VID];
const e = (id: string, group: Group, label: string, fragment: string, source: string, status: Status, categories = ALL, tasks = BOTH): Entry => ({ id, group, label, fragment, categories, tasks, source, status });

export const LIBRARY: Entry[] = [
  // camera / framing
  e('cam.ecu', 'camera', 'extreme close-up', 'extreme close-up', G, 'documented'), e('cam.cu', 'camera', 'close-up', 'close-up', G, 'documented'),
  e('cam.ms', 'camera', 'medium shot', 'medium shot', G, 'documented'), e('cam.full', 'camera', 'full shot', 'full-length shot showing the whole subject', G, 'documented'),
  e('cam.wide', 'camera', 'wide establishing', 'wide establishing shot', G, 'documented'), e('cam.ots', 'camera', 'over-the-shoulder', 'over-the-shoulder shot', G, 'documented'),
  e('cam.pov', 'camera', 'point of view', 'first-person point-of-view shot', G, 'documented'), e('cam.low', 'camera', 'low angle', 'low-angle shot looking up', G, 'documented'),
  e('cam.high', 'camera', 'high angle', 'high-angle shot looking down', G, 'documented'), e('cam.top', 'camera', 'top-down', "bird's-eye top-down view", G, 'documented'),
  e('cam.dutch', 'camera', 'dutch angle', 'slightly canted dutch angle', G, 'documented'), e('cam.aerial45', 'camera', 'aerial diagonal', 'aerial view at a 45-degree diagonal, subject small in a vast landscape', M + ' #249', 'observed'),
  e('cam.twoshot', 'camera', 'two-shot', 'two-shot framing both subjects', H, 'documented'),
  // lens / optics
  e('lens.85', 'lens', '85mm portrait', '85mm lens, intimate compression', H, 'documented'), e('lens.35_50', 'lens', '35–50mm handheld', '35mm lens, natural perspective', H, 'documented'),
  e('lens.tele', 'lens', 'telephoto', 'telephoto lens compressing the background', G, 'documented'), e('lens.wide', 'lens', 'wide angle', 'wide-angle lens', G, 'documented'),
  e('lens.shallow', 'lens', 'shallow depth of field', 'shallow depth of field, soft background bokeh', G, 'documented'), e('lens.deep', 'lens', 'deep focus', 'deep focus, everything sharp', A, 'documented'),
  e('lens.anamorphic', 'lens', 'anamorphic', 'anamorphic lens with oval bokeh and horizontal flare', H, 'documented'), e('lens.macro', 'lens', 'macro', 'macro lens, fine surface detail', 'craft', 'hypothesis'),
  e('lens.rackfocus', 'lens', 'rack focus', 'rack focus from foreground to subject', G, 'documented', ALL, VID),
  // lighting (ARRI vocabulary: size → softness, fill = mood, separation, colour temperature)
  e('light.soft_large', 'lighting', 'large soft key', 'large diffused key light, soft shadow edges', A, 'documented'), e('light.hard_small', 'lighting', 'small hard key', 'small hard key light, crisp shadow edges', A, 'documented'),
  e('light.lowkey', 'lighting', 'low key', 'minimal fill, deep sculpted shadows', A, 'documented'), e('light.highkey', 'lighting', 'high key', 'high-key lighting with soft bounce fill, bright clean background', A, 'documented'),
  e('light.rim', 'lighting', 'rim separation', 'rim light separating the subject from the background', A, 'documented'), e('light.window', 'lighting', 'window light', 'soft window light from the side', H, 'documented'),
  e('light.contrejour', 'lighting', 'contre-jour', 'backlit contre-jour glow around the subject', H, 'documented'), e('light.practicals', 'lighting', 'practicals', 'motivated practical lamps in frame', H, 'documented'),
  e('light.goldenhour', 'lighting', 'golden hour', 'low warm golden-hour sun', G, 'documented'), e('light.overcast', 'lighting', 'overcast', 'even overcast daylight', G, 'documented'),
  e('light.directflash', 'lighting', 'direct flash', 'on-camera direct flash with hard drop shadow', M + ' #1237', 'observed'),
  e('light.tungsten', 'lighting', 'tungsten', '3200K warm tungsten light', A, 'documented'), e('light.daylight', 'lighting', 'daylight', '5600K daylight-balanced light', A, 'documented'),
  e('light.mixed', 'lighting', 'mixed colour temperature', 'mixed warm and cool colour temperatures', A, 'documented'),
  e('light.product_gloss', 'lighting', 'glossy product', 'large softbox reflection on the glossy surface with a white bounce card', A, 'documented', ['electronics', 'cosmetics', 'fragrance', 'accessories', 'home'], IMG),
  // exposure / texture
  e('tex.grain35', 'exposure_texture', '35mm film', 'shot on 35mm film, natural grain, slightly faded colour', M + ' #1250', 'observed'), e('tex.digital_clean', 'exposure_texture', 'clean digital', 'clean high-resolution digital capture', 'craft', 'hypothesis'),
  e('tex.halation', 'exposure_texture', 'halation', 'gentle highlight halation', H, 'documented'), e('tex.sunbleached', 'exposure_texture', 'sun-bleached', 'sun-bleached muted colours', M + ' #1250', 'observed'),
  e('tex.motionblur180', 'exposure_texture', '180° shutter', 'natural motion blur from a 180-degree shutter', H, 'documented', ALL, VID),
  // skin
  e('skin.unretouched', 'skin', 'un-retouched skin', 'natural un-retouched skin with visible pores', M + ' #1250/#1252', 'observed', ALL, BOTH), e('skin.sunmodeled', 'skin', 'sun-modeled skin', 'natural sun-modeled skin, no glamour smoothing', H, 'documented'),
  e('skin.dewy', 'skin', 'dewy skin', 'healthy dewy skin with soft specular highlights', 'craft', 'hypothesis', ['cosmetics', 'any']),
  // movement / anatomy
  e('move.cause_effect', 'movement_anatomy', 'cause and effect', 'describe the physical cause and its visible effect', H, 'documented', ALL, VID),
  e('move.weight_shift', 'movement_anatomy', 'weight transfer', 'weight shifting forward into the first step', H, 'documented', ALL, VID), e('move.inertia', 'movement_anatomy', 'real inertia', 'real inertia and force', H, 'documented', ALL, VID),
  e('move.natural_pace', 'movement_anatomy', 'natural pace', 'unhurried, natural walking pace', M + ' #335', 'observed', ALL, VID),
  e('move.hands', 'movement_anatomy', 'hands', 'natural, well-formed hands with five fingers', 'craft', 'hypothesis'),
  // fabric / material
  e('fab.drape', 'fabric_material', 'fabric drape', 'realistic fabric drape and weight', M + ' #993', 'observed', ['fashion', 'home']), e('fab.knit', 'fabric_material', 'knit texture', 'visible knit texture and stitches', M + ' #779', 'observed', ['fashion']),
  e('fab.denim', 'fabric_material', 'denim', 'realistic denim twill, folds and rivets', M + ' #993', 'observed', ['fashion']), e('fab.flowing', 'fabric_material', 'flowing fabric', 'light fabric flowing with the movement', M + ' #249/#617', 'observed', ['fashion'], VID),
  e('mat.metal', 'fabric_material', 'brushed metal', 'brushed metal with soft anisotropic highlights', 'craft', 'hypothesis', ['electronics', 'accessories', 'home']),
  e('mat.glass', 'fabric_material', 'glass', 'clear glass with accurate refraction and reflections', 'craft', 'hypothesis', ['fragrance', 'cosmetics', 'home']),
  e('mat.cream', 'fabric_material', 'cream texture', 'thick cream texture holding peaks', 'craft', 'hypothesis', ['cosmetics']),
  e('mat.specular_edge', 'fabric_material', 'specular edge', 'specular highlights revealing surface texture', A, 'documented'),
  // colour
  e('col.hex_lock', 'color', 'palette lock', 'colour palette limited to the listed HEX values', M + ' #1250/#1252', 'observed'), e('col.pastel', 'color', 'pastel', 'soft pastel palette', M + ' #497', 'observed'),
  e('col.saturated_primary', 'color', 'primary pop', 'saturated primary colours', M + ' #1252', 'observed'), e('col.monochrome', 'color', 'monochrome', 'tonal monochrome palette', 'craft', 'hypothesis'),
  // fashion editorial (scoped to fashion only)
  e('fash.90s_flash', 'fashion_editorial', '90s flash editorial', '90s magazine editorial, direct flash, pastel studio backdrop', M + ' #1237', 'observed', ['fashion']),
  e('fash.film_editorial', 'fashion_editorial', 'film editorial', 'candid film editorial outdoors', M + ' #1250', 'observed', ['fashion']), e('fash.60s_mod', 'fashion_editorial', '60s mod', '60s mod studio set, playful pose', M + ' #1252', 'observed', ['fashion']),
  e('fash.studio_black', 'fashion_editorial', 'black studio', 'black studio background, even soft light on the garment', M + ' #617', 'observed', ['fashion']),
  // premium commercial
  e('comm.hero_product', 'premium_commercial', 'hero product', 'centred hero product on a seamless backdrop, controlled reflections', 'craft', 'hypothesis', ['any'], IMG),
  e('comm.luxury_dark', 'premium_commercial', 'luxury dark', 'dark luxurious set, single hard key, rich blacks', A, 'hypothesis'), e('comm.clean_catalog', 'premium_commercial', 'clean catalog', 'clean catalog look, grey studio background, soft even light', M + ' #779', 'observed', ['any'], IMG),
  // smartphone UGC
  e('ugc.handheld', 'smartphone_ugc', 'handheld phone', 'handheld smartphone footage with natural micro-shake', R, 'documented', ALL, VID), e('ugc.selfie', 'smartphone_ugc', 'selfie talking head', 'front-camera selfie framing, arm-length distance', 'craft', 'hypothesis'),
  e('ugc.raw', 'smartphone_ugc', 'raw realism', 'raw low-budget realism, observational feel', R, 'documented'), e('ugc.mixed_indoor', 'smartphone_ugc', 'indoor mixed light', 'indoor mixed light from window and lamp', 'craft', 'hypothesis'),
  // product demo
  e('demo.turntable', 'product_demo', 'turntable', 'product on a slowly rotating platform, locked-off camera', M + ' #404', 'observed', ['any'], VID),
  e('demo.ghost_front', 'product_demo', 'ghost mannequin front', 'garment on an invisible mannequin, front view, natural volume', M + ' #779/#993', 'observed', ['fashion'], IMG),
  e('demo.ghost_back', 'product_demo', 'ghost mannequin back', 'garment on an invisible mannequin, back view', M + ' #779/#993', 'observed', ['fashion'], IMG),
  e('demo.flatlay', 'product_demo', 'flat lay', 'symmetrical flat lay from directly above, even light', M + ' #779/#993', 'observed', ['fashion', 'accessories', 'cosmetics'], IMG),
  e('demo.macro_detail', 'product_demo', 'macro detail', 'macro detail of material, stitching or logo', M + ' #779', 'observed', ['any'], IMG),
  e('demo.before_after', 'product_demo', 'before/after', 'side-by-side before and after on the same subject', 'craft', 'hypothesis', ['cosmetics', 'home']),
  e('demo.real_effect', 'product_demo', 'real effect demo', 'the product effect shown on real footage only (never simulated)', 'spec §8 product truth', 'documented', ['any'], VID),
  // consistency
  e('cons.lock_subject', 'consistency', 'locked subject', 'the same subject, same framing, static camera', M + ' #649', 'observed', ALL, VID),
  e('cons.character_sheet', 'consistency', 'character sheet', 'character sheet: front, side and back views', H, 'documented', ALL, IMG),
  e('cons.reuse_description', 'consistency', 'reuse description', 'repeat the identical character description in every scene', G, 'documented', ALL, ['text_to_video']),
  e('cons.same_seed', 'consistency', 'same seed', 'reuse the seed across scenes', G, 'documented', ALL, ['text_to_video']),
  // environment
  e('env.seamless', 'environment', 'seamless studio', 'seamless studio sweep', 'craft', 'hypothesis'), e('env.coast', 'environment', 'coastline', 'wet sandy cove with soft waves', M + ' #249', 'observed'),
  e('env.urban_night', 'environment', 'urban night', 'city street at night with reflections', M + ' #497', 'observed'), e('env.snow_resort', 'environment', 'snow resort', 'bright snowy mountain resort', M + ' #335', 'observed'),
  e('env.kitchen', 'environment', 'home kitchen', 'lived-in home kitchen counter', 'craft', 'hypothesis', ['home', 'kitchen', 'cosmetics']),
  // camera motion
  e('mot.static', 'camera_motion', 'locked-off', 'the locked-off camera remains perfectly still', R, 'documented', ALL, VID), e('mot.dolly_in', 'camera_motion', 'dolly in', 'slow dolly in on the subject', G, 'documented', ALL, VID),
  e('mot.orbit', 'camera_motion', 'orbit', 'slow orbit around the subject', H, 'documented', ALL, VID), e('mot.tracking', 'camera_motion', 'tracking', 'smooth side tracking alongside the subject', M + ' #335', 'observed', ALL, VID),
  e('mot.pan', 'camera_motion', 'pan', 'slow pan across the scene', G, 'documented', ALL, VID), e('mot.crane', 'camera_motion', 'crane', 'crane up revealing the location', G, 'documented', ALL, VID),
  e('mot.handheld', 'camera_motion', 'handheld', 'handheld camera with natural shake', R, 'documented', ALL, VID), e('mot.whip', 'camera_motion', 'whip pan', 'fast whip pan', G, 'documented', ALL, VID),
  // transitions / morph / loop
  e('tr.loop_chain', 'transition', 'loop by frame chaining', 'second clip starts on the first clip’s last frame and ends on its first frame', M + ' #335', 'observed', ALL, ['keyframe_animation']),
  e('tr.morph_outfit', 'transition', 'outfit morph', 'subject and camera frozen; only the outfit transforms in one continuous shot', M + ' #649', 'observed', ['fashion'], VID),
  e('tr.morph_background', 'transition', 'background morph', 'subject frozen in the centre while the backgrounds flow from one place to the next', M + ' #649', 'observed', ALL, VID),
  e('tr.morph_spin', 'transition', 'spin morph', 'subject spins 360 degrees and transforms at mid-rotation', M + ' #649', 'observed', ['fashion', 'accessories'], VID),
  e('tr.fast_dissolve', 'transition', 'fast dissolve', 'one-second dissolve between two looks, same framing', M + ' #649', 'observed', ALL, VID),
  e('tr.medium_morph', 'transition', 'medium morph', 'the first look dissolves into smoke or particles and reassembles as the second', M + ' #649', 'observed', ALL, VID),
  e('tr.continuous', 'transition', 'no cuts', 'continuous, seamless shot', R, 'documented', ALL, VID),
  // audio
  e('aud.dialogue', 'audio', 'dialogue line', '<speaker> says: <line> (no quotes)', G, 'documented', ALL, ['audio', 'text_to_video', 'image_to_video']),
  e('aud.ambient_city', 'audio', 'city ambience', 'distant city traffic and soft sirens', G, 'documented', ALL, ['audio']), e('aud.ambient_room', 'audio', 'room tone', 'quiet room tone with a soft hum', G, 'documented', ALL, ['audio']),
  e('aud.foley_fabric', 'audio', 'fabric foley', 'soft rustle of fabric with each movement', 'craft', 'hypothesis', ['fashion'], ['audio']),
  e('aud.asmr_product', 'audio', 'product ASMR', 'close crisp sounds of the product being handled', 'craft', 'hypothesis', ['cosmetics', 'electronics', 'kitchen'], ['audio']),
  // defect repair (targets for task=defect_repair)
  e('fix.hands', 'defect_repair', 'hands', 'repair only the hands: five natural fingers, correct joints', 'craft', 'hypothesis', ALL, ['defect_repair']),
  e('fix.fused_bodies', 'defect_repair', 'fused bodies', 'separate the merged bodies; each figure keeps its own complete anatomy', M + ' #335 defect', 'observed', ALL, ['defect_repair']),
  e('fix.missing_garment', 'defect_repair', 'missing garment', 'add the required garment exactly as in the product reference', M + ' #1250 defect', 'observed', ['fashion'], ['defect_repair']),
  e('fix.text_artifact', 'defect_repair', 'text artifact', 'restore the product lettering exactly as in the reference', 'craft', 'hypothesis', ALL, ['defect_repair']),
  e('fix.flicker', 'defect_repair', 'temporal flicker', 'stabilise brightness between frames', 'VBench temporal_flickering', 'documented', ALL, ['defect_repair']),
  e('fix.logo_distortion', 'defect_repair', 'logo distortion', 'restore the logo geometry from the reference', 'craft', 'hypothesis', ALL, ['defect_repair']),
  // Ai MODA full-corpus synthesis (Directive 003 §4) — observed mechanisms + guards
  e('cons.hero_frame_edits', 'consistency', 'hero frame → edits', 'derive every frame of the series from one approved hero image by edit instructions', M + ' #395/#405/#509/#710', 'observed', ALL, IMG),
  e('cons.one_change_per_pass', 'consistency', 'locked reference, one change', 'keep everything identical to the reference and change exactly one element', M + ' #1140/#1156', 'observed', ALL, IMG),
  e('comp.scene_in_parts', 'consistency', 'scene in parts', 'build set and hero object first, add the subject from a clean cut-out, then one accent prop', M + ' #140', 'observed', ALL, IMG),
  e('demo.static_product_world_moves', 'product_demo', 'static product, moving world', 'the product stays perfectly still and sharp while only the surroundings move', M + ' #84/#794/#1062', 'observed', ['any'], VID),
  e('demo.cutout_first', 'product_demo', 'cut-out first', 'isolate the real product on clean white before any try-on or composite', M + ' #325/#462', 'observed', ['any'], IMG),
  e('tr.keyframe_pairs', 'transition', 'keyframe pairs', 'animate consecutive stills as first/last-frame pairs; trim the duplicated join frame', M + ' #249/#536/#649', 'observed', ALL, ['keyframe_animation']),
  e('col.product_colour_world', 'color', 'product colour world', 'backdrop, styling and props in the product packaging colour against a muted setting', M + ' #764/#936', 'observed', ['any'], IMG),
  e('light.backlit_product_glow', 'lighting', 'backlit product glow', 'backlit silhouette where the translucent product is the only lit, detailed element', M + ' #945', 'observed', ['cosmetics', 'fragrance', 'home'], IMG),
  e('fix.brand_text_in_post', 'defect_repair', 'brand text in post', 'never render brand text with the generator; composite the real logo/label in post-production', M + ' failure synthesis', 'observed', ALL, ['defect_repair']),
  e('fix.product_drift', 'defect_repair', 'product drift', 're-run with the real product reference set attached and the product region locked', M + ' failure synthesis', 'observed', ALL, ['defect_repair']),
];

export function search(q: { group?: Group; category?: string; task?: string; text?: string; status?: Status[] }): Entry[] {
  return LIBRARY.filter(x => (!q.group || x.group === q.group) && (!q.category || x.categories.includes('any') || x.categories.includes(q.category))
    && (!q.task || x.tasks.includes(q.task)) && (!q.status || q.status.includes(x.status))
    && (!q.text || `${x.label} ${x.fragment}`.toLowerCase().includes(q.text.toLowerCase())));
}
export function get(id: string): Entry { const x = LIBRARY.find(y => y.id === id); if (!x) throw new Error(`unknown library entry ${id}`); return x; }
