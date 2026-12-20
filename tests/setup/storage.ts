/**
 * Vitest global setup (Storage Guardian): every test run gets its own SSD-backed temp dir; TMPDIR/TMP/TEMP point there so
 * os.tmpdir(), Python tempfile and ffmpeg/whisper scratch never touch the internal disk. The dir is removed on teardown
 * (success AND failure); runs that died are recovered on the next start. No SSD → the run refuses to start.
 */
import { cleanupRun, createRunDir, recoverAbandoned } from '../../infrastructure/storage/guardian.js';

export default function setup() {
  const recovered = recoverAbandoned(30 * 60_000);
  const dir = createRunDir('test-run', 2 * 1024 ** 3); // 2 GiB headroom for media fixtures, CAS, dumps
  for (const k of ['TMPDIR', 'TMP', 'TEMP']) process.env[k] = dir;
  process.env.OGE_TEST_RUN_DIR = dir;
  if (recovered.length) console.log(`[storage-guardian] recovered ${recovered.length} abandoned run dir(s)`);
  const done = () => { try { cleanupRun(dir); } catch { /* best effort */ } };
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => { done(); process.exit(130); });
  return () => { done(); };
}
