/** Audit M-4: caption ↔ unverified-claim matching must survive common evasions (all from the audit's repro2). */
import { describe, expect, it } from 'vitest';
import { normClaimText as n } from '../../engines/publishing-engine/preflight.js';

const has = (caption: string, claim: string) => ` ${n(caption)} `.includes(` ${n(claim)} `); // same whole-word rule as preflight
describe('normClaimText', () => {
  it.each([
    ['zero-width space', 'This cures​ acne fast'], ['soft hyphen', 'This cu­res acne'], ['hyphen join', 'cures-acne in days'],
    ['Cyrillic s homoglyph', 'it cureѕ acne'], ['accented e', 'it curés acne'], ['NBSP + double space', 'it cures   acne'],
    ['trailing punctuation', 'cures acne!!!'], ['upper case', 'CURES ACNE'], ['BOM', '﻿cures acne'],
  ])('%s is still caught', (_n, caption) => expect(has(caption, 'cures acne')).toBe(true));
  it('does not create false positives across word boundaries', () => {
    expect(has('secures acne-free packaging', 'cures acne')).toBe(false); // whole-word phrase match
    expect(has('it treats skin', 'cures acne')).toBe(false);
  });
});
