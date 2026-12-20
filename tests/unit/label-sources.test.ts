import { describe, expect, it } from 'vitest';
import { labelSourcesFor } from '../../apps/worker/production-handlers.js';

const src = [{ sha256: 'own', synthetic: false, origin: 'owned' }, { sha256: 'gen', synthetic: true, origin: 'ai_generated' }, { sha256: 'gen2', synthetic: false, origin: 'ai_generated' }];
describe('edit_assemble: which sources carry the Dramatisation plate', () => {
  it('draft with an AI result shot → every AI source (superset of the result shots; generation outputs carry no shot index)', () => {
    expect(labelSourcesFor({ shots: [{ startS: 0, endS: 1, purpose: 'hook', description: 'h' }, { startS: 1, endS: 4, purpose: 'effect', description: 'month 6', onScreenText: 'Dramatisation' }] } as never, src))
      .toEqual({ labelRequired: true, aiSourceShas: ['gen', 'gen2'] });
  });
  it('result wording without purpose=effect also counts; no result shot / no draft → no plate', () => {
    expect(labelSourcesFor({ shots: [{ startS: 0, endS: 2, purpose: 'proof', description: 'after 6 months: the result' }] } as never, src).labelRequired).toBe(true);
    expect(labelSourcesFor({ shots: [{ startS: 0, endS: 2, purpose: 'hook', description: 'rain on a jacket' }] } as never, src)).toEqual({ labelRequired: false, aiSourceShas: [] });
    expect(labelSourcesFor(null, src)).toEqual({ labelRequired: false, aiSourceShas: [] });
  });
});
