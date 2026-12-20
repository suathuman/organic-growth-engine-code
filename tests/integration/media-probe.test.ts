/** Media probe on real FFmpeg-generated fixtures (synthetic test patterns, not creative). Decoded, not just probed. */
import { beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { CODE_DIR, PROJECT_DIR } from '../../infrastructure/database/config.js';
import { pythonPath } from '../../engines/deep-research/media-segments.js';

const PY = pythonPath(); // audit M-7: no PATH lookup
const probe = (f: string) => JSON.parse(execFileSync(PY, ['-I', path.join(CODE_DIR, 'workers/media/probe.py'), f]).toString());
let dir = '';
const gen = (name: string, size: string, secs: number, audio: boolean) => {
  const f = path.join(dir, `${name}.mp4`);
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=s=${size}:r=30`, ...(audio ? ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000'] : []),
    '-t', String(secs), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', ...(audio ? ['-c:a', 'aac'] : []), '-shortest', f]);
  return f;
};
beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oge-media-')); });

describe('media probe', () => {
  it('valid 1080x1920 H.264/AAC: 9:16, audio, decoded duration ≈ 3 s, hash matches bytes', () => {
    const f = gen('valid', '1080x1920', 3, true); const r = probe(f);
    expect(r).toMatchObject({ ok: true, width: 1080, height: 1920, aspect_9_16: true, has_audio: true, video_codec: 'h264', audio_codec: 'aac' });
    expect(Math.abs(r.decoded_duration_ms - 3000)).toBeLessThan(100);
    expect(r.file_sha256).toBe(crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'));
  }, 60_000);
  it('silent clip is reported as has_audio=false (explicit, not unknown)', () => {
    expect(probe(gen('silent', '720x1280', 1, false))).toMatchObject({ ok: true, has_audio: false, aspect_9_16: true });
  }, 60_000);
  it('landscape is flagged not 9:16', () => {
    expect(probe(gen('land', '1280x720', 1, true))).toMatchObject({ ok: true, aspect_9_16: false });
  }, 60_000);
  it('corrupt, truncated and empty files fail closed', () => {
    const bad = path.join(dir, 'bad.mp4'); fs.writeFileSync(bad, 'not a movie');
    expect(probe(bad).ok).toBe(false);
    const full = fs.readFileSync(gen('trunc-src', '720x1280', 2, true)); const tr = path.join(dir, 'trunc.mp4'); fs.writeFileSync(tr, full.subarray(0, Math.floor(full.length * 0.6)));
    expect(probe(tr).ok).toBe(false);
    const empty = path.join(dir, 'empty.mp4'); fs.writeFileSync(empty, '');
    expect(probe(empty)).toMatchObject({ ok: false, reason: 'not_regular_or_empty' });
  }, 60_000);
});

describe('audit M-8: untrusted container / size limits', () => {
  it('an HLS playlist pointing at a local file is refused (no playlist/concat demuxers)', () => {
    const v = gen('hlsrc', '720x1280', 1, false);
    const m3u8 = path.join(dir, 'evil.m3u8');
    fs.writeFileSync(m3u8, `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1.0,\nfile://${v}\n#EXT-X-ENDLIST\n`);
    const r = probe(m3u8); expect(r.ok).toBe(false); expect(String(r.reason)).toMatch(/container_not_allowed|probe_failed/);
  }, 60_000);
  it('frames larger than 4096 px are refused before decode', () => {
    const f = gen('huge', '4112x16', 1, false); const r = probe(f);
    expect(r).toMatchObject({ ok: false, reason: 'dimensions_exceed_limit' });
  }, 60_000);
});
