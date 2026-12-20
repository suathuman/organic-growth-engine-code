/**
 * Brand asset preparation/validation per platform: image geometry (header-parsed, no deps), bio length, link policy
 * (https + SSRF guard + same-brand domain allowlist). Minimums marked UNVERIFIED were not in the fetched official pages.
 */
import { checkOutboundUrl } from '../../infrastructure/security/url-guard.js';
import type { AccountPlatform } from '../../integrations/oauth/types.js';

export function imageInfo(b: Buffer): { type: 'png' | 'jpeg' | 'webp'; width: number; height: number } | null {
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47 && b.toString('ascii', 12, 16) === 'IHDR') return { type: 'png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1]!; if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) { i += 2; continue; }
      const len = b.readUInt16BE(i + 2);
      if ((m >= 0xc0 && m <= 0xcf) && ![0xc4, 0xc8, 0xcc].includes(m)) return { type: 'jpeg', height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
      i += 2 + len;
    }
    return null;
  }
  if (b.length > 30 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP' && b.toString('ascii', 12, 16) === 'VP8X') return { type: 'webp', width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
  return null;
}
export interface AssetRule { avatarMin: number; avatarMaxBytes: number; cover?: { minW: number; minH: number; maxBytes: number; ratio?: [number, number] }; bioMax: number }
export const ASSET_RULES: Record<AccountPlatform, AssetRule> = {
  instagram: { avatarMin: 320, avatarMaxBytes: 8_000_000, bioMax: 150 },                                                                                  // 320 square: UNVERIFIED
  facebook: { avatarMin: 320, avatarMaxBytes: 8_000_000, cover: { minW: 640, minH: 360, maxBytes: 8_000_000, ratio: [205, 78] }, bioMax: 255 },        // UNVERIFIED
  youtube: { avatarMin: 98, avatarMaxBytes: 4_000_000, cover: { minW: 2048, minH: 1152, maxBytes: 6_000_000, ratio: [16, 9] }, bioMax: 1000 },        // banner numbers: channelBanners.insert [S48]
  tiktok: { avatarMin: 200, avatarMaxBytes: 5_000_000, bioMax: 80 },                                                                                      // UNVERIFIED
};
export interface AssetInput { avatar?: Buffer; cover?: Buffer; bio?: string; link?: string; brandDomains: string[] }
export function validateProfileAssets(platform: AccountPlatform, a: AssetInput): { ok: boolean; problems: string[]; link?: string } {
  const r = ASSET_RULES[platform]; const p: string[] = [];
  if (!a.avatar) p.push('avatar missing');
  else {
    const i = imageInfo(a.avatar);
    if (!i) p.push('avatar is not a readable PNG/JPEG/WebP');
    else { if (i.width !== i.height) p.push(`avatar must be square (is ${i.width}x${i.height})`); if (Math.min(i.width, i.height) < r.avatarMin) p.push(`avatar must be at least ${r.avatarMin} px`); }
    if (a.avatar.length > r.avatarMaxBytes) p.push('avatar file too large');
  }
  if (a.cover) {
    const i = imageInfo(a.cover);
    if (!r.cover) p.push(`${platform} has no cover/banner`);
    else if (!i) p.push('cover is not a readable image');
    else {
      if (i.width < r.cover.minW || i.height < r.cover.minH) p.push(`cover must be at least ${r.cover.minW}x${r.cover.minH}`);
      if (r.cover.ratio && Math.abs(i.width / i.height - r.cover.ratio[0] / r.cover.ratio[1]) > 0.08) p.push(`cover aspect ratio must be about ${r.cover.ratio[0]}:${r.cover.ratio[1]}`);
      if (a.cover.length > r.cover.maxBytes) p.push('cover file too large');
    }
  }
  if (a.bio !== undefined && [...a.bio].length > r.bioMax) p.push(`bio is ${[...a.bio].length} chars, max ${r.bioMax} on ${platform}`);
  let link: string | undefined;
  if (a.link !== undefined) {
    const c = checkOutboundUrl(a.link, { allowlist: a.brandDomains });          // https (http not allowed: allowlist entries without http://), SSRF, same-brand domain
    if (!c.ok) p.push(`link refused: ${c.reason}`); else if (c.scheme !== 'https') p.push('link must be https'); else link = c.url;
  }
  return { ok: !p.length, problems: p, ...(link && { link }) };
}
