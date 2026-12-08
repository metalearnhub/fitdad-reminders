/* Upkeep — Family Health.
 * Temperatures, medicines (as needed / every N hours / at set times), nebulizer, daily vitamins, doctor visits,
 * prescriptions (read by AI, you confirm) and spending — shared live between the family's phones (Supabase).
 * Upkeep never suggests doses: it records what you give and warns against giving sooner or more than YOU set.
 */
window.UpkeepHealth = function (api) {
  'use strict';
  const { $, toast, fmtTime, showSheet, closeSheet, native } = api;
  const API = 'https://qbubwemdvwflxvxwesrl.supabase.co';
  const KEY = 'sb_publishable_zoqPKy4LSecdPN8d0M0mug_Rrejb0XR';
  const KEYNAME = 'upkeep_health';
  const H = 3600000, DAY = 86400000;
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); }));
  const peso = (n) => '₱' + Math.round(Number(n) || 0).toLocaleString('en-PH');
  const fmtDate = (t) => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  const fmtDay = (t) => new Date(t).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const fmtDT = (t) => `${fmtDay(t)} · ${fmtTime(new Date(t))}`;
  const ago = (t) => { const m = Math.max(0, Math.round((Date.now() - t) / 60000)); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.floor(m / 60)}h ${m % 60}m ago` : `${Math.floor(m / 1440)}d ago`; };
  const dur = (ms) => { const m = Math.max(0, Math.round(ms / 60000)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)}h ${m % 60 ? (m % 60) + 'm' : ''}`.trim(); };
  const localInput = (t) => { const d = new Date(t); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };
  const fromInput = (v) => (v ? new Date(v).getTime() : Date.now());
  const num = (v) => { const n = parseFloat(String(v).replace(',', '.')); return isFinite(n) ? n : 0; };
  const trimN = (n) => (Math.round(n * 10) / 10).toString();

  const Prefs = native ? native.prefs : null;
  let S = { fam: null, me: '', rows: {}, cursor: null, queue: [], nq: [], remind: true, remindOff: {}, fever: 37.5 };
  let sel = 'all', lastSync = 0, syncErr = null, syncing = false, pollT = null, visible = false;

  // ---------- storage (shared with the native side: it adds rows / nq while the app is closed) ----------
  async function readStored() {
    try { const raw = Prefs ? (await Prefs.get({ key: KEYNAME })).value : localStorage.getItem(KEYNAME); return raw ? JSON.parse(raw) : null; } catch (_) { return null; }
  }
  async function load() {
    const s = await readStored();
    if (s) S = { ...S, ...s, rows: s.rows || {}, queue: s.queue || [], nq: s.nq || [], remindOff: s.remindOff || {} };
  }
  async function save() {
    const st = await readStored();
    if (st) { // keep what the native side added meanwhile
      Object.entries(st.rows || {}).forEach(([id, r]) => { if (!S.rows[id]) S.rows[id] = r; });
      S.nq = st.nq || [];
    }
    const raw = JSON.stringify(S);
    try { if (Prefs) await Prefs.set({ key: KEYNAME, value: raw }); else localStorage.setItem(KEYNAME, raw); } catch (e) { console.warn('health save', e); }
  }

  // ---------- server ----------
  async function rpc(fn, body) {
    const r = await fetch(`${API}/rest/v1/rpc/${fn}`, { method: 'POST', headers: { apikey: KEY, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const txt = await r.text();
    if (!r.ok) { let m = txt; try { m = JSON.parse(txt).message || txt; } catch (_) { } throw new Error(m); }
    return txt ? JSON.parse(txt) : null;
  }
  async function sync(quiet) {
    if (!S.fam || syncing) return;
    syncing = true;
    try {
      const ops = [...S.nq, ...S.queue];
      if (ops.length) {
        await rpc('hx_push', { p_secret: S.fam.secret, p_ops: ops.map(({ id, kind, data, deleted, by }) => ({ id, kind, data, deleted, by })) });
        const sent = new Set(ops.map((o) => o.id + ':' + JSON.stringify(o.data)));
        S.queue = S.queue.filter((o) => !sent.has(o.id + ':' + JSON.stringify(o.data)));
        const st = await readStored(); S.nq = ((st && st.nq) || []).filter((o) => !sent.has(o.id + ':' + JSON.stringify(o.data)));
      }
      const res = await rpc('hx_pull', { p_secret: S.fam.secret, p_since: S.cursor });
      (res.rows || []).forEach((r) => { S.rows[r.id] = r; });
      S.cursor = res.cursor;
      if (res.family) S.fam = { ...S.fam, name: res.family.name, code: res.family.code };
      lastSync = Date.now(); syncErr = null;
      await save();
      if (native) native.healthSchedule().catch(() => {});
    } catch (e) {
      syncErr = e.message || String(e);
      if (/not in family/.test(syncErr)) { S.fam = null; await save(); if (!quiet) toast('This phone is no longer in the family — join again'); }
    } finally { syncing = false; if (visible) render(); }
  }
  let pushT = null;
  function put(kind, id, data, deleted = false) {
    const row = { id, kind, data, deleted, by: S.me, u: 'local' };
    S.rows[id] = row; S.queue.push({ id, kind, data, deleted, by: S.me });
    save(); render();
    clearTimeout(pushT); pushT = setTimeout(() => sync(true), 300);
    if (native) native.healthSchedule().catch(() => {});
    return row;
  }

  // ---------- data helpers ----------
  const list = (kind) => Object.values(S.rows).filter((r) => r.kind === kind && !r.deleted).map((r) => ({ id: r.id, by: r.by, ...r.data }));
  const members = () => list('member').sort((a, b) => (a.order || 0) - (b.order || 0) || String(a.name).localeCompare(b.name));
  const member = (id) => members().find((m) => m.id === id) || { name: '?', emoji: '👤', color: '#8B95A5' };
  const forSel = (xs) => (sel === 'all' ? xs : xs.filter((x) => x.memberId === sel));
  const meds = () => list('med');
  const med = (id) => meds().find((m) => m.id === id);
  const doses = () => list('dose').sort((a, b) => b.t - a.t);
  const dosesOf = (medId) => doses().filter((d) => d.medId === medId);
  const temps = () => list('temp').sort((a, b) => b.t - a.t);
  const visits = () => list('visit').sort((a, b) => b.t - a.t);
  const lastGiven = (medId) => { const d = dosesOf(medId).find((x) => x.status !== 'skipped'); return d ? d.t : 0; };
  const courseEnd = (m) => (m.days > 0 ? (m.start || 0) + m.days * DAY : Infinity);
  const isActive = (m) => !m.stopped && Date.now() < courseEnd(m) + 2 * H;
  const feverLevel = (c) => (c >= 39.5 ? 'vhigh' : c >= 38.5 ? 'high' : c >= (S.fever || 37.5) ? 'fever' : c < 35.5 ? 'low' : 'ok');
  const FEVER_TXT = { ok: 'Normal', fever: 'Fever', high: 'High fever', vhigh: 'Very high', low: 'Low' };
  const doseTxt = (m) => [m.amount, m.unit].filter(Boolean).join(' ');
  const FORMS = [['syrup', '🧴 Syrup'], ['drops', '💧 Drops'], ['tablet', '💊 Tablet'], ['capsule', '💊 Capsule'], ['nebule', '💨 Nebule'], ['inhaler', '🌬 Inhaler'], ['vitamin', '🍊 Vitamin'], ['cream', '🧴 Cream'], ['other', '➕ Other']];
  const formIcon = (f) => (f === 'nebule' ? '💨' : f === 'vitamin' ? '🍊' : f === 'syrup' || f === 'drops' ? '🧴' : '💊');
  const UNITS = ['ml', 'mg', 'tab', 'cap', 'drops', 'nebule', 'puff', 'sachet', 'tsp'];

  // ---------- schedule (same rules as HealthSync.java) ----------
  function nextEvery(m) {
    const step = (m.everyH || 6) * H; const last = lastGiven(m.id);
    let t = last ? last + step : (m.start || Date.now());
    return { due: t, last };
  }
  // Today's dose slots of a "times" medicine with their state
  function timeSlots(m, dayStart) {
    const out = [];
    (m.times || []).forEach((hm) => {
      const [h, mi] = hm.split(':').map(Number); const d = new Date(dayStart); d.setHours(h, mi, 0, 0); const t = d.getTime();
      if (t < (m.start || 0) - 60000 || t > courseEnd(m)) return;
      const given = dosesOf(m.id).find((x) => x.t >= t - 2 * H && x.t <= t + 4 * H);
      const now = Date.now();
      out.push({ t, given, state: given ? (given.status === 'skipped' ? 'skipped' : 'given') : now > t + 2 * H ? 'missed' : now >= t - 15 * 60000 ? 'due' : 'later' });
    });
    return out.sort((a, b) => a.t - b.t);
  }
  function courseDay(m) { if (!(m.days > 0)) return ''; const d = Math.floor((Date.now() - (m.start || 0)) / DAY) + 1; return `Day ${Math.min(Math.max(d, 1), m.days)} of ${m.days}`; }
  function safety(m, at = Date.now()) {
    const ds = dosesOf(m.id).filter((d) => d.status !== 'skipped');
    const last = ds.length ? ds[0].t : 0;
    const in24 = ds.filter((d) => d.t > at - DAY).length;
    const warn = [];
    const gapH = m.type === 'prn' ? m.minGapH : m.type === 'every' ? m.everyH * 0.75 : 0;
    if (last && gapH && at - last < gapH * H) warn.push(`Only ${dur(at - last)} since the last dose — your minimum gap is ${trimN(gapH)} h.`);
    if (m.maxPerDay && in24 + 1 > m.maxPerDay) warn.push(`This would be dose ${in24 + 1} in 24 h — your limit is ${m.maxPerDay}.`);
    return { last, in24, warn, nextOk: last && gapH ? last + gapH * H : 0 };
  }

  // ---------- render ----------
  const memberChip = (m, on) => `<button class="hm-chip ${on ? 'on' : ''}" data-msel="${m.id}" style="--mc:${m.color || '#8B95A5'}"><span class="hm-av">${esc(m.emoji || m.name.slice(0, 1))}</span>${esc(m.name)}</button>`;
  function render() {
    const el = $('healthRoot'); if (!el) return;
    if (!S.fam) { el.innerHTML = setupHTML(); wireSetup(); return; }
    const ms = members();
    if (sel !== 'all' && !ms.some((m) => m.id === sel)) sel = 'all';
    el.innerHTML = `
      <div class="hm-row">${`<button class="hm-chip ${sel === 'all' ? 'on' : ''}" data-msel="all"><span class="hm-av">👪</span>All</button>`}${ms.map((m) => memberChip(m, sel === m.id)).join('')}<button class="hm-chip add" id="hmAdd">＋</button></div>
      <div class="hq-grid">
        <button class="hq" id="hqTemp"><span>🌡️</span>Temperature</button>
        <button class="hq" id="hqGive"><span>💊</span>Give medicine</button>
        <button class="hq" id="hqNeb"><span>💨</span>Nebulizer</button>
        <button class="hq" id="hqVisit"><span>🩺</span>Doctor visit</button>
      </div>
      ${dueHTML()}${feverHTML()}${prnHTML()}${medsHTML()}${visitsHTML()}${timelineHTML()}${famHTML()}`;
    wire(el);
  }

  function dueHTML() {
    const now = Date.now(); const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
    const rows = [];
    forSel(meds()).filter(isActive).forEach((m) => {
      if (m.type === 'every') {
        const { due, last } = nextEvery(m);
        if (due > courseEnd(m)) return;
        rows.push({ m, t: due, state: due <= now ? 'due' : 'later', sub: `every ${trimN(m.everyH)} h${last ? ' · last ' + ago(last) : ''}` });
      } else if (m.type === 'times') {
        timeSlots(m, dayStart.getTime()).forEach((s) => rows.push({ m, t: s.t, state: s.state, given: s.given, sub: m.form === 'vitamin' ? 'daily' : (m.times || []).length + '× a day' }));
      }
    });
    if (!rows.length) return '';
    rows.sort((a, b) => ({ due: 0, missed: 1, later: 2, given: 3, skipped: 3 }[a.state] - { due: 0, missed: 1, later: 2, given: 3, skipped: 3 }[b.state]) || a.t - b.t);
    const left = rows.filter((r) => r.state === 'due' || r.state === 'later').length;
    return `<div class="card"><div class="water-head"><h2>💊 Medicines due ${api.help('hmeds')}</h2><span class="muted small">${left ? left + ' to go' : 'all done ✓'}</span></div>
      <ul class="hlist">${rows.slice(0, 14).map((r) => {
        const mb = member(r.m.memberId);
        const st = r.state === 'given' ? `<span class="hs ok">✓ ${fmtTime(new Date(r.given.t))}${r.given.by ? ' · ' + esc(r.given.by) : ''}</span>`
          : r.state === 'skipped' ? '<span class="hs mute">skipped</span>'
          : r.state === 'missed' ? `<span class="hs bad">missed ${fmtTime(new Date(r.t))}</span>`
          : r.state === 'due' ? `<span class="hs due">due ${r.t < now - 5 * 60000 ? ago(r.t).replace(' ago', ' late') : 'now'}</span>` : `<span class="hs">${new Date(r.t).toDateString() === new Date().toDateString() ? '' : 'tomorrow '}${fmtTime(new Date(r.t))}</span>`;
        const btn = r.state === 'due' || r.state === 'missed' ? `<button class="btn water sm" data-give="${r.m.id}" data-due="${r.t}">Given ✓</button>` : r.state === 'later' ? `<button class="btn ghost sm" data-give="${r.m.id}" data-due="${r.t}">Give</button>` : '';
        return `<li class="hrow ${r.state}"><span class="hdot" style="background:${mb.color}"></span><span class="hmain" data-med="${r.m.id}"><b>${formIcon(r.m.form)} ${esc(r.m.name)}</b> <span class="muted small">${esc(doseTxt(r.m))}</span><span class="muted small">${esc(mb.name)} · ${r.sub}${r.m.days ? ' · ' + courseDay(r.m) : ''}</span></span>${st}${btn}</li>`;
      }).join('')}</ul></div>`;
  }

  function sparkline(ts) {
    const pts = ts.slice(0, 24).reverse(); if (pts.length < 2) return '';
    const t0 = pts[0].t, t1 = pts[pts.length - 1].t || t0 + 1, lo = 35.5, hi = 41;
    const x = (t) => 4 + (t - t0) / Math.max(1, t1 - t0) * 252, y = (c) => 56 - (Math.min(hi, Math.max(lo, c)) - lo) / (hi - lo) * 52;
    const fy = y(S.fever || 37.5);
    return `<svg class="tspark" viewBox="0 0 260 60" preserveAspectRatio="none"><line x1="0" x2="260" y1="${fy}" y2="${fy}" class="tline"/><polyline points="${pts.map((p) => `${x(p.t).toFixed(1)},${y(p.c).toFixed(1)}`).join(' ')}"/>${pts.map((p) => `<circle cx="${x(p.t).toFixed(1)}" cy="${y(p.c).toFixed(1)}" r="2.6" class="${feverLevel(p.c)}"/>`).join('')}</svg>`;
  }
  function feverHTML() {
    const since = Date.now() - 3 * DAY;
    const byM = {};
    forSel(temps()).filter((t) => t.t > since).forEach((t) => { (byM[t.memberId] = byM[t.memberId] || []).push(t); });
    const ids = Object.keys(byM); if (!ids.length) return '';
    return `<div class="card"><div class="water-head"><h2>🌡️ Temperature ${api.help('htemp')}</h2><span class="muted small">last 3 days</span></div>
      ${ids.map((id) => {
        const ts = byM[id], m = member(id), l = ts[0], lv = feverLevel(l.c);
        const anti = doses().find((d) => d.memberId === id && d.t > since && d.tempId);
        return `<div class="tcard" data-tmember="${id}"><div class="tc-top"><span class="hm-av" style="background:${m.color}">${esc(m.emoji || '')}</span><b>${esc(m.name)}</b>
          <span class="tbig ${lv}">${l.c.toFixed(1)}°</span><span class="hs ${lv === 'ok' ? 'ok' : lv === 'low' ? 'mute' : 'bad'}">${FEVER_TXT[lv]}</span></div>
          <div class="muted small">${fmtTime(new Date(l.t))} · ${ago(l.t)}${l.by ? ' · by ' + esc(l.by) : ''}${anti ? ` · 💊 ${esc(anti.medName)} ${esc(anti.amount || '')}${esc(anti.unit ? ' ' + anti.unit : '')} ${ago(anti.t)}` : ''}</div>
          ${lv === 'vhigh' ? '<div class="small bad-c">Very high fever — consider calling your doctor.</div>' : ''}
          ${sparkline(ts)}</div>`;
      }).join('')}</div>`;
  }

  function prnHTML() {
    const ms = forSel(meds()).filter((m) => m.type === 'prn' && isActive(m)); if (!ms.length) return '';
    return `<div class="card"><div class="water-head"><h2>🕘 As needed ${api.help('hprn')}</h2><span class="muted small">fever, pain…</span></div>
      <ul class="hlist">${ms.map((m) => {
        const sf = safety(m), mb = member(m.memberId);
        const okNow = !sf.nextOk || Date.now() >= sf.nextOk;
        return `<li class="hrow"><span class="hdot" style="background:${mb.color}"></span><span class="hmain" data-med="${m.id}"><b>${formIcon(m.form)} ${esc(m.name)}</b> <span class="muted small">${esc(doseTxt(m))}</span>
          <span class="muted small">${esc(mb.name)} · ${sf.last ? 'last ' + ago(sf.last) : 'not given yet'}${m.maxPerDay ? ` · ${sf.in24}/${m.maxPerDay} in 24 h` : ''}</span></span>
          <span class="hs ${okNow ? 'ok' : 'due'}">${okNow ? 'OK now' : 'after ' + fmtTime(new Date(sf.nextOk))}</span><button class="btn ghost sm" data-give="${m.id}">Give</button></li>`;
      }).join('')}</ul></div>`;
  }

  function medsHTML() {
    const ms = forSel(meds()).filter(isActive); const old = forSel(meds()).filter((m) => !isActive(m));
    return `<div class="card"><div class="water-head"><h2>📋 Medicines ${api.help('hmedlist')}</h2><button class="linkbtn" id="hmNewMed" style="margin:0">+ Add</button></div>
      ${ms.length ? `<ul class="hlist">${ms.map((m) => {
        const mb = member(m.memberId);
        const how = m.type === 'prn' ? 'as needed' : m.type === 'every' ? `every ${trimN(m.everyH)} h` : (m.times || []).map((t) => fmtTime(new Date(`2000-01-01T${t}`))).join(', ');
        return `<li class="hrow" data-med="${m.id}"><span class="hdot" style="background:${mb.color}"></span><span class="hmain"><b>${formIcon(m.form)} ${esc(m.name)}</b> <span class="muted small">${esc([m.strength, doseTxt(m)].filter(Boolean).join(' · '))}</span>
          <span class="muted small">${esc(mb.name)} · ${how}${m.days ? ' · ' + courseDay(m) : ''}${S.remindOff[m.id] ? ' · 🔕 this phone' : ''}</span></span><span class="chev">›</span></li>`;
      }).join('')}</ul>` : '<p class="muted small">No medicines yet. Add one, or read a prescription from a doctor visit.</p>'}
      ${old.length ? `<details class="paste"><summary>Finished / stopped (${old.length})</summary><ul class="hlist">${old.map((m) => `<li class="hrow" data-med="${m.id}"><span class="hmain"><b>${esc(m.name)}</b><span class="muted small">${esc(member(m.memberId).name)} · ${m.stopped ? 'stopped' : 'finished'}</span></span><span class="chev">›</span></li>`).join('')}</ul></details>` : ''}
    </div>`;
  }

  const visitCost = (v) => Object.values(v.costs || {}).reduce((a, b) => a + (Number(b) || 0), 0);
  function spend() {
    const now = new Date(), mStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime(), yStart = new Date(now.getFullYear(), 0, 1).getTime();
    const items = [...forSel(visits()).map((v) => ({ t: v.t, c: visitCost(v) })), ...forSel(meds()).filter((m) => m.cost).map((m) => ({ t: m.boughtAt || m.start || 0, c: Number(m.cost) || 0 }))];
    return { month: items.filter((x) => x.t >= mStart).reduce((a, x) => a + x.c, 0), year: items.filter((x) => x.t >= yStart).reduce((a, x) => a + x.c, 0) };
  }
  function visitsHTML() {
    const vs = forSel(visits()); const sp = spend();
    return `<div class="card"><div class="water-head"><h2>🩺 Doctor visits ${api.help('hvisit')}</h2><button class="linkbtn" id="hmNewVisit" style="margin:0">+ Add</button></div>
      <div class="hspend"><div><b>${peso(sp.month)}</b><span class="muted small">this month</span></div><div><b>${peso(sp.year)}</b><span class="muted small">this year</span></div></div>
      ${vs.length ? `<ul class="hlist">${vs.slice(0, 6).map((v) => `<li class="hrow" data-visit="${v.id}"><span class="hdot" style="background:${member(v.memberId).color}"></span><span class="hmain"><b>${esc(v.doctor || v.clinic || 'Visit')}</b>
        <span class="muted small">${esc(member(v.memberId).name)} · ${fmtDate(v.t)}${v.clinic && v.doctor ? ' · ' + esc(v.clinic) : ''}${v.diagnosis ? ' · ' + esc(v.diagnosis) : ''}</span></span><span class="hs">${visitCost(v) ? peso(visitCost(v)) : ''}${(v.files || []).length ? ' 📎' : ''}</span></li>`).join('')}</ul>
        ${vs.length > 6 ? `<details class="paste"><summary>Older visits (${vs.length - 6})</summary><ul class="hlist">${vs.slice(6).map((v) => `<li class="hrow" data-visit="${v.id}"><span class="hmain"><b>${esc(v.doctor || v.clinic || 'Visit')}</b><span class="muted small">${esc(member(v.memberId).name)} · ${fmtDate(v.t)}</span></span><span class="hs">${peso(visitCost(v))}</span></li>`).join('')}</ul></details>` : ''}`
        : '<p class="muted small">Log a check-up with the doctor, clinic, cost and prescription photo.</p>'}
    </div>`;
  }

  function timelineHTML() {
    const ev = [
      ...forSel(temps()).map((t) => ({ t: t.t, m: t.memberId, by: t.by, txt: `🌡️ ${t.c.toFixed(1)} °C${t.site ? ' (' + t.site + ')' : ''}`, cls: feverLevel(t.c), id: t.id, k: 'temp' })),
      ...forSel(doses()).map((d) => ({ t: d.t, m: d.memberId, by: d.by, txt: `${d.status === 'skipped' ? '⏭ Skipped' : '💊'} ${d.medName || ''} ${d.amount || ''}${d.unit ? ' ' + d.unit : ''}${d.choice ? ' · ' + d.choice : ''}`, id: d.id, k: 'dose' })),
      ...forSel(visits()).map((v) => ({ t: v.t, m: v.memberId, by: v.by, txt: `🩺 ${v.doctor || v.clinic || 'Doctor visit'}`, id: v.id, k: 'visit' })),
    ].sort((a, b) => b.t - a.t).slice(0, 40);
    if (!ev.length) return '';
    let day = '';
    return `<div class="card"><h2>🗓 Log</h2><ul class="timeline htl">${ev.map((e) => {
      const d = fmtDay(e.t); const head = d !== day ? `<li class="tl-day">${d}</li>` : ''; day = d;
      return `${head}<li data-ev="${e.k}:${e.id}"><span><span class="hdot sm" style="background:${member(e.m).color}"></span>${esc(member(e.m).name)} · ${esc(e.txt)}</span><span class="muted">${fmtTime(new Date(e.t))}${e.by ? ' · ' + esc(e.by) : ''}</span></li>`;
    }).join('')}</ul></div>`;
  }

  function famHTML() {
    return `<div class="card"><div class="water-head"><h2>👪 ${esc(S.fam.name)} ${api.help('hfamily')}</h2><span class="muted small">${syncing ? 'syncing…' : syncErr ? '⚠ offline' : lastSync ? 'synced ' + ago(lastSync) : ''}</span></div>
      <p class="small">This phone: <b>${esc(S.me || '—')}</b> · Family code <b class="mono">${esc(S.fam.code)}</b> <button class="linkbtn" id="hfCopy" style="display:inline;margin:0 0 0 4px">copy</button></p>
      <p class="muted small">To add another phone: install Upkeep → Health → <b>Join family</b> → enter this code and your family PIN.</p>
      <div class="btn-row"><button class="btn ghost" id="hfMembers">Edit members</button><button class="btn ghost" id="hfSettings">Settings</button></div>
      ${syncErr ? `<p class="small muted">Last sync problem: ${esc(syncErr)}. Changes are kept and sent when you're back online.</p>` : ''}</div>`;
  }

  // ---------- setup: create / join ----------
  function setupHTML() {
    return `<div class="card hsetup"><div class="sheet-icon">🩺</div><h2>Family Health</h2>
      <p class="muted">Temperatures, medicines, nebulizer, vitamins and doctor visits — shared live between Mommy's and Daddy's phones.</p>
      <div class="btn-row"><button class="btn primary" id="hsCreate">Create family</button><button class="btn ghost" id="hsJoin">Join family</button></div>
      <p class="muted small">One parent creates the family and sets a PIN. The other phone joins with the family code and PIN.</p></div>`;
  }
  const DEFAULT_MEMBERS = [['Ayi', '👧', 'child', '#F472B6'], ['Iya', '👧', 'child', '#A78BFA'], ['Oyo', '👦', 'child', '#38BDF8'], ['Daddy', '👨', 'adult', '#34D399'], ['Mommy', '👩', 'adult', '#FBBF24']];
  function wireSetup() {
    $('hsCreate').onclick = () => showSheet(`<div class="sheet-icon">👪</div><h2>Create your family</h2>
      <div class="form"><label>Family name<input id="hcName" value="Dadula Family" /></label>
      <label>This phone belongs to<select id="hcMe">${['Daddy', 'Mommy', 'Other'].map((x) => `<option>${x}</option>`).join('')}</select></label>
      <label>Family PIN (4–8 digits)<input id="hcPin" inputmode="numeric" type="password" maxlength="8" placeholder="Share it only with family" /></label>
      <label>Members<input id="hcMembers" value="${DEFAULT_MEMBERS.map((m) => m[0]).join(', ')}" /></label></div>
      <p class="muted small">Health records are stored privately online so both phones see the same data. Only phones with the family code + PIN can open them.</p>
      <div class="sheet-btns"><button class="btn primary" id="hcGo">Create</button><button class="btn ghost" id="hcX">Cancel</button></div>`, () => {
      $('hcX').onclick = closeSheet;
      $('hcGo').onclick = async () => {
        const pin = $('hcPin').value.trim();
        if (!/^\d{4,8}$/.test(pin)) { toast('PIN must be 4–8 digits'); return; }
        $('hcGo').disabled = true; $('hcGo').textContent = 'Creating…';
        try {
          const r = await rpc('hx_create_family2', { p_name: $('hcName').value.trim() || 'Family', p_pin: pin });
          S = { ...S, fam: { id: r.family_id, code: r.code, name: r.name, secret: r.secret }, me: $('hcMe').value, rows: {}, cursor: null, queue: [] };
          $('hcMembers').value.split(',').map((x) => x.trim()).filter(Boolean).forEach((n, i) => {
            const d = DEFAULT_MEMBERS.find((m) => m[0].toLowerCase() === n.toLowerCase());
            put('member', uuid(), { name: n, emoji: d ? d[1] : '🙂', kind: d ? d[2] : 'child', color: d ? d[3] : ['#F472B6', '#A78BFA', '#38BDF8', '#34D399', '#FBBF24', '#FB923C'][i % 6], order: i });
          });
          closeSheet(); await save(); await sync(); render();
          showSheet(`<div class="sheet-icon">✅</div><h2>Family created</h2><p>Family code</p><p class="bigcode mono">${esc(r.code)}</p>
            <p class="muted small">On Mommy's phone: Upkeep → Health → Join family → enter <b>${esc(r.code)}</b> and your PIN. Keep the PIN private.</p>
            <div class="sheet-btns"><button class="btn primary" id="hcOk">Done</button></div>`, () => { $('hcOk').onclick = closeSheet; });
        } catch (e) { toast('Could not create: ' + e.message); $('hcGo').disabled = false; $('hcGo').textContent = 'Create'; }
      };
    });
    $('hsJoin').onclick = () => showSheet(`<div class="sheet-icon">🔑</div><h2>Join your family</h2>
      <div class="form"><label>Family code<input id="hjCode" maxlength="6" autocapitalize="characters" class="mono" placeholder="ABC123" /></label>
      <label>Family PIN<input id="hjPin" inputmode="numeric" type="password" maxlength="8" /></label>
      <label>This phone belongs to<select id="hjMe">${['Mommy', 'Daddy', 'Other'].map((x) => `<option>${x}</option>`).join('')}</select></label></div>
      <div class="sheet-btns"><button class="btn primary" id="hjGo">Join</button><button class="btn ghost" id="hjX">Cancel</button></div>`, () => {
      $('hjX').onclick = closeSheet;
      $('hjGo').onclick = async () => {
        $('hjGo').disabled = true;
        try {
          const r = await rpc('hx_join', { p_code: $('hjCode').value.trim().toUpperCase(), p_pin: $('hjPin').value.trim() });
          S = { ...S, fam: { id: r.family_id, code: r.code, name: r.name, secret: r.secret }, me: $('hjMe').value, rows: {}, cursor: null, queue: [] };
          closeSheet(); await save(); await sync(); render(); toast(`Joined ${r.name} ✓`);
        } catch (e) { toast(e.message); $('hjGo').disabled = false; }
      };
    });
  }

  // ---------- wiring ----------
  function wire(el) {
    el.querySelectorAll('[data-msel]').forEach((b) => { b.onclick = () => { sel = b.dataset.msel; render(); }; });
    $('hmAdd').onclick = () => memberSheet();
    $('hqTemp').onclick = () => tempSheet(sel !== 'all' ? sel : null);
    $('hqGive').onclick = () => giveSheet({ memberId: sel !== 'all' ? sel : null });
    $('hqNeb').onclick = () => giveSheet({ memberId: sel !== 'all' ? sel : null, neb: true });
    $('hqVisit').onclick = () => visitSheet({ memberId: sel !== 'all' ? sel : null });
    $('hmNewMed').onclick = () => medSheet({ memberId: sel !== 'all' ? sel : null });
    $('hmNewVisit').onclick = () => visitSheet({ memberId: sel !== 'all' ? sel : null });
    el.querySelectorAll('[data-give]').forEach((b) => { b.onclick = (e) => { e.stopPropagation(); giveSheet({ medId: b.dataset.give, dueAt: Number(b.dataset.due) || 0 }); }; });
    el.querySelectorAll('[data-med]').forEach((b) => { b.onclick = () => medDetail(b.dataset.med); });
    el.querySelectorAll('[data-visit]').forEach((b) => { b.onclick = () => visitDetail(b.dataset.visit); });
    el.querySelectorAll('[data-tmember]').forEach((b) => { b.onclick = () => tempSheet(b.dataset.tmember); });
    el.querySelectorAll('[data-ev]').forEach((b) => { b.onclick = () => { const [k, id] = b.dataset.ev.split(':'); if (k === 'visit') visitDetail(id); else eventSheet(k, id); }; });
    if ($('hfCopy')) $('hfCopy').onclick = async () => { try { await navigator.clipboard.writeText(S.fam.code); toast('Family code copied'); } catch (_) { toast(S.fam.code); } };
    if ($('hfMembers')) $('hfMembers').onclick = membersSheet;
    if ($('hfSettings')) $('hfSettings').onclick = settingsSheet;
  }

  // ---------- sheets ----------
  const memberOpts = (cur) => members().map((m) => `<button class="hm-chip ${m.id === cur ? 'on' : ''}" data-pick="${m.id}" style="--mc:${m.color}"><span class="hm-av">${esc(m.emoji || '')}</span>${esc(m.name)}</button>`).join('');
  function pickMember(body, cur, onPick) {
    body.querySelectorAll('[data-pick]').forEach((b) => { b.onclick = () => { body.querySelectorAll('[data-pick]').forEach((x) => x.classList.toggle('on', x === b)); onPick(b.dataset.pick); }; });
  }

  function tempSheet(memberId, presetC) {
    let mid = memberId || (members()[0] || {}).id;
    let c = presetC || (() => { const l = temps().find((t) => t.memberId === mid); return l ? l.c : 37.0; })();
    showSheet(`<div class="sheet-icon">🌡️</div><h2>Temperature</h2>
      <div class="hm-row wrap">${memberOpts(mid)}</div>
      <div class="tstep"><button class="btn ghost" id="tMinus">−</button><div><input id="tC" inputmode="decimal" value="${c.toFixed(1)}" /><span>°C</span></div><button class="btn ghost" id="tPlus">+</button></div>
      <p class="tlevel" id="tLevel"></p>
      <div class="form"><div class="row2"><label>Taken<input id="tAt" type="datetime-local" value="${localInput(Date.now())}" /></label>
      <label>Where<select id="tSite">${['', 'armpit', 'ear', 'forehead', 'mouth', 'rectal'].map((x) => `<option value="${x}">${x || '—'}</option>`).join('')}</select></label></div>
      <label>Note<input id="tNote" placeholder="e.g. chills, after nap" /></label></div>
      <div class="sheet-btns"><button class="btn primary" id="tSave">Save</button><button class="btn ghost" id="tX">Cancel</button></div>`, (body) => {
      pickMember(body, mid, (id) => { mid = id; });
      const lvl = () => { const v = num($('tC').value); const l = feverLevel(v); $('tLevel').className = 'tlevel ' + l; $('tLevel').textContent = v ? `${FEVER_TXT[l]}${l === 'vhigh' ? ' — consider calling your doctor' : ''}` : ''; };
      $('tMinus').onclick = () => { $('tC').value = (num($('tC').value) - 0.1).toFixed(1); lvl(); };
      $('tPlus').onclick = () => { $('tC').value = (num($('tC').value) + 0.1).toFixed(1); lvl(); };
      $('tC').oninput = lvl; lvl();
      $('tX').onclick = closeSheet;
      $('tSave').onclick = () => {
        const v = num($('tC').value); if (!mid) { toast('Add a family member first'); return; }
        if (v < 33 || v > 43) { toast('Check the reading — that looks off'); return; }
        const id = uuid(); const t = fromInput($('tAt').value);
        put('temp', id, { memberId: mid, c: Math.round(v * 10) / 10, t, site: $('tSite').value, note: $('tNote').value.trim() });
        if (feverLevel(v) === 'ok' || feverLevel(v) === 'low') { closeSheet(); toast(`🌡 ${v.toFixed(1)} °C saved for ${member(mid).name}`); return; }
        // fever → ask what was given, and offer a recheck reminder
        showSheet(`<div class="sheet-icon">🤒</div><h2>${member(mid).name}: ${v.toFixed(1)} °C</h2><p class="tlevel ${feverLevel(v)}">${FEVER_TXT[feverLevel(v)]}</p>
          <p class="muted">Did you give medicine?</p>
          <div class="sheet-btns"><button class="btn primary" id="fGive">💊 Log medicine given</button>
          <div class="btn-row"><button class="btn ghost" id="fR30">Recheck in 30 min</button><button class="btn ghost" id="fR60">in 1 h</button><button class="btn ghost" id="fR120">in 2 h</button></div>
          <button class="btn ghost" id="fNo">No, just save</button></div>`, () => {
          $('fGive').onclick = () => giveSheet({ memberId: mid, tempId: id, fever: true });
          ['30', '60', '120'].forEach((m) => { $('fR' + m).onclick = () => { recheck(mid, Number(m)); closeSheet(); }; });
          $('fNo').onclick = closeSheet;
        });
      };
    });
  }
  async function recheck(mid, mins) {
    toast(`⏰ I'll remind you to recheck ${member(mid).name} at ${fmtTime(new Date(Date.now() + mins * 60000))}`);
    if (!native) return;
    try {
      await native.scheduleExtra({ items: [{ id: 39500 + Math.floor(Math.random() * 400), at: Date.now() + mins * 60000, title: `🌡️ Recheck ${member(mid).name}'s temperature`, body: 'Tap to log the new reading.', channel: 'upkeep-meds', type: 'TEMP', kind: 'temp', follow: false, extra: { memberId: mid } }] });
    } catch (_) { }
  }

  // Give a dose (scheduled, as needed, nebulizer, or a one-off medicine)
  function giveSheet({ medId, memberId, tempId, dueAt, neb, fever } = {}) {
    let m = medId ? med(medId) : null;
    let mid = m ? m.memberId : memberId || (members()[0] || {}).id;
    const medsOf = () => meds().filter((x) => x.memberId === mid && isActive(x) && (!neb || x.form === 'nebule'));
    const draw = () => {
      const opts = medsOf();
      if (!m && opts.length && !neb && fever) m = opts.find((x) => x.type === 'prn') || null;
      if (!m && neb && opts.length) m = opts[0];
      const sf = m ? safety(m) : null;
      showSheet(`<div class="sheet-icon">${neb ? '💨' : '💊'}</div><h2>${neb ? 'Nebulizer' : 'Medicine given'}</h2>
        <div class="hm-row wrap">${memberOpts(mid)}</div>
        <div class="form">
          <label>Medicine<select id="gMed"><option value="">${neb ? 'Other nebule…' : 'Other / one-time medicine…'}</option>${opts.map((x) => `<option value="${x.id}" ${m && m.id === x.id ? 'selected' : ''}>${esc(x.name)}${x.strength ? ' · ' + esc(x.strength) : ''}</option>`).join('')}</select></label>
          ${m ? '' : `<label>Name<input id="gName" placeholder="${neb ? 'e.g. Salbutamol nebule' : 'e.g. Paracetamol syrup 250mg/5ml'}" /></label>`}
          ${m && (m.choices || []).length ? `<label>Which ${m.form === 'nebule' ? 'nebule' : 'one'}?<select id="gChoice">${m.choices.map((c) => `<option>${esc(c)}</option>`).join('')}</select></label>` : ''}
          <div class="row2"><label>Amount<input id="gAmt" inputmode="decimal" value="${m ? esc(m.amount || '') : ''}" placeholder="e.g. 5" /></label>
          <label>Unit<select id="gUnit">${UNITS.map((u) => `<option ${(m ? m.unit : neb ? 'nebule' : 'ml') === u ? 'selected' : ''}>${u}</option>`).join('')}</select></label></div>
          <label>Time given<input id="gAt" type="datetime-local" value="${localInput(Date.now())}" /></label>
          <label>Note<input id="gNote" placeholder="optional" /></label>
        </div>
        ${sf ? `<p class="small muted">${sf.last ? `Last given ${ago(sf.last)} (${fmtTime(new Date(sf.last))})` : 'Not given yet'}${m.maxPerDay ? ` · ${sf.in24} of ${m.maxPerDay} in 24 h` : ''}</p>` : ''}
        <div id="gWarn"></div>
        <p class="muted small">Upkeep records what you give — follow your doctor's instructions and the product label for the dose.</p>
        <div class="sheet-btns"><button class="btn primary" id="gSave">Save as given</button>${m && m.type !== 'prn' ? '<button class="btn ghost" id="gSkip">Skip this dose</button>' : ''}<button class="btn ghost" id="gX">Cancel</button></div>`, (body) => {
        pickMember(body, mid, (id) => { mid = id; m = null; draw(); });
        $('gMed').onchange = () => { m = med($('gMed').value) || null; draw(); };
        $('gX').onclick = closeSheet;
        let confirmed = false;
        const save = (status) => {
          const t = fromInput($('gAt').value);
          const name = m ? m.name : ($('gName').value || '').trim();
          if (!name) { toast('Type the medicine name'); return; }
          if (status === 'given' && m && !confirmed) {
            const w = safety(m, t).warn;
            if (w.length) { $('gWarn').innerHTML = `<div class="hwarn">⚠ ${w.map(esc).join('<br>⚠ ')}</div>`; $('gSave').textContent = 'Give anyway'; confirmed = true; return; }
          }
          put('dose', uuid(), { memberId: mid, medId: m ? m.id : null, medName: name, amount: $('gAmt').value.trim(), unit: $('gUnit').value, t, status, choice: $('gChoice') ? $('gChoice').value : '', note: $('gNote').value.trim(), tempId: tempId || null, dueAt: dueAt || null });
          closeSheet();
          toast(status === 'skipped' ? `Skipped ${name}` : `💊 ${name} given to ${member(mid).name}`);
          if (fever && tempId && status === 'given') setTimeout(() => showSheet(`<div class="sheet-icon">⏰</div><h2>Recheck temperature?</h2><div class="sheet-btns"><button class="btn primary" id="r60">In 1 hour</button><button class="btn ghost" id="r30">In 30 min</button><button class="btn ghost" id="rNo">No thanks</button></div>`, () => {
            $('r60').onclick = () => { recheck(mid, 60); closeSheet(); }; $('r30').onclick = () => { recheck(mid, 30); closeSheet(); }; $('rNo').onclick = closeSheet;
          }), 250);
        };
        $('gSave').onclick = () => save('given');
        if ($('gSkip')) $('gSkip').onclick = () => save('skipped');
      });
    };
    draw();
  }

  // Add / edit a medicine
  function medSheet(pre = {}, editId) {
    const old = editId ? med(editId) : null;
    const m = { memberId: pre.memberId || (members()[0] || {}).id, name: '', form: 'syrup', strength: '', amount: '', unit: 'ml', type: 'prn', everyH: 6, times: ['08:00', '20:00'], start: Date.now(), days: 0, minGapH: 4, maxPerDay: 0, choices: [], cost: '', notes: '', visitId: null, ...pre, ...(old || {}) };
    const draw = () => {
      showSheet(`<div class="sheet-icon">${formIcon(m.form)}</div><h2>${old ? 'Edit medicine' : 'Add medicine'}</h2>
        <div class="hm-row wrap">${memberOpts(m.memberId)}</div>
        <div class="form">
          <label>Medicine name<input id="mName" value="${esc(m.name)}" placeholder="e.g. Amoxicillin, Paracetamol, Vitamin C" /></label>
          <div class="chips tight">${FORMS.map(([k, l]) => `<button class="chip ${m.form === k ? 'on' : ''}" data-form="${k}">${l}</button>`).join('')}</div>
          <label>Strength (from the label)<input id="mStr" value="${esc(m.strength)}" placeholder="e.g. 250 mg / 5 ml" /></label>
          <div class="row2"><label>Dose to give<input id="mAmt" inputmode="decimal" value="${esc(m.amount)}" placeholder="as prescribed" /></label>
          <label>Unit<select id="mUnit">${UNITS.map((u) => `<option ${m.unit === u ? 'selected' : ''}>${u}</option>`).join('')}</select></label></div>
          <span class="flabel">When</span>
          <div class="seg"><button class="chip ${m.type === 'prn' ? 'on' : ''}" data-type="prn">As needed</button><button class="chip ${m.type === 'every' ? 'on' : ''}" data-type="every">Every N hours</button><button class="chip ${m.type === 'times' ? 'on' : ''}" data-type="times">Set times</button></div>
          ${m.type === 'every' ? `<div class="chips tight">${[4, 6, 8, 12, 24].map((h) => `<button class="chip ${Number(m.everyH) === h ? 'on' : ''}" data-every="${h}">every ${h} h</button>`).join('')}<input id="mEvery" class="mini" inputmode="decimal" value="${m.everyH}" /> h</div>
            <p class="muted small">The next reminder counts from the last dose given — on either phone.</p>` : ''}
          ${m.type === 'times' ? `<div class="chips tight" id="mTimes">${m.times.map((t, i) => `<span class="chip on">${fmtTime(new Date('2000-01-01T' + t))} <b data-rmtime="${i}">×</b></span>`).join('')}<input id="mAddTime" type="time" class="mini" /><button class="chip" id="mAddTimeGo">+ add</button></div>` : ''}
          ${m.type === 'prn' ? `<div class="row2"><label>Min. hours between doses<input id="mGap" inputmode="decimal" value="${m.minGapH || ''}" placeholder="from label/doctor" /></label>
            <label>Max doses in 24 h<input id="mMax" inputmode="numeric" value="${m.maxPerDay || ''}" placeholder="from label/doctor" /></label></div>` : ''}
          ${m.type !== 'prn' ? `<div class="row2"><label>Start<input id="mStart" type="datetime-local" value="${localInput(m.start)}" /></label>
            <label>For how many days<input id="mDays" inputmode="numeric" value="${m.days || ''}" placeholder="ongoing" /></label></div>` : ''}
          ${m.form === 'nebule' ? `<label>Nebules (pick one each time)<input id="mChoices" value="${esc((m.choices || []).join(', '))}" placeholder="e.g. Salbutamol, Budesonide" /></label>` : ''}
          <div class="row2"><label>Cost ₱ (if bought)<input id="mCost" inputmode="decimal" value="${esc(m.cost || '')}" /></label><label>Notes<input id="mNotes" value="${esc(m.notes || '')}" placeholder="after meals…" /></label></div>
        </div>
        <div class="sheet-btns"><button class="btn primary" id="mSave">Save</button>${old ? `<button class="btn ghost" id="mStop">${old.stopped ? 'Restart' : 'Stop this medicine'}</button><button class="btn danger" id="mDel">Delete</button>` : ''}<button class="btn ghost" id="mX">Cancel</button></div>`, (body) => {
        const grab = () => {
          m.name = $('mName').value; m.strength = $('mStr').value; m.amount = $('mAmt').value; m.unit = $('mUnit').value; m.notes = $('mNotes').value; m.cost = $('mCost').value;
          if ($('mEvery')) m.everyH = num($('mEvery').value) || 6;
          if ($('mGap')) { m.minGapH = num($('mGap').value); m.maxPerDay = Math.round(num($('mMax').value)); }
          if ($('mStart')) { m.start = fromInput($('mStart').value); m.days = Math.round(num($('mDays').value)); }
          if ($('mChoices')) m.choices = $('mChoices').value.split(',').map((x) => x.trim()).filter(Boolean);
        };
        pickMember(body, m.memberId, (id) => { m.memberId = id; });
        body.querySelectorAll('[data-form]').forEach((b) => { b.onclick = () => { grab(); m.form = b.dataset.form; if (m.form === 'nebule') { m.unit = 'nebule'; if (m.type === 'prn') { m.type = 'every'; m.everyH = 6; } } if (m.form === 'vitamin' && m.type === 'prn') { m.type = 'times'; m.times = ['08:00']; m.unit = m.unit === 'ml' ? 'tab' : m.unit; } draw(); }; });
        body.querySelectorAll('[data-type]').forEach((b) => { b.onclick = () => { grab(); m.type = b.dataset.type; draw(); }; });
        body.querySelectorAll('[data-every]').forEach((b) => { b.onclick = () => { grab(); m.everyH = Number(b.dataset.every); draw(); }; });
        body.querySelectorAll('[data-rmtime]').forEach((b) => { b.onclick = () => { grab(); m.times.splice(Number(b.dataset.rmtime), 1); draw(); }; });
        if ($('mAddTimeGo')) $('mAddTimeGo').onclick = () => { grab(); const v = $('mAddTime').value; if (v && !m.times.includes(v)) { m.times.push(v); m.times.sort(); } draw(); };
        $('mX').onclick = closeSheet;
        $('mSave').onclick = () => {
          grab();
          if (!m.name.trim()) { toast('Type the medicine name'); return; }
          if (m.type === 'times' && !m.times.length) { toast('Add at least one time'); return; }
          const { id, by, ...data } = m; data.name = data.name.trim();
          if (!old && data.cost) data.boughtAt = Date.now();
          put('med', old ? old.id : uuid(), data);
          closeSheet(); toast(`${old ? 'Updated' : 'Added'} ${data.name} for ${member(data.memberId).name}`);
        };
        if ($('mStop')) $('mStop').onclick = () => { const { id, by, ...data } = old; put('med', old.id, { ...data, stopped: !old.stopped, stoppedAt: Date.now() }); closeSheet(); toast(old.stopped ? 'Restarted' : 'Stopped — no more reminders'); };
        if ($('mDel')) $('mDel').onclick = () => { if (!confirm(`Delete ${old.name}? Its dose history stays in the log.`)) return; const { id, by, ...data } = old; put('med', old.id, data, true); closeSheet(); };
      });
    };
    draw();
  }

  function medDetail(id) {
    const m = med(id); if (!m) return;
    const mb = member(m.memberId), sf = safety(m), ds = dosesOf(id).slice(0, 30);
    const how = m.type === 'prn' ? `As needed${m.minGapH ? ` · at least ${trimN(m.minGapH)} h apart` : ''}${m.maxPerDay ? ` · max ${m.maxPerDay}/24 h` : ''}` : m.type === 'every' ? `Every ${trimN(m.everyH)} h (from the last dose)` : `At ${(m.times || []).map((t) => fmtTime(new Date('2000-01-01T' + t))).join(', ')}`;
    const next = m.type === 'every' ? nextEvery(m).due : 0;
    showSheet(`<div class="sheet-icon">${formIcon(m.form)}</div><h2>${esc(m.name)}</h2>
      <p class="muted">${esc(mb.name)} · ${esc([m.strength, doseTxt(m)].filter(Boolean).join(' · '))}</p>
      <div class="hinfo"><div>${how}</div>${m.days ? `<div>${courseDay(m)} · ends ${fmtDate(courseEnd(m))}</div>` : ''}${next && isActive(m) ? `<div>Next: <b>${fmtDT(next)}</b>${next < Date.now() ? ' (due)' : ''}</div>` : ''}
        ${(m.choices || []).length ? `<div>Nebules: ${m.choices.map(esc).join(', ')}</div>` : ''}${m.notes ? `<div>📝 ${esc(m.notes)}</div>` : ''}${m.visitId ? '<div>📄 From a doctor visit</div>' : ''}</div>
      <label class="toggle"><span>🔔 Remind on this phone<small>The other phone has its own switch</small></span><input type="checkbox" id="mdRem" ${S.remindOff[id] ? '' : 'checked'} /><i></i></label>
      <h3 style="text-align:left;margin:12px 0 4px">Doses (${dosesOf(id).length})</h3>
      <ul class="timeline small" style="text-align:left">${ds.map((d) => `<li><span>${d.status === 'skipped' ? '⏭ skipped' : '✓ ' + esc([d.amount, d.unit].filter(Boolean).join(' ') || 'given')}${d.choice ? ' · ' + esc(d.choice) : ''}</span><span class="muted">${fmtDT(d.t)}${d.by ? ' · ' + esc(d.by) : ''}</span></li>`).join('') || '<li class="muted">No doses yet</li>'}</ul>
      <div class="sheet-btns">${isActive(m) ? '<button class="btn primary" id="mdGive">💊 Given now</button>' : ''}<button class="btn ghost" id="mdEdit">Edit</button><button class="btn ghost" id="mdX">Close</button></div>`, () => {
      $('mdRem').onchange = () => { if ($('mdRem').checked) delete S.remindOff[id]; else S.remindOff[id] = true; save(); if (native) native.healthSchedule().catch(() => {}); };
      if ($('mdGive')) $('mdGive').onclick = () => giveSheet({ medId: id });
      $('mdEdit').onclick = () => medSheet({}, id);
      $('mdX').onclick = closeSheet;
    });
  }

  function eventSheet(kind, id) {
    const r = S.rows[id]; if (!r) return;
    const d = r.data;
    showSheet(`<div class="sheet-icon">${kind === 'temp' ? '🌡️' : '💊'}</div><h2>${kind === 'temp' ? d.c.toFixed(1) + ' °C' : esc(d.medName || 'Dose')}</h2>
      <p class="muted">${esc(member(d.memberId).name)} · ${fmtDT(d.t)}${r.by ? ' · by ' + esc(r.by) : ''}</p>
      ${kind === 'dose' ? `<p>${esc([d.amount, d.unit].filter(Boolean).join(' '))}${d.choice ? ' · ' + esc(d.choice) : ''} ${d.status === 'skipped' ? '(skipped)' : ''}</p>` : ''}${d.note ? `<p class="muted">📝 ${esc(d.note)}</p>` : ''}
      <div class="sheet-btns"><button class="btn danger" id="evDel">Delete entry</button><button class="btn ghost" id="evX">Close</button></div>`, () => {
      $('evX').onclick = closeSheet;
      $('evDel').onclick = () => { if (!confirm('Delete this entry on both phones?')) return; put(kind, id, d, true); closeSheet(); };
    });
  }

  // ---------- doctor visits ----------
  async function imageToJpeg(file, max = 1600, q = 0.82) {
    const src = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = rej; fr.readAsDataURL(file); });
    if (/pdf/.test(file.type)) return { data: src.split(',')[1], mime: 'application/pdf', thumb: '' };
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; });
    const draw = (m, qq) => { const k = Math.min(1, m / Math.max(img.width, img.height)); const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k); c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); return c.toDataURL('image/jpeg', qq); };
    return { data: draw(max, q).split(',')[1], mime: 'image/jpeg', thumb: draw(160, 0.6) };
  }
  function visitSheet(pre = {}, editId) {
    const old = editId ? list('visit').find((v) => v.id === editId) : null;
    const v = { memberId: pre.memberId || (members()[0] || {}).id, t: Date.now(), type: 'consult', doctor: '', clinic: '', reason: '', diagnosis: '', notes: '', costs: { consult: '', meds: '', labs: '', other: '' }, followUp: null, files: [], ...(old || {}) };
    v.costs = { consult: '', meds: '', labs: '', other: '', ...(v.costs || {}) };
    const knownDocs = [...new Set(visits().map((x) => x.doctor).filter(Boolean))], knownClinics = [...new Set(visits().map((x) => x.clinic).filter(Boolean))];
    const vid = old ? old.id : uuid();
    const draw = () => {
      showSheet(`<div class="sheet-icon">🩺</div><h2>${old ? 'Edit visit' : 'Doctor visit'}</h2>
        <div class="hm-row wrap">${memberOpts(v.memberId)}</div>
        <div class="form">
          <div class="row2"><label>Date & time<input id="vT" type="datetime-local" value="${localInput(v.t)}" /></label>
          <label>Type<select id="vType">${[['consult', 'Check-up / consult'], ['followup', 'Follow-up'], ['er', 'ER / urgent'], ['admission', 'Hospital stay'], ['lab', 'Lab / x-ray'], ['vaccine', 'Vaccine'], ['dental', 'Dental'], ['pharmacy', 'Pharmacy only']].map(([k, l]) => `<option value="${k}" ${v.type === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label></div>
          <label>Doctor<input id="vDoc" list="vDocs" value="${esc(v.doctor)}" placeholder="Dr. …" /><datalist id="vDocs">${knownDocs.map((d) => `<option value="${esc(d)}">`).join('')}</datalist></label>
          <label>Clinic / hospital<input id="vClinic" list="vClinics" value="${esc(v.clinic)}" /><datalist id="vClinics">${knownClinics.map((d) => `<option value="${esc(d)}">`).join('')}</datalist></label>
          <label>Reason<input id="vReason" value="${esc(v.reason)}" placeholder="e.g. fever 3 days, cough" /></label>
          <label>Diagnosis<input id="vDx" value="${esc(v.diagnosis)}" /></label>
          <span class="flabel">Cost ₱</span>
          <div class="row2"><label>Consult<input id="vC1" inputmode="decimal" value="${esc(v.costs.consult)}" /></label><label>Medicines<input id="vC2" inputmode="decimal" value="${esc(v.costs.meds)}" /></label></div>
          <div class="row2"><label>Labs / tests<input id="vC3" inputmode="decimal" value="${esc(v.costs.labs)}" /></label><label>Other<input id="vC4" inputmode="decimal" value="${esc(v.costs.other)}" /></label></div>
          <label>Follow-up date<input id="vFU" type="date" value="${v.followUp ? new Date(v.followUp - new Date(v.followUp).getTimezoneOffset() * 60000).toISOString().slice(0, 10) : ''}" /></label>
          <label>Notes<input id="vNotes" value="${esc(v.notes)}" /></label>
          <span class="flabel">Prescription & documents</span>
          <div class="thumbs" id="vFiles">${(v.files || []).map((f, i) => `<span class="thumb">${f.mime === 'application/pdf' ? '<span class="pdf">PDF</span>' : `<img src="${f.thumb}" alt="" />`}<button class="x" data-rmf="${i}">×</button></span>`).join('')}
            <label class="thumb add">📷<input type="file" id="vFile" accept="image/*,application/pdf" multiple hidden /></label></div>
          ${(v.files || []).some((f) => f.mime !== 'application/pdf') ? '<button class="btn water full" id="vRead">🔎 Scan prescription</button>' : ''}
        </div>
        <div class="sheet-btns"><button class="btn primary" id="vSave">Save visit</button>${old ? '<button class="btn danger" id="vDel">Delete</button>' : ''}<button class="btn ghost" id="vX">Cancel</button></div>`, (body) => {
        const grab = () => {
          v.t = fromInput($('vT').value); v.type = $('vType').value; v.doctor = $('vDoc').value.trim(); v.clinic = $('vClinic').value.trim();
          v.reason = $('vReason').value.trim(); v.diagnosis = $('vDx').value.trim(); v.notes = $('vNotes').value.trim();
          v.costs = { consult: $('vC1').value, meds: $('vC2').value, labs: $('vC3').value, other: $('vC4').value };
          v.followUp = $('vFU').value ? new Date($('vFU').value + 'T09:00').getTime() : null;
        };
        pickMember(body, v.memberId, (id) => { v.memberId = id; });
        body.querySelectorAll('[data-rmf]').forEach((b) => { b.onclick = () => { grab(); v.files.splice(Number(b.dataset.rmf), 1); draw(); }; });
        $('vFile').onchange = async (e) => {
          grab(); const fs = [...e.target.files]; if (!fs.length) return;
          toast('Uploading…');
          for (const f of fs) {
            try {
              const j = await imageToJpeg(f);
              const fid = uuid();
              await rpc('hx_file_put', { p_secret: S.fam.secret, p_id: fid, p_mime: j.mime, p_data: j.data });
              v.files.push({ id: fid, mime: j.mime, thumb: j.thumb, name: f.name }); v._local = v._local || {}; v._local[fid] = j.data;
            } catch (err) { toast('Upload failed — are you online? ' + err.message); }
          }
          draw();
        };
        if ($('vRead')) $('vRead').onclick = async () => { grab(); await readRx(v, vid); };
        $('vX').onclick = closeSheet;
        $('vSave').onclick = () => {
          grab();
          const { id, by, _local, ...data } = v;
          put('visit', vid, data);
          closeSheet(); toast('Visit saved');
        };
        if ($('vDel')) $('vDel').onclick = () => { if (!confirm('Delete this visit?')) return; const { id, by, _local, ...data } = v; put('visit', vid, data, true); closeSheet(); };
      });
    };
    draw();
  }

  async function fileData(f, v) {
    if (v && v._local && v._local[f.id]) return v._local[f.id];
    const r = await rpc('hx_file_get', { p_secret: S.fam.secret, p_id: f.id });
    return r && r.data;
  }
  // ---------- prescription scan: on-phone text recognition (Google ML Kit) + a parser; you confirm/edit ----------
  const FORM_WORDS = [['nebule', /\bneb(ule|ulizer|s)?\b|\bnebul/i], ['syrup', /\b(syr(up)?|susp(ension)?|elixir)\b/i], ['drops', /\bdrops?\b|\bgtts?\b/i], ['tablet', /\btab(let)?s?\b/i], ['capsule', /\bcap(sule)?s?\b/i], ['inhaler', /\binhaler|\bmdi\b|\bpuffs?\b/i], ['cream', /\b(cream|oint(ment)?|gel|lotion)\b/i], ['vitamin', /\bvit(amin)?\b|\bmultivit|\bascorbic|\bzinc\b/i]];
  const STRENGTH = /(\d+(?:[.,]\d+)?)\s?(mg|mcg|µg|g|ml|iu|%)(?:\s?\/\s?(\d+(?:[.,]\d+)?)?\s?(ml|tab|cap))?/i;
  const SKIP = /\b(m\.?d\.?|dr\.?|clinic|hospital|medical|center|centre|address|tel|phone|mobile|cel|ptr|s2|lic(ense)?|prc|patient|name|age|sex|date|signature|follow.?up|diagnosis|dx|room|bldg|floor|city|street|st\.|ave|brgy)\b/i;
  function parseSig(txt, x) {
    const t = txt.toLowerCase();
    let m;
    if ((m = t.match(/\bq\s?(\d{1,2})\s?(h|hrs?|hours?)\b|every\s?(\d{1,2})\s?(h|hrs?|hours?)\b/))) x.every_hours = Number(m[1] || m[3]);
    else if (/\bq\.?i\.?d\b|4\s?x|four times/.test(t)) x.times_per_day = 4;
    else if (/\bt\.?i\.?d\b|3\s?x|thrice|three times/.test(t)) x.times_per_day = 3;
    else if (/\bb\.?i\.?d\b|2\s?x|twice/.test(t)) x.times_per_day = 2;
    else if (/\bo\.?d\b|once a day|once daily|daily|1\s?x\s?a day|\bhs\b|bedtime/.test(t)) x.times_per_day = x.times_per_day || 1;
    if (/\bp\.?r\.?n\b|as needed|if needed|for fever|when needed|if fever|for pain/.test(t)) x.as_needed = true;
    if ((m = t.match(/(?:x|for|×)\s?(\d{1,2})\s?(days?|d)\b/))) x.days = Number(m[1]);
    if ((m = t.match(/(\d+(?:[.,]\d+)?|½|1\/2)\s?(ml|cc|tabs?|caps?|drops?|gtts?|nebs?|nebules?|puffs?|tsp|sachets?)\b/))) {
      x.dose = m[1].replace('½', '0.5').replace('1/2', '0.5').replace(',', '.');
      const u = m[2]; x.unit = /^ml|cc/.test(u) ? 'ml' : /^tab/.test(u) ? 'tab' : /^cap/.test(u) ? 'cap' : /^(drop|gtt)/.test(u) ? 'drops' : /^neb/.test(u) ? 'nebule' : /^puff/.test(u) ? 'puff' : /^tsp/.test(u) ? 'tsp' : 'sachet';
    }
    if ((m = txt.match(/(?:sig|signa|s:)\s*[:.]?\s*(.+)/i))) x.instructions = (x.instructions ? x.instructions + ' ' : '') + m[1].trim();
    else if (/\b(take|give|inhale|neb|apply)\b/i.test(txt)) x.instructions = (x.instructions ? x.instructions + ' ' : '') + txt.trim();
  }
  function parseRx(lines) {
    const meds = [];
    let cur = null;
    const isSig = (t) => /\b(sig|signa|take|give|inhale|apply|q\s?\d+\s?h|every\s?\d+|[bt]\.?i\.?d|q\.?i\.?d|o\.?d|prn|x\s?\d+\s?days?|for\s?\d+\s?days?|times a day|once|twice|thrice)\b/i.test(t);
    lines.map((l) => (l.text || l).trim()).filter(Boolean).forEach((t) => {
      if (/^rx\.?$/i.test(t) || t.length < 3) return;
      const strength = t.match(STRENGTH);
      const form = FORM_WORDS.find(([, re]) => re.test(t));
      const looksMed = (strength || form || /^\s*(\d+[.)]|#|rx)\s*/i.test(t)) && /[a-z]{3,}/i.test(t) && !SKIP.test(t);
      const startsSig = /^\s*(sig|signa|s\s?:|take|give|inhale|apply|instill|nebulize|\d+(?:[.,]\d+)?\s?(ml|cc|tabs?|caps?|drops?|gtts?|nebs?|nebules?|puffs?|tsp)\b)/i.test(t);
      if (startsSig && cur) { parseSig(t, cur); return; }
      if (looksMed && !(isSig(t) && cur && !strength)) {
        let name = t.replace(/^\s*(\d+[.)]|rx[:.]?|#)\s*/i, '').replace(STRENGTH, '').replace(/#\s?\d+.*$/, '').replace(/\(.*?\)/g, '')
          .replace(/\b(syr(up)?|susp(ension)?|tab(let)?s?|cap(sule)?s?|drops?|neb(ule)?s?|inhaler)\b\.?/ig, '').replace(/[|:;,]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
        name = name.split(' ').filter((w) => /[a-z]/i.test(w)).slice(0, 4).join(' ');
        if (!name) return;
        cur = { name: name.replace(/\b\w/g, (c) => c.toUpperCase()), strength: strength ? strength[0].replace(/\s+/g, ' ') : '', form: form ? form[0] : 'other', uncertain: true };
        if (isSig(t)) parseSig(t, cur);
        meds.push(cur);
      } else if (cur && isSig(t)) parseSig(t, cur);
    });
    return meds;
  }
  async function readRx(v, vid) {
    const imgs = (v.files || []).filter((f) => f.mime !== 'application/pdf').slice(0, 3);
    if (!imgs.length) return;
    if (!native || !native.ocr) { toast('Scanning works in the Android app — add the medicines by hand here'); return; }
    showSheet(`<div class="sheet-icon">🔎</div><h2>Reading prescription…</h2><p class="muted">On your phone — nothing is sent anywhere.</p>`);
    try {
      let lines = [];
      for (const f of imgs) { const r = await native.ocr({ b64: await fileData(f, v) }); lines = lines.concat(r.lines || []); }
      rxConfirm(v, vid, parseRx(lines), lines.map((l) => l.text).join('\n'));
    } catch (e) {
      showSheet(`<div class="sheet-icon">⚠️</div><h2>Couldn't read it</h2><p class="muted">${esc(e.message)}</p><p class="small">Try a brighter, straight-on photo — or add the medicines by hand.</p>
        <div class="sheet-btns"><button class="btn primary" id="rxBack">Back to the visit</button></div>`, () => { $('rxBack').onclick = () => visitSheet({}, list('visit').some((x) => x.id === vid) ? vid : undefined); });
    }
  }
  function rxConfirm(v, vid, found, raw) {
    const items = found.length ? found : [{ name: '', strength: '', form: 'other', uncertain: true }];
    const freqOf = (x) => (x.as_needed ? 'prn' : x.every_hours ? 'every' : x.times_per_day ? 'times' : 'prn');
    const timesFor = (n) => ({ 1: ['08:00'], 2: ['08:00', '20:00'], 3: ['08:00', '14:00', '20:00'], 4: ['06:00', '12:00', '18:00', '00:00'] }[n] || ['08:00']);
    const row = (x, i) => `<li data-rxi="${i}"><label class="rxrow"><input type="checkbox" data-rx="${i}" ${x.name ? 'checked' : ''} />
      <span class="rxedit"><input data-f="name" value="${esc(x.name)}" placeholder="Medicine name" />
      <span class="row2"><input data-f="strength" value="${esc(x.strength || '')}" placeholder="Strength e.g. 250mg/5ml" /><span class="row2"><input data-f="dose" inputmode="decimal" value="${esc(x.dose || '')}" placeholder="Dose" /><select data-f="unit">${UNITS.map((u) => `<option ${x.unit === u ? 'selected' : ''}>${u}</option>`).join('')}</select></span></span>
      <span class="row2"><select data-f="freq"><option value="prn" ${freqOf(x) === 'prn' ? 'selected' : ''}>As needed</option><option value="every" ${freqOf(x) === 'every' ? 'selected' : ''}>Every N hours</option><option value="times" ${freqOf(x) === 'times' ? 'selected' : ''}>Times a day</option></select>
        <input data-f="n" inputmode="numeric" value="${x.every_hours || x.times_per_day || ''}" placeholder="N" /></span>
      <span class="row2"><input data-f="days" inputmode="numeric" value="${x.days || ''}" placeholder="Days (blank = ongoing)" /><select data-f="form">${FORMS.map(([k, l]) => `<option value="${k}" ${x.form === k ? 'selected' : ''}>${l}</option>`).join('')}</select></span>
      ${x.instructions ? `<span class="muted small">“${esc(x.instructions)}”</span>` : ''}</span></label></li>`;
    showSheet(`<div class="sheet-icon">📄</div><h2>${found.length ? `Found ${found.length} medicine${found.length === 1 ? '' : 's'}` : 'Add the medicines'}</h2>
      <p class="muted small">Text scanning is good with print but can't read most handwriting. <b>Check every line against the paper</b> and fix it here.</p>
      <ul class="rxlist" id="rxList">${items.map(row).join('')}</ul>
      <button class="linkbtn" id="rxMore">+ Add another medicine</button>
      ${raw ? `<details class="paste"><summary>Text read from the photo</summary><pre class="rxraw">${esc(raw)}</pre></details>` : ''}
      <div class="sheet-btns"><button class="btn primary" id="rxAdd">Add ticked medicines</button><button class="btn ghost" id="rxBack">Back</button></div>`, (body) => {
      $('rxBack').onclick = () => visitSheet({}, list('visit').some((x) => x.id === vid) ? vid : undefined);
      $('rxMore').onclick = () => { items.push({ name: '', form: 'other' }); $('rxList').insertAdjacentHTML('beforeend', row(items[items.length - 1], items.length - 1)); };
      $('rxAdd').onclick = () => {
        if (!list('visit').some((x) => x.id === vid)) { const { id, by, _local, ...data } = v; put('visit', vid, data); }
        let n = 0;
        body.querySelectorAll('[data-rxi]').forEach((li) => {
          if (!li.querySelector('[data-rx]').checked) return;
          const g = (f) => (li.querySelector(`[data-f="${f}"]`) || {}).value || '';
          const name = g('name').trim(); if (!name) return;
          const type = g('freq'), N = num(g('n'));
          put('med', uuid(), {
            memberId: v.memberId, name, strength: g('strength').trim(), amount: g('dose').trim(), unit: g('unit'), form: g('form'),
            type, everyH: type === 'every' ? (N || 6) : 6, times: type === 'times' ? timesFor(Math.round(N) || 1) : ['08:00'],
            start: Date.now(), days: Math.round(num(g('days'))), minGapH: type === 'prn' ? N : 0, maxPerDay: 0, notes: '', visitId: vid, choices: [],
          });
          n++;
        });
        closeSheet(); toast(n ? `Added ${n} medicine${n === 1 ? '' : 's'} — reminders are on` : 'Nothing added');
      };
    });
  }

  function visitDetail(id) {
    const v = list('visit').find((x) => x.id === id); if (!v) return;
    const ms = meds().filter((m) => m.visitId === id);
    const c = v.costs || {};
    showSheet(`<div class="sheet-icon">🩺</div><h2>${esc(v.doctor || v.clinic || 'Doctor visit')}</h2>
      <p class="muted">${esc(member(v.memberId).name)} · ${fmtDT(v.t)}${v.clinic && v.doctor ? ' · ' + esc(v.clinic) : ''}</p>
      <div class="hinfo">${v.reason ? `<div>Reason: ${esc(v.reason)}</div>` : ''}${v.diagnosis ? `<div>Diagnosis: <b>${esc(v.diagnosis)}</b></div>` : ''}${v.followUp ? `<div>Follow-up: <b>${fmtDate(v.followUp)}</b></div>` : ''}${v.notes ? `<div>📝 ${esc(v.notes)}</div>` : ''}
        <div>Cost: <b>${peso(visitCost(v))}</b>${['consult', 'meds', 'labs', 'other'].filter((k) => Number(c[k])).map((k) => ` · ${k} ${peso(c[k])}`).join('')}</div></div>
      ${(v.files || []).length ? `<div class="thumbs">${v.files.map((f) => `<span class="thumb" data-vf="${f.id}">${f.mime === 'application/pdf' ? '<span class="pdf">PDF</span>' : `<img src="${f.thumb}" alt="" />`}</span>`).join('')}</div>` : ''}
      ${ms.length ? `<h3 style="text-align:left;margin:10px 0 4px">Prescribed</h3><ul class="hlist">${ms.map((m) => `<li class="hrow" data-vm="${m.id}"><span class="hmain"><b>${esc(m.name)}</b><span class="muted small">${esc(doseTxt(m))}${m.stopped ? ' · stopped' : ''}</span></span><span class="chev">›</span></li>`).join('')}</ul>` : ''}
      <div class="sheet-btns">${(v.files || []).some((f) => f.mime !== 'application/pdf') ? '<button class="btn water" id="vdRead">🔎 Scan prescription</button>' : ''}<button class="btn ghost" id="vdEdit">Edit</button><button class="btn ghost" id="vdX">Close</button></div>`, (body) => {
      body.querySelectorAll('[data-vf]').forEach((t) => { t.onclick = async () => {
        const f = v.files.find((x) => x.id === t.dataset.vf); toast('Opening…');
        try {
          const d = await fileData(f);
          const ov = document.createElement('div'); ov.className = 'viewer';
          ov.innerHTML = f.mime === 'application/pdf' ? `<a class="btn primary" href="data:application/pdf;base64,${d}" download="${esc(f.name || 'document.pdf')}">Open PDF</a>` : `<img src="data:${f.mime};base64,${d}" alt="" />`;
          ov.onclick = () => ov.remove(); document.body.appendChild(ov);
        } catch (e) { toast('Could not open: ' + e.message); }
      }; });
      body.querySelectorAll('[data-vm]').forEach((b) => { b.onclick = () => medDetail(b.dataset.vm); });
      if ($('vdRead')) $('vdRead').onclick = () => readRx(v, id);
      $('vdEdit').onclick = () => visitSheet({}, id);
      $('vdX').onclick = closeSheet;
    });
  }

  // ---------- members & settings ----------
  function memberSheet(id) {
    const old = id ? members().find((m) => m.id === id) : null;
    const m = { name: '', emoji: '🙂', kind: 'child', color: '#38BDF8', order: members().length, birthYear: '', allergies: '', ...(old || {}) };
    const EMO = ['👧', '👦', '👶', '👩', '👨', '👵', '👴', '🙂'], COL = ['#F472B6', '#A78BFA', '#38BDF8', '#34D399', '#FBBF24', '#FB923C', '#F87171'];
    showSheet(`<div class="sheet-icon">${m.emoji}</div><h2>${old ? 'Edit ' + esc(old.name) : 'Add family member'}</h2>
      <div class="form"><label>Name<input id="pmName" value="${esc(m.name)}" /></label>
      <div class="chips tight">${EMO.map((e) => `<button class="chip ${m.emoji === e ? 'on' : ''}" data-emo="${e}">${e}</button>`).join('')}</div>
      <div class="chips tight">${COL.map((c) => `<button class="chip swatch ${m.color === c ? 'on' : ''}" data-col="${c}" style="background:${c}"></button>`).join('')}</div>
      <div class="row2"><label>Birth year<input id="pmYear" inputmode="numeric" value="${esc(m.birthYear || '')}" /></label><label>Allergies<input id="pmAll" value="${esc(m.allergies || '')}" placeholder="none" /></label></div></div>
      <div class="sheet-btns"><button class="btn primary" id="pmSave">Save</button>${old ? '<button class="btn danger" id="pmDel">Remove</button>' : ''}<button class="btn ghost" id="pmX">Cancel</button></div>`, (body) => {
      body.querySelectorAll('[data-emo]').forEach((b) => { b.onclick = () => { m.emoji = b.dataset.emo; body.querySelectorAll('[data-emo]').forEach((x) => x.classList.toggle('on', x === b)); }; });
      body.querySelectorAll('[data-col]').forEach((b) => { b.onclick = () => { m.color = b.dataset.col; body.querySelectorAll('[data-col]').forEach((x) => x.classList.toggle('on', x === b)); }; });
      $('pmX').onclick = closeSheet;
      $('pmSave').onclick = () => {
        m.name = $('pmName').value.trim(); if (!m.name) { toast('Type a name'); return; }
        m.birthYear = $('pmYear').value.trim(); m.allergies = $('pmAll').value.trim(); m.kind = /^(daddy|mommy|lolo|lola|tito|tita)$/i.test(m.name) ? 'adult' : m.kind;
        const { id: _i, by, ...data } = m; put('member', old ? old.id : uuid(), data); closeSheet();
      };
      if ($('pmDel')) $('pmDel').onclick = () => { if (!confirm(`Remove ${old.name}? Their records stay in the log.`)) return; const { id: _i, by, ...data } = old; put('member', old.id, data, true); closeSheet(); };
    });
  }
  function membersSheet() {
    showSheet(`<div class="sheet-icon">👪</div><h2>Family members</h2>
      <ul class="hlist">${members().map((m) => `<li class="hrow" data-em="${m.id}"><span class="hm-av" style="background:${m.color}">${esc(m.emoji || '')}</span><span class="hmain"><b>${esc(m.name)}</b><span class="muted small">${m.birthYear ? 'born ' + esc(m.birthYear) : ''}${m.allergies ? ' · allergies: ' + esc(m.allergies) : ''}</span></span><span class="chev">›</span></li>`).join('')}</ul>
      <div class="sheet-btns"><button class="btn primary" id="emAdd">+ Add member</button><button class="btn ghost" id="emX">Close</button></div>`, (body) => {
      body.querySelectorAll('[data-em]').forEach((b) => { b.onclick = () => memberSheet(b.dataset.em); });
      $('emAdd').onclick = () => memberSheet(); $('emX').onclick = closeSheet;
    });
  }
  function settingsSheet() {
    showSheet(`<div class="sheet-icon">⚙️</div><h2>Family Health settings</h2>
      <div class="form"><label>This phone belongs to<input id="hsMe" value="${esc(S.me)}" /></label>
      <label>Fever from (°C)<input id="hsFever" inputmode="decimal" value="${S.fever || 37.5}" /></label></div>
      <label class="toggle"><span>🔔 Medicine reminders on this phone<small>Turn off if only the other parent should be reminded</small></span><input type="checkbox" id="hsRem" ${S.remind !== false ? 'checked' : ''} /><i></i></label>
      <div class="sheet-btns"><button class="btn primary" id="hsSave">Save</button><button class="btn danger" id="hsLeave">Leave family on this phone</button><button class="btn ghost" id="hsX">Cancel</button></div>`, () => {
      $('hsX').onclick = closeSheet;
      $('hsSave').onclick = async () => {
        S.me = $('hsMe').value.trim() || S.me; S.fever = num($('hsFever').value) || 37.5; S.remind = $('hsRem').checked;
        await save(); if (native) native.healthSchedule().catch(() => {}); closeSheet(); render();
      };
      $('hsLeave').onclick = async () => {
        if (!confirm('Remove this phone from the family? The records stay online for the other phone. You can join again with the code + PIN.')) return;
        S = { fam: null, me: '', rows: {}, cursor: null, queue: [], nq: [], remind: true, remindOff: {}, fever: 37.5 };
        await save(); if (native) native.healthSchedule().catch(() => {}); closeSheet(); render();
      };
    });
  }

  // ---------- lifecycle ----------
  function startPolling() { stopPolling(); pollT = setInterval(() => { if (!document.hidden) sync(true); }, 20000); }
  function stopPolling() { if (pollT) clearInterval(pollT); pollT = null; }
  return {
    async init() { await load(); if (S.fam) { sync(true); if (native) native.healthSchedule().catch(() => {}); } },
    async reload() { await load(); if (visible) render(); if (S.fam) sync(true); },
    show() { visible = true; render(); sync(true); startPolling(); },
    hide() { visible = false; stopPolling(); },
    render,
    summary() { return S.fam ? { due: 0 } : null; },
    // notification taps that open the app (e.g. nebulizer with several nebules, recheck temperature)
    handleAction(actionId, extra) {
      api.showTab('health');
      if (extra.kind === 'temp') { tempSheet(extra.memberId); return; }
      if (extra.kind === 'med' && extra.medId) { if (actionId === 'given') giveSheet({ medId: extra.medId, dueAt: extra.dueAt }); else medDetail(extra.medId); }
    },
    _state: () => S,
    _parseRx: parseRx,
  };
};
