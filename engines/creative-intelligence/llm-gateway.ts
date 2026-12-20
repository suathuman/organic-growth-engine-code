/**
 * Provider-agnostic LLM gateway (master §2.1) for creative GENERATION (briefs, scripts, storyboards, hook candidates,
 * platform adaptation, comment replies). User-approved 2026-11-28 ("llm api de okay"); the key is entered by the user into
 * Keychain `oge/anthropic/api-key` (never in chat/git).
 *  - Every output is schema-validated (structured outputs + zod); an unparsable output is an ERROR, never "best effort" text.
 *  - Every output must still pass `creative-critic.ts` (generic/repetitive/undifferentiated/claims) before it can become a draft.
 *  - Cost is computed from the provider-reported token usage and returned so the caller settles it through the budget ledger.
 *  - A safety refusal (`stop_reason: "refusal"`) is surfaced as a refusal → human review. Server-side model fallbacks are
 *    deliberately NOT enabled: a declined creative request should reach a person, not silently re-route.
 *  - `NotConfiguredGateway` fails closed when no key exists (templates are never passed off as creative intelligence).
 */
import crypto from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import type { z } from 'zod/v4';   // the SDK zod helper requires zod v4 (shipped inside zod 3.25 as zod/v4)
import { readSecret } from '../../infrastructure/security/keychain.js';

export interface LlmTask<T> { kind: 'brief' | 'script' | 'storyboard' | 'hooks' | 'adapt_platform' | 'comment_reply'; system: string; input: unknown; schema: z.ZodType<T>; maxOutputTokens?: number; effort?: 'low' | 'medium' | 'high' | 'xhigh' }
export interface LlmResult<T> { output: T; model: string; inputTokens: number; outputTokens: number; costMinor: number; promptSha256: string; requestId: string | null }
export class LlmRefusal extends Error { constructor(public category: string | null, msg: string) { super(msg); this.name = 'LlmRefusal'; } }
export class LlmInvalidOutput extends Error { constructor(msg: string) { super(msg); this.name = 'LlmInvalidOutput'; } }
export interface LlmGateway { readonly configured: boolean; complete<T>(t: LlmTask<T>): Promise<LlmResult<T>> }

export class NotConfiguredGateway implements LlmGateway {
  readonly configured = false;
  async complete<T>(): Promise<LlmResult<T>> { throw new Error('LLM gateway not configured (enter the API key into Keychain oge/anthropic/api-key)'); }
}

/** USD per 1M tokens (Claude API skill model table, cached 2026-11-03) — re-verify on the pricing page before relying on totals. */
const PRICE: Record<string, { in: number; out: number }> = { 'claude-opus-5-5': { in: 4, out: 20 } };
export const costMinorUsd = (model: string, inTok: number, outTok: number) => { const p = PRICE[model]; if (!p) throw new Error(`no price for ${model}`); return Math.ceil(((inTok * p.in + outTok * p.out) / 1e6) * 100); };

export const usableAnthropicKey = (k: string) => /^sk-ant-[A-Za-z0-9_-]{20,}$/.test(k);

export class AnthropicGateway implements LlmGateway {
  readonly configured = true;
  constructor(private client: Anthropic, private model = 'claude-opus-5-5') {}
  static fromKeychain(): LlmGateway {
    let key: string; try { key = readSecret('keychain:oge/anthropic/api-key').trim(); } catch { return new NotConfiguredGateway(); }
    if (!usableAnthropicKey(key)) return new NotConfiguredGateway();   // an empty/malformed item (e.g. entered via a non-interactive prompt) is NOT configured
    return new AnthropicGateway(new Anthropic({ apiKey: key, maxRetries: 2, timeout: 600_000 }));
  }
  async complete<T>(t: LlmTask<T>): Promise<LlmResult<T>> {
    const user = typeof t.input === 'string' ? t.input : JSON.stringify(t.input);
    const promptSha256 = crypto.createHash('sha256').update(`${this.model}\n${t.system}\n${user}`).digest('hex');
    // create() (not parse()): the stop reason must be checked BEFORE parsing — parse() throws on an empty refusal body.
    const r = await this.client.messages.create({
      model: this.model, max_tokens: t.maxOutputTokens ?? 16000, system: t.system,
      messages: [{ role: 'user', content: user }],
      output_config: { effort: t.effort ?? 'high', format: zodOutputFormat(t.schema) },
    });
    if (r.stop_reason === 'refusal') throw new LlmRefusal((r.stop_details as { category?: string } | null)?.category ?? null, 'model declined the request');
    if (r.stop_reason === 'max_tokens') throw new LlmInvalidOutput('output truncated at max_tokens');
    const text = r.content.filter(c => c.type === 'text').map(c => (c as { text: string }).text).join('');
    let raw: unknown; try { raw = JSON.parse(text); } catch { throw new LlmInvalidOutput('output is not JSON'); }
    const v = t.schema.safeParse(raw);
    if (!v.success) throw new LlmInvalidOutput(`output did not match the schema: ${v.error.issues.slice(0, 3).map(i => i.path.join('.') + ' ' + i.message).join('; ')}`);
    const inT = r.usage.input_tokens + (r.usage.cache_creation_input_tokens ?? 0) + (r.usage.cache_read_input_tokens ?? 0);
    return { output: v.data, model: r.model, inputTokens: inT, outputTokens: r.usage.output_tokens, costMinor: costMinorUsd(this.model, inT, r.usage.output_tokens), promptSha256, requestId: (r as unknown as { _request_id?: string | null })._request_id ?? null };
  }
}
