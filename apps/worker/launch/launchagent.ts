/**
 * macOS LaunchAgent template generator for the OGE worker. It only RENDERS / WRITES the plist into a directory you choose — it never installs or
 * loads it (no launchctl, no ~/Library/LaunchAgents write): installing is an operator act (CLAUDE.md autonomy A3). An existing file is never overwritten
 * (a timestamped sibling is written instead). No secret is ever written into the plist: tokens stay in the Keychain and are read by refs at runtime.
 *  - KeepAlive only on crash (SuccessfulExit=false) so a graceful `launchctl stop`/SIGTERM exit is not resurrected;
 *  - ExitTimeOut = drain budget: launchd sends SIGTERM, the Runner stops claiming and drains in-flight jobs, SIGKILL only after the timeout
 *    (leases of a killed worker are recovered by the next process; outbox ambiguity → UNKNOWN_REMOTE, never a blind retry).
 */
import fs from 'node:fs';
import path from 'node:path';

export interface LaunchAgentOptions { tenantId: string; codeDir: string; nodeBin: string; tsxBin?: string; runDir: string; logDir: string; label?: string; db?: string; casRoot?: string; exitTimeoutS?: number; throttleS?: number; extraEnv?: Record<string, string> }
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export const labelFor = (o: Pick<LaunchAgentOptions, 'tenantId' | 'label'>) => o.label ?? `com.oge.worker.${o.tenantId.slice(0, 8)}`;

export function renderLaunchAgent(o: LaunchAgentOptions): string {
  if (!/^[0-9a-f-]{36}$/i.test(o.tenantId)) throw new Error('tenantId must be a uuid');
  for (const [k, v] of Object.entries({ codeDir: o.codeDir, nodeBin: o.nodeBin, runDir: o.runDir, logDir: o.logDir })) if (!path.isAbsolute(v)) throw new Error(`${k} must be absolute`);
  for (const [k, v] of Object.entries(o.extraEnv ?? {})) if (/token|secret|key|password/i.test(k) || /^(sk-|shpat_|IGQ)/.test(v)) throw new Error(`refusing to write a secret-looking env entry (${k}) into a plist; use Keychain refs`);
  const env: Record<string, string> = { OGE_DB: o.db ?? 'oge_dev', OGE_RUN_DIR: o.runDir, ...(o.casRoot && { OGE_CAS_ROOT: o.casRoot }), PATH: '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin', ...o.extraEnv };
  const args = o.tsxBin ? [o.tsxBin, path.join(o.codeDir, 'apps/worker/runner.ts'), o.tenantId] : [o.nodeBin, '--import', 'tsx', path.join(o.codeDir, 'apps/worker/runner.ts'), o.tenantId];
  const str = (s: string) => `<string>${esc(s)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${str(labelFor(o))}
  <key>ProgramArguments</key>
  <array>${args.map(a => `\n    ${str(a)}`).join('')}
  </array>
  <key>WorkingDirectory</key>${str(o.codeDir)}
  <key>EnvironmentVariables</key>
  <dict>${Object.entries(env).map(([k, v]) => `\n    <key>${esc(k)}</key>${str(v)}`).join('')}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>${o.throttleS ?? 30}</integer>
  <key>ExitTimeOut</key><integer>${o.exitTimeoutS ?? 60}</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key>${str(path.join(o.logDir, `worker-${o.tenantId.slice(0, 8)}.out.log`))}
  <key>StandardErrorPath</key>${str(path.join(o.logDir, `worker-${o.tenantId.slice(0, 8)}.err.log`))}
</dict>
</plist>
`;
}
/** Writes the plist (never overwrites, never installs). Returns the path; `installHint` is text for the operator. */
export function writeLaunchAgent(o: LaunchAgentOptions, outDir: string): { file: string; installHint: string } {
  fs.mkdirSync(outDir, { recursive: true }); const label = labelFor(o); let file = path.join(outDir, `${label}.plist`);
  if (fs.existsSync(file)) file = path.join(outDir, `${label}.${new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15)}.plist`);
  fs.writeFileSync(file, renderLaunchAgent(o), { flag: 'wx', mode: 0o644 });
  return { file, installHint: `NOT INSTALLED. To install (operator act): cp "${file}" ~/Library/LaunchAgents/ && launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/${path.basename(file)}` };
}
