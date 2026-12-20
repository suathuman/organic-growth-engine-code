/**
 * Prompt Compiler 2.0 (Extension 002 §7). Creative intent lives in a provider-neutral SceneSpec; per-route compilers turn it into
 * provider prompt text + API parameters. Rules come from docs/research/visual-generation-research.md:
 *  - image→video: describe MOTION only, refer to "the subject"; never re-describe the image (Google [GUIDE], Runway [GUIDE]).
 *  - negatives: Veo → `negativePrompt` field with nouns (no "no …" in text); Higgsfield → explicit inline exclusions;
 *    Runway → no negatives: translate known constraints into positive phrasing, report the rest as dropped.
 *  - Veo dialogue: `<speaker> says: <line>` without quotes; audio in separate sentences.
 *  - one focused moment per clip; sequences as "X, then Y" (or timestamped beats where the route supports it).
 * A route compiles for production only if its capability status is SANDBOX/LIVE verified; otherwise only `dryRun` is allowed.
 */
export type Task = 'image' | 'image_to_video' | 'text_to_video' | 'multi_reference_edit' | 'keyframe_animation' | 'audio' | 'defect_repair';
export type Aspect = '9:16' | '16:9' | '1:1' | '4:5';
export interface Beat { t0?: number; t1?: number; text: string; camera?: string }
export interface SceneSpec {
  schema: 'oge.scene.v1';
  task: Task;
  intent: { objective: string; mood?: string };
  productCategory: string;                 // any category; fashion is NOT a default
  subject?: { kind: 'person' | 'product' | 'animal' | 'none'; description: string; wardrobe?: string };
  product?: { productId: string; revision: number; mustPreserve: string[] };
  beats?: Beat[];                          // actions in order
  scene?: { location: string; timeOfDay?: string; weather?: string; atmosphere?: string };
  camera?: { shot?: string; angle?: string; movement?: string; lens?: string; aperture?: string; body?: string };
  lighting?: { setup?: string; quality?: 'hard' | 'soft'; direction?: string; colorTempK?: number; fill?: 'none' | 'minimal' | 'bounce'; rim?: boolean };
  style?: { look?: string; filmStock?: string; grain?: boolean; palette?: string[] };
  realism?: { skin?: string; fabric?: string; physics?: string };
  audio?: { dialogue?: { speaker: string; line: string }[]; sfx?: string[]; ambient?: string[]; music?: string };
  references?: { role: 'first_frame' | 'last_frame' | 'subject' | 'product' | 'style' | 'location'; assetId: string }[];
  defect?: { category: string; region?: string };
  constraints?: { avoid?: string[]; mustInclude?: string[] };
  output: { aspect: Aspect; durationS?: number; resolution?: '720p' | '1080p' | '4k'; loop?: boolean };
}
export interface Route {
  id: string; provider: 'google_veo' | 'runway' | 'higgsfield' | 'dry_run'; model: string; tasks: Task[];
  negative: 'field' | 'inline_exclusion' | 'positive_only';
  refTags: 'none' | 'at_image_n' | 'param';           // how references are addressed
  maxRefs: number; firstLastFrame: boolean; timestampedBeats: boolean; audio: boolean;
  durations: number[]; aspects: Aspect[];
  status: 'DESIGNED' | 'DOC_VERIFIED' | 'SANDBOX_VERIFIED' | 'LIVE_VERIFIED';
  source: string;
}
export interface Compiled { routeId: string; task: Task; prompt: string; params: Record<string, unknown>; warnings: string[]; dropped: string[]; productionAllowed: boolean }

