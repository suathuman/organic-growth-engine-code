import { describe, expect, it } from 'vitest';
import { allMarkets, getMarket, isMarket } from '../../engines/global-market/markets.js';

describe('markets registry', () => {
  it('matches spec §6', () => {
    const m = (id: string) => getMarket(id)!;
    expect(m('US')).toMatchObject({ locales: ['en-US'], currency: 'USD', timezones: ['America/New_York', 'America/Los_Angeles'] });
    expect(m('GB')).toMatchObject({ locales: ['en-GB'], currency: 'GBP', timezones: ['Europe/London'] });
    expect(m('DE')).toMatchObject({ locales: ['de-DE'], currency: 'EUR', timezones: ['Europe/Berlin'] });
    expect(m('FR')).toMatchObject({ locales: ['fr-FR'], currency: 'EUR', timezones: ['Europe/Paris'] });
    expect(m('CH')).toMatchObject({ locales: ['de-CH', 'fr-CH'], currency: 'CHF', timezones: ['Europe/Zurich'] });
    expect(m('CA')).toMatchObject({ locales: ['en-CA', 'fr-CA'], currency: 'CAD', timezones: ['America/Toronto'] });
    // spec §6 markets above are unchanged; AU is a documented extension (0026, five-brand simulation gap 1)
    expect(m('AU')).toMatchObject({ locales: ['en-AU'], currency: 'AUD' });
    expect(allMarkets()).toHaveLength(7);
  });
  it('rejects unknown, lowercase, inherited and non-string values', () => {
    for (const x of ['ZZ', 'us', 'Us', ' US', 'US ', '', 'EU', 'toString', '__proto__', 'constructor', null, undefined, 1, true, {}, ['US'], new String('US')]) {
      expect(isMarket(x)).toBe(false);
      expect(getMarket(x)).toBeNull();
    }
    expect(isMarket('US')).toBe(true);
  });
  it('every registry timezone is a valid IANA zone for Intl', () => {
    for (const mk of allMarkets()) for (const z of mk.timezones) expect(() => new Intl.DateTimeFormat('en', { timeZone: z })).not.toThrow();
  });
});
