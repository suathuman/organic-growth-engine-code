/**
 * Higgsfield capability table (versioned, LOCAL). There is NO model-list endpoint (contract §4.3: OpenAPI has none; the catalog is documentation +
 * console, availability is per account), so `capabilities()` cannot be discovered at runtime. Every row cites the contract section it comes from;
 * anything not read verbatim from an official page is `status: 'unknown'`, which routeModel()/validateRequest() exclude. Re-open the cited URL
 * before relying on a row (contract caveat: pages were read through a summarising fetch tool).
 */
export const CAPABILITY_TABLE_VERSION = '2026-11-28';
export interface ModelRow {
  model: string;                    // endpoint id = POST path
  kind: 'image' | 'video'; aspectRatios: string[]; durationsS?: number[]; maxReferenceImages: number;
  supportsSeed: boolean; seedRange?: [number, number];
  status: 'available' | 'unknown';
  /** request keys (besides the mapped core fields) that may be passed through GenerationRequest.extra */
  extraKeys: string[];
  source: string;                   // contract citation
  note?: string;
}
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
export const MODEL_TABLE: ModelRow[] = [
  { model: 'higgsfield-ai/soul/v2/standard', kind: 'image', aspectRatios: ['9:16', '16:9', '4:3', '3:4', '1:1', '2:3', '3:2'], maxReferenceImages: 0, supportsSeed: true, seedRange: [1, 1_000_000], status: 'available',
    extraKeys: ['resolution', 'enhance_prompt', 'custom_reference_id', 'custom_reference_strength', 'style_id', 'style_strength', 'batch_size'],
    source: 'contract §4.3 (docs.higgsfield.ai/docs/models/soul-2/generate.md): prompt, aspect_ratio enum, resolution 720p|1080p, seed 1–1000000 (null invalid), batch_size 1|4; references are a trained Soul ID (custom_reference_id), not images' },
  { model: 'bytedance/seedance-2.5/reference-to-video', kind: 'video', aspectRatios: ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'], durationsS: range(4, 30), maxReferenceImages: 30, supportsSeed: false, status: 'available',
    extraKeys: ['resolution', 'bitrate_mode', 'generate_audio'],
    source: 'contract §4.3 (…/models/seedance-2-5/reference-to-video.md): image_urls 1–30, duration 4–30, aspect_ratio enum, resolution 480p|720p|1080p, no seed, additionalProperties=false, public URLs only',
    note: 'at least one reference array is REQUIRED by the schema; this adapter can only supply image_urls' },
  { model: 'wan/v2.6/image-to-video', kind: 'video', aspectRatios: [], durationsS: [5, 10, 15], maxReferenceImages: 1, supportsSeed: true, seedRange: [-1, 10_000_000], status: 'unknown',
    extraKeys: ['resolution', 'multi_shots', 'prompt_extend', 'negative_prompt'],
    source: 'contract §4.3 (…/models/wan-2-6/image-to-video.md): the schema has NO aspect_ratio (the output follows the input image) — no aspect ratio is claimed, so the row stays unknown',
    note: 'input images may be resized to 1440 px max; last frame unsupported' },
  // Supplementary OpenAPI (/docs/openapi.json) "appears older" (contract §4.3) → availability unverified.
  { model: 'higgsfield-ai/soul/standard', kind: 'image', aspectRatios: [], maxReferenceImages: 0, supportsSeed: false, status: 'unknown', extraKeys: [], source: 'contract §4.3 supplementary OpenAPI (older); no schema read' },
  { model: 'kling-video/v2.5-turbo/pro/image-to-video', kind: 'video', aspectRatios: [], durationsS: [5, 10], maxReferenceImages: 1, supportsSeed: false, status: 'unknown', extraKeys: [], source: 'contract §4.3 supplementary OpenAPI (older): prompt, image_url, duration 5|10, cfg_scale 0–1, negative_prompt' },
  { model: 'minimax/hailuo-2.3/standard/image-to-video', kind: 'video', aspectRatios: [], durationsS: [6, 10], maxReferenceImages: 1, supportsSeed: false, status: 'unknown', extraKeys: [], source: 'contract §4.3 supplementary OpenAPI (older): duration 6|10, prompt_optimizer' },
];
export const rowFor = (model: string) => MODEL_TABLE.find(r => r.model === model);
