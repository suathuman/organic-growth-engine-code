// Closed market registry (spec §6). Market, legal account country, network region and
// content locale are separate concepts; this registry only holds market defaults.

export const MARKET_IDS = ['US', 'GB', 'DE', 'FR', 'CH', 'CA', 'AU'] as const;   // AU added 2026-11-28 (0026, simulation gap 1)
export type MarketId = (typeof MARKET_IDS)[number];

export interface MarketInfo {
  readonly id: MarketId;
  readonly locales: readonly string[];
  readonly currency: string; // ISO 4217
  readonly timezones: readonly string[]; // IANA
}

const REGISTRY: Readonly<Record<MarketId, MarketInfo>> = Object.freeze({
  US: { id: 'US', locales: ['en-US'], currency: 'USD', timezones: ['America/New_York', 'America/Los_Angeles'] },
  GB: { id: 'GB', locales: ['en-GB'], currency: 'GBP', timezones: ['Europe/London'] },
  DE: { id: 'DE', locales: ['de-DE'], currency: 'EUR', timezones: ['Europe/Berlin'] },
  FR: { id: 'FR', locales: ['fr-FR'], currency: 'EUR', timezones: ['Europe/Paris'] },
  CH: { id: 'CH', locales: ['de-CH', 'fr-CH'], currency: 'CHF', timezones: ['Europe/Zurich'] },
  CA: { id: 'CA', locales: ['en-CA', 'fr-CA'], currency: 'CAD', timezones: ['America/Toronto'] },
  AU: { id: 'AU', locales: ['en-AU'], currency: 'AUD', timezones: ['Australia/Sydney', 'Australia/Melbourne', 'Australia/Brisbane', 'Australia/Perth', 'Australia/Adelaide'] },
});

export function isMarket(x: unknown): x is MarketId {
  return typeof x === 'string' && Object.prototype.hasOwnProperty.call(REGISTRY, x);
}

/** Returns the registry entry or null for anything that is not an exact market id. */
export function getMarket(x: unknown): MarketInfo | null {
  return isMarket(x) ? REGISTRY[x] : null;
}

export function allMarkets(): readonly MarketInfo[] {
  return MARKET_IDS.map((id) => REGISTRY[id]);
}
