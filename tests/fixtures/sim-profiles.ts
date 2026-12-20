/**
 * Five-brand simulation: brand profiles (TEST-AUTHORED content — the OGE repo has no brief/copy generator; see docs/acceptance/e2e-simulation-2026-11-28.md).
 * The categories are deliberately unrelated, the markets/time zones differ, and every brand has its own voice, product terms,
 * hooks and storyboard so the critic's cross-brand similarity check has something real to measure.
 * Brand 5's brand/manifest time zone is Australia/Sydney, but its MARKET is US: AU is not in the closed market registry
 * (engines/global-market/markets.ts:4, migration 0001_core.up.sql:30) — documented gap, not patched.
 */
import type { BrandDNA, Shot } from '../../engines/creative-intelligence/creative-critic.js';
import type { SceneSpec } from '../../engines/creative-intelligence/prompt-compiler.js';

export interface HookVariant { family: string; hook: string; script: string; caption: string }
export interface BrandProfile {
  key: string; slug: string; name: string; category: string;
  market: 'US' | 'GB' | 'DE' | 'CA'; marketTz: string; brandTz: string; currency: string; shopCurrency: string; locale: string;
  product: { sku: string; title: string; priceMinor: number };
  igSubject: string; ytChannel: string; seedHandle: string; scheduleWall: { hh: number; mm: number };
  dna: Omit<BrandDNA, 'brandId' | 'market' | 'locale'>;
  cta: string; headline: string; bpm: number;
  /** control = family[0], treatment = family[1] (hook_family experiment arms) */
  variants: [HookVariant, HookVariant];
  hypothesis: (family: string) => string; audience: string; relevance: string; hookStrategy: (family: string) => string; retention: string; objective: string;
  scene: SceneSpec;
  /** planted ground truth of the analytics simulation: multiplier of the treatment arm's views over control (1 = no effect) */
  plantedLift: number; baseViews: number;
}

const shots = (hookEnd: number, labels: [string, string, string, string]): Shot[] => [
  { startS: 0, endS: hookEnd, purpose: 'hook', description: labels[0] },
  { startS: hookEnd, endS: hookEnd + 3.5, purpose: 'demo', description: labels[1] },
  { startS: hookEnd + 3.5, endS: hookEnd + 6.5, purpose: 'proof', description: labels[2] },
  { startS: hookEnd + 6.5, endS: hookEnd + 9.5, purpose: 'cta', description: labels[3] },
];
export const storyboardFor = (p: BrandProfile): Shot[] => ({
  streetwear: shots(2.5, ['macro of the taped seam on the black rain shell', 'jacket on a rooftop in drizzle, hood up, zip action', 'walking cut through a crosswalk at dusk, collar close-up', 'tap to see the Voltcoat shell']),
  skincare: shots(2.5, ['bare hands under a bathroom tap, then a pea of white cream', 'cream pressed onto a cheek, label shown: no perfume, 12 ingredients', 'morning mirror shot, calm skin, window light', 'order the Halden barrier cream via the link']),
  kitchen: shots(2.0, ['Knoblauch fällt in die Presse, ein Griff, ein Druck', 'Edelstahl-Presse zerlegt in drei Teile unter fließendem Wasser', 'Pfanne zischt, Kräuter fallen auf Holzbrett', 'jetzt bestellen: Küchenwerk Presse im Shop']),
  dog: shots(2.5, ['dog pulls hard on a leash at the lake path, old collar choking', 'Trailtail harness clipped on, chest strap spreads the pull', 'same dog trotting up a forest hill in the harness, reflective trim', 'check out the Trailtail harness, tap the link']),
  camping: shots(2.5, ['gas flame lighting in wind on a dune ridge, tarp flapping', 'Emberfold stove folds flat into a mug-sized pouch', 'billy boils two cups at dawn with a windshield ring', 'grab the Emberfold stove at the shop link']),
})[p.key as 'streetwear']!;

