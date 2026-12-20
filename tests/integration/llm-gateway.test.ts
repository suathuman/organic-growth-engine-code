/** LLM gateway against a local fake Messages endpoint (real SDK, real HTTP): schema-validated output, cost from usage,
 *  refusal → LlmRefusal (no silent re-route), truncation/invalid JSON → LlmInvalidOutput, no key → fails closed. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod/v4';
import { AnthropicGateway, LlmInvalidOutput, LlmRefusal, NotConfiguredGateway, usableAnthropicKey } from '../../engines/creative-intelligence/llm-gateway.js';

let srv: http.Server; let base = ''; let next: { stop: string; text: string; details?: unknown } = { stop: 'end_turn', text: '{}' }; const seen: Record<string, unknown>[] = [];
beforeAll(async () => {
  srv = http.createServer((req, res) => { let b = ''; req.on('data', d => (b += d)); req.on('end', () => {
    seen.push(JSON.parse(b));
    res.writeHead(200, { 'content-type': 'application/json', 'request-id': 'req_test_1' });
    res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: next.text }],
      stop_reason: next.stop, stop_details: next.details ?? null, stop_sequence: null, usage: { input_tokens: 1200, output_tokens: 800, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }));
  }); });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`; r(); }));
});
afterAll(() => new Promise<void>(r => srv.close(() => r())));
const gw = () => new AnthropicGateway(new Anthropic({ apiKey: 'test-key', baseURL: base, maxRetries: 0 }));
const Hooks = z.object({ hooks: z.array(z.object({ text: z.string(), family: z.string() })).min(1) });

describe('LLM gateway', () => {
  it('returns schema-validated output with cost from reported usage and sends a structured-output request', async () => {
    next = { stop: 'end_turn', text: JSON.stringify({ hooks: [{ text: 'Rain hits — the jacket lights up', family: 'reveal' }] }) };
    const r = await gw().complete({ kind: 'hooks', system: 'You write hooks.', input: { product: 'jacket' }, schema: Hooks });
    expect(r.output.hooks[0]!.family).toBe('reveal'); expect(r.model).toBe('claude-opus-5-5');
    expect(r.costMinor).toBe(Math.ceil((1200 * 4 + 800 * 20) / 1e6 * 100));
    const req = seen.at(-1)!; expect(req.model).toBe('claude-opus-5-5'); expect((req.output_config as { format: { type: string } }).format.type).toBe('json_schema');
    expect(req).not.toHaveProperty('fallbacks');
  });
  it('refusal → LlmRefusal; truncation or schema mismatch → LlmInvalidOutput', async () => {
    next = { stop: 'refusal', text: '', details: { type: 'refusal', category: 'general_harms', explanation: 'x' } };
    await expect(gw().complete({ kind: 'hooks', system: 's', input: 'x', schema: Hooks })).rejects.toBeInstanceOf(LlmRefusal);
    next = { stop: 'max_tokens', text: '{"hooks":[' };
    await expect(gw().complete({ kind: 'hooks', system: 's', input: 'x', schema: Hooks })).rejects.toBeInstanceOf(LlmInvalidOutput);
    next = { stop: 'end_turn', text: JSON.stringify({ hooks: [] }) };
    await expect(gw().complete({ kind: 'hooks', system: 's', input: 'x', schema: Hooks })).rejects.toBeInstanceOf(LlmInvalidOutput);
    next = { stop: 'end_turn', text: 'Sure! Here are hooks: ...' };
    await expect(gw().complete({ kind: 'hooks', system: 's', input: 'x', schema: Hooks })).rejects.toBeInstanceOf(LlmInvalidOutput);
  });
  it('an empty or malformed key is not a configuration (empty keychain item → NotConfigured)', () => {
    expect(usableAnthropicKey('')).toBe(false); expect(usableAnthropicKey('hello')).toBe(false);
    expect(usableAnthropicKey('sk-ant-api03-' + 'a'.repeat(40))).toBe(true);
  });
  it('without a key the gateway fails closed', async () => {
    await expect(new NotConfiguredGateway().complete()).rejects.toThrow(/not configured/);
  });
});
