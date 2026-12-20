/**
 * Fake Apify API v2 over REAL HTTP (research pipeline tests only — never presented as the real service).
 * Implements the endpoints documented in docs/research/provider-contracts-2026-11-28.md §5:
 *   POST /v2/actors/{id}/runs (201, query timeout/memory/maxItems/maxTotalChargeUsd/build), GET /v2/actor-runs/{id},
 *   POST /v2/actor-runs/{id}/abort, GET /v2/datasets/{id}/items (offset/limit + X-Apify-Pagination-* headers),
 *   GET /v2/store, GET /v2/actors/{id}, GET /v2/actor-builds/{id}.
 * Runs progress over polls (READY -> RUNNING -> terminal); the FIRST terminal read reports preliminary usage (contract: "first
 * post-completion read may be preliminary") and later reads the final value. Items are deterministic functions of the run INPUT
 * (so two brands researching different seeds never collide) and of how many times that input was fetched (metrics grow, so
 * velocity can be measured). Dataset field names are the FIXTURE ASSUMPTION of integrations/apify/mappings.ts — they prove our
 * code against this shape, not against the real actors.
 * Planted ground truth per TikTok profile (see `truthFor`): 16 posts aged 20-28 h; #3 and #12 outliers (14x / 11x median, both open with
 * a "POV:" hook), #7 and #14 underperformers (median/10, median/8), #5 sponsored (excluded from organic peers), #9 hidden plays (null), #10 genuine zero plays, one duplicate row.
 */
import http from 'node:http';
import crypto from 'node:crypto';

export interface ActorBehavior {
  kind: 'tiktok_posts' | 'tiktok_comments' | 'youtube_posts' | 'instagram_posts';
  pollsToFinish?: number; outcome?: 'SUCCEEDED' | 'FAILED' | 'TIMED-OUT';
  pricePerItemUsd?: number; fixedUsd?: number;
  zeroFillMissing?: boolean;                 // bad actor: hidden counts reported as 0 (null-vs-zero violation)
  renameFields?: Record<string, string>;     // schema drift: renamed output fields
  duplicateRows?: boolean; itemsAvailable?: number; failBeforeAnyItem?: boolean;
}
export interface FakeActor { id: string; title: string; pricingModel: 'FREE' | 'PRICE_PER_DATASET_ITEM' | 'PAY_PER_EVENT'; pricePerUnitUsd?: number; buildId: string; buildNumber: string;
  behavior: ActorBehavior; inputSchema: unknown; stats?: { total: number; failed: number } }
export interface Faults {
  rateLimitNext?: number; retryAfterS?: number | null; authExpired?: boolean; failAfterCreate?: number; hangAfterCreate?: number;
  datasetRateLimitNext?: number; dataset5xxNext?: number; overrunFactor?: number; badRequestNext?: number; totalLag?: number;
}
interface Run { id: string; actorId: string; input: Record<string, unknown>; query: Record<string, string>; polls: number; terminalReads: number; status: string; datasetId: string; items: unknown[];
  usageUsd: number; startedAt: string; finishedAt: string | null; outcome: string; aborted: boolean; maxTotalChargeUsd: number }

const hash = (s: string) => parseInt(crypto.createHash('sha256').update(s).digest('hex').slice(0, 8), 16);
function rng(seed: number) { let x = seed || 1; return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4294967296; }; }

export const FAKE_T0 = Date.parse('2026-11-27T12:00:00.000Z');

