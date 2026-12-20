/**
 * Generates n8n workflow skeletons WF01–WF13 (spec §3.3). Business logic stays in OGE; n8n only triggers + calls the
 * loopback API with a credential REFERENCE (named n8n credential), never an embedded secret. Status: DESIGNED.
 */
import fs from 'node:fs';
import path from 'node:path';
const OUT = path.resolve(import.meta.dirname, '../workflows/n8n');
const WF = [
  ['WF01', 'Brand onboarding', 'webhook', 'brand.created', 'POST', '/v1/brands/{{$json.brand_id}}/analyze', { brand_id: 'uuid' }],
  ['WF02', 'Research schedule', 'schedule', 'every 6h', 'POST', '/v1/research/jobs', { brand_id: 'uuid', objective: 'competitor_reels', market: 'US' }],
  ['WF03', 'Deep research', 'webhook', 'candidate.selected', 'POST', '/v1/competitors/analyze', { brand_id: 'uuid', inventory_id: 'uuid' }],
  ['WF04', 'Creative planner', 'schedule', 'daily 07:00', 'POST', '/v1/creative/hooks', { brand_id: 'uuid', product_id: 'uuid' }],
  ['WF05', 'Production', 'webhook', 'brief.approved', 'POST', '/v1/videos/generate', { brand_id: 'uuid', brief_id: 'uuid' }],
  ['WF06', 'Editing/QA', 'webhook', 'media.ready', 'POST', '/v1/videos/review', { brand_id: 'uuid', asset_sha256: 'hex' }],
  ['WF07', 'Account operations', 'webhook', 'account.intent', 'POST', '/v1/accounts/intents', { brand_id: 'uuid', platform: 'instagram' }],
  ['WF08', 'Publishing', 'schedule', 'every 5m', 'POST', '/v1/publications/due', { brand_id: 'uuid' }],
  ['WF09', 'Metrics/community', 'schedule', 'every 1h', 'GET', '/v1/analytics', { brand_id: 'uuid' }],
  ['WF10', 'Commerce', 'webhook', 'shopify.event', 'POST', '/v1/commerce/reconcile', { brand_id: 'uuid' }],
  ['WF11', 'Learning', 'schedule', 'daily 03:00', 'POST', '/v1/strategy/optimize', { brand_id: 'uuid' }],
  ['WF12', 'Capability/health', 'schedule', 'every 12h', 'POST', '/v1/capabilities/health', {}],
  ['WF13', 'Recovery', 'schedule', 'every 1m', 'POST', '/v1/system/recover', {}],
] as const;
const IMPLEMENTED = new Set(['/v1/brands']);
for (const [id, name, trig, when, method, route, sample] of WF) {
  const trigger = trig === 'webhook'
    ? { parameters: { httpMethod: 'POST', path: `oge-${id.toLowerCase()}`, authentication: 'headerAuth', responseMode: 'onReceived' }, name: 'Trigger', type: 'n8n-nodes-base.webhook', typeVersion: 2, position: [0, 0], credentials: { httpHeaderAuth: { name: 'OGE inbound webhook (ref)' } } }
    : { parameters: { rule: { interval: [{ field: 'cronExpression', expression: when }] } }, name: 'Trigger', type: 'n8n-nodes-base.scheduleTrigger', typeVersion: 1.2, position: [0, 0] };
  const wf = {
    name: `OGE ${id} ${name}`,
    nodes: [
      trigger,
      { parameters: { method, url: `=http://127.0.0.1:55470${route}`, authentication: 'genericCredentialType', genericAuthType: 'httpHeaderAuth',
          sendHeaders: true, headerParameters: { parameters: [{ name: 'Idempotency-Key', value: `={{ '${id}-' + $execution.id }}` }] },
          sendBody: method === 'POST', specifyBody: 'json', jsonBody: '={{ JSON.stringify($json) }}', options: { timeout: 30000, response: { response: { neverError: false } } } },
        name: 'Call OGE API', type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, position: [260, 0], onError: 'continueErrorOutput',
        credentials: { httpHeaderAuth: { name: 'OGE API token (ref keychain:oge/api/n8n)' } } },
      { parameters: {}, name: 'Accepted (job queued — not completion)', type: 'n8n-nodes-base.noOp', typeVersion: 1, position: [520, -100] },
      { parameters: { errorMessage: `={{ '${id} failed: ' + ($json.error ?? 'unknown') }}` }, name: 'Error branch', type: 'n8n-nodes-base.stopAndError', typeVersion: 1, position: [520, 100] },
    ],
    connections: { Trigger: { main: [[{ node: 'Call OGE API', type: 'main', index: 0 }]] }, 'Call OGE API': { main: [[{ node: 'Accepted (job queued — not completion)', type: 'main', index: 0 }], [{ node: 'Error branch', type: 'main', index: 0 }]] } },
    settings: { executionTimeout: 120, saveDataErrorExecution: 'all', timezone: 'UTC' },
    meta: { oge: { id, version: 1, status: 'DESIGNED', trigger: `${trig}: ${when}`, api_route: route, api_route_implemented: IMPLEMENTED.has(route),
      source_of_truth: 'OGE PostgreSQL (ADR-002) — an n8n success is not a completed job without readback', sample_input: `samples/${id}.json` } },
  };
  fs.writeFileSync(path.join(OUT, `${id}.json`), JSON.stringify(wf, null, 1) + '\n');
  fs.writeFileSync(path.join(OUT, 'samples', `${id}.json`), JSON.stringify(sample, null, 1) + '\n');
}
console.log(`wrote ${WF.length} workflows`);