export const PROFILES: BrandProfile[] = [
  {
    key: 'streetwear', slug: 'voltcoat-us', name: 'Voltcoat', category: 'streetwear', market: 'US', marketTz: 'America/New_York', brandTz: 'America/New_York', currency: 'USD', shopCurrency: 'USD', locale: 'en-US',
    product: { sku: 'VC-SHELL-01', title: 'Voltcoat taped-seam rain shell', priceMinor: 18900 }, igSubject: '17841400000101', ytChannel: 'UCvoltcoat0000000000001a', seedHandle: 'voltcoat_streetwear', scheduleWall: { hh: 18, mm: 30 },
    dna: { category: 'streetwear', voice: ['dry', 'city'], bannedPhrases: ['fast fashion'], productTerms: ['rain shell', 'taped seam', 'hood'], benefits: ['stays dry on the commute', 'packs into the pocket'] },
    cta: 'Tap to shop the Voltcoat shell', headline: 'Voltcoat shell', bpm: 120,
    variants: [
      { family: 'wide_street', hook: 'Rooftop in the drizzle, one black shell, nobody running for cover', script: 'Wide shot of the rain shell on a Brooklyn roof, hood up. Taped seam stays dry on the commute, then the shell packs into the pocket.', caption: 'Rooftop drizzle test: the Voltcoat rain shell with taped seams. Stays dry on the commute, packs into the pocket.' },
      { family: 'macro_seam', hook: 'Zoom on one taped seam while the rain hits it', script: 'Macro of the taped seam on the rain shell, water beading off the hood edge. Stays dry on the commute and packs into the pocket.', caption: 'One seam, one downpour. The Voltcoat rain shell with taped seams, built to stay dry on the commute.' },
    ],
    hypothesis: f => `Opening on ${f === 'macro_seam' ? 'a macro of the taped seam' : 'a wide rooftop shot'} should hold New York commuters longer than the alternative opener for the Voltcoat rain shell`,
    audience: 'New York commuters 20-34 who wear technical outerwear in the city', relevance: 'hero rain shell, taped seams and hood', hookStrategy: f => `${f} opener on the rain shell`, retention: 'rain test then pocket pack-away', objective: 'visit the Voltcoat shell product page',
    scene: { schema: 'oge.scene.v1', task: 'image', intent: { objective: 'Hero still of a black taped-seam rain shell on a wet rooftop' }, productCategory: 'apparel', subject: { kind: 'product', description: 'black rain shell with taped seams and a hood' }, scene: { location: 'Brooklyn rooftop', timeOfDay: 'dusk', weather: 'light drizzle' }, output: { aspect: '9:16' } },
    plantedLift: 2.0, baseViews: 2400,
  },
  {
    key: 'skincare', slug: 'halden-gb', name: 'Halden', category: 'skincare', market: 'GB', marketTz: 'Europe/London', brandTz: 'Europe/London', currency: 'GBP', shopCurrency: 'GBP', locale: 'en-GB',
    product: { sku: 'HAL-BARRIER-50', title: 'Halden fragrance-free barrier cream', priceMinor: 2400 }, igSubject: '17841400000202', ytChannel: 'UChalden00000000000002bb', seedHandle: 'halden_skin', scheduleWall: { hh: 19, mm: 0 },
    dna: { category: 'skincare', voice: ['calm', 'plain-spoken'], bannedPhrases: ['miracle'], productTerms: ['barrier cream', 'fragrance-free', 'twelve ingredients'], benefits: ['comfortable skin after washing', 'no perfume to react to'] },
    cta: 'Order the Halden barrier cream via the link', headline: 'Halden cream', bpm: 96,
    variants: [
      { family: 'bare_hands', hook: 'Bare hands, one tap of water, a pea of cream', script: 'Hands under a tap, then a pea of the barrier cream. Twelve ingredients, fragrance-free, comfortable skin after washing.', caption: 'Washed your hands again? A pea of Halden fragrance-free barrier cream, twelve ingredients and no perfume to react to.' },
      { family: 'label_read', hook: 'Read the label out loud: twelve ingredients, no perfume', script: 'A hand turns the tub and reads the label, fragrance-free barrier cream. No perfume to react to, comfortable skin after washing.', caption: 'We read the whole label so you do not have to. Halden barrier cream is fragrance-free with twelve ingredients.' },
    ],
    hypothesis: f => `Starting on ${f === 'label_read' ? 'reading the ingredient label' : 'bare washed hands'} should earn more completed views from sensitive-skin buyers in the UK than the other opener for the Halden barrier cream`,
    audience: 'UK adults 25-45 with skin that reacts to perfumed products', relevance: 'fragrance-free barrier cream with twelve ingredients', hookStrategy: f => `${f} opener on the barrier cream`, retention: 'label detail then morning mirror', objective: 'order the barrier cream',
    scene: { schema: 'oge.scene.v1', task: 'image', intent: { objective: 'Calm bathroom still of a white cream tub beside a tap' }, productCategory: 'skincare', subject: { kind: 'product', description: 'white cream tub with a plain label' }, scene: { location: 'London bathroom', timeOfDay: 'morning', atmosphere: 'soft window light' }, output: { aspect: '9:16' } },
    plantedLift: 0.55, baseViews: 1500,
  },
  {
    key: 'kitchen', slug: 'kuechenwerk-de', name: 'Küchenwerk', category: 'kitchen tool', market: 'DE', marketTz: 'Europe/Berlin', brandTz: 'Europe/Berlin', currency: 'EUR', shopCurrency: 'EUR', locale: 'de-DE',
    product: { sku: 'KW-PRESSE-03', title: 'Küchenwerk Knoblauchpresse Edelstahl', priceMinor: 3490 }, igSubject: '17841400000303', ytChannel: 'UCkuechenwerk00000000003c', seedHandle: 'kuechenwerk_tools', scheduleWall: { hh: 17, mm: 45 },
    dna: { category: 'kitchen tool', voice: ['sachlich', 'handwerklich'], bannedPhrases: ['wunderwerkzeug'], productTerms: ['knoblauchpresse', 'edelstahl', 'dreiteilig'], benefits: ['leicht zu reinigen', 'zerlegt den Knoblauch ohne Reste'] },
    cta: 'Jetzt bestellen im Küchenwerk Shop', headline: 'Presse aus Edelstahl', bpm: 100,
    variants: [
      { family: 'ein_druck', hook: 'Eine Zehe, ein Griff, ein Druck', script: 'Die Knoblauchpresse aus Edelstahl zerlegt die Zehe ohne Reste. Dreiteilig, leicht zu reinigen unter fließendem Wasser.', caption: 'Eine Zehe, ein Druck: die dreiteilige Knoblauchpresse aus Edelstahl, leicht zu reinigen.' },
      { family: 'drei_teile', hook: 'Drei Teile, kein Rest in den Löchern', script: 'Die dreiteilige Knoblauchpresse wird unter dem Wasserhahn zerlegt. Edelstahl, leicht zu reinigen, zerlegt den Knoblauch ohne Reste.', caption: 'Drei Teile statt verstopfter Löcher: Küchenwerk Knoblauchpresse aus Edelstahl, schnell sauber.' },
    ],
    hypothesis: f => `Ein Einstieg mit ${f === 'drei_teile' ? 'der zerlegten Presse unter dem Wasserhahn' : 'dem einzelnen Druck auf die Zehe'} hält deutsche Hobbyköche länger im Video als der andere Einstieg bei der Küchenwerk Knoblauchpresse`,
    audience: 'Hobbyköche in Deutschland 28-55, die oft frisch kochen', relevance: 'dreiteilige Knoblauchpresse aus Edelstahl', hookStrategy: f => `${f} Einstieg bei der Knoblauchpresse`, retention: 'Zerlegen unter dem Wasserhahn, dann Pfanne', objective: 'Bestellung der Knoblauchpresse',
    scene: { schema: 'oge.scene.v1', task: 'image', intent: { objective: 'Nahaufnahme einer Edelstahl Knoblauchpresse auf Holzbrett' }, productCategory: 'kitchen tool', subject: { kind: 'product', description: 'garlic press in stainless steel, three parts' }, scene: { location: 'Küche in Hamburg', timeOfDay: 'Abend', atmosphere: 'warmes Licht' }, output: { aspect: '9:16' } },
    plantedLift: 1.0, baseViews: 1800,
  },
  {
    key: 'dog', slug: 'trailtail-ca', name: 'Trailtail', category: 'dog harness', market: 'CA', marketTz: 'America/Toronto', brandTz: 'America/Toronto', currency: 'CAD', shopCurrency: 'CAD', locale: 'en-CA',
    product: { sku: 'TT-HARNESS-M', title: 'Trailtail no-pull dog harness', priceMinor: 5400 }, igSubject: '17841400000404', ytChannel: 'UCtrailtail000000000004dd', seedHandle: 'trailtail_dogs', scheduleWall: { hh: 8, mm: 15 },
    dna: { category: 'dog harness', voice: ['friendly', 'outdoorsy'], bannedPhrases: ['cruelty'], productTerms: ['dog harness', 'chest strap', 'reflective trim'], benefits: ['spreads the pull across the chest', 'visible on dark trails'] },
    cta: 'Check out the Trailtail harness at the link', headline: 'Trailtail harness', bpm: 110,
    variants: [
      { family: 'collar_choke', hook: 'Watch the collar dig in when the dog spots a squirrel', script: 'A dog pulls on an old collar at the lake path, then the dog harness clips on. The chest strap spreads the pull and the reflective trim stays visible on dark trails.', caption: 'Squirrel at ten o clock. Trailtail dog harness with a chest strap that spreads the pull, reflective trim for dark trails.' },
      { family: 'hill_trot', hook: 'Same dog, same hill, a completely different trot', script: 'The dog trots up a forest hill wearing the Trailtail dog harness. Chest strap spreads the pull, reflective trim is visible on dark trails.', caption: 'Same dog, same hill. The Trailtail harness chest strap spreads the pull and the reflective trim shows on dark trails.' },
    ],
    hypothesis: f => `Opening with ${f === 'hill_trot' ? 'the relaxed hill trot' : 'the collar pulling moment'} should keep Canadian dog owners watching longer than the other opener for the Trailtail dog harness`,
    audience: 'Canadian dog owners 25-50 who walk on trails and lake paths', relevance: 'no-pull dog harness with chest strap and reflective trim', hookStrategy: f => `${f} opener on the dog harness`, retention: 'before and after on the same trail', objective: 'visit the harness product page',
    scene: { schema: 'oge.scene.v1', task: 'image', intent: { objective: 'Golden retriever wearing a red harness on a lake path' }, productCategory: 'pet', subject: { kind: 'animal', description: 'golden retriever in a red chest-strap harness' }, scene: { location: 'Ontario lake path', timeOfDay: 'early morning', weather: 'cold clear' }, output: { aspect: '9:16' } },
    plantedLift: 1.45, baseViews: 2100,
  },
  {
    key: 'camping', slug: 'emberfold-au', name: 'Emberfold', category: 'camping stove', market: 'US', marketTz: 'America/Los_Angeles', brandTz: 'Australia/Sydney', currency: 'AUD', shopCurrency: 'AUD', locale: 'en-US',
    product: { sku: 'EF-STOVE-02', title: 'Emberfold folding trail stove', priceMinor: 7900 }, igSubject: '17841400000505', ytChannel: 'UCemberfold0000000000005e', seedHandle: 'emberfold_outdoors', scheduleWall: { hh: 6, mm: 30 },
    dna: { category: 'camping stove', voice: ['laconic', 'bush-smart'], bannedPhrases: ['luxury'], productTerms: ['folding stove', 'windshield ring', 'mug-sized pouch'], benefits: ['boils two cups in about three minutes', 'folds flat for the pack'] },
    cta: 'Grab the Emberfold stove at the shop link', headline: 'Emberfold stove', bpm: 90,
    variants: [
      { family: 'dawn_boil', hook: 'First light, one flame, two cups before the tent is down', script: 'The folding stove lights on a dune ridge with the windshield ring on. Boils two cups in about three minutes, then folds flat for the pack.', caption: 'Dawn boil on the ridge: Emberfold folding stove with windshield ring, two cups in about three minutes.' },
      { family: 'pack_flat', hook: 'A whole stove inside a mug-sized pouch', script: 'The Emberfold folding stove packs into a mug-sized pouch, folds flat for the pack, then the windshield ring goes on and it boils two cups in about three minutes.', caption: 'A stove that disappears into a mug-sized pouch. Emberfold folding stove, windshield ring included.' },
    ],
    hypothesis: f => `Leading with ${f === 'pack_flat' ? 'the mug-sized pouch pack-away' : 'the dawn boil on the ridge'} should hold hikers longer than the other opener for the Emberfold folding stove`,
    audience: 'weekend hikers and overlanders 22-45 who carry their kit on foot', relevance: 'folding trail stove with windshield ring', hookStrategy: f => `${f} opener on the folding stove`, retention: 'boil clock then pack-away', objective: 'visit the stove product page',
    scene: { schema: 'oge.scene.v1', task: 'image', intent: { objective: 'Small folding stove with blue flame on a rocky ridge at dawn' }, productCategory: 'outdoor', subject: { kind: 'product', description: 'compact folding camping stove with blue flame' }, scene: { location: 'sandstone ridge', timeOfDay: 'sunrise', weather: 'light wind' }, output: { aspect: '9:16' } },
    plantedLift: 1.0, baseViews: 1200,
  },
];