/** Capability registry. DOC_VERIFIED = from official docs, never exercised by OGE → dry-run only until a sandbox run proves it. */
export const ROUTES: Route[] = [
  { id: 'veo-3.1', provider: 'google_veo', model: 'veo-3.1-generate-001', tasks: ['image_to_video', 'text_to_video', 'keyframe_animation', 'multi_reference_edit', 'audio'],
    negative: 'field', refTags: 'param', maxRefs: 3, firstLastFrame: true, timestampedBeats: false, audio: true, durations: [4, 6, 8], aspects: ['16:9', '9:16'],
    status: 'DOC_VERIFIED', source: 'docs.cloud.google.com …/models/video/* (research §A)' },
  { id: 'runway-gen4.5', provider: 'runway', model: 'gen-4.5', tasks: ['image_to_video', 'text_to_video', 'keyframe_animation'],
    negative: 'positive_only', refTags: 'none', maxRefs: 1, firstLastFrame: false, timestampedBeats: true, audio: false, durations: [5, 10], aspects: ['16:9', '9:16', '1:1'],
    status: 'DOC_VERIFIED', source: 'academy.runwayml.com prompting guide (research §A)' },
  { id: 'higgsfield-cinema-4.0-api', provider: 'higgsfield', model: 'higgsfield/cinema-studio/4.0', tasks: ['image_to_video', 'text_to_video', 'multi_reference_edit', 'keyframe_animation'],
    negative: 'inline_exclusion', refTags: 'at_image_n', maxRefs: 30, firstLastFrame: true, timestampedBeats: true, audio: true, durations: [4, 8, 15, 30], aspects: ['16:9', '9:16'],
    status: 'DESIGNED', source: 'Cinema Studio 4.0 guide names the API route; presets/camera params as API fields undocumented (research §B, F1)' },
  { id: 'higgsfield-image', provider: 'higgsfield', model: 'soul-2 / image models via api.higgsfield.ai', tasks: ['image', 'multi_reference_edit', 'defect_repair'],
    negative: 'inline_exclusion', refTags: 'at_image_n', maxRefs: 14, firstLastFrame: false, timestampedBeats: false, audio: false, durations: [], aspects: ['9:16', '4:5', '1:1', '16:9'],
    status: 'DESIGNED', source: 'Higgsfield API help page (catalog); B2 (API key/credits) pending' },
  { id: 'dry-run', provider: 'dry_run', model: 'none', tasks: ['image', 'image_to_video', 'text_to_video', 'multi_reference_edit', 'keyframe_animation', 'audio', 'defect_repair'],
    negative: 'field', refTags: 'param', maxRefs: 50, firstLastFrame: true, timestampedBeats: true, audio: true, durations: [4, 5, 6, 8, 10, 15, 30], aspects: ['9:16', '16:9', '1:1', '4:5'],
    status: 'DESIGNED', source: 'internal: compiles everything, produces nothing' },
];

/** Known negative constraints → positive phrasing (for routes that ignore/penalize negation). */
const POSITIVE: Record<string, string> = {
  'camera movement': 'The locked-off camera remains perfectly still.', 'camera motion': 'The locked-off camera remains perfectly still.',
  cuts: 'Continuous, seamless shot.', 'scene cuts': 'Continuous, seamless shot.', text: 'Clean frame without any lettering.',
  'extra limbs': 'Anatomically correct body with natural proportions.', 'distorted hands': 'Natural, well-formed hands.',
  morphing: 'Objects keep their exact shape throughout.', watermark: 'Clean frame without any lettering.', logos: 'Clean frame without any lettering.',
};
const HEX = /^#[0-9A-Fa-f]{6}$/;

export function validateSpec(s: SceneSpec): string[] {
  const e: string[] = [];
  if (s?.schema !== 'oge.scene.v1') return ['schema'];
  if (!s.intent?.objective || s.intent.objective.trim().length < 5) e.push('intent.objective');
  if (!s.productCategory) e.push('productCategory');
  if (!s.output || !['9:16', '16:9', '1:1', '4:5'].includes(s.output.aspect)) e.push('output.aspect');
  if (s.style?.palette?.some(h => !HEX.test(h))) e.push('style.palette (HEX #RRGGBB)');
  const refs = s.references ?? [];
  if (s.task === 'image_to_video' && !refs.some(r => r.role === 'first_frame')) e.push('image_to_video needs a first_frame reference');
  if (s.task === 'keyframe_animation' && !(refs.some(r => r.role === 'first_frame') && (refs.some(r => r.role === 'last_frame') || s.output.loop))) e.push('keyframe_animation needs first + last frame (or loop)');
  if (s.task === 'multi_reference_edit' && refs.length < 1) e.push('multi_reference_edit needs references');
  if (s.task === 'defect_repair' && (!s.defect || !refs.length)) e.push('defect_repair needs defect + source reference');
  if (s.task === 'audio' && !s.audio) e.push('audio task needs audio');
  if (['image_to_video', 'text_to_video', 'keyframe_animation'].includes(s.task) && (s.beats?.length ?? 0) > 3) e.push('one focused moment per clip: ≤3 beats');
  if (s.product && (!s.product.mustPreserve || s.product.mustPreserve.length === 0)) e.push('product.mustPreserve (what must stay exact)');
  return e;
}

