/**
 * Synthetic test media (ground truth by construction): a beat track with KNOWN BPM/phase and SFX stings, all generated with the
 * pinned ffmpeg `aevalsrc`. They are OGE-generated, so they carry an OGE self-issued licence record (source 'generated:oge-synth').
 * That is NOT a statement about any real music library — it only lets the licence gate be exercised with a legitimate track.
 */
import path from 'node:path';
import { ffmpeg } from './proc.js';
import { sha256File, type MusicTrack } from './music.js';
import { EDIT_PLATFORMS } from './specs.js';

export interface SynthTrackOpts { bpm: number; offsetS: number; durationS: number; file: string; id?: string }
/** Kick on every beat (accented on the bar), hat noise on the off-beat, bass + arpeggio so it is not a pure click track. */
export async function synthBeatTrack(o: SynthTrackOpts): Promise<MusicTrack & { truth: { bpm: number; offsetS: number } }> {
  const P = (60 / o.bpm).toFixed(6), off = o.offsetS.toFixed(4);
  const u = `(t-${off})`, g = `gte(t,${off})`, ph = `mod(${u},${P})`, bar = `mod(floor(${u}/${P}),4)`;
  const kick = `${g}*(0.55+0.25*eq(${bar},0))*sin(2*PI*(48+110*exp(-${ph}*38))*${ph}*1)*exp(-${ph}*9)`;
  const hatPh = `mod(${u}+${P}/2,${P})`;
  const hat = `${g}*0.11*(random(0)*2-1)*exp(-${hatPh}*70)`;
  const bass = `${g}*0.10*sin(2*PI*55*t)*(0.7+0.3*sin(2*PI*t/${P}/8))`;
  const arp = `${g}*0.05*sin(2*PI*(220*pow(2,floor(mod(${u}/(${P}/2),8))*3/12))*t)*exp(-mod(${u},${P}/2)*6)`;
  const expr = `${kick}+${hat}+${bass}+${arp}`;
  await ffmpeg(['-f', 'lavfi', '-i', `aevalsrc='${expr}':s=48000:d=${o.durationS}:c=stereo`, '-ar', '48000', '-c:a', 'pcm_s16le', o.file], { timeoutMs: 120_000 });
  const sha = sha256File(o.file);
  return { id: o.id ?? `synth-${o.bpm}bpm`, path: o.file, title: `OGE synthetic beat ${o.bpm} BPM`, truth: { bpm: o.bpm, offsetS: o.offsetS },
    license: { source: 'generated:oge-synth (ffmpeg aevalsrc)', licenseId: `OGE-SYNTH-${sha.slice(0, 12)}`, allowedPlatforms: [...EDIT_PLATFORMS], expiry: '2099-12-31', commercialUse: true, territories: ['WORLD'], sha256: sha } };
}
export async function synthSfx(dir: string): Promise<{ hit: string; whoosh: string }> {
  const hit = path.join(dir, 'sfx_hit.wav'), whoosh = path.join(dir, 'sfx_whoosh.wav');
  await ffmpeg(['-f', 'lavfi', '-i', `aevalsrc='0.9*sin(2*PI*(70+160*exp(-t*40))*t)*exp(-t*14)+0.25*(random(1)*2-1)*exp(-t*60)':s=48000:d=0.35:c=stereo`, '-c:a', 'pcm_s16le', hit]);
  await ffmpeg(['-f', 'lavfi', '-i', `aevalsrc='0.5*(random(2)*2-1)*sin(PI*min(t/0.5,1))':s=48000:d=0.5:c=stereo`, '-af', 'highpass=f=900,lowpass=f=7000', '-c:a', 'pcm_s16le', whoosh]);
  return { hit, whoosh };
}
