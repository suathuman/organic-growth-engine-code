/** Health file reader for supervisors / `--health` CLI: alive = fresh heartbeat file written by the Runner (atomic tmp+rename). */
import fs from 'node:fs';
export interface HealthReport { ok: boolean; reason: string; ageMs: number | null; pid: number | null; cycles: number | null; inFlight: number | null; stopping: boolean | null; gate: string | null }
export function readHealth(file: string, maxAgeMs = 60_000, now = Date.now()): HealthReport {
  const bad = (reason: string): HealthReport => ({ ok: false, reason, ageMs: null, pid: null, cycles: null, inFlight: null, stopping: null, gate: null });
  let j: { at?: string; pid?: number; cycles?: number; inFlight?: number; stopping?: boolean; gate?: string | null };
  try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return bad('health file missing or unreadable'); }
  const ageMs = now - Date.parse(j.at ?? ''); if (!Number.isFinite(ageMs)) return bad('health file has no timestamp');
  let alive = true; try { process.kill(j.pid ?? 0, 0); } catch { alive = false; }
  const ok = ageMs <= maxAgeMs && alive && !j.stopping;
  return { ok, reason: ok ? 'ok' : !alive ? 'process not running' : j.stopping ? 'shutting down' : `stale heartbeat (${Math.round(ageMs / 1000)}s)`, ageMs, pid: j.pid ?? null, cycles: j.cycles ?? null, inFlight: j.inFlight ?? null, stopping: j.stopping ?? null, gate: j.gate ?? null };
}
