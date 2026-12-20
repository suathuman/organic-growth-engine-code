'use strict';
/* OGE Komuta Duvarı (ADR-023). Plain JS, no dependencies, no inline handlers (CSP script-src 'self').
 * Every value from the server goes in as textContent / attributes, never as HTML.
 * The token lives in sessionStorage only (gone with the tab). A "#token=" fragment is accepted once and stripped. */
(function () {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const h = (tag, attrs, ...kids) => {
    const e = document.createElement(tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') e.className = v; else if (k === 'dataset') Object.assign(e.dataset, v);
      else if (k === 'style') for (const [sk, sv] of Object.entries(v)) e.style.setProperty(sk, sv);
      else e.setAttribute(k, v === true ? '' : String(v));
    }
    for (const k of kids.flat()) if (k !== null && k !== undefined && k !== false) e.append(k instanceof Node ? k : document.createTextNode(String(k)));
    return e;
  };
  const svg = (tag, attrs) => { const e = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v)); return e; };

  const KEY = 'oge.console.token';
  const REFRESH_MS = 20000;
  const RM = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const S = { phones: null, wall: null, budget: null, tasks: null, brand: '', platform: '', q: '', onlyIssues: false, view: 'grid', active: null, sel: new Set(), lastOk: 0, timer: null, woke: false };

  // ---------- token ----------
  (function takeFragment() {
    const m = /^#token=([A-Za-z0-9_-]{32,128})$/.exec(location.hash);
    if (m) { sessionStorage.setItem(KEY, m[1]); history.replaceState(null, '', location.pathname); }
  })();
  const token = () => sessionStorage.getItem(KEY);

  async function api(method, url, body, idem) {
    const headers = { authorization: 'Bearer ' + token() };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (idem) headers['idempotency-key'] = idem;
    const r = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store', credentials: 'omit' });
    let data = null; try { data = await r.json(); } catch { /* empty */ }
    if (r.status === 401) { sessionStorage.removeItem(KEY); showLogin('Token geçersiz ya da süresi dolmuş.'); throw new Error('unauthenticated'); }
    if (!r.ok) { const e = new Error((data && data.error) || ('HTTP ' + r.status)); e.status = r.status; throw e; }
    return data;
  }
  const idemKey = () => 'wall-' + Array.from(crypto.getRandomValues(new Uint8Array(18)), b => b.toString(16).padStart(2, '0')).join('');

  window.OGE_CONSOLE = { api, h, idemKey };   // approve-all.js wiring point (ADR-028)

  // ---------- words ----------
  const PLAT = { instagram: 'IG', tiktok: 'TT', youtube: 'YT', facebook: 'FB' };
  const STATUS_TR = { ACTIVE: 'Aktif', RECONNECT: 'Yeniden bağlan', REVOKED: 'Yetki geri alındı', SUSPENDED: 'Askıda', BLOCKED_POLICY: 'Politika engeli', CONFLICT: 'Çakışma',
    READY_FOR_PILOT: 'Pilota hazır', PROFILE_VERIFIED: 'Profil doğrulandı', OAUTH_CONNECTED: 'Bağlandı', WAIT_USER: 'Kullanıcı bekleniyor', WAIT_VERIFICATION: 'Doğrulama bekleniyor',
    SETUP_IN_PROGRESS: 'Kurulumda', OWNERSHIP_READBACK: 'Sahiplik okunuyor', ACCOUNT_INTENT: 'Planlandı', ASSETS_PREPARED: 'Varlıklar hazır', ROUTE_SELECTED: 'Yol seçildi',
    UNKNOWN_CREATION: 'Oluşturma belirsiz', EXISTING_ACCOUNT_FOUND: 'Mevcut hesap bulundu' };
  const LOST = new Set(['RECONNECT', 'REVOKED', 'SUSPENDED', 'BLOCKED_POLICY', 'CONFLICT']);
  const LEVEL_TR = { global: 'tüm sistem', tenant: 'kiracı', brand: 'marka', account: 'hesap' };
  const WAIT_TR = { WAIT_USER: 'insan', WAIT_AUTH: 'yetki', WAIT_BUDGET: 'bütçe', WAIT_QUOTA: 'kota' };
  const nf = new Intl.NumberFormat('tr-TR');
  const rtf = new Intl.RelativeTimeFormat('tr', { numeric: 'auto', style: 'short' });
  function rel(iso) {
    if (!iso) return '–';
    const s = (Date.parse(iso) - Date.now()) / 1000, a = Math.abs(s);
    if (a < 60) return rtf.format(Math.round(s), 'second');
    if (a < 3600) return rtf.format(Math.round(s / 60), 'minute');
    if (a < 86400 * 2) return rtf.format(Math.round(s / 3600), 'hour');
    return rtf.format(Math.round(s / 86400), 'day');
  }
  const abs = iso => iso ? new Intl.DateTimeFormat('tr-TR', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso)) : '–';
  function money(minor, ccy) {
    let digits = 2; try { digits = new Intl.NumberFormat('tr-TR', { style: 'currency', currency: ccy }).resolvedOptions().maximumFractionDigits; } catch { /* keep 2 */ }
    const big = BigInt(minor), base = 10n ** BigInt(digits);
    const whole = big / base, frac = big % base;                     // floor: never says more than there is
    const n = Number(whole) + Number(frac) / Number(base);
    try { return new Intl.NumberFormat('tr-TR', { style: 'currency', currency: ccy, maximumFractionDigits: digits }).format(n); } catch { return nf.format(n) + ' ' + ccy; }
  }

  // ---------- filtering ----------
  function visible() {
    if (!S.wall) return [];
    const q = S.q.trim().toLowerCase();
    return S.wall.accounts.filter(a =>
      (!S.brand || a.brandId === S.brand) && (!S.platform || a.platform === S.platform) &&
      (!S.onlyIssues || isIssue(a)) &&
      (!q || (a.handle || '').toLowerCase().includes(q) || brandName(a.brandId).toLowerCase().includes(q) || a.status.toLowerCase().includes(q)));
  }
  const isIssue = a => !a.eligibility.eligible || a.score.band !== 'good' || a.queue.unclear > 0;
  const brandOf = id => (S.wall && S.wall.brands.find(b => b.id === id)) || null;
  const brandName = id => (brandOf(id) || {}).name || '';

  // ---------- pieces ----------
  function ring(score, band, r = 18) {
    const box = h('div', { class: 'ring', 'data-band': band, title: 'Sağlık puanı (tavsiye)' });
    const s = svg('svg', { viewBox: '0 0 44 44', 'aria-hidden': 'true' });
    s.append(svg('circle', { class: 'trk', cx: 22, cy: 22, r }), svg('circle', { class: 'val', cx: 22, cy: 22, r, pathLength: 100, 'stroke-dasharray': `${score} 100` }));
    box.append(s, h('b', null, score));
    return box;
  }
  function badges(a) {
    const out = [];
    for (const st of a.stops) out.push(h('span', { class: 'bd stop', title: `${st.reason} · ${abs(st.since)}` }, `Durduruldu · ${LEVEL_TR[st.level] || st.level}`));
    if (a.status !== 'ACTIVE') out.push(h('span', { class: 'bd ' + (LOST.has(a.status) ? 'crit' : 'dim'), title: a.status }, STATUS_TR[a.status] || a.status));
    if (a.challengeOpen) out.push(h('span', { class: 'bd crit', title: 'Platform doğrulaması açık; preflight yayını reddeder' }, 'Doğrulama açık'));
    if (a.queue.unclear) out.push(h('span', { class: 'bd warn', title: 'UNKNOWN_REMOTE / CANCEL_UNCERTAIN / çözülmemiş karantina' }, `${a.queue.unclear} belirsiz sonuç`));
    if (a.restrictionEvents14d) out.push(h('span', { class: 'bd crit' }, `${a.restrictionEvents14d} kısıtlama · 14g`));
    // WP-5: four separate indicators; the last one is preflight's own account-level verdict (exact codes in the tooltip).
    const codes = a.eligibility.findings.map(f => f.code).join(', ');
    out.push(h('span', { class: 'bd ' + (a.health ? (a.health.state === 'healthy' ? 'ok' : a.health.state === 'lost' ? 'crit' : 'warn') : 'dim'), title: 'Sağlık (probe)' }, 'Sağlık: ' + (a.health ? a.health.state : 'yok')));
    out.push(h('span', { class: 'bd ' + (a.activation.stage === 'active' ? 'ok' : a.activation.stage === 'lost' ? 'crit' : 'dim'), title: 'Etkinleştirme (yaşam döngüsü): ' + a.activation.status }, 'Etkinleştirme: ' + (STATUS_TR[a.activation.status] || a.activation.status)));
    out.push(h('span', { class: 'bd ' + (a.authorization.state === 'ok' ? 'ok' : a.authorization.state === 'missing' ? 'crit' : 'warn'), title: 'Yetki (token/kapsam/epoch): ' + (a.authorization.notes.join(', ') || 'ok') }, 'Yetki: ' + a.authorization.state));
    out.push(h('span', { class: 'bd ' + (a.eligibility.eligible ? 'ok' : a.eligibility.decision === 'DENIED' ? 'crit' : 'warn'), title: codes || 'Preflight hesap kapıları açık' }, 'Yayın: ' + a.eligibility.decision));
    return h('div', { class: 'badges' }, out);
  }
  function queueRow(a) {
    const cell = (n, label) => h('div', null, h('b', { class: n ? '' : 'z' }, nf.format(n)), h('span', null, label));
    return h('div', { class: 'queue' }, cell(a.queue.waiting, 'bekliyor'), cell(a.queue.running, 'çalışıyor'), cell(a.queue.shared7d, '7 günde'));
  }
  function card(a, i) {
    const el = h('article', {
      class: 'mon' + (a.stops.length ? ' stopped' : ''), role: 'option', tabindex: '-1', id: 'acc-' + a.id,
      'aria-selected': S.sel.has(a.id) ? 'true' : 'false', 'aria-current': S.active === a.id ? 'true' : 'false',
      'aria-label': `${a.handle || 'adsız'} ${PLAT[a.platform] || a.platform}, puan ${a.score.score}`,
      dataset: { id: a.id }, style: { '--d': (RM ? 0 : waveDelay(i)) + 'ms' },
    },
      i < 9 ? h('span', { class: 'idx', 'aria-hidden': 'true' }, '⌥' + (i + 1)) : null,
      h('header', null,
        h('span', { class: 'plat ' + a.platform, 'aria-hidden': 'true' }, PLAT[a.platform] || '?'),
        h('div', { class: 'who' }, h('b', null, a.handle ? '@' + a.handle.replace(/^@/, '') : 'adsız hesap'), h('span', null, [brandName(a.brandId), a.country].filter(Boolean).join(' · '))),
        ring(a.score.score, a.score.band)),
      badges(a), queueRow(a),
      a.warmup ? h('div', { class: 'warm', 'data-health': a.warmup.health, title: 'Yeni hesap ısınma politikası (ADR-029): üst sınır ' + (a.warmup.postsPerDayCap === null ? 'yok' : a.warmup.postsPerDayCap + '/gün') + ' (' + a.warmup.capSource + ')' }, a.warmup.label) : null,
      h('div', { class: 'next' },
        h('span', { title: a.nextDueAt ? 'Sıradaki paylaşım: ' + abs(a.nextDueAt) : 'Sırada paylaşım yok' }, h('em', { 'aria-hidden': 'true' }, '▸ '), h('span', { class: 'sr' }, 'Sıradaki: '), a.nextDueAt ? rel(a.nextDueAt) : '–'),
        h('span', { title: a.lastSharedAt ? 'Son paylaşım: ' + abs(a.lastSharedAt) : 'Henüz paylaşım yok' }, h('em', { 'aria-hidden': 'true' }, '✓ '), h('span', { class: 'sr' }, 'Son: '), a.lastSharedAt ? rel(a.lastSharedAt) : '–')));
    return el;
  }
  // wavefront from the bottom-left of the first screenful, computed from the real column count
  let cols = 4;
  function waveDelay(i) { const r = Math.floor(i / cols), c = i % cols; return Math.min(900, Math.round(Math.hypot((4 - r) * 1.4, c) * 70)); }

  // ---------- render ----------
  function renderTotals() {
    const t = S.wall.totals;
    for (const el of $$('[data-t]')) { const v = t[el.dataset.t]; el.textContent = nf.format(v); el.classList.toggle('zero', v === 0); }
    const demo = S.wall.env && S.wall.env.demo;
    $('#demo').hidden = !demo; if (demo) $('[data-env-db]').textContent = S.wall.env.db;
  }
  function renderBrands() {
    const box = $('#brands'); box.replaceChildren();
    const mk = (id, label, n, extra) => {
      const b = h('button', { type: 'button', class: 'chip' + (extra && extra.stopped ? ' stopped' : ''), 'aria-pressed': S.brand === id ? 'true' : 'false', dataset: { b: id }, title: extra && extra.stopped ? 'Marka durdurulmuş' : null },
        label, h('span', { class: 'n' }, n));
      if (extra) { const w = Object.entries(extra.waits || {}).reduce((s, [, v]) => s + v, 0); if (w) b.append(h('span', { class: 'w', title: Object.entries(extra.waits).map(([k, v]) => `${WAIT_TR[k] || k}: ${v}`).join(', ') }, w + ' bekliyor')); }
      return b;
    };
    box.append(mk('', 'Tüm markalar', S.wall.accounts.length));
    for (const br of S.wall.brands) box.append(mk(br.id, br.name, S.wall.accounts.filter(a => a.brandId === br.id).length, br));
  }
  function renderGrid() {
    const grid = $('#grid'); const list = visible();
    grid.replaceChildren();
    cols = Math.max(1, Math.floor((grid.clientWidth || 1200) / 272));
    let lastBrand = null;
    list.forEach((a, i) => {
      if (!S.brand && a.brandId !== lastBrand) {
        lastBrand = a.brandId; const br = brandOf(a.brandId) || {};
        const waits = Object.entries(br.waits || {}).map(([k, v]) => `${WAIT_TR[k] || k} ${v}`).join(' · ');
        grid.append(h('div', { class: 'brandrow', role: 'presentation' }, h('h3', null, br.name || '—'), h('span', { class: 'meta' }, [br.slug, br.timezone, br.status !== 'ACTIVE' ? br.status : null].filter(Boolean).join(' · ')),
          waits ? h('span', { class: 'wait' }, 'bekleyen işler: ' + waits) : null));
      }
      grid.append(card(a, i));
    });
    if (!S.woke && !RM) { grid.classList.add('wake'); S.woke = true; setTimeout(() => grid.classList.remove('wake'), 1600); }
  }
  function renderFocus() {
    const box = $('#focus'); box.replaceChildren();
    const list = visible(); if (!list.length) return;
    let a = list.find(x => x.id === S.active); if (!a) { a = list[0]; S.active = a.id; }
    const idx = list.indexOf(a);
    const big = card(a, idx); big.classList.add('big'); big.style.removeProperty('--d');
    const ded = h('ul', { class: 'ded' }, a.score.deductions.length
      ? a.score.deductions.map(d => h('li', null, h('span', null, d.text), h('b', null, '−' + d.points)))
      : [h('li', null, h('span', { class: 'none' }, 'Kesinti yok'), h('b', { class: 'none' }, '100'))]);
    const kv = (pairs) => h('dl', { class: 'kv' }, pairs.flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v)]));
    const right = h('div', null,
      h('section', { class: 'panel' }, h('h4', null, 'Puan neden bu? (tavsiye)'), ded),
      h('section', { class: 'panel' }, h('h4', null, 'Uygulanan durumlar'), kv([
        ['Yaşam döngüsü', `${STATUS_TR[a.status] || a.status} (${a.status})`],
        ['Sağlık (probe)', a.health ? a.health.state : 'kayıt yok'],
        ['Etkinleştirme', `${a.activation.stage} · ${a.activation.status}`],
        ['Yetki', `${a.authorization.state} · epoch ${a.authorization.permissionEpoch}` + (a.authorization.notes.length ? ' · ' + a.authorization.notes.join(', ') : '')],
        ['Yayın uygunluğu', a.eligibility.decision + (a.eligibility.findings.length ? ' · ' + a.eligibility.findings.map(f => `${f.level}:${f.code}`).join(' · ') : ' · preflight hesap kapıları açık')],
        ['Durdurmalar', a.stops.length ? a.stops.map(s => `${LEVEL_TR[s.level]}: ${s.reason} (${abs(s.since)})`).join(' · ') : 'yok'],
        ['Doğrulama', a.challengeOpen ? 'açık' : 'yok'],
        ['Belirsiz sonuç', String(a.queue.unclear)],
        ['Reddedilen · 7g', String(a.queue.rejected7d)]])),
      h('section', { class: 'panel' }, h('h4', null, 'Sağlık kontrolü'), a.health ? kv([
        ['Durum', a.health.state], ['Son kontrol', abs(a.health.checkedAt) + ' · ' + rel(a.health.checkedAt)],
        ['Sorunlar', a.health.problems.length ? a.health.problems.join(' · ') : 'yok']]) : h('p', { class: 'muted' }, 'Bu hesap için henüz sağlık kontrolü kaydı yok.')),
      h('section', { class: 'panel' }, h('h4', null, 'Zaman'), kv([['Sıradaki paylaşım', a.nextDueAt ? `${abs(a.nextDueAt)} · ${rel(a.nextDueAt)}` : '–'], ['Son paylaşım', a.lastSharedAt ? `${abs(a.lastSharedAt)} · ${rel(a.lastSharedAt)}` : '–']])));
    box.append(h('div', { class: 'focusnav' }, h('span', null, `← ${idx + 1} / ${list.length} →`), h('span', null, 'Enter: Grid · Space: seç')), big, right);
  }
  function renderEmpty() {
    const e = $('#empty'); const none = !S.wall.accounts.length; const list = visible();
    e.hidden = list.length > 0; e.replaceChildren();
    if (!list.length) e.append(
      h('div', { class: 'wallart', 'aria-hidden': 'true' }, Array.from({ length: 16 }, () => h('i'))),
      h('h2', null, none ? 'Henüz bağlı hesap yok' : 'Süzgece uyan hesap yok'),
      h('p', null, none ? 'Hesaplar onboarding ve OAuth ile sisteme eklendiğinde her biri burada bir ekran olarak görünür: durumu, sağlık puanı ve paylaşım kuyruğu.' : 'Marka, platform, arama veya "Yalnız sorunlu" süzgecini gevşet.'));
  }
  function render() {
    if (!S.wall) return;
    renderTotals(); renderBrands(); renderEmpty();
    $('#grid').hidden = S.view !== 'grid'; $('#focus').hidden = S.view !== 'focus'; $('#phones').hidden = S.view !== 'phones';
    if (S.view === 'grid') renderGrid(); else if (S.view === 'focus') renderFocus(); else renderPhones();
    for (const b of $$('#views button')) b.setAttribute('aria-pressed', String(b.dataset.v === S.view));
    for (const b of $$('#platforms button')) b.setAttribute('aria-pressed', String(b.dataset.p === S.platform));
    const n = [...S.sel].filter(id => S.wall.accounts.some(a => a.id === id)).length;
    $('#dock').hidden = n === 0; $('[data-sel-count]').textContent = n;
  }
  function renderMeter() {
    const m = $('#meter'); const lines = (S.budget && S.budget.lines) || [];
    const top = lines.find(l => l.scopeKind === 'overall') || lines[0];
    if (!top || top.leftPct === null) { m.querySelector('[data-meter-pct]').textContent = '–'; m.querySelector('.val').setAttribute('stroke-dasharray', '0 100'); m.dataset.tone = ''; m.title = 'Tanımlı bütçe yok'; return; }
    m.querySelector('[data-meter-pct]').textContent = '%' + top.leftPct;
    m.querySelector('.val').setAttribute('stroke-dasharray', `${top.leftPct} 100`);
    m.dataset.tone = top.tone; m.title = `Kalan ${money(top.leftMinor, top.currency)} / ${money(top.limitMinor, top.currency)}`;
  }

  // ---------- data ----------
  async function refresh() {
    clearTimeout(S.timer);
    if (!token()) return showLogin();
    try {
      const [wall, budget, phones, tasks] = await Promise.all([api('GET', '/v1/console/wall'), api('GET', '/v1/console/budget').catch(() => null),
        S.view === 'phones' ? api('GET', '/v1/console/phones').catch(() => S.phones) : Promise.resolve(S.phones), api('GET', '/v1/console/tasks').catch(() => null)]);
      S.wall = wall; S.budget = budget; S.phones = phones; S.tasks = tasks; S.lastOk = Date.now(); renderTaskCount();
      $('[data-live]').className = 'dot ok';
      render(); renderMeter();
    } catch (e) {
      if (e.message !== 'unauthenticated') { $('[data-live]').className = 'dot err'; $('[data-updated]').textContent = 'bağlantı hatası · son veriler gösteriliyor'; }
    }
    if (!document.hidden) S.timer = setTimeout(refresh, REFRESH_MS);
  }
  setInterval(() => { if (S.lastOk && $('[data-live]').classList.contains('ok')) $('[data-updated]').textContent = 'güncellendi ' + rel(new Date(S.lastOk).toISOString()); }, 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); else clearTimeout(S.timer); });

  // ---------- login ----------
  function showLogin(msg) {
    const d = $('#login'); const e = $('[data-login-err]');
    e.hidden = !msg; e.textContent = msg || '';
    if (!d.open) d.showModal(); $('#tok').focus();
  }
  $('#loginForm').addEventListener('submit', ev => {
    const v = $('#tok').value.trim();
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(v)) { ev.preventDefault(); $('[data-login-err]').hidden = false; $('[data-login-err]').textContent = 'Token biçimi geçersiz.'; return; }
    sessionStorage.setItem(KEY, v); $('#tok').value = ''; setTimeout(refresh, 0);
  });
  $('#logout').addEventListener('click', () => { sessionStorage.removeItem(KEY); S.wall = null; $('#grid').replaceChildren(); showLogin(); });

  // ---------- interaction ----------
  function setActive(id, scroll = true) {
    S.active = id;
    for (const el of $$('.mon[aria-current="true"]')) el.setAttribute('aria-current', 'false');
    const el = id && document.getElementById('acc-' + id);
    if (el) { el.setAttribute('aria-current', 'true'); if (scroll) el.scrollIntoView({ block: 'nearest', behavior: RM ? 'auto' : 'smooth' }); el.focus({ preventScroll: true }); }
    if (S.view === 'focus') renderFocus();
  }
  function toggleSel(id) { S.sel.has(id) ? S.sel.delete(id) : S.sel.add(id); render(); setActive(id, false); }
  function step(d) { const l = visible(); if (!l.length) return; const i = Math.max(0, l.findIndex(a => a.id === S.active)); setActive(l[(i + d + l.length) % l.length].id); }

  $('#grid').addEventListener('click', ev => {
    const m = ev.target.closest('.mon'); if (!m) return;
    if (ev.metaKey || ev.ctrlKey || ev.shiftKey) return toggleSel(m.dataset.id);
    setActive(m.dataset.id, false); S.view = 'focus'; render();
  });
  $('#brands').addEventListener('click', ev => { const b = ev.target.closest('[data-b]'); if (!b) return; S.brand = b.dataset.b; S.woke = false; render(); });
  $('#platforms').addEventListener('click', ev => { const b = ev.target.closest('[data-p]'); if (!b) return; S.platform = b.dataset.p; render(); });
  $('#views').addEventListener('click', ev => { const b = ev.target.closest('[data-v]'); if (!b) return; setView(b.dataset.v); });
  $('#onlyIssues').addEventListener('change', ev => { S.onlyIssues = ev.target.checked; render(); });
  $('#q').addEventListener('input', ev => { S.q = ev.target.value; render(); });
  $('#clearSel').addEventListener('click', () => { S.sel.clear(); render(); });
  $('#helpBtn').addEventListener('click', () => $('#help').showModal());
  $('#meter').addEventListener('click', openBudget);
  $('#tasksBtn').addEventListener('click', openTasks);
  $('#pauseBtn').addEventListener('click', openPause);
  $('#staggerBtn').addEventListener('click', openStagger);
  for (const b of $$('[data-close]')) b.addEventListener('click', () => b.closest('dialog').close());

  document.addEventListener('keydown', ev => {
    if ($$('dialog[open]').length) return;                        // dialogs keep their own keys (Esc closes them natively)
    const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement && document.activeElement.tagName);
    if (typing) { if (ev.key === 'Escape') document.activeElement.blur(); return; }
    if (ev.altKey && /^Digit[1-9]$/.test(ev.code)) { const l = visible(); const a = l[Number(ev.code.slice(5)) - 1]; if (a) setActive(a.id); ev.preventDefault(); return; }
    if (ev.altKey && ev.code === 'KeyP') { ev.preventDefault(); return openPause(); }
    if (ev.altKey && ev.code === 'KeyS') { ev.preventDefault(); return openStagger(); }
    if (ev.altKey && ev.code === 'KeyB') { ev.preventDefault(); return openBudget(); }
    if (ev.altKey && ev.code === 'KeyT') { ev.preventDefault(); return setView(S.view === 'phones' ? 'grid' : 'phones'); }
    switch (ev.key) {
      case 'ArrowRight': step(1); ev.preventDefault(); break;
      case 'ArrowLeft': step(-1); ev.preventDefault(); break;
      case 'Enter': S.view = S.view === 'grid' ? 'focus' : 'grid'; render(); if (S.view === 'grid' && S.active) setActive(S.active); ev.preventDefault(); break;
      case ' ': if (S.active) { toggleSel(S.active); ev.preventDefault(); } break;
      case '/': $('#q').focus(); ev.preventDefault(); break;
      case '?': $('#help').showModal(); break;
      case 'Escape': if ($('.post')) { $('.post').remove(); } else if (S.sel.size) { S.sel.clear(); render(); } else if (S.view === 'focus') { S.view = 'grid'; render(); } break;
    }
  });
  addEventListener('resize', () => { if (S.view === 'grid') { const g = $('#grid'); cols = Math.max(1, Math.floor((g.clientWidth || 1200) / 272)); } });

  // ---------- approval card: pause ----------
  const selected = () => S.wall ? S.wall.accounts.filter(a => S.sel.has(a.id)) : [];
  async function openPause() {
    const accs = selected(); if (!accs.length) return;
    const dlg = $('#card'), body = $('[data-card-body]', dlg), go = $('[data-card-go]', dlg);
    go.disabled = true; go.textContent = 'Onayla ve durdur';
    const reasonIn = h('input', { type: 'text', minlength: '3', maxlength: '500', required: true, placeholder: 'Neden? (denetim kaydına yazılır)' });
    let status = h('p', { class: 'muted' }, 'Gerekçe yazınca kart hazırlanır.');
    body.replaceChildren(h('label', null, 'Gerekçe', reasonIn), status);
    dlg.showModal(); reasonIn.focus();
    let card = null, idem = null, t = null;
    reasonIn.addEventListener('input', () => {
      clearTimeout(t); go.disabled = true; card = null;
      if (reasonIn.value.trim().length < 3) { status.textContent = 'Gerekçe yazınca kart hazırlanır.'; return; }
      t = setTimeout(async () => {
        try {
          card = await api('POST', '/v1/console/cards/pause/preview', { account_ids: accs.map(a => a.id), reason: reasonIn.value });
          idem = idemKey();                                         // one key per prepared card: a double click replays, never stops twice
          status.replaceWith(status = cardView(card)); go.disabled = card.items.every(i => i.alreadyStopped);
        } catch (e) { status.textContent = e.status === 403 ? 'Bu token durdurma yetkisine (system:stop) sahip değil.' : 'Kart hazırlanamadı: ' + e.message; status.className = 'err'; }
      }, 350);
    });
    go.onclick = async () => {
      if (!card) return; go.disabled = true; go.textContent = 'Gönderiliyor…';
      try {
        const r = await api('POST', '/v1/console/cards/pause/confirm', { account_ids: accs.map(a => a.id), reason: card.reason, digest: card.digest }, idem);
        body.replaceChildren(h('p', null, `${r.stopped.length} hesap durduruldu${r.alreadyStopped.length ? `, ${r.alreadyStopped.length} zaten durmuştu` : ''}.`), h('p', { class: 'muted' }, r.note), h('p', { class: 'digest' }, 'Kart: ' + r.digest));
        go.textContent = 'Tamam'; go.onclick = () => dlg.close(); go.disabled = false; go.className = 'primary';
        S.sel.clear(); refresh();
      } catch (e) { go.textContent = 'Onayla ve durdur'; go.disabled = false; body.append(h('p', { class: 'err' }, e.status === 409 ? 'Kart değişti; yeniden hazırla.' : 'Gönderilemedi: ' + e.message)); }
    };
    dlg.addEventListener('close', () => { $('[data-card-go]', dlg).className = 'danger'; }, { once: true });
  }
  function cardView(card) {
    return h('div', null,
      h('ul', { class: 'items' }, card.items.map(i => h('li', null, h('span', { class: 'plat ' + i.platform }, PLAT[i.platform] || '?'), i.handle ? '@' + i.handle : 'adsız', ' · ', brandName(i.brandId),
        h('span', { class: 't' }, i.alreadyStopped ? 'zaten durdurulmuş' : 'durdurulacak')))),
      h('ul', { class: 'warns' }, card.warnings.map(w => h('li', null, w))),
      h('p', { class: 'digest' }, 'Kart özeti (sha256): ' + card.digest));
  }

  // ---------- stagger preview ----------
  function openStagger() {
    const accs = selected(); if (!accs.length) return;
    const dlg = $('#stagger'); const tz = (brandOf(accs[0].brandId) || {}).timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
    // default: the next quarter hour at least one hour from now, as wall time IN THE TARGET ZONE (not the browser's)
    const t = new Date(Math.ceil((Date.now() + 3600e3) / 900e3) * 900e3);
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(t).map(x => [x.type, x.value]));
    $('#stDate').value = `${p.year}-${p.month}-${p.day}`; $('#stTime').value = `${p.hour}:${p.minute}`;
    $('#stZone').value = tz; $('[data-st-out]').replaceChildren(h('p', { class: 'muted' }, `${accs.length} hesap seçili. Başlangıç, ${tz} saatine göre yorumlanır.`));
    dlg.showModal();
  }
  $('#stForm').addEventListener('submit', async ev => {
    ev.preventDefault();
    const out = $('[data-st-out]'); const accs = selected();
    const [y, m, d] = $('#stDate').value.split('-').map(Number); const [hh, mm] = $('#stTime').value.split(':').map(Number);
    try {
      const r = await api('POST', '/v1/console/stagger-preview', { account_ids: accs.map(a => a.id), start: { y, m, d, hh, mm }, zone: $('#stZone').value.trim(), gap_minutes: Number($('#stGap').value) });
      const byId = new Map(accs.map(a => [a.id, a]));
      out.replaceChildren(
        h('table', null, h('thead', null, h('tr', null, h('th', null, '#'), h('th', null, 'Hesap'), h('th', null, 'Yerel saat'), h('th', null, 'UTC'))),
          h('tbody', null, r.slots.map(s => { const a = byId.get(s.accountId); return h('tr', null, h('td', { class: 'm' }, s.index + 1), h('td', null, a && a.handle ? '@' + a.handle : 'adsız'), h('td', { class: 'm' }, s.local), h('td', { class: 'm' }, s.utc.slice(0, 16).replace('T', ' '))); }),
            r.skipped.map(s => { const a = byId.get(s.accountId); return h('tr', { class: 'skipd' }, h('td', null, '—'), h('td', null, a && a.handle ? '@' + a.handle : 'adsız'), h('td', { colspan: '2' }, 'atlanır: ' + s.reason)); }))),
        h('p', { class: 'muted' }, r.note));
    } catch (e) {
      const why = { start_in_past: 'Başlangıç geçmişte.', start_nonexistent: 'Bu saat yaz saati geçişinde yok.', start_ambiguous: 'Bu saat yaz saati geçişinde iki kez var.', start_unknown_zone: 'Saat dilimi tanınmadı.', account_not_found: 'Hesap bulunamadı.' }[e.message];
      out.replaceChildren(h('p', { class: 'err' }, why || 'Hesaplanamadı: ' + e.message));
    }
  });

  // ---------- human tasks (read-only) ----------
  function renderTaskCount() {
    const n = S.tasks && S.tasks.tasks ? S.tasks.tasks.length : null; const b = $('[data-task-count]');
    b.textContent = n === null ? '–' : nf.format(n); b.dataset.tone = n ? 'warn' : '';
  }
  function openTasks() {
    const list = (S.tasks && S.tasks.tasks) || []; const body = $('[data-tasks-body]');
    body.replaceChildren(list.length ? h('ul', { class: 'tasklist' }, list.map(t => h('li', null,
      h('div', { class: 'trow' }, h('strong', null, t.type), h('span', { class: 'muted' }, ` · ${t.brandId ? brandName(t.brandId) : 'kiracı'} · ${abs(t.createdAt)}`)),
      h('code', { class: 'cmd' }, t.command)))) : h('p', { class: 'muted' }, 'Açık görev yok.'));
    $('#tasks').showModal();
  }

  // ---------- budget ----------
  function openBudget() {
    const body = $('[data-budget-body]'); const lines = (S.budget && S.budget.lines) || [];
    const KIND = { overall: 'Genel', provider: 'Sağlayıcı', brand: 'Marka', campaign: 'Kampanya', job: 'İş' };
    body.replaceChildren(lines.length ? h('table', { class: 'btable' },
      h('thead', null, h('tr', null, ['Kapsam', 'Kalan', 'Ort./gün', 'Yeter', 'Dönem sonu'].map(x => h('th', null, x)))),
      h('tbody', null, lines.map(l => h('tr', null,
        h('td', null, h('span', { class: 'bring', style: { '--p': l.leftPct ?? 0, '--c': l.tone === 'empty' ? 'var(--crit)' : l.tone === 'low' ? 'var(--warn)' : 'var(--live)' } }), `${KIND[l.scopeKind] || l.scopeKind} · ${l.scopeKind === 'brand' ? (brandName(l.brandId) || l.scopeRef) : l.scopeRef}`),
        h('td', { class: 'm' }, `${l.leftPct === null ? '–' : '%' + l.leftPct} · ${money(l.leftMinor, l.currency)}`),
        h('td', { class: 'm' }, money(l.burnPerDayMinor, l.currency)),
        h('td', { class: 'm' + (l.lowRun ? ' skipd' : '') }, l.lowRun ? 'bir işe yetmez' : l.runwayDays === null ? '–' : `${nf.format(l.runwayDays)} gün`),
        h('td', { class: 'm' }, abs(l.periodEnd)))))) : h('p', { class: 'muted' }, 'Bu kapsamda tanımlı bütçe hesabı yok.'));
    $('#budget').showModal();
  }

  // ---------- phone view: every account as its own platform-style profile screen (observed data only) ----------
  const cnf = new Intl.NumberFormat('tr-TR', { notation: 'compact', maximumFractionDigits: 1 });
  const big = v => (v === null || v === undefined ? '—' : cnf.format(v));
  const REASON_TR = { not_collected: 'henüz toplanmıyor', not_exposed: 'platform vermiyor', collection_window_missed: 'ölçüm penceresi kaçtı', invalid_value: 'geçersiz değer', low_sample: 'karşılaştırma için az paylaşım', no_views: 'izlenme yok' };
  const why = m => (m && m.value === null ? (REASON_TR[m.reason] || m.reason || 'yok') : '');
  function setView(v) {
    S.view = v; render();
    if (v === 'phones' && !S.phones) api('GET', '/v1/console/phones').then(p => { S.phones = p; if (S.view === 'phones') renderPhones(); }).catch(() => undefined);
  }
  // a stable, content-free tile colour from the post id (we never invent a thumbnail)
  function hue(id) { let x = 0; for (const ch of id) x = (x * 31 + ch.charCodeAt(0)) >>> 0; return x % 360; }
  const clock = () => new Intl.DateTimeFormat('tr-TR', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());

  function tile(p, ph) {
    const v = p.metrics.views;
    const t = h('button', { type: 'button', class: 'tile' + (p.viral ? ' viral' : ''), style: { '--h': hue(p.id) }, title: p.caption || 'Paylaşım', dataset: { post: p.id } },
      h('span', { class: 'cap' }, (p.caption || '').split(/\s+/).slice(0, 6).join(' ')),
      p.viral ? h('span', { class: 'fire', title: `Viral: hesabın ortancasının ${String(p.viralRatio).replace('.', ',')} katı` }, '🔥 ', String(p.viralRatio).replace('.', ','), '×') : null,
      p.viewsPerHour ? h('span', { class: 'vel', title: 'Son iki ölçüm arasındaki saatlik izlenme artışı' }, '▲ ', big(p.viewsPerHour), '/sa') : null,
      h('span', { class: 'views', title: v.value === null ? why(v) : `${nf.format(v.value)} ${v.metric === 'views' ? 'izlenme' : v.metric}` }, ph.platform === 'youtube' ? '' : '▶ ', big(v.value), ph.platform === 'youtube' ? ' görüntüleme' : ''));
    t.addEventListener('click', () => openPost(ph, p, t.closest('.screen')));
    return t;
  }
  function stat(n, label, title) { return h('div', { class: 'st', title: title || null }, h('b', null, n), h('span', null, label)); }
  function avatar(ph, cls) { const name = ph.profile.name || ph.brandName || ph.handle || '?'; return h('div', { class: 'av ' + (cls || ''), style: { '--h': hue(ph.accountId) }, 'aria-hidden': 'true' }, h('span', null, name.replace(/[^\p{L}\p{N}]/gu, '').slice(0, 2).toUpperCase())); }
  function bio(ph) {
    return h('div', { class: 'bio' },
      h('b', null, ph.profile.name || ph.brandName),
      ph.profile.bio ? h('p', null, ph.profile.bio) : h('p', { class: 'none' }, 'Profil metni henüz okunmadı'),
      ph.profile.website ? h('a', { class: 'lnk' }, ph.profile.website.replace(/^https?:\/\//, '')) : null);
  }
  function chips(ph) {
    const live = ph.posts.reduce((s, p) => s + (p.viewsPerHour || 0), 0);
    return h('div', { class: 'pchips' },
      h('span', { title: 'Hesabın kendi ortancasının en az 3 katı izlenen paylaşımlar' }, '🔥 ', String(ph.viralCount), ' viral'),
      h('span', { title: 'Son ölçümlere göre saatlik toplam izlenme artışı' }, '▲ ', big(live), '/sa'),
      h('span', { title: 'Toplam beğeni (gözlenen)' }, '♥ ', big(ph.totals.likes)));
  }
  const followers = ph => big(ph.followers.value);
  const folTitle = ph => ph.followers.value === null ? 'Takipçi: ' + why(ph.followers) + ' (hesap düzeyi okuma bağlanınca dolacak)' : null;
  const posts = ph => h('div', { class: 'tiles' }, ph.posts.length ? ph.posts.map(p => tile(p, ph)) : [h('p', { class: 'empty-t' }, 'OGE üzerinden paylaşılmış gönderi yok')]);

  function screenFor(ph) {
    const handle = ph.handle ? ph.handle.replace(/^@/, '') : 'adsız';
    if (ph.platform === 'instagram') return [
      h('div', { class: 'bar1' }, h('b', null, handle, ' ⌄'), h('span', null, '＋  ☰')),
      h('div', { class: 'ighead' }, avatar(ph, 'ring'), h('div', { class: 'stats' }, stat(nf.format(ph.contentCount), 'gönderi', 'OGE ile paylaşılanlar'), stat(followers(ph), 'takipçi', folTitle(ph)), stat(big(ph.totals.views), 'izlenme'))),
      bio(ph), chips(ph),
      h('div', { class: 'tabs' }, h('span', { class: 'on' }, '▦'), h('span', null, '▷'), h('span', null, '◎')),
      posts(ph)];
    if (ph.platform === 'tiktok') return [
      h('div', { class: 'bar1 c' }, h('b', null, ph.profile.name || ph.brandName, ' ⌄')),
      h('div', { class: 'tthead' }, avatar(ph), h('b', null, '@' + handle),
        h('div', { class: 'stats' }, stat(nf.format(ph.contentCount), 'Gönderi'), stat(followers(ph), 'Takipçi', folTitle(ph)), stat(big(ph.totals.likes), 'Beğeni'))),
      h('div', { class: 'bio c' }, ph.profile.bio ? h('p', null, ph.profile.bio) : h('p', { class: 'none' }, 'Profil metni henüz okunmadı')), chips(ph),
      h('div', { class: 'tabs' }, h('span', { class: 'on' }, '▥'), h('span', null, '♡')),
      posts(ph)];
    if (ph.platform === 'youtube') return [
      h('div', { class: 'banner', style: { '--h': hue(ph.accountId) } }),
      h('div', { class: 'ythead' }, avatar(ph), h('div', null, h('b', null, ph.profile.name || ph.brandName),
        h('span', null, '@' + handle), h('span', { title: folTitle(ph) }, `${followers(ph)} abone · ${nf.format(ph.contentCount)} video`))),
      h('div', { class: 'bio' }, ph.profile.bio ? h('p', null, ph.profile.bio) : h('p', { class: 'none' }, 'Kanal açıklaması henüz okunmadı')), chips(ph),
      h('div', { class: 'tabs t' }, h('span', null, 'Ana sayfa'), h('span', null, 'Videolar'), h('span', { class: 'on' }, 'Shorts')),
      posts(ph)];
    return [ // facebook page
      h('div', { class: 'banner', style: { '--h': hue(ph.accountId) } }),
      h('div', { class: 'fbhead' }, avatar(ph), h('b', null, ph.profile.name || ph.brandName),
        h('span', { title: folTitle(ph) }, `${followers(ph)} takipçi · ${nf.format(ph.contentCount)} gönderi`)),
      h('div', { class: 'bio' }, ph.profile.bio ? h('p', null, ph.profile.bio) : h('p', { class: 'none' }, 'Sayfa bilgisi henüz okunmadı')), chips(ph),
      h('div', { class: 'tabs t' }, h('span', null, 'Gönderiler'), h('span', { class: 'on' }, 'Reels'), h('span', null, 'Hakkında')),
      posts(ph)];
  }

  function phone(ph, i) {
    const acc = S.wall && S.wall.accounts.find(a => a.id === ph.accountId);
    const stopped = acc && acc.stops.length;
    const el = h('article', { class: 'phone p-' + ph.platform + (stopped ? ' stopped' : ''), style: { '--d': (RM ? 0 : waveDelay(i)) + 'ms' }, dataset: { id: ph.accountId }, 'aria-label': `${ph.handle || 'adsız'} ${PLAT[ph.platform]}` },
      h('div', { class: 'label' }, h('span', { class: 'plat ' + ph.platform }, PLAT[ph.platform]), h('b', null, ph.brandName),
        acc ? h('span', { class: 'sc', 'data-band': acc.score.band, title: 'Sağlık puanı (tavsiye)' }, acc.score.score) : null),
      h('div', { class: 'device' },
        h('div', { class: 'island', 'aria-hidden': 'true' }),
        h('div', { class: 'screen' },
          h('div', { class: 'sbar' }, h('b', null, clock()), h('span', { class: 'asof', title: ph.asOf ? 'Son ölçüm: ' + abs(ph.asOf) : 'Bu hesap için henüz ölçüm yok' }, h('i', { class: ph.asOf ? 'on' : '' }), ph.asOf ? rel(ph.asOf) : 'ölçüm yok')),
          h('div', { class: 'scroll' }, screenFor(ph)),
          stopped ? h('div', { class: 'veil' }, h('b', null, 'DURDURULDU'), h('span', null, acc.stops.map(s => s.reason).join(' · '))) : null)));
    el.querySelector('.label').addEventListener('click', () => { S.active = ph.accountId; setView('focus'); });
    return el;
  }

  function renderPhones() {
    const box = $('#phones'); box.replaceChildren();
    if (!S.phones) { box.append(h('p', { class: 'muted' }, 'Profil ekranları yükleniyor…')); return; }
    const ids = new Set(visible().map(a => a.id));
    const list = S.phones.phones.filter(p => ids.has(p.accountId));
    cols = Math.max(1, Math.floor((box.clientWidth || 1200) / 316));
    list.forEach((ph, i) => box.append(phone(ph, i)));
    box.append(h('p', { class: 'phnote' }, 'Ekranlar platformların kendisi değildir; OGE\'nin gözlediği verilerle çizilir. "—" = platform vermiyor ya da henüz toplanmıyor (asla 0 sayılmaz). Takipçi sayısı, hesap düzeyi okuma bağlanınca dolacak. Yalnız OGE üzerinden paylaşılan gönderiler sayılır.'));
    if (!S.wokeP && !RM) { box.classList.add('wake'); S.wokeP = true; setTimeout(() => box.classList.remove('wake'), 1600); }
  }

  function openPost(ph, p, screen) {
    if (!screen) return;
    const old = screen.querySelector('.post'); if (old) old.remove();
    const row = (label, m) => h('div', { class: 'mr' }, h('span', null, label), h('b', { title: m.value === null ? why(m) : (m.metric || '') }, m.value === null ? '—' : nf.format(m.value)), m.value === null ? h('em', null, why(m)) : null);
    const sheet = h('div', { class: 'post', role: 'dialog', 'aria-label': 'Paylaşım ayrıntısı' },
      h('div', { class: 'pv', style: { '--h': hue(p.id) } }, p.viral ? h('span', { class: 'fire' }, '🔥 viral · ', String(p.viralRatio).replace('.', ','), '×') : null),
      h('p', { class: 'pcap' }, p.caption || 'Açıklama yok'),
      row('İzlenme', p.metrics.views), row('Beğeni', p.metrics.likes), row('Yorum', p.metrics.comments), row('Paylaşım', p.metrics.shares), row('Kaydetme', p.metrics.saves),
      h('div', { class: 'mr' }, h('span', null, 'Hız'), h('b', null, p.viewsPerHour === null ? '—' : '▲ ' + nf.format(p.viewsPerHour) + ' / saat'), p.viewsPerHour === null ? h('em', null, 'iki ölçüm gerekli') : null),
      h('div', { class: 'mr' }, h('span', null, 'Viral oranı'), h('b', null, p.viralRatio === null ? '—' : String(p.viralRatio).replace('.', ',') + '×'), h('em', null, 'hesabın kendi ortancasına göre')),
      h('p', { class: 'pmeta' }, 'Paylaşıldı ', p.sharedAt ? abs(p.sharedAt) : '—', ' · ölçüm ', p.asOf ? rel(p.asOf) : 'yok', h('br'), 'id ', p.remoteId),
      h('button', { type: 'button', class: 'pclose' }, 'Kapat'));
    sheet.querySelector('.pclose').addEventListener('click', () => sheet.remove());
    screen.append(sheet); sheet.querySelector('.pclose').focus();
  }
  setInterval(() => { for (const b of $$('.sbar > b')) b.textContent = clock(); }, 15000);

  refresh();
})();