/** Ground truth for a TikTok profile at fetch number `k` (0-based). Exported so tests assert against the plant, not against our code. */
export function truthFor(handle: string, k = 0) {
  const r = rng(hash(`truth:${handle}`)); const median = 8000 + Math.floor(r() * 4000);
  const growth = 1 + 0.25 * k;
  const posts = Array.from({ length: 16 }, (_, i) => {
    const jitter = 0.7 + r() * 0.6;                              // 0.7..1.3 x median: never an outlier by itself
    let plays: number | null = Math.round(median * jitter * growth);
    if (i === 3) plays = Math.round(median * 14 * (1 + 0.8 * k));          // outlier (and accelerating)
    if (i === 12) plays = Math.round(median * 11 * (1 + 0.8 * k));         // second outlier
    if (i === 7) plays = Math.round(median / 10 * growth);                 // underperformer
    if (i === 14) plays = Math.round(median / 8 * growth);                 // second underperformer
    if (i === 5) plays = Math.round(median * 30);                          // sponsored: must not enter the organic baseline
    if (i === 9) plays = null;                                             // hidden
    if (i === 10) plays = 0;                                               // real zero
    const text = i === 3 || i === 12 ? 'POV: you found the perfect linen shirt' : i === 7 || i === 14 ? 'new drop in the shop' : i % 2 ? 'get ready with me' : 'new post for you';   // planted mechanism: outliers open with a POV hook
    return { i, text, id: `73${String(hash(`id:${handle}`) % 1e8).padStart(8, '0')}${String(i).padStart(4, '0')}`, plays, ageH: 20 + (i % 8), isAd: i === 5,
      soundId: i % 4 === 0 ? `snd-${handle}-hot` : `snd-${handle}-${i}`, hashtags: ['linenfashion', i % 2 ? 'ootd' : 'summerlook', `${handle.slice(0, 6)}style`], country: i % 5 === 0 ? 'DE' : i % 3 === 0 ? 'US' : null as string | null };
  });
  return { median, posts, outlierIndex: 3, underIndex: 7, outlierIndexes: [3, 12], underIndexes: [7, 14], adIndex: 5, hiddenIndex: 9, zeroIndex: 10 };
}

const COMMENT_POOL: Record<string, string[]> = {
  purchase: ['Where can I buy this?', 'I need this in my life, link please', 'take my money, how do I order', 'Wo kann ich das kaufen?'],
  question: ['What size is the model wearing?', 'Does it come in black?', 'is the fabric see through?', 'Welche Größe trägt sie?'],
  objection: ['way too expensive for a shirt', 'not sure the quality is worth that price', 'looks cheap honestly', 'zu teuer für so ein Shirt'],
  complaint: ['my order never arrived, scam', 'damaged and no refund, worst shop', 'support ignores me, I want my money back', 'kaputt angekommen, Rückerstattung bitte'],
  praise: ['love this look 😍', 'so beautiful!!', 'Wow toll', 'amazing colors'],
  neutral: ['first', 'lol', 'nice song', 'who is here from the other video'],
};
export const COMMENT_KINDS = Object.keys(COMMENT_POOL);

