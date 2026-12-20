'use strict';
/* Approve-all panel on the Command Wall (ADR-028 ACCEPTED, option a). Own module: app.js only exposes window.OGE_CONSOLE = { api, h, idemKey }.
 * Server values go in as textContent only. Read-only display of what the manifest says; this panel cannot change a caption, time, platform or AI label. */
(function () {
  const O = window.OGE_CONSOLE; const panel = document.getElementById('approveAllPanel'); if (!O || !panel) return;
  const { h, idemKey } = O;
  // The approver is a SEPARATE loopback process (ADR-028 a). Its origin comes from the server-templated <meta> (and the CSP connect-src), never from the URL or storage.
  const ORIGIN_RE = /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/;
  const meta = document.querySelector('meta[name="oge-approver-origin"]');
  const ORIGIN = meta && ORIGIN_RE.test(meta.content) ? meta.content : null;
  if (!ORIGIN) return;
  // Own fetch (not O.api): a 401 from the approver must NOT wipe the console session; any failure just hides the panel.
  async function api(method, path, body, idem) {
    const headers = { authorization: 'Bearer ' + sessionStorage.getItem('oge.console.token') };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (idem) headers['idempotency-key'] = idem;
    const r = await fetch(ORIGIN + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store', credentials: 'omit', mode: 'cors' });
    let data = null; try { data = await r.json(); } catch { /* empty */ }
    if (!r.ok) { const e = new Error((data && data.error) || ('HTTP ' + r.status)); e.status = r.status; throw e; }
    return data;
  }
  const PLAT = { instagram: 'IG', tiktok: 'TT', youtube: 'YT', facebook: 'FB' };
  const abs = iso => iso ? new Intl.DateTimeFormat('tr-TR', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(iso)) : '–';
  let days = 7, busy = false;

  async function load() {
    if (!sessionStorage.getItem('oge.console.token')) return;
    let pv;
    try { pv = await api('GET', '/v1/console/approve-all/preview?days=' + days); }
    catch (e) { if (!e.status || [401, 403, 404, 503].includes(e.status)) { panel.hidden = true; return; }   /* unreachable approver (no status: network/CORS/CSP) or not allowed: stay hidden */
      panel.hidden = false; panel.replaceChildren(h('p', { class: 'err' }, 'Onay listesi alınamadı: ' + e.message)); return; }
    render(pv);
  }
  function render(pv) {
    panel.hidden = false;
    const ready = pv.items.filter(i => i.ready && i.digest);
    const horizon = h('select', { 'aria-label': 'Ufuk (gün)' }, [1, 3, 7, 14, 30].map(n => h('option', { value: n, selected: n === days }, n + ' gün')));
    horizon.addEventListener('change', () => { days = Number(horizon.value); load(); });
    const head = h('div', { class: 'trow' }, h('strong', null, 'Tümünü onayla'), ' ', horizon, h('span', { class: 'muted' }, pv.count ? ` · toplam ${pv.ready} hazır` + (pv.count > pv.ready ? `, ${pv.count - pv.ready} eksik` : '') + (pv.beyondHorizon ? ` · ufuk dışı ${pv.beyondHorizon}` : '') + (pv.truncated ? ' · ilk 100' : '') : ''));
    if (!pv.count) { panel.replaceChildren(head, h('p', { class: 'muted' }, 'Bekleyen onay yok.')); return; }
    const out = h('div', null);
    const send = async (subset, btn, label) => {
      if (busy || !subset.length) return; busy = true; btn.disabled = true; btn.textContent = 'Gönderiliyor…';
      try {
        const r = await api('POST', '/v1/console/approve-all/confirm', { items: subset.map(i => ({ job_id: i.jobId, digest: i.digest })) }, idemKey());   // fresh key per click; the single path refuses closed items
        out.replaceChildren(h('p', null, `${r.approved} onaylandı, ${r.skipped} atlandı, ${r.alreadyHandled} zaten işlenmişti. Denetim kaydı: ${r.auditId || '–'}`),
          h('ul', { class: 'items' }, r.results.filter(x => x.status !== 'approved').map(x => h('li', null, x.jobId.slice(0, 8) + ' · ' + x.status + ' · ' + x.code))));
        busy = false; setTimeout(load, 1500);
      } catch (e) { busy = false; btn.disabled = false; btn.textContent = label; out.replaceChildren(h('p', { class: 'err' }, 'Gönderilemedi: ' + e.message)); }
    };
    const all = h('button', { type: 'button', class: 'primary', disabled: !ready.length }, `Tümünü onayla (${ready.length})`);
    all.addEventListener('click', () => send(ready, all, `Tümünü onayla (${ready.length})`));
    const state = pv.count === pv.ready ? h('p', { class: 'muted' }, 'Düzenlenecek bir şey yok — hazır. Her kalem kendi zamanında yayınlanır; etiket bilgisi manifestte kayıtlı haliyle gösterilir.') : h('p', { class: 'err' }, 'Eksik kalemler toplu işleme girmez; uydurulmaz.');
    const groups = pv.days.map(d => {
      const its = pv.items.filter(i => (i.day ?? 'eksik') === d.day); const dayReady = its.filter(i => i.ready && i.digest);
      const b = h('button', { type: 'button', class: 'ghost', disabled: !dayReady.length }, `Yalnız bu günü onayla (${dayReady.length})`);
      b.addEventListener('click', () => send(dayReady, b, `Yalnız bu günü onayla (${dayReady.length})`));
      return h('details', { open: true }, h('summary', null, `${d.day} · ${d.ready}/${d.count} hazır `, b),
        h('table', { class: 'btable' }, h('thead', null, h('tr', null, ['Marka', 'Platform', 'Başlık (açıklama)', 'Zaman', 'Yapay içerik', 'Preflight'].map(x => h('th', null, x)))),
          h('tbody', null, its.map(i => h('tr', { class: !i.ready || (i.preflight && i.preflight.decision === 'DENIED') ? 'skipd' : '' },
            h('td', null, i.brandName), h('td', null, PLAT[i.platform] || i.platform),
            h('td', null, i.ready ? i.caption + (i.captionTruncated ? '…' : '') : 'eksik: ' + i.missing.join(', ') + (i.error ? ' (' + i.error + ')' : '')),
            h('td', { class: 'm' }, abs(i.dueAtUtc)), h('td', null, i.synthetic === null ? '?' : i.synthetic ? 'AI etiketi: AÇIK' : 'AI etiketi: yok'),
            h('td', { class: 'm' }, i.preflight ? i.preflight.decision + (i.preflight.codes.length ? ' · ' + i.preflight.codes.join(', ') : '') : '–'))))));
    });
    panel.replaceChildren(head, state, all, ...groups, out);
  }
  addEventListener('load', load); setInterval(() => { if (!busy && !document.hidden) load(); }, 60000);
})();
