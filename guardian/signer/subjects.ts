/** Subject encodings of Guardian-attested facts (shared by the Guardian service and the verifiers, which compare them EXACTLY). */
export const crosspostSubject = (src: string, dst: string, state: 'off' | 'on') => `auto_crosspost:${src}>${dst}:${state}`;
/** Acceptance G4: attested eligibility of ONE account for the TikTok API for Business video-publish route = "Accounts API access approved" AND "`host` is a verified URL property".
 *  Evidence kind 'policy', PASS, unexpired, same brand, listed in the publish capability's evidence_ids; compared EXACTLY by preflight. */
export const tiktokBusinessSubject = (accountId: string, host: string) => `tiktok_business_publish:${accountId}:${host.toLowerCase()}`;