export async function startFakeApify(token = 'apify-test-token') {
  const faults: Faults = {}; const log: string[] = []; const datasetReads: Array<{ ds: string; offset: number; limit: number }> = [];
  const actors = new Map<string, FakeActor>(); const runs = new Map<string, Run>(); const datasets = new Map<string, Run>(); const fetchCounts = new Map<string, number>();
  const runStarts: string[] = [];

  const addActor = (a: Partial<FakeActor> & { id: string; behavior: ActorBehavior }): FakeActor => {
    const full: FakeActor = { title: a.id, pricingModel: 'FREE', buildId: `b_${hash(a.id).toString(16)}`, buildNumber: '0.1.7', inputSchema: { title: 'Input', type: 'object', properties: { profiles: { type: 'array', title: 'Profiles' }, resultsPerPage: { type: 'integer' } }, required: ['profiles'] }, ...a };
    actors.set(a.id, full); return full;
  };

  function generate(a: FakeActor, input: Record<string, unknown>, maxItems: number): unknown[] {
    const b = a.behavior; const out: unknown[] = [];
    const rename = (o: Record<string, unknown>) => { for (const [from, to] of Object.entries(b.renameFields ?? {})) if (from in o) { o[to] = o[from]; delete o[from]; } return o; };
    if (b.kind === 'tiktok_posts') {
      const profiles = ((input.profiles as string[] | undefined) ?? []).map(String); const tags = ((input.hashtags as string[] | undefined) ?? []).map(String);
      const key = JSON.stringify({ profiles, tags }); const k = fetchCounts.get(`${a.id}|${key}`) ?? 0; fetchCounts.set(`${a.id}|${key}`, k + 1);
      for (const h of profiles) {
        const t = truthFor(h, k);
        for (const p of t.posts) {
          const plays = b.zeroFillMissing ? 0 : p.plays;                       // bad actor: plays it cannot read are reported as 0
          out.push(rename({ id: p.id, text: `${p.text} #${p.hashtags.join(' #')}`, createTimeISO: new Date(FAKE_T0 - (p.ageH + 0) * 3600_000).toISOString(), webVideoUrl: `https://www.tiktok.com/@${h}/video/${p.id}`,
            authorMeta: { name: h, id: `u${hash(h)}` }, playCount: plays, diggCount: Math.round((p.plays ?? 0) * 0.05) || (b.zeroFillMissing ? 0 : null), commentCount: p.plays === 0 ? 0 : p.i % 4 === 0 ? null : 3 + p.i, shareCount: 2, collectCount: 1, isAd: p.isAd,
            hashtags: p.hashtags.map(name => ({ name })), mentions: p.i === 2 ? [`${h}_collab`] : [], musicMeta: { musicId: p.soundId, musicName: `sound ${p.soundId}`, musicOriginal: p.i % 2 === 0 },
            videoMeta: { duration: 14 + p.i }, ...(p.country ? { locationCreated: p.country } : {}) }));
        }
        if (b.duplicateRows !== false && profiles.length) out.push({ ...(out[2] as object) });
      }
      for (const h of tags) {                                                  // hashtag feed: posts by other authors (competitor discovery source)
        const r = rng(hash(`tag:${h}:${k}`));
        for (let i = 0; i < 6; i++) { const author = `rival${hash(h + i) % 9000}`; const id = `74${String(hash(`${h}:${i}`) % 1e8).padStart(8, '0')}${String(i).padStart(4, '0')}`;
          out.push(rename({ id, text: `#${h} look ${i}`, createTimeISO: new Date(FAKE_T0 - (6 + i) * 3600_000).toISOString(), webVideoUrl: `https://www.tiktok.com/@${author}/video/${id}`, authorMeta: { name: author, id: `u${hash(author)}` },
            playCount: Math.round(5000 + r() * 90000), diggCount: 100 + i, commentCount: 5, shareCount: 1, collectCount: 1, isAd: false, hashtags: [{ name: h }, { name: 'linenfashion' }], mentions: [],
            musicMeta: { musicId: `snd-tag-${h}-${i % 2}`, musicName: 'trend sound', musicOriginal: false }, videoMeta: { duration: 20 } })); }
      }
    } else if (b.kind === 'tiktok_comments') {
      const urls = ((input.postURLs as string[] | undefined) ?? []).map(String); const per = Number(input.commentsPerPost ?? 12);
      for (const u of urls) { const r = rng(hash(`c:${u}`)); for (let i = 0; i < per; i++) {
        const kind = COMMENT_KINDS[Math.floor(r() * COMMENT_KINDS.length)]!; const pool = COMMENT_POOL[kind]!; const text = pool[Math.floor(r() * pool.length)]!;
        out.push(rename({ cid: `c${hash(`${u}:${i}`)}${i}`, text, diggCount: Math.floor(r() * 20), uniqueId: `fan${hash(`${u}:u${i}`) % 5000}`, createTimeISO: new Date(FAKE_T0 - Math.floor(r() * 20) * 3600_000).toISOString(), videoWebUrl: u, replyCommentTotal: i % 5 === 0 ? 2 : 0, _truth: kind })); } }
    } else if (b.kind === 'youtube_posts') {
      for (const ch of ((input.channels as string[] | undefined) ?? []).map(String)) { const r = rng(hash(`yt:${ch}`)); for (let i = 0; i < 8; i++) {
        const id = `${crypto.createHash('sha1').update(`${ch}:${i}`).digest('base64url').slice(0, 11)}`;
        out.push(rename({ id, title: `short ${i}`, url: `https://www.youtube.com/shorts/${id}`, viewCount: i === 4 ? null : Math.round(1000 + r() * 9000), likes: i === 2 ? 0 : Math.round(r() * 300), commentsCount: Math.round(r() * 20), duration: `00:00:${String(20 + i).padStart(2, '0')}`, date: new Date(FAKE_T0 - (20 + i) * 3600_000).toISOString(), channelName: ch, channelId: `UC${hash(ch)}`, hashtags: ['#shorts'] })); } }
    } else {
      for (const u of ((input.username as string[] | undefined) ?? []).map(String)) { const r = rng(hash(`ig:${u}`)); for (let i = 0; i < 8; i++) {
        const sc = `C${String(hash(`${u}:${i}`)).padStart(10, '0')}`;
        out.push(rename({ shortCode: sc, videoPlayCount: i === 4 ? null : Math.round(1000 + r() * 9000), likesCount: Math.round(r() * 300), commentsCount: Math.round(r() * 20), videoDuration: 12 + i, timestamp: new Date(FAKE_T0 - (20 + i) * 3600_000).toISOString(), caption: `reel ${i} #ootd`, ownerUsername: u, url: `https://www.instagram.com/reel/${sc}/` })); } }
    }
    const cap = Math.min(maxItems, b.itemsAvailable ?? Infinity);
    return out.slice(0, cap);
  }

  const srv = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x'); log.push(`${req.method} ${u.pathname}${u.search}`);
    const json = (code: number, body: unknown, h: Record<string, string> = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(body)); };
    const err = (code: number, type: string, message: string, h: Record<string, string> = {}) => json(code, { error: { type, message } }, h);
    if (req.headers.authorization !== `Bearer ${token}` || faults.authExpired) return err(401, 'invalid-token', 'token invalid');
    const rl = () => { const h: Record<string, string> = {}; if (faults.retryAfterS != null) h['retry-after'] = String(faults.retryAfterS); return err(429, 'rate-limit-exceeded', 'slow down', h); };
    let body = ''; req.on('data', d => (body += d));
    req.on('end', () => {
      let m: RegExpExecArray | null;
      // ---- run an Actor
      if (req.method === 'POST' && (m = /^\/v2\/actors\/([^/]+)\/runs$/.exec(u.pathname))) {
        if (faults.rateLimitNext) { faults.rateLimitNext--; return rl(); }
        if (faults.badRequestNext) { faults.badRequestNext--; return err(400, 'invalid-input', 'bad input'); }
        const a = actors.get(decodeURIComponent(m[1]!).replace('~', '/')); if (!a) return err(404, 'record-not-found', 'Actor was not found');
        let input: Record<string, unknown>; try { input = body ? JSON.parse(body) : {}; } catch { return err(400, 'invalid-input', 'not json'); }
        const q = Object.fromEntries(u.searchParams); const maxItems = Number(q.maxItems ?? 1000), cap = Number(q.maxTotalChargeUsd ?? 1);
        if (!q.maxTotalChargeUsd) return err(400, 'invalid-input', 'maxTotalChargeUsd missing (fake requires hard cap)');
        const items = generate(a, input, maxItems); const b = a.behavior;
        let usage = (b.fixedUsd ?? 0) + items.length * (b.pricePerItemUsd ?? 0); if (a.pricingModel === 'FREE' && !b.pricePerItemUsd) usage = Math.max(usage, 0.002 + items.length * 0.0001);   // platform usage only
        const id = `run${crypto.randomBytes(5).toString('hex')}`; const outcome = b.failBeforeAnyItem ? 'FAILED' : (b.outcome ?? 'SUCCEEDED');
        const run: Run = { id, actorId: a.id, input, query: q, polls: 0, terminalReads: 0, status: 'READY', datasetId: `ds${crypto.randomBytes(5).toString('hex')}`, items: outcome === 'SUCCEEDED' ? items : items.slice(0, Math.floor(items.length / 2)),
          usageUsd: faults.overrunFactor ? usage * faults.overrunFactor : Math.min(usage, cap), startedAt: new Date().toISOString(), finishedAt: null, outcome, aborted: false, maxTotalChargeUsd: cap };
        if (outcome === 'FAILED' && b.failBeforeAnyItem) { run.items = []; run.usageUsd = 0; }
        runs.set(id, run); datasets.set(run.datasetId, run); runStarts.push(id);
        if (faults.failAfterCreate) { faults.failAfterCreate--; return err(502, 'bad-gateway', 'upstream'); }       // run EXISTS remotely, client sees 5xx
        if (faults.hangAfterCreate) { faults.hangAfterCreate--; return; }                                           // run exists, never answered
        return json(201, { data: runView(run, a) });
      }
      // ---- run status / abort
      if ((m = /^\/v2\/actor-runs\/([^/]+)(\/abort)?$/.exec(u.pathname))) {
        const run = runs.get(m[1]!); if (!run) return err(404, 'record-not-found', 'Run was not found');
        if (m[2]) { if (req.method !== 'POST') return err(405, 'method-not-allowed', 'POST'); if (!['SUCCEEDED', 'FAILED', 'TIMED-OUT', 'ABORTED'].includes(run.status)) { run.aborted = true; run.status = 'ABORTED'; run.finishedAt = new Date().toISOString(); run.items = run.items.slice(0, 2); run.usageUsd = Math.min(run.usageUsd, 0.01); } return json(200, { data: runView(run, actors.get(run.actorId)!) }); }
        if (faults.rateLimitNext) { faults.rateLimitNext--; return rl(); }
        const a = actors.get(run.actorId)!;
        if (!['SUCCEEDED', 'FAILED', 'TIMED-OUT', 'ABORTED'].includes(run.status)) {
          run.polls++; const need = a.behavior.pollsToFinish ?? 3;
          if (run.polls >= need) { run.status = run.outcome; run.finishedAt = new Date().toISOString(); } else run.status = run.polls === 1 ? 'RUNNING' : 'RUNNING';
        } else run.terminalReads++;
        return json(200, { data: runView(run, a) });
      }
      // ---- dataset items
      if (req.method === 'GET' && (m = /^\/v2\/datasets\/([^/]+)\/items$/.exec(u.pathname))) {
        if (faults.datasetRateLimitNext) { faults.datasetRateLimitNext--; return rl(); }
        if (faults.dataset5xxNext) { faults.dataset5xxNext--; return err(503, 'service-unavailable', 'try later'); }
        const run = datasets.get(m[1]!); if (!run) return err(404, 'record-not-found', 'Dataset was not found');
        const offset = Number(u.searchParams.get('offset') ?? 0), limit = Number(u.searchParams.get('limit') ?? (run.items.length || 1000));
        datasetReads.push({ ds: run.datasetId, offset, limit });
        const page = run.items.slice(offset, offset + limit);
        return json(200, page, { 'x-apify-pagination-offset': String(offset), 'x-apify-pagination-limit': String(limit), 'x-apify-pagination-count': String(page.length), 'x-apify-pagination-total': String(Math.max(0, run.items.length - (faults.totalLag ?? 0)))   /* totalLag simulates an inconsistent (UNVERIFIED) Total header */, 'x-apify-pagination-desc': 'false' });
      }
      // ---- store / actor detail / build
      if (req.method === 'GET' && u.pathname === '/v2/store') {
        const s = (u.searchParams.get('search') ?? '').toLowerCase(), pm = u.searchParams.get('pricingModel'); const lim = Number(u.searchParams.get('limit') ?? 100), withSchema = u.searchParams.get('includeInputSchema') === 'true';
        const items = [...actors.values()].filter(a => (!s || a.id.toLowerCase().includes(s) || a.title.toLowerCase().includes(s)) && (!pm || a.pricingModel === pm)).slice(0, withSchema ? Math.min(lim, 10) : lim).map(a => ({
          id: `id_${a.id}`, title: a.title, name: a.id.split('/')[1], username: a.id.split('/')[0], description: a.title, categories: ['SOCIAL_MEDIA'], stats: { totalUsers: 1000, totalRuns: 50000, actorReviewRating: 4.5 },
          currentPricingInfo: { pricingModel: a.pricingModel, ...(a.pricePerUnitUsd !== undefined && { pricePerUnitUsd: a.pricePerUnitUsd, unitName: 'result' }) }, ...(withSchema && { inputSchema: a.inputSchema }) }));
        return json(200, { data: { total: items.length, count: items.length, offset: 0, limit: lim, desc: false, items } });
      }
      if (req.method === 'GET' && (m = /^\/v2\/actors\/([^/]+)$/.exec(u.pathname))) {
        const a = actors.get(decodeURIComponent(m[1]!).replace('~', '/')); if (!a) return err(404, 'record-not-found', 'Actor was not found');
        const st = a.stats ?? { total: 100, failed: 2 };
        return json(200, { data: { id: `id_${a.id}`, name: a.id.split('/')[1], username: a.id.split('/')[0], title: a.title, isPublic: true, isDeprecated: false,
          stats: { publicActorRunStats30Days: { ABORTED: 0, FAILED: st.failed, SUCCEEDED: st.total - st.failed, 'TIMED-OUT': 0, TOTAL: st.total } },
          pricingInfos: [{ pricingModel: a.pricingModel, startedAt: '2026-01-01T00:00:00.000Z', ...(a.pricePerUnitUsd !== undefined && { pricePerUnitUsd: a.pricePerUnitUsd }) }],
          defaultRunOptions: { build: 'latest', timeoutSecs: 300, memoryMbytes: 1024, maxItems: 100 }, taggedBuilds: { latest: { buildId: a.buildId, buildNumber: a.buildNumber, finishedAt: '2026-11-01T00:00:00.000Z' } }, exampleRunInput: { body: '{}' } } });
      }
      if (req.method === 'GET' && (m = /^\/v2\/actor-builds\/([^/]+)$/.exec(u.pathname))) {
        const a = [...actors.values()].find(x => x.buildId === m![1]); if (!a) return err(404, 'record-not-found', 'Build was not found');
        return json(200, { data: { id: a.buildId, buildNumber: a.buildNumber, actorDefinition: { input: a.inputSchema } } });
      }
      return err(404, 'record-not-found', 'unknown path');
    });
  });
  function runView(run: Run, a: FakeActor) {
    const terminal = ['SUCCEEDED', 'FAILED', 'TIMED-OUT', 'ABORTED'].includes(run.status);
    // first read after completion is PRELIMINARY (contract §5.2); the running figure also grows so overruns are observable
    const usage = !terminal ? run.usageUsd * Math.min(1, run.polls / ((a.behavior.pollsToFinish ?? 3) || 1)) : run.terminalReads === 0 && run.status !== 'ABORTED' ? run.usageUsd * 0.6 : run.usageUsd;
    const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
    return { id: run.id, actId: `id_${a.id}`, status: run.status, startedAt: run.startedAt, finishedAt: run.finishedAt, buildId: a.buildId, buildNumber: a.buildNumber, defaultDatasetId: run.datasetId, defaultKeyValueStoreId: `kv_${run.id}`,
      options: { build: run.query.build ?? 'latest', timeoutSecs: Number(run.query.timeout ?? 300), memoryMbytes: Number(run.query.memory ?? 1024), maxItems: Number(run.query.maxItems ?? 0), maxTotalChargeUsd: run.maxTotalChargeUsd },
      usageTotalUsd: r6(usage), usageUsd: { COMPUTE_UNITS: 0.0001 }, pricingInfo: { pricingModel: a.pricingModel }, chargedEventCounts: usage > 0 && a.pricingModel === 'PAY_PER_EVENT' ? { 'apify-default-dataset-item': run.items.length } : {} };
  }
  let base = '';
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${(srv.address() as { port: number }).port}/v2`; r(); }));
  return { base, token, faults, log, runs, runStarts, datasetReads, actors, addActor,
    close: () => new Promise<void>(r => { srv.closeAllConnections(); srv.close(() => r()); }) };
}
export type FakeApify = Awaited<ReturnType<typeof startFakeApify>>;
