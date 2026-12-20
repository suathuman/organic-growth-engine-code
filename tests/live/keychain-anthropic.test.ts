/**
 * LIVE check on the owner's Mac (skipped elsewhere): the LLM gateway's reader finds a usable Anthropic key in Keychain
 * oge/anthropic/api-key. Asserts ONLY the `configured` boolean — never the key, its length or its prefix. No API call is made.
 * Run: OGE_KEYCHAIN_CHECK=1 npx vitest run tests/live/keychain-anthropic.test.ts
 */
import { describe, expect, it } from 'vitest';
import { AnthropicGateway } from '../../engines/creative-intelligence/llm-gateway.js';

describe('Keychain oge/anthropic/api-key', () => {
  it.runIf(process.platform === 'darwin' && process.env.OGE_KEYCHAIN_CHECK === '1')('the gateway reader finds a usable key (configured=true)', () => {
    expect(AnthropicGateway.fromKeychain().configured).toBe(true);
  });
});
