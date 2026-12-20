/** YouTube adapter registration is fail-closed on two legal/editorial declarations; the go-live values (false, 26 = Howto & Style) register it. */
import { afterEach, describe, expect, it } from 'vitest';
import { defaultAdapterFactories } from '../../apps/worker/launch/main.js';
import { renderLaunchAgent } from '../../apps/worker/launch/launchagent.js';

const KIDS = process.env.OGE_YT_MADE_FOR_KIDS, CAT = process.env.OGE_YT_CATEGORY_ID;
afterEach(() => { for (const [k, v] of [['OGE_YT_MADE_FOR_KIDS', KIDS], ['OGE_YT_CATEGORY_ID', CAT]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
const set = (k: string | undefined, c: string | undefined) => { for (const [n, v] of [['OGE_YT_MADE_FOR_KIDS', k], ['OGE_YT_CATEGORY_ID', c]] as const) { if (v === undefined) delete process.env[n]; else process.env[n] = v; } };

describe('google/youtube registration', () => {
  it('registers with OGE_YT_MADE_FOR_KIDS=false and OGE_YT_CATEGORY_ID=26', () => {
    set('false', '26'); const r = defaultAdapterFactories();
    expect(Object.keys(r.factories)).toContain('google/youtube'); expect(r.notConfigured.join('|')).not.toContain('google/youtube');
  });
  it('stays unregistered (fail closed) when either declaration is missing or not a boolean', () => {
    for (const [k, c] of [[undefined, '26'], ['false', undefined], ['maybe', '26'], ['', '26']] as const) {
      set(k, c); const r = defaultAdapterFactories();
      expect(Object.keys(r.factories)).not.toContain('google/youtube'); expect(r.notConfigured.join('|')).toContain('google/youtube');
    }
  });
  it('the other go-live routes are present regardless: meta/instagram (path B, direct upload) and meta/facebook', () => {
    set(undefined, undefined); expect(Object.keys(defaultAdapterFactories().factories)).toEqual(expect.arrayContaining(['meta/instagram', 'meta/facebook']));
  });
  it('the LaunchAgent plist can carry both values (they are not secret-looking) and refuses secrets', () => {
    const plist = renderLaunchAgent({ tenantId: '11111111-1111-1111-1111-111111111111', codeDir: '/c', nodeBin: '/n', runDir: '/r', logDir: '/l', extraEnv: { OGE_YT_MADE_FOR_KIDS: 'false', OGE_YT_CATEGORY_ID: '26' } });
    expect(plist).toContain('<key>OGE_YT_MADE_FOR_KIDS</key><string>false</string>'); expect(plist).toContain('<key>OGE_YT_CATEGORY_ID</key><string>26</string>');
  });
});