const sentence = (x?: string) => (x && x.trim() ? (/[.!?]$/.test(x.trim()) ? x.trim() : `${x.trim()}.`) : '');
const join = (...xs: (string | undefined | false)[]) => xs.filter(Boolean).map(x => sentence(x as string)).filter(Boolean).join(' ');

function cameraText(s: SceneSpec): string {
  const c = s.camera ?? {};
  return join([c.shot, c.angle && `${c.angle} angle`].filter(Boolean).join(', ') || undefined, c.lens && `${c.lens} lens`, c.aperture && `aperture ${c.aperture}`, c.body && `shot on ${c.body}`);
}
function lightText(s: SceneSpec): string {
  const l = s.lighting; if (!l) return '';
  const fill = l.fill === 'none' ? 'no fill, deep dramatic shadows' : l.fill === 'minimal' ? 'minimal fill, sculpted shadows' : l.fill === 'bounce' ? 'soft bounce fill' : '';
  return join([l.setup, l.quality && `${l.quality} light`, l.direction && `from ${l.direction}`].filter(Boolean).join(' ') || undefined,
    fill || undefined, l.rim ? 'rim light separating the subject from the background' : undefined, l.colorTempK ? `${l.colorTempK}K colour temperature` : undefined);
}
function styleText(s: SceneSpec): string {
  const st = s.style ?? {}, r = s.realism ?? {};
  return join(st.look, st.filmStock && `${st.filmStock} look`, st.grain ? 'fine natural film grain' : undefined, st.palette?.length ? `colour palette limited to ${st.palette.join(', ')}` : undefined,
    r.skin, r.fabric, r.physics);
}
function beatsText(s: SceneSpec, route: Route): string {
  const b = s.beats ?? []; if (!b.length) return '';
  if (route.timestampedBeats && b.every(x => x.t0 !== undefined)) return b.map(x => `[${x.t0}-${x.t1 ?? ''}s] ${sentence(x.text)}${x.camera ? ` ${sentence(x.camera)}` : ''}`).join(' ');
  return sentence(b.map((x, i) => (i === 0 ? x.text : `then ${x.text}`)).join(', '));
}
function refTag(route: Route, i: number) { return route.refTags === 'at_image_n' ? `@image_${i + 1}` : `reference ${i + 1}`; }
function audioText(s: SceneSpec, route: Route): string {
  const a = s.audio; if (!a || !route.audio) return '';
  const lines = (a.dialogue ?? []).map(d => `${d.speaker} says: ${d.line.replace(/["“”]/g, '')}`);   // Veo: no quotes
  return join(...lines, a.sfx?.length ? `Sound effects: ${a.sfx.join(', ')}` : undefined, a.ambient?.length ? `Ambient sound: ${a.ambient.join(', ')}` : undefined, a.music && `Music: ${a.music}`);
}

