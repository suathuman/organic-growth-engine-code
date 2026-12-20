/**
 * Dedicated, brand-isolated Chrome workspaces (pre-live directive §3). One persistent profile per tenant × brand × platform under
 * the project's data dir — NEVER the user's personal Chrome profile (refused by path check). Profiles are 0700, carry a manifest
 * (brand, platform, market locale/timezone), and are single-session (exclusive lock file with stale-PID recovery), so two
 * workers can never drive the same identity concurrently. Cookies/sessions persist across restarts, which is what lets an
 * interrupted assisted signup continue instead of restarting.
 * Browser: the installed Google Chrome via playwright-core (no bundled browser download).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrowserContext } from 'playwright-core';

export const CHROME = process.env.OGE_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
export const PROFILES_ROOT = process.env.OGE_BROWSER_PROFILES ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../daten/browser-profiles');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLATFORM = /^(google|youtube|instagram|tiktok|facebook|meta_business|test)$/;
const PERSONAL = [path.join(os.homedir(), 'Library/Application Support/Google/Chrome'), path.join(os.homedir(), 'Library/Application Support/Chromium')];

export interface Workspace { profileDir: string; manifest: WorkspaceManifest; root?: string }
export interface WorkspaceManifest { tenantId: string; brandId: string; platform: string; locale: string; timezone: string; country: string; createdAt: string; chrome: string }

export function assertSafe(dir: string) {
  const real = path.resolve(dir);
  for (const p of PERSONAL) if (real === p || real.startsWith(p + path.sep)) throw new Error('refusing to use a personal Chrome profile');
  if (!real.startsWith(path.resolve(PROFILES_ROOT) + path.sep)) throw new Error('workspace outside the OGE profiles root');
}

export function provisionWorkspace(i: { tenantId: string; brandId: string; platform: string; locale: string; timezone: string; country: string }, root = PROFILES_ROOT): Workspace {
  if (!UUID.test(i.tenantId) || !UUID.test(i.brandId) || !PLATFORM.test(i.platform)) throw new Error('invalid workspace identity');
  if (!/^[a-z]{2}(-[A-Z]{2})?$/.test(i.locale) || !/^[A-Za-z_]+\/[A-Za-z_]+/.test(i.timezone) || !/^[A-Z]{2}$/.test(i.country)) throw new Error('invalid market config');
  const dir = path.join(root, i.tenantId, i.brandId, i.platform);
  if (root === PROFILES_ROOT) assertSafe(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.chmodSync(dir, 0o700);
  const mf = path.join(dir, 'oge-workspace.json');
  if (fs.existsSync(mf)) {
    const m = JSON.parse(fs.readFileSync(mf, 'utf8')) as WorkspaceManifest;
    if (m.tenantId !== i.tenantId || m.brandId !== i.brandId || m.platform !== i.platform) throw new Error('workspace manifest belongs to another identity');
    return { profileDir: dir, manifest: m, root };                          // idempotent
  }
  const m: WorkspaceManifest = { ...i, createdAt: new Date().toISOString(), chrome: CHROME };
  fs.writeFileSync(mf, JSON.stringify(m, null, 1), { mode: 0o600 });
  return { profileDir: dir, manifest: m, root };
}

/** Exclusive single-session lock (O_EXCL); a lock whose PID is dead is recovered. */
function lock(dir: string): () => void {
  const f = path.join(dir, 'oge-session.lock');
  for (let i = 0; i < 2; i++) {
    try { const fd = fs.openSync(f, 'wx', 0o600); fs.writeSync(fd, String(process.pid)); fs.closeSync(fd); return () => { try { fs.rmSync(f); } catch { /* already gone */ } }; }
    catch {
      const pid = Number(fs.readFileSync(f, 'utf8'));
      let alive = false; try { process.kill(pid, 0); alive = true; } catch { alive = false; }
      if (alive && pid !== process.pid) throw new Error(`workspace busy (pid ${pid})`);
      if (alive) throw new Error('workspace already open in this process');
      fs.rmSync(f);                                                        // stale lock of a crashed session
    }
  }
  throw new Error('could not lock workspace');
}

export async function openWorkspace(ws: Workspace, o: { headless?: boolean } = {}): Promise<{ context: BrowserContext; close: () => Promise<void> }> {
  const { chromium } = await import('playwright-core');
  // security review H7: enforce the personal-profile refusal at the point of USE too (manifests on disk could be tampered with)
  // resolve symlinks first (re-audit H7): a link inside the OGE root must not lead into the personal profile
  const real = fs.realpathSync(ws.profileDir);
  for (const p of PERSONAL) { const rp = fs.existsSync(p) ? fs.realpathSync(p) : p; if (real === rp || real.startsWith(rp + path.sep) || path.resolve(ws.profileDir).startsWith(p)) throw new Error('refusing to use a personal Chrome profile'); }
  const root = ws.root ?? PROFILES_ROOT;
  if (!fs.existsSync(root) || !real.startsWith(fs.realpathSync(root) + path.sep)) throw new Error('workspace resolves outside the OGE profiles root');
  if (!fs.existsSync(path.join(ws.profileDir, 'oge-workspace.json'))) throw new Error('not an OGE workspace (manifest missing)');
  const release = lock(ws.profileDir);
  try {
    const context = await chromium.launchPersistentContext(ws.profileDir, {
      executablePath: CHROME, headless: o.headless ?? true, locale: ws.manifest.locale, timezoneId: ws.manifest.timezone,
      args: ['--no-first-run', '--no-default-browser-check', '--disable-sync', '--password-store=basic', '--use-mock-keychain'],
      acceptDownloads: false, viewport: { width: 1280, height: 860 },
    });
    return { context, close: async () => { try { await context.close(); } finally { release(); } } };
  } catch (e) { release(); throw e; }
}
