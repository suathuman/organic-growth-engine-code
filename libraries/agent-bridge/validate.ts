/** JSON Schema validation for the agent bridge (ADR-031). The .schema.json files are the versioned contract; this only compiles them. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';

export const SCHEMA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'schemas');
export const SCHEMA_FILES = {
  task: 'agent-task.v1.schema.json',
  manifest: 'agent-result-manifest.v1.schema.json',
  codexReport: 'codex-report.v1.schema.json',
  brand: 'brand-context.v1.schema.json',
} as const;
export type SchemaName = keyof typeof SCHEMA_FILES;
export const schemaPath = (n: SchemaName): string => path.join(SCHEMA_DIR, SCHEMA_FILES[n]);

export class ContractError extends Error {
  constructor(m: string, readonly details: string[] = []) { super(details.length ? `${m}: ${details.join('; ')}` : m); this.name = 'ContractError'; }
}

const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true });
const compiled = new Map<SchemaName, ValidateFunction>();
function validator(n: SchemaName): ValidateFunction {
  const hit = compiled.get(n);
  if (hit) return hit;
  const v = ajv.compile(JSON.parse(fs.readFileSync(schemaPath(n), 'utf8')));
  compiled.set(n, v);
  return v;
}
const fmt = (e: ErrorObject): string => `${e.instancePath || '/'} ${e.message ?? 'invalid'}${e.params && 'allowedValues' in e.params ? ` ${JSON.stringify(e.params.allowedValues)}` : ''}${e.params && 'additionalProperty' in e.params ? ` (${String(e.params.additionalProperty)})` : ''}`;

/** Returns the list of schema errors (empty = valid). */
export function schemaErrors(n: SchemaName, value: unknown): string[] {
  const v = validator(n);
  return v(value) ? [] : (v.errors ?? []).map(fmt);
}
export function assertSchema<T>(n: SchemaName, value: unknown): T {
  const errs = schemaErrors(n, value);
  if (errs.length) throw new ContractError(`${SCHEMA_FILES[n]} validation failed`, errs);
  return value as T;
}