export function compile(s: SceneSpec, routeId: string, opts: { dryRun?: boolean } = {}): Compiled {
  const route = ROUTES.find(r => r.id === routeId); if (!route) throw new Error(`unknown route ${routeId}`);
  const errs = validateSpec(s); if (errs.length) throw new Error(`invalid scene spec: ${errs.join('; ')}`);
  if (!route.tasks.includes(s.task)) throw new Error(`route ${routeId} does not support ${s.task}`);
  const productionAllowed = route.status === 'SANDBOX_VERIFIED' || route.status === 'LIVE_VERIFIED';
  if (!productionAllowed && !opts.dryRun) throw new Error(`route ${routeId} is ${route.status}: capability not verified — dry run only`);
  const warnings: string[] = [], dropped: string[] = [], params: Record<string, unknown> = {};
  const refs = s.references ?? [];
  if (refs.length > route.maxRefs) throw new Error(`route ${routeId} accepts at most ${route.maxRefs} references`);
  if (s.output.durationS !== undefined && route.durations.length && !route.durations.includes(s.output.durationS)) warnings.push(`duration ${s.output.durationS}s not offered; nearest supported should be chosen`);
  if (!route.aspects.includes(s.output.aspect)) throw new Error(`route ${routeId} does not support aspect ${s.output.aspect}`);
  params.aspectRatio = s.output.aspect; if (s.output.durationS) params.durationSeconds = s.output.durationS; if (s.output.resolution) params.resolution = s.output.resolution;

  const sub = s.subject; const sc = s.scene;
  const preserve = s.product ? `Keep the product exactly as in the reference: ${s.product.mustPreserve.join(', ')}` : '';
  let body = '';
  switch (s.task) {
    case 'image':
      body = join(sub && `${sub.description}${sub.wardrobe ? `, wearing ${sub.wardrobe}` : ''}`, sc && [sc.location, sc.timeOfDay, sc.weather, sc.atmosphere].filter(Boolean).join(', '),
        cameraText(s), lightText(s), styleText(s), s.constraints?.mustInclude?.length ? `Must show ${s.constraints.mustInclude.join(', ')}` : undefined, preserve || undefined);
      break;
    case 'image_to_video': case 'keyframe_animation': {
      // Motion only — the image carries identity, wardrobe, light and style. Visual words only for NEW elements/changes.
      const motion = [s.camera?.movement && `The camera ${s.camera.movement}`, beatsText(s, route) && `The subject: ${beatsText(s, route)}`].filter(Boolean).join(' ');
      body = join(motion || 'Subtle natural motion only', s.realism?.physics, preserve || undefined,
        s.task === 'keyframe_animation' ? (s.output.loop ? 'End on exactly the opening frame for a seamless loop' : 'Arrive exactly at the final frame') : undefined);
      if (s.subject?.wardrobe || s.lighting || s.style?.look) warnings.push('image→video: appearance/light/style fields ignored on purpose (the source image defines them)');
      const first = refs.find(r => r.role === 'first_frame')!, last = refs.find(r => r.role === 'last_frame');
      if (route.refTags === 'param') { params.image = first.assetId; if (s.task === 'keyframe_animation') params.lastFrame = last?.assetId ?? first.assetId; }
      else if (route.refTags === 'at_image_n') body = `Start from @image_1.${s.task === 'keyframe_animation' ? ` End on @image_${last ? 2 : 1}.` : ''} ${body}`;
      else params.promptImage = first.assetId;
      if (s.task === 'keyframe_animation' && !route.firstLastFrame) throw new Error(`route ${routeId} has no first/last-frame control`);
      break;
    }
    case 'text_to_video':
      body = join([s.camera?.shot, 'shot of', sub?.description, beatsText(s, route).replace(/\.$/, ''), sc && `in ${sc.location}`].filter(Boolean).join(' '),
        sc && [sc.timeOfDay, sc.weather, sc.atmosphere].filter(Boolean).join(', '), s.camera?.movement && `The camera ${s.camera.movement}`, lightText(s), styleText(s), preserve || undefined);
      break;
    case 'multi_reference_edit':
      body = join(refs.map((r, i) => `${refTag(route, i)} is the ${r.role}`).join('; '), s.intent.objective, sc && `Setting: ${sc.location}`, cameraText(s), lightText(s), styleText(s), preserve || undefined);
      if (route.refTags === 'param') params.referenceImages = refs.map(r => ({ assetId: r.assetId, referenceType: 'asset' }));
      break;
    case 'audio':
      body = audioText(s, route) || join(s.intent.objective); break;
    case 'defect_repair':
      body = join(`Repair only the ${s.defect!.category}${s.defect!.region ? ` in the ${s.defect!.region}` : ''} of ${refTag(route, 0)}`, 'Change nothing else: identity, product, framing, light and colours stay exactly the same', preserve || undefined);
      break;
  }
  if (s.task !== 'audio' && route.audio && s.audio) body = join(body, audioText(s, route));
  if (s.task !== 'audio' && !route.audio && s.audio) dropped.push('audio (route has no audio)');

  const avoid = s.constraints?.avoid ?? [];
  if (avoid.length) {
    if (route.negative === 'field') params.negativePrompt = avoid.join(', ');                  // nouns, no "no …"
    else if (route.negative === 'inline_exclusion') body = join(body, `No ${avoid.join(', no ')}`);
    else for (const a of avoid) { const p = POSITIVE[a.toLowerCase()]; if (p) { if (!body.includes(p)) body = join(body, p); } else dropped.push(`avoid:${a}`); }
  }
  if (body.length > 1800) warnings.push('prompt is long; vendors advise focused prompts');
  return { routeId, task: s.task, prompt: body.replace(/\s+/g, ' ').trim(), params, warnings, dropped, productionAllowed };
}
