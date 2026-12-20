/** Agent bridge task contract (ADR-031): types, brand context, idempotency key and the semantic checks JSON Schema cannot express. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson } from '../canonical/canonical-json.js';
import { CODE_DIR } from '../../infrastructure/database/config.js';
import { assertSchema, ContractError } from './validate.js';

export const CONTRACT_VERSION = '1';
export const BRANDS_DIR = path.join(CODE_DIR, 'config', 'brands');
export const SSD_ROOT = '/Volumes/MENTIS SSD/';

export type TaskType = 'plan.production' | 'image.catalog' | 'image.detail' | 'image.scene' | 'video.keyframe_chain' | 'video.loop' | 'video.edit' | 'qc.review';
export interface AcceptanceCheck { id: string; kind: string; description: string; value?: string | number | boolean | null }
export interface TaskContract {
  contract_version: '1';
  task_id: string;
  brand: string;
  task_type: TaskType;
  created_by: 'claude' | 'human';
  owner: 'codex' | 'claude' | 'human';
  dry_run: boolean;
  max_attempts?: number;
  inputs: { brief: string; product_refs: string[]; prompt_template_id: string | null; parameters: Record<string, unknown>; source_task_ids?: string[] };
  constraints: { aspect: string; duration_s?: number | null; resolution?: string | null; count?: number; timeout_s: number };
  budget: { estimated_credits: number; max_credits: number };
  output_dir: string;
  acceptance: { checks: AcceptanceCheck[] };
  notes?: string;
}
export interface BrandContext {
  schema_version: '1'; slug: string; display_name: string; status?: string; project_root: string;
  brief: string[]; research?: string[];
  product_references: { catalogue: string | null; photo_dir: string | null; note?: string };
  prompt_library: { templates_file: string | null; template_id_regex: string; extra?: string[] };
  output_root: string;
  budget: { credit_unit: string; suggested_daily_credit_cap: number; note?: string };
  providers?: Record<string, { interface: string; binary?: string; note?: string }>;
  notes?: string;
}

export const sha256 = (s: string | Buffer): string => crypto.createHash('sha256').update(s).digest('hex');

/**
 * sha256(canonical JSON of brand + task type + inputs + output-shaping constraints + dry_run). dry_run is part of the key so a finished
 * dry run never blocks the real task; aspect/duration/resolution/count are part of it so a 9:16 variant of a 4:5 set is new work.
 * timeout_s is not (it does not change the product).
 */
export function idempotencyKey(t: Pick<TaskContract, 'brand' | 'task_type' | 'inputs' | 'dry_run'> & { constraints?: TaskContract['constraints'] }): string {
  const { timeout_s: _t, ...shape } = t.constraints ?? ({} as Partial<TaskContract['constraints']>);
  const constraints = Object.fromEntries(Object.entries(shape).filter(([, v]) => v !== undefined));
  return sha256(canonicalJson({ brand: t.brand, task_type: t.task_type, inputs: t.inputs, constraints, dry_run: t.dry_run }));
}

/** Rejects '..' segments and anything outside `root` after normalisation. */
export function isInside(root: string, p: string): boolean {
  if (!path.isAbsolute(p) || p.split('/').includes('..')) return false;
  const r = path.resolve(root) + path.sep, q = path.resolve(p) + path.sep;
  return q.startsWith(r);
}

export function loadBrandContext(slug: string, dir = BRANDS_DIR): BrandContext {
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(slug)) throw new ContractError(`invalid brand slug ${JSON.stringify(slug)}`);
  const file = path.join(dir, `${slug}.json`);
  if (!fs.existsSync(file)) throw new ContractError(`no brand context ${file} (add config/brands/${slug}.json)`);
  const b = assertSchema<BrandContext>('brand', JSON.parse(fs.readFileSync(file, 'utf8')));
  if (b.slug !== slug) throw new ContractError(`brand context ${file} declares slug ${b.slug}`);
  return b;
}

/** Template ids declared in the brand's prompt library (first capture group of template_id_regex, multiline). */
export function templateIds(b: BrandContext): Set<string> {
  const f = b.prompt_library.templates_file;
  if (!f || !fs.existsSync(f)) return new Set();
  const re = new RegExp(b.prompt_library.template_id_regex, 'gm');
  return new Set([...fs.readFileSync(f, 'utf8').matchAll(re)].map(m => m[1]).filter((x): x is string => !!x));
}

export interface ContractCheck { contract: TaskContract; brand: BrandContext; idempotencyKey: string; contractSha256: string; warnings: string[] }

/** Schema + semantic validation. Strict for real tasks; a dry run only warns about not-yet-existing references. */
export function checkContract(raw: unknown, opts: { brandsDir?: string } = {}): ContractCheck {
  const c = assertSchema<TaskContract>('task', raw);
  const b = loadBrandContext(c.brand, opts.brandsDir);
  const errors: string[] = [], warnings: string[] = [];
  if (c.budget.max_credits < c.budget.estimated_credits) errors.push('budget.max_credits < budget.estimated_credits');
  if (c.dry_run && c.budget.max_credits !== 0) errors.push('a dry run reserves no credits: budget.max_credits must be 0');
  if (!isInside(b.output_root, c.output_dir)) errors.push(`output_dir must be inside the brand output_root ${b.output_root}`);
  const strictOrWarn = (m: string) => (c.dry_run ? warnings : errors).push(m);
  for (const r of c.inputs.product_refs) {
    if (!r.startsWith(SSD_ROOT) || r.split('/').includes('..')) errors.push(`product ref outside the SSD: ${r}`);
    else if (!fs.existsSync(r)) strictOrWarn(`product ref does not exist: ${r}`);
  }
  if (!c.dry_run && c.task_type !== 'plan.production' && c.task_type !== 'qc.review' && c.inputs.product_refs.length === 0)
    errors.push('production tasks need at least one product reference');
  if (c.inputs.prompt_template_id !== null) {
    const ids = templateIds(b);
    if (!ids.has(c.inputs.prompt_template_id)) strictOrWarn(`prompt template ${c.inputs.prompt_template_id} not found in ${b.prompt_library.templates_file ?? '(no library)'}`);
  }
  if (errors.length) throw new ContractError('task contract rejected', errors);
  return { contract: c, brand: b, idempotencyKey: idempotencyKey(c), contractSha256: sha256(canonicalJson(c)), warnings };
}
