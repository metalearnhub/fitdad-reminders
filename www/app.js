/* Upkeep — wellness reminders engine (formerly FitDad)
 * Uses Capacitor's native LocalNotifications (exact alarms) so reminders fire
 * with the app closed and the phone locked. Falls back to a no-op in a browser.
 */
(function () {
  'use strict';

  function showError(msg) {
    let b = document.getElementById('errBanner');
    if (!b) {
      b = document.createElement('div'); b.id = 'errBanner';
      b.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:99;background:#7f1d1d;color:#fff;font:12px monospace;padding:8px;max-height:30vh;overflow:auto;pointer-events:none';
      document.body.appendChild(b);
    }
    b.textContent = 'Upkeep error: ' + msg;
  }
  window.addEventListener('error', (e) => showError(e.message));
  window.addEventListener('unhandledrejection', (e) => showError(String(e.reason && e.reason.message || e.reason)));

  // ---------- Native bridges ----------
  const Cap = window.Capacitor;
  const isNative = !!(Cap && Cap.isNativePlatform && Cap.isNativePlatform());
  // Tiny plugin proxy over the native bridge (no @capacitor/core bundle needed)
  const plugin = (name) => new Proxy({}, {
    get: (_, method) => method === 'addListener'
      ? (eventName, cb) => Cap.addListener(name, eventName, cb)
      : (opts = {}) => Cap.nativePromise(name, method, opts),
  });
  const LN = isNative ? plugin('LocalNotifications') : null;
  const Prefs = isNative ? plugin('Preferences') : null;
  const AppPlugin = isNative ? plugin('App') : null;
  const Widget = isNative ? plugin('WidgetBridge') : null;

  // ---------- IDs & channels ----------
  const ID = { STAND: 1000, WATER: 2000, NUDGE: 3000, CHECK: 4000, SNOOZE: 5000, TEST: 9000, FOLLOW_S: 10000, FOLLOW_W: 10300 };
  const CH_ALARM = 'fitdad-alarm';
  const CH_WATER = 'fitdad-water';
  const CH_CAR = 'upkeep-car';

  // ---------- Defaults ----------
  const DEFAULTS = {
    features: { water: true, stand: true, car: true, family: true }, // which parts of Upkeep are on
    standEvery: 30,       // minutes
    waterEvery: 60,       // minutes (used when waterMode = 'fixed')
    waterMode: 'auto',    // 'auto' = spread remaining glasses from now until bedtime; 'fixed' = every N minutes
    waterGoal: 3000,      // ml
    safeRate: 500,        // kidney-safe pace: never plan more than this many ml per hour
    mug: 240,             // coffee mug size (ml) — counts toward water
    coffeeType: 'brewed', // brewed (~95 mg caffeine per 240 ml) | americano (~2 shots, ~130 mg per mug)
    glass: 250,           // ml
    nudgeTime: '09:00',
    nudgeRepeat: 45,      // minutes
    nudgeMax: 4,
    nudgeDays: [0, 1, 2, 3, 4, 5, 6], // Sun..Sat
    checkTime: '16:00',
    bedTime: '23:00',     // planned sleep time — water is spread from now until bedtime
    lastGlassBefore: 60,  // minutes before bed for the last glass (fewer bathroom trips at night)
    followUp: 5,          // minutes after a reminder to ask again if not confirmed (0 = off)
    followUpRepeats: 2,   // how many follow-ups before it counts as missed
  };

  let settings = { ...DEFAULTS };
  const feats = () => ({ water: true, stand: true, car: true, family: true, ...(settings.features || {}) });
  const extraData = { car: null }; // other modules' data (car care), saved alongside
  let Car = null;
  let Health = null;
  let days = {}; // { 'YYYY-MM-DD': { status, startedAt, pausedAt, pausedMs, water, stands } }

  // ---------- Utils ----------
  const $ = (id) => document.getElementById(id);
  const pad = (n) => String(n).padStart(2, '0');
  const dayKey = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const atTime = (base, hhmm) => {
    const [h, m] = hhmm.split(':').map(Number);
    const d = new Date(base); d.setHours(h, m, 0, 0); return d;
  };
  const fmtTime = (d) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const liters = (ml) => (ml / 1000).toFixed(2) + ' L';
  const totalGlasses = () => Math.ceil(settings.waterGoal / settings.glass);
  const glassesLeft = (water) => Math.max(0, Math.ceil((settings.waterGoal - water) / settings.glass));
  // planned interval (minutes) for a full day, used for the plan preview

  function rec(k) {
    if (!days[k]) days[k] = { status: 'idle', startedAt: null, pausedAt: null, pausedMs: 0, water: 0, stands: 0 };
    const r = days[k];
    if (!r.log) r.log = [];            // [{t, k:'water'|'stand'|'skip_w'|'skip_s'|'snooze_w'|'snooze_s', src:'notif'|'app', ml?}]
    if (!r.segments) r.segments = [];  // finished work segments [[start, end]]
    return r;
  }
  // A "day" runs from 4 AM to 4 AM, so late nights count toward the day you started
  const DAY_BOUNDARY_H = 4;
  const logicalKey = (ts = Date.now()) => dayKey(new Date(ts - DAY_BOUNDARY_H * 3600000));
  function today() { return rec(logicalKey()); }

  // Bedtime for a day (per-day override from the Today screen, else the usual one). 12–4 AM = after midnight.
  function bedtimeFor(key, bedOverride) {
    const [y, m, d] = key.split('-').map(Number);
    const base = new Date(y, m - 1, d);
    let bed = atTime(base, bedOverride || (days[key] && days[key].bedtime) || settings.bedTime).getTime();
    if (bed <= base.getTime() + DAY_BOUNDARY_H * 3600000) bed += 86400000;
    return bed;
  }
  // Today's water window: from when you started your day (Start / first glass) until 1 h before bed
  function currentWindow(bedOverride) {
    const key = logicalKey();
    const bedAt = bedtimeFor(key, bedOverride);
    return { key, start: rec(key).dayStart || null, bedAt, end: bedAt - settings.lastGlassBefore * 60000 };
  }
  function markDayStart(r) { if (!r.dayStart) r.dayStart = Date.now(); }
  function waterRec() { return today(); }

  function toast(msg, ms = 2200) {
    const t = $('toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show'), ms);
  }

  // ---------- Storage ----------
  async function load() {
    try {
      const raw = isNative ? (await Prefs.get({ key: 'fitdad' })).value : localStorage.getItem('fitdad');
      if (raw) {
        const data = JSON.parse(raw);
        settings = { ...DEFAULTS, ...(data.settings || {}) };
        days = data.days || {};
        extraData.car = data.car || null;
      }
    } catch (e) { console.warn('load failed', e); }
    // keep only the last 60 days of history
    const keys = Object.keys(days).sort();
    while (keys.length > 60) delete days[keys.shift()];
  }

  async function save() {
    const raw = JSON.stringify({ settings, days, car: extraData.car });
    try {
      if (isNative) {
        await Prefs.set({ key: 'fitdad', value: raw });
        await Prefs.set({ key: 'fitdad_week', value: weekLine() });
        Widget.refresh().catch(() => {});
      } else localStorage.setItem('fitdad', raw);
    } catch (e) { console.warn('save failed', e); }
  }

  // One-at-a-time queue: resume, deep links and notification actions each load → change → save,
  // so running them together could let one overwrite the other's change.
  let chain = Promise.resolve();
  const serial = (fn) => (chain = chain.then(fn).catch((e) => console.error(e)));

  // ---------- Native setup ----------
  async function setupNative() {
    if (!isNative) return;
    try {
      let p = await LN.checkPermissions();
      if (p.display !== 'granted') p = await LN.requestPermissions();
      if (p.display !== 'granted') toast('Notifications are off — enable them in Settings');

      try {
        const ex = await LN.checkExactNotificationSetting();
        if (ex && ex.exact_alarm && ex.exact_alarm !== 'granted') await LN.changeExactNotificationSetting();
      } catch (_) { /* older Android: not needed */ }

      // stand-up & water channels (with their vibration patterns) are created natively
      await LN.createChannel({
        id: CH_CAR, name: 'Car care', description: 'Car maintenance due dates and odometer reminders',
        importance: 4, visibility: 1, vibration: true,
      });

      await LN.registerActionTypes({
        types: [
          { id: 'STAND', actions: [{ id: 'done', title: 'Done ✓' }, { id: 'snooze', title: 'Snooze 5 min' }, { id: 'pause', title: 'Pause' }] },
          { id: 'WATER', actions: [{ id: 'drank', title: 'Drank a glass' }, { id: 'snooze', title: 'Snooze 10 min' }] },
          { id: 'NUDGE', actions: [{ id: 'start', title: 'Start now' }, { id: 'later', title: 'Later' }, { id: 'dayoff', title: 'Day off' }] },
          { id: 'CAR', actions: [{ id: 'done', title: 'Done — log it' }, { id: 'snooze', title: 'Remind tomorrow' }] },
          { id: 'CARODO', actions: [{ id: 'update', title: 'Update km' }] },
        ],
      });

      // Every notification tap/button is queued natively (MainActivity), so it survives a cold start
      LN.addListener('localNotificationActionPerformed', () => serial(drainActions));
      // A notification button or the widget saved something while the app is open → reload now
      Widget.addListener('dataChanged', () => serial(async () => { await load(); render(); await reschedule(); if (Health) await Health.reload(); }));

      if (AppPlugin) {
        AppPlugin.addListener('resume', () => serial(async () => { await load(); autoEndIfNeeded(); render(); await reschedule(); await drainActions(); if (Health) await Health.reload(); }));
        try { const info = await AppPlugin.getInfo(); if (info && /\.beta$/.test(info.id)) document.body.classList.add('is-beta'); } catch (_) { }
        AppPlugin.addListener('appUrlOpen', (e) => serial(() => handleDeepLink(e && e.url)));
        try { const l = await AppPlugin.getLaunchUrl(); if (l && l.url) setTimeout(() => serial(() => handleDeepLink(l.url)), 300); } catch (_) { }
      }
    } catch (e) {
      console.error('native setup failed', e);
    }
  }

  // ---------- Confirmations (single source of truth for analytics) ----------
  function logEvent(r, k, src, ml) { r.log.push(ml ? { t: Date.now(), k, src, ml } : { t: Date.now(), k, src }); }
  function confirmWater(src) {
    clearShade('water');
    const r = waterRec(); markDayStart(r); r.water += settings.glass; logEvent(r, 'water', src, settings.glass);
    const hr = recentMl(r, Date.now());
    if (hr > KIDNEY_MAX) toast(`⚠ ${liters(hr)} in the last hour — more than kidneys clear (~1 L/h). Pause water for now; your next reminder is spaced out.`, 6000);
    else if (hr > safeRate()) toast(`Easy — ${liters(hr)} in the last hour. Next glass is spaced to your ${safeRate()} ml/h kidney-safe pace.`, 5000);
    else toast(`+${settings.glass} ml logged · ${liters(Math.max(0, settings.waterGoal - r.water))} to go`);
  }
  // ---------- Coffee: counts toward water (studies: as hydrating as water for regular drinkers) + caffeine ----------
  const CAFFEINE_MAX = 400;   // mg/day — FDA: not generally linked to negative effects for healthy adults
  const caffeinePerMug = () => (settings.coffeeType === 'americano' ? 130 : Math.round(95 * (settings.mug || 240) / 240));
  const coffeesToday = (r) => (r.log || []).filter((e) => e.k === 'water' && e.drink === 'coffee');
  function confirmCoffee(src) {
    clearShade('water');
    const r = waterRec(); markDayStart(r); const ml = Number(settings.mug) || 240;
    r.water += ml; r.log.push({ t: Date.now(), k: 'water', src, ml, drink: 'coffee', mg: caffeinePerMug() });
    const mg = coffeesToday(r).reduce((a, e) => a + (e.mg || caffeinePerMug()), 0);
    const bedSoon = currentWindow().bedAt - Date.now() < 6 * 3600000;
    if (mg > CAFFEINE_MAX) toast(`☕ +${ml} ml counted · ~${mg} mg caffeine today — above the 400 mg/day guideline`, 6000);
    else if (bedSoon) toast(`☕ +${ml} ml counted · caffeine within 6 h of bed can disturb sleep`, 5000);
    else toast(`☕ +${ml} ml counted toward water · ~${mg} mg caffeine today`, 4000);
  }
  function undoWater() {
    const r = waterRec();
    for (let i = r.log.length - 1; i >= 0; i--) if (r.log[i].k === 'water') { r.water = Math.max(0, r.water - r.log[i].ml); r.log.splice(i, 1); return; }
    r.water = Math.max(0, r.water - settings.glass);
  }
  function confirmStand(src) { const r = today(); r.stands++; logEvent(r, 'stand', src); toast('Nice. Stand-up logged.'); clearShade('stand'); }
  function clearShade(kind) { if (isNative) Widget.clearDelivered({ kind }).catch(() => {}); }
  function skip(kind, src) {
    clearShade(kind); logEvent(kind === 'stand' ? today() : waterRec(), kind === 'stand' ? 'skip_s' : 'skip_w', src); toast('Skipped'); }

  // In-app confirm sheet — opening a notification lands here, so tap = same choices as the buttons
  function openSheet(kind) {
    const sheet = $('sheet'), body = $('sheetBody');
    const opts = kind === 'stand'
      ? { icon: '🧍', title: 'Did you stand up?', sub: 'Stand, stretch, walk for 2 minutes — take pressure off your back.',
          btns: [['Yes, I stood up', 'stand', () => confirmStand('notif')], ['Snooze 5 min', 'ghost', () => snooze('stand', 5)], ['Skip', 'ghost', () => skip('stand', 'notif')]] }
      : kind === 'nudge'
        ? { icon: '☀️', title: 'Start your wellness day?', sub: 'Turns on stand-up reminders for your work session.',
            btns: [['Start now', 'primary', startSession], ['Later', 'ghost', () => {}], ['Day off', 'ghost', dayOff]] }
        : { icon: '💧', title: `Drink a ${settings.glass} ml glass?`, sub: `${liters(Math.max(0, settings.waterGoal - waterRec().water))} left to reach ${liters(settings.waterGoal)}.`,
            btns: [['Drank it', 'water', () => confirmWater('notif')], ['Snooze 10 min', 'ghost', () => snooze('water', 10)], ['Skip', 'ghost', () => skip('water', 'notif')]] };
    body.innerHTML = `<div class="sheet-icon">${opts.icon}</div><h2>${opts.title}</h2><p class="muted">${opts.sub}</p><div class="sheet-btns"></div>`;
    const wrap = body.querySelector('.sheet-btns');
    opts.btns.forEach(([label, cls, fn]) => {
      const b = document.createElement('button'); b.className = 'btn ' + cls; b.textContent = label;
      b.onclick = async () => { closeSheet(); await fn(); await save(); render(); await reschedule(); };
      wrap.appendChild(b);
    });
    sheet.classList.add('show');
  }
  function openBedSheet() {
    const r = rec(currentWindow().key);
    const body = $('sheetBody');
    body.innerHTML = `<div class="sheet-icon">🌙</div><h2>What time will you sleep tonight?</h2>
      <p class="muted">Your remaining water is spread from now until 1 hour before bed.</p>
      <div class="chips center-chips" id="sheetBed"></div>
      <div class="sheet-btns"><button class="btn ghost" id="sheetBedDefault">Use my usual (${fmtTime(atTime(new Date(), settings.bedTime))})</button></div>`;
    const pick = async (bt) => { r.bedtime = bt; closeSheet(); await save(); render(); await reschedule(); toast(`Bedtime ${fmtTime(atTime(new Date(), bt))} — water re-planned`); };
    bedChips($('sheetBed'), r.bedtime || settings.bedTime, pick);
    $('sheetBedDefault').onclick = async () => { delete r.bedtime; closeSheet(); await save(); render(); await reschedule(); };
    $('sheet').classList.add('show');
  }
  function closeSheet() { $('sheet').classList.remove('show'); }

  // ---------- Glasses logged late ("I drank 4 already, tapped 4 times") ----------
  // Taps less than 3 min apart are a "burst". Upkeep asks if they were drunk earlier and, if so, spreads them
  // back in time — so the kidney-safe pace isn't fooled into thinking you just drank 1 L, and the plan stays right.
  const BURST_GAP = 3 * 60000;
  function waterBurst(r) {
    const ev = (r.log || []).filter((e) => e.k === 'water').sort((a, b) => a.t - b.t);
    if (ev.length < 2) return null;
    let i = ev.length - 1; const evs = [ev[i]];
    while (i > 0 && ev[i].t - ev[i - 1].t <= BURST_GAP) { evs.unshift(ev[i - 1]); i--; }
    if (evs.length < 2 || evs.some((e) => e.burstOk) || Date.now() - evs[evs.length - 1].t > 6 * 3600000) return null;
    const first = evs[0].t, last = evs[evs.length - 1].t;
    const prev = i > 0 ? ev[i - 1].t : null;     // the glass before the burst
    // default "since": your previous glass, else when the day started (if earlier), else ~45 min per glass back
    const dayFloor = atTime(new Date(first), '04:00').getTime();
    let from = prev || (r.dayStart && r.dayStart < first - 10 * 60000 ? r.dayStart : Math.max(dayFloor, first - evs.length * 45 * 60000));
    return { evs, first, last, from, to: last };
  }
  function spreadGlasses(r, evs, from, to) {
    const n = evs.length;
    evs.forEach((e, k) => { e.t = Math.round(from + (k + 1) * (to - from) / n); e.late = true; e.burstOk = true; });
    r.log.sort((a, b) => a.t - b.t);
    if (!r.dayStart || r.dayStart > evs[0].t) r.dayStart = Math.min(evs[0].t, r.dayStart || Infinity);
  }
  async function fixBurst(how) {
    const r = waterRec(); const b = waterBurst(r); if (!b) return;
    if (how === 'now') { b.evs.forEach((e) => { e.burstOk = true; }); await save(); render(); return; }
    if (how === 'spread') {
      spreadGlasses(r, b.evs, b.from, b.to);
      await save(); render(); await reschedule();
      const n = $('nextWater') ? $('nextWater').textContent.replace('Next glass', 'next glass') : '';
      toast(`Spread ${b.evs.length} glasses ${fmtTime(new Date(b.evs[0].t))} → ${fmtTime(new Date(b.to))}${n ? ' · ' + n : ''}`, 5000);
      return;
    }
    // pick the times yourself
    const hm = (t) => { const d = new Date(t); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
    const body = $('sheetBody');
    body.innerHTML = `<div class="sheet-icon">🕘</div><h2>When did you drink these ${b.evs.length} glasses?</h2>
      <p class="muted">They'll be spread evenly between these times.</p>
      <div class="form"><div class="row2">
        <label>First glass around<input id="bfFrom" type="time" value="${hm(b.from + (b.to - b.from) / b.evs.length)}" /></label>
        <label>Last glass around<input id="bfTo" type="time" value="${hm(b.to)}" /></label></div></div>
      <p class="muted small" id="bfMsg"></p>
      <div class="sheet-btns"><button class="btn water" id="bfSave">Save times</button><button class="btn ghost" id="bfCancel">Cancel</button></div>`;
    $('sheet').classList.add('show');
    $('bfCancel').onclick = closeSheet;
    $('bfSave').onclick = async () => {
      const day = new Date(b.last); const at = (v) => atTime(day, v).getTime();
      let f = at($('bfFrom').value), t = at($('bfTo').value);
      if (t > Date.now()) t = Date.now();
      if (!(f <= t)) { $('bfMsg').textContent = 'The first glass must be before the last one.'; return; }
      const n = b.evs.length;
      // spreadGlasses puts glass k at from + (k+1)·step, so step back one slot to land the first glass on "f"
      const from = n > 1 ? f - (t - f) / (n - 1) : f - 60000;
      spreadGlasses(r, b.evs, from, t);
      closeSheet(); await save(); render(); await reschedule();
      toast(`Saved: ${n} glasses ${fmtTime(new Date(f))} → ${fmtTime(new Date(t))}`, 4000);
    };
  }

  // ---------- Deep links from the home-screen widget ----------
  // Show only the tabs, Today halves and settings that belong to the features you turned on
  function applyFeatures() {
    const F = feats();
    const b = document.body.classList;
    b.toggle('no-water', !F.water); b.toggle('no-stand', !F.stand); b.toggle('no-car', !F.car); b.toggle('no-family', !F.family);
    b.toggle('one-half', F.water !== F.stand);
    b.toggle('no-health', !F.water && !F.stand);
    const tabOn = { today: true, health: F.family, stats: F.water || F.stand, car: F.car, settings: true };
    document.querySelectorAll('.tab').forEach((t) => { t.hidden = !tabOn[t.dataset.view]; });
    const active = document.querySelector('.tab.active');
    if (active && active.hidden) showTab('today');
    renderTodayCar();
  }
  // Car-only mode: Today shows a car summary instead of the water/stand halves
  function renderTodayCar() {
    const el = $('todayCar'); if (!el) return;
    const F = feats();
    if (F.water || F.stand) { el.hidden = true; return; }
    el.hidden = false;
    if (!F.car && F.family) { el.innerHTML = '<h2>🩺 Family Health</h2><p class="muted">Temperatures, medicines and doctor visits for the whole family.</p><button class="btn primary full" id="tcHealth">Open Health</button>'; $('tcHealth').onclick = () => showTab('health'); return; }
    if (!F.car) { el.innerHTML = '<h2>Nothing turned on</h2><p class="muted">Turn on Water, Stand-ups or Car in Settings → Features.</p><button class="btn primary full" id="tcSettings">Open Settings</button>'; $('tcSettings').onclick = () => showTab('settings'); return; }
    const cs = Car && Car.summary();
    el.innerHTML = cs
      ? `<h2>🚗 ${cs.car}</h2><p class="${cs.overdue ? 'miss' : 'muted'}">${cs.overdue || cs.soon ? `${cs.overdue} overdue · ${cs.soon} due soon` : 'All parts OK'}</p>
         ${cs.names.length ? `<p class="small">${cs.names.slice(0, 5).join(', ')}</p>` : ''}
         <div class="btn-row"><button class="btn ghost" id="tcOdo">Update km</button><button class="btn water" id="tcFuel">⛽ Log fill-up</button></div>
         <button class="btn ghost full" id="tcOpen" style="margin-top:10px">Open Car</button>`
      : '<h2>🚗 Car care</h2><p class="muted">Add your car to track maintenance and fuel.</p><button class="btn primary full" id="tcOpen">Add your car</button>';
    $('tcOpen').onclick = () => showTab('car');
    if ($('tcOdo')) $('tcOdo').onclick = () => { showTab('car'); Car.openOdo(); };
    if ($('tcFuel')) $('tcFuel').onclick = () => { showTab('car'); Car.openFuel(); };
  }

  function showTab(name) {
    document.body.classList.toggle('on-today', name === 'today');
    document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x.dataset.view === name));
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + name));
    if (name === 'stats') renderStats();
    if (name === 'car' && Car) Car.render();
    if (Health) { if (name === 'health') Health.show(); else Health.hide(); }
    if (name === 'today') render();
    if (name === 'settings') renderSettings();
  }
  async function handleDeepLink(url) {
    if (!url || !url.startsWith('fitdad://')) return;
    await load();
    const what = url.replace('fitdad://', '').replace(/\/$/, '');
    if (what === 'start') {
      if (today().status !== 'active') startSession();
      showTab('today');
    } else showTab('today'); // widget / notification always open the main tab
    await save(); render(); await reschedule();
  }

  // ---------- Actions from notifications ----------
  let draining = false;
  async function drainActions() {
    if (!isNative || draining) return;
    draining = true;
    try {
      const raw = (await Prefs.get({ key: 'upkeep_actions' })).value;
      if (!raw) return;
      await Prefs.remove({ key: 'upkeep_actions' });
      for (const q of JSON.parse(raw) || []) {
        let notification = {};
        try { notification = JSON.parse(q.obj || '{}'); } catch (_) { }
        await handleAction({ actionId: q.action, notification });
      }
    } finally { draining = false; }
  }

  async function handleAction(ev) {
    await load(); // pick up anything the widget logged meanwhile
    const n = ev.notification || {};
    const kind = (n.extra && n.extra.kind) || '';
    const a = ev.actionId;
    const k = kind === 'check' ? 'water' : kind;

    // Family health notifications that open the app (nebulizer pick, recheck temperature, a tap)
    if (k === 'med' || k === 'temp') { if (Health) Health.handleAction(a, n.extra || {}); return; }
    // Car care notifications
    if (k === 'car' || k === 'carodo') {
      if (Car && Car.handleAction(a, n.extra || {}) === 'snooze') await snoozeCar(n);
      return;
    }

    showTab('today'); // anything coming from a notification lands on the main tab
    // Tapping the notification itself opens the app on a confirm sheet with the same choices
    if (a === 'tap') { showTab('today'); if (['stand', 'water', 'nudge'].includes(k)) openSheet(k); return; }

    // "Done" / "Drank" were already saved natively the moment the button was tapped (see MainActivity) —
    // load() above picked them up, so here we only refresh the screen and re-plan.
    if (k === 'stand') {
      if (a === 'snooze') await snooze('stand', 5);
      else if (a === 'done') toast('Nice. Stand-up logged.');
      else if (a === 'pause') { if (today().status === 'active') pauseSession(); }
      else if (a === 'endwork') { if (['active', 'paused'].includes(today().status)) endSession(); await save(); render(); await reschedule(); showWorkSummary(); return; }
    } else if (k === 'water') {
      if (a === 'snooze') await snooze('water', 10);
      else if (a === 'drank') toast(`+${settings.glass} ml logged`);
    } else if (k === 'nudge') {
      if (a === 'start') startSession();
      else if (a === 'dayoff') dayOff();
    }
    await save(); render(); await reschedule();
  }

  async function snoozeCar(n) {
    if (!isNative) return;
    await Widget.scheduleExtra({ items: [{
      id: 21000 + Math.floor(Math.random() * 900), at: Date.now() + 86400000,
      title: n.title || 'Car care reminder', body: n.body || '', channel: CH_CAR, type: 'CAR',
      kind: 'car', extra: n.extra || {},
    }] });
    toast('Reminding you tomorrow');
  }

  async function snooze(kind, minutes) {
    const isStand = kind === 'stand';
    const r = isStand ? today() : waterRec();
    logEvent(r, isStand ? 'snooze_s' : 'snooze_w', 'notif');
    if (!isNative) { toast(`Snoozed ${minutes} min`); return; }
    await Widget.scheduleExtra({ items: [{
      id: (isStand ? 5000 : 5500) + Math.floor(Math.random() * 400),
      at: Date.now() + minutes * 60000,
      title: isStand ? 'Stand up now 🧍' : 'Drink water 💧',
      body: isStand ? 'Snooze is over. Get up and move for 2 minutes.' : `Have a ${settings.glass} ml glass.`,
      channel: isStand ? CH_ALARM : CH_WATER, type: isStand ? 'STAND' : 'WATER',
      kind, follow: true, snooze: true, of: Date.now() + 90000, // stays quiet if you answer anywhere before it rings
    }] });
    toast(`Snoozed ${minutes} min`);
  }


  // ---------- Session control ----------
  function startSession() {
    const t = today();
    if (t.status === 'paused' && t.pausedAt) { t.pausedMs += Date.now() - t.pausedAt; t.pausedAt = null; }
    if (!t.startedAt || t.status === 'ended' || t.status === 'off' || t.status === 'idle') {
      t.startedAt = Date.now(); t.pausedMs = 0; t.pausedAt = null;
    }
    if (t.status !== 'active') t.segStart = Date.now();
    markDayStart(t);
    t.status = 'active';
    toast('Day started — reminders on');
  }
  function closeSegment(t, at) { if (t.segStart) { t.segments.push([t.segStart, at]); t.segStart = null; } }
  function pauseSession() { const t = today(); closeSegment(t, Date.now()); t.status = 'paused'; t.pausedAt = Date.now(); toast('Paused'); }
  function endSession() {
    const t = today();
    closeSegment(t, Date.now());
    t.status = 'ended'; t.pausedAt = null;
    logEvent(t, 'endwork', 'app');
    clearShade('stand');
    setTimeout(showWorkSummary, 150);
  }

  // Results after "Done working" — everything here is also kept in Stats
  function showWorkSummary() {
    const st = dayStats(logicalKey());
    const segs = (today().segments || []);
    const last = segs[segs.length - 1];
    const pct = st.expected ? Math.round(100 * Math.min(1, st.stands / st.expected)) : null;
    const body = $('sheetBody');
    body.innerHTML = `<div class="sheet-icon">✅</div><h2>Done working</h2>
      <p class="muted">${last ? `${fmtTime(new Date(last[0]))} – ${fmtTime(new Date(last[1]))}` : ''}${segs.length > 1 ? ` · ${segs.length} sessions today` : ''}</p>
      <div class="kpis" style="text-align:left">
        <div class="kpi"><div class="kv">${fmtDur(st.workMs)}</div><div class="kl">work time today</div></div>
        <div class="kpi"><div class="kv stand-c">${st.stands}${st.expected ? '/' + st.expected : ''}</div><div class="kl">stand-ups${pct !== null ? ' · ' + pct + '%' : ''}</div></div>
        <div class="kpi"><div class="kv">${st.workMs ? fmtDur(st.longest) : '—'}</div><div class="kl">longest sitting stretch</div></div>
        <div class="kpi"><div class="kv water-c">${liters(st.water)}</div><div class="kl">water so far of ${liters(settings.waterGoal)}</div></div>
      </div>
      <p class="small">Reminders answered: <b>${st.answered}/${st.reminders}</b>${st.missed ? ` · <span class="miss">${st.missed} missed</span>` : ''}</p>
      <p class="muted small">Stand-up reminders are off. Water reminders continue until bedtime.</p>
      <div class="sheet-btns"><button class="btn primary" id="wsOk">Nice</button><button class="btn ghost" id="wsStats">See Stats</button></div>`;
    $('wsOk').onclick = closeSheet;
    $('wsStats').onclick = () => { closeSheet(); showTab('stats'); };
    $('sheet').classList.add('show');
  }
  function dayOff() { const t = today(); markDayStart(t); t.status = 'off'; toast('Day off — see you tomorrow'); }

  function sessionEnd(t) {
    return t.startedAt ? currentWindow().bedAt : 0; // stand-ups stop at bedtime
  }
  function autoEndIfNeeded() {
    const t = today();
    if (t.status === 'active' && Date.now() > sessionEnd(t)) { closeSegment(t, sessionEnd(t)); t.status = 'ended'; }
    // close a segment left open from a previous day
    Object.keys(days).forEach((k) => { const r = days[k]; if (k !== logicalKey() && r.segStart) { closeSegment(rec(k), Math.min(Date.now(), bedtimeFor(k))); if (r.status === 'active') r.status = 'ended'; } });
  }

  // ---------- Follow-ups: was a reminder actually answered? ----------
  const ANSWER = { stand: ['stand', 'skip_s', 'snooze_s'], water: ['water', 'skip_w', 'snooze_w'] };
  // A reminder counts as answered by any confirm / skip / snooze between it and the next reminder of that kind
  function answeredBetween(r, kind, from, to) {
    return (r.log || []).some((e) => ANSWER[kind].includes(e.k) && e.t >= from - 60000 && e.t < to);
  }
  // true when the newest answer for this kind is newer than the newest reminder that rang
  function lastAnswerAfterDelivery(r, kind) {
    const lastFired = Math.max(0, ...(r.fired || []).filter((f) => f.k === kind).map((f) => f.t), ...(r.plan || []).filter((p) => p.k === kind && p.t <= Date.now()).map((p) => p.t));
    const lastAns = Math.max(0, ...(r.log || []).filter((e) => ANSWER[kind].includes(e.k)).map((e) => e.t));
    return lastAns >= lastFired - 60000;
  }
  function followWindow() { return settings.followUp * 60000 * settings.followUpRepeats; }

  // ---------- Scheduling ----------
  function buildNotifications() {
    const out = [];
    const now = Date.now();
    const t = today();

    // 1) Session reminders (only while active)
    if (t.status === 'active') {
      const end = sessionEnd(t);
      // fixed grid from session start (shifted by pauses), so logging water never resets the stand timer
      const anchor = t.startedAt + t.pausedMs;
      const firstAfter = (every) => anchor + Math.max(1, Math.ceil((now + 30000 - anchor) / every)) * every;
      let i = 0;
      for (let ts = firstAfter(settings.standEvery * 60000); ts <= end && i < 60; ts += settings.standEvery * 60000, i++) {
        out.push({
          id: ID.STAND + i, title: 'Stand up 🧍', body: 'Time to get up — stretch, walk, take pressure off your back.',
          channelId: CH_ALARM, actionTypeId: 'STAND', extra: { kind: 'stand' }, at: ts,
        });
      }
    }

    // 2) Water: from now until 1 h before bed — only the glasses still needed, so it stops at the goal
    const total = totalGlasses();
    const cw = currentWindow();
    const wr = rec(cw.key);
    const left = glassesLeft(wr.water);
    if (cw.start && left > 0 && cw.end > now) {
      const times = [];
      if (settings.waterMode === 'fixed') {
        const step = Math.max(settings.waterEvery * 60000, minWaterGap(settings.glass));
        const safeFrom = earliestSafe(wr, now, settings.glass);
        for (let ts = cw.start + step; ts <= cw.end && times.length < left; ts += step) if (ts > now + 30000 && ts >= safeFrom) times.push(ts);
      } else {
        times.push(...autoWaterTimes(wr, cw, now, left));
      }
      times.slice(0, 40).forEach((ts, k) => {
        const glassNo = total - left + k + 1;
        const after = Math.max(0, settings.waterGoal - (glassNo - 1) * settings.glass);
        out.push({
          id: ID.WATER + k, title: `Drink water 💧 Glass ${glassNo} of ${total}`,
          body: `${settings.glass} ml now · ${liters(after)} left to reach ${liters(settings.waterGoal)}`,
          channelId: CH_WATER, actionTypeId: 'WATER', extra: { kind: 'water' }, at: ts,
        });
      });
    }

    // 3) Water safety-net check-in today
    const wRemaining = Math.max(0, settings.waterGoal - wr.water);
    const check = atTime(new Date(), settings.checkTime).getTime();
    if (cw.start && check > now && check < cw.end && wRemaining > settings.waterGoal * 0.4) {
      out.push({
        id: ID.CHECK, title: `Behind on water: ${liters(wRemaining)} to go`,
        body: `You've had ${liters(wr.water)} of ${liters(settings.waterGoal)}. One glass now is enough — Upkeep spaces the rest safely, no catching up.`,
        channelId: CH_WATER, actionTypeId: 'WATER', extra: { kind: 'check' }, at: check,
      });
    }

    // 3b) Follow-ups: ask again every N min until confirmed (cancelled automatically when you answer)
    if (settings.followUp > 0) {
      const F = settings.followUp * 60000, R = settings.followUpRepeats;
      ['stand', 'water'].forEach((kind) => {
        const base = ID[kind === 'stand' ? 'FOLLOW_S' : 'FOLLOW_W'];
        const items = out.filter((x) => x.extra.kind === kind).sort((a, b) => a.at - b.at);
        const ask = (fireAt, nextAt, slot, j) => ({
          id: base + slot * R + (j - 1),
          title: kind === 'stand' ? `Did you stand up? 🧍 (${fmtTime(new Date(fireAt))})` : `Did you drink your water? 💧 (${fmtTime(new Date(fireAt))})`,
          body: `Not confirmed yet — tap ${kind === 'stand' ? 'Done ✓' : 'Drank a glass'} if you did. Follow-up ${j} of ${R}.`,
          channelId: kind === 'stand' ? CH_ALARM : CH_WATER, actionTypeId: kind === 'stand' ? 'STAND' : 'WATER',
          extra: { kind, follow: true, of: fireAt }, at: fireAt + j * F,
        });
        // future reminders
        items.forEach((x, idx) => {
          const nextAt = items[idx + 1] ? items[idx + 1].at : Infinity;
          for (let j = 1; j <= R; j++) { const at = x.at + j * F; if (at < nextAt && idx < 90) out.push(ask(x.at, nextAt, idx, j)); }
        });
        // the most recent reminder that already rang but wasn't answered
        const r = today();
        const last = (r.fired || []).filter((f) => f.k === kind).map((f) => f.t).sort((a, b) => b - a)[0];
        if (last && !answeredBetween(r, kind, last, Infinity)) {
          const nextAt = items[0] ? items[0].at : Infinity;
          for (let j = 1; j <= R; j++) { const at = last + j * F; if (at > now && at < nextAt) out.push(ask(last, nextAt, 95, j)); }
        }
      });
    }

    // 3c) Car care
    if (Car) out.push(...Car.buildNotifications(now, CH_CAR));

    // 4) Morning nudges for today (if not started) and the next 13 days
    let n = 0;
    for (let d = 0; d < 14; d++) {
      const date = new Date(); date.setDate(date.getDate() + d);
      if (!settings.nudgeDays.includes(date.getDay())) continue;
      const rec = days[dayKey(date)];
      if (d === 0 && (today().status !== 'idle' || today().dayStart)) continue;
      const first = atTime(date, settings.nudgeTime).getTime();
      for (let r = 0; r < settings.nudgeMax; r++) {
        const ts = first + r * settings.nudgeRepeat * 60000;
        if (ts <= now) continue;
        out.push({
          id: ID.NUDGE + n++,
          title: r === 0 ? 'Start your wellness day? ☀️' : 'Still not started — ready now?',
          body: 'Tap Start — water and stand-ups get planned from now until bedtime.',
          channelId: CH_ALARM, actionTypeId: 'NUDGE', extra: { kind: 'nudge' }, at: ts,
        });
      }
    }
    const F = feats();
    return out.filter((x) => {
      const k = x.extra.kind;
      if (k === 'water' || k === 'check') return F.water;
      if (k === 'stand' || k === 'nudge') return F.stand;
      if (String(k).startsWith('car')) return F.car;
      return true;
    });
  }

  async function reschedule() {
    // Remember which reminders already rang (for follow-ups and the missed count in Stats)
    const r = today(), now = Date.now();
    r.fired = r.fired || [];
    (r.plan || []).forEach((p) => { if (p.t <= now && !r.fired.some((f) => f.k === p.k && f.t === p.t)) r.fired.push(p); });
    const list = buildNotifications();
    r.plan = list.filter((x) => (x.extra.kind === 'stand' || x.extra.kind === 'water') && !x.extra.follow).map((x) => ({ k: x.extra.kind, t: x.at }));
    r.follows = list.filter((x) => x.extra.follow).map((x) => ({ id: x.id, k: x.extra.kind, of: x.extra.of })); // lets the widget cancel the right ones
    await save();
    updateNextLabel(list);
    if (!isNative) return;
    try {
      const pending = await LN.getPending();
      const managed = (pending.notifications || []).filter((p) => p.id < ID.SNOOZE || p.id >= ID.TEST + 1000);
      // clear answered reminders/follow-ups still sitting in the notification shade
      try {
        const del = (await LN.getDeliveredNotifications()).notifications || [];
        const kindOf = (id) => ((id >= ID.STAND && id < ID.WATER) || (id >= ID.FOLLOW_S && id < ID.FOLLOW_W)) ? 'stand'
          : ((id >= ID.WATER && id < ID.NUDGE) || (id >= ID.FOLLOW_W && id < ID.FOLLOW_W + 300)) ? 'water' : null;
        const stale = del.filter((d) => { const k = kindOf(d.id); return k && answeredBetween(r, k, now - 3 * 3600000, Infinity) && lastAnswerAfterDelivery(r, k); });
        if (stale.length) await LN.removeDeliveredNotifications({ notifications: stale });
      } catch (_) { }
      // old plugin-scheduled reminders (from earlier versions) are retired — Upkeep's own scheduler takes over
      if (managed.length) await LN.cancel({ notifications: managed.map((p) => ({ id: p.id })) });
      // gap = spacing between reminders of the same kind; the phone skips a reminder if you already
      // stood up / drank within half that gap (from the app, widget or a notification)
      const gapOf = (x) => {
        if (x.extra.kind === 'stand') return settings.standEvery * 60000;
        if (x.extra.kind !== 'water') return 0;
        const ws = list.filter((y) => y.extra.kind === 'water' && !y.extra.follow).map((y) => y.at).sort((a, b) => a - b);
        const k = ws.indexOf(x.at);
        return k > 0 ? x.at - ws[k - 1] : (ws[1] ? ws[1] - ws[0] : 60 * 60000);
      };
      await Widget.schedule({ items: list.map((x) => ({
        id: x.id, at: x.at, title: x.title, body: x.body, channel: x.channelId, type: x.actionTypeId,
        kind: x.extra.kind, follow: !!x.extra.follow, of: x.extra.of || 0, gap: x.extra.follow ? 0 : gapOf(x), extra: x.extra,
      })) });
    } catch (e) { console.error('reschedule failed', e); toast('Could not schedule reminders'); }
  }

  async function testNotif(kind) {
    if (!isNative) { toast('Test works on the phone app only'); return; }
    const isStand = kind === 'stand';
    await Widget.scheduleExtra({ items: [{
      id: ID.TEST + (isStand ? 1 : 2), at: Date.now() + 10000,
      title: isStand ? 'Test: Stand up 🧍' : 'Test: Drink water 💧', body: 'If you heard this, reminders work.',
      channel: isStand ? CH_ALARM : CH_WATER, type: isStand ? 'STAND' : 'WATER', kind: 'test',
    }] });
    toast('Test alarm in 10 seconds — lock your phone');
  }



  // ---------- Analytics ----------
  const fmtDur = (ms) => { const m = Math.round(ms / 60000); return m >= 60 ? `${Math.floor(m / 60)}h ${pad(m % 60)}m` : `${m}m`; };
  function dayStats(key) {
    const r = days[key] || { water: 0, stands: 0, log: [], segments: [] };
    const log = r.log || [];
    const segs = (r.segments || []).slice();
    if (r.segStart && key === logicalKey()) segs.push([r.segStart, Date.now()]);
    const standTimes = log.filter((e) => e.k === 'stand').map((e) => e.t).sort((a, b) => a - b);
    let workMs = 0, expected = 0, longest = 0;
    segs.forEach(([a, b]) => {
      workMs += b - a;
      expected += Math.floor((b - a) / (settings.standEvery * 60000));
      let last = a;
      standTimes.filter((t) => t > a && t < b).forEach((t) => { longest = Math.max(longest, t - last); last = t; });
      longest = Math.max(longest, b - last);
    });
    // reminder response: every reminder that rang, answered before the next one of its kind?
    const rang = (r.fired || []).concat((r.plan || []).filter((p) => p.t <= Date.now()))
      .filter((f, i, arr) => arr.findIndex((g) => g.k === f.k && g.t === f.t) === i);
    let reminders = 0, answered = 0, missed = 0;
    ['stand', 'water'].forEach((kind) => {
      const ts = rang.filter((f) => f.k === kind).map((f) => f.t).sort((a, b) => a - b);
      ts.forEach((t, i) => {
        reminders++;
        if (answeredBetween({ log }, kind, t, ts[i + 1] || Infinity)) answered++;
        else if (Date.now() > t + followWindow()) missed++;
      });
    });
    const water = r.water || 0;
    return {
      reminders, answered, missed,
      key, water, goalMet: water >= settings.waterGoal, glasses: log.filter((e) => e.k === 'water').length,
      stands: r.stands || 0, expected, workMs, longest,
      snoozes: log.filter((e) => e.k.startsWith('snooze')).length,
      skips: log.filter((e) => e.k.startsWith('skip')).length,
      fromNotif: log.filter((e) => (e.k === 'water' || e.k === 'stand') && e.src === 'notif').length,
      log,
    };
  }
  function lastNDays(n, offset = 0) {
    const out = [];
    for (let i = n - 1 + offset; i >= offset; i--) { const d = new Date(); d.setDate(d.getDate() - i); out.push({ date: d, s: dayStats(dayKey(d)) }); }
    return out;
  }
  function summarize(list) {
    const n = list.length, sum = (f) => list.reduce((a, x) => a + f(x.s), 0);
    const worked = list.filter((x) => x.s.workMs > 0);
    return {
      avgWater: sum((s) => s.water) / n, goalDays: list.filter((x) => x.s.goalMet).length,
      stands: sum((s) => s.stands), expected: sum((s) => s.expected),
      avgLongest: worked.length ? worked.reduce((a, x) => a + x.s.longest, 0) / worked.length : 0,
      work: sum((s) => s.workMs),
      reminders: sum((s) => s.reminders), answered: sum((s) => s.answered), missed: sum((s) => s.missed), snoozes: sum((s) => s.snoozes), skips: sum((s) => s.skips),
    };
  }
  function streak() {
    let n = 0; const d = new Date();
    if (!dayStats(dayKey(d)).goalMet) d.setDate(d.getDate() - 1); // today still in progress
    while (dayStats(dayKey(d)).goalMet) { n++; d.setDate(d.getDate() - 1); }
    return n;
  }
  function bars(list, val, goal, color, fmt) {
    const W = 320, H = 144, pb = 20, pt = 16, max = Math.max(goal || 0, ...list.map((x) => val(x.s)), 1);
    const bw = W / list.length;
    let svg = `<svg viewBox="0 0 ${W} ${H}" class="chart">`;
    if (goal) { const gy = pt + (H - pb - pt) * (1 - goal / max); svg += `<line x1="0" x2="${W}" y1="${gy}" y2="${gy}" class="goal-line"/>`; }
    list.forEach((x, i) => {
      const v = val(x.s), h = (H - pb - pt) * (v / max), xx = i * bw + bw * 0.2;
      svg += `<rect x="${xx}" y="${H - pb - h}" width="${bw * 0.6}" height="${Math.max(h, 1)}" rx="4" fill="${color}" opacity="${v ? 1 : .25}"/>`;
      if (v) svg += `<text x="${xx + bw * 0.3}" y="${H - pb - h - 4}" class="bar-val">${fmt(v)}</text>`;
      svg += `<text x="${xx + bw * 0.3}" y="${H - 5}" class="bar-lbl">${x.date.toLocaleDateString([], { weekday: 'narrow' })}</text>`;
    });
    return svg + '</svg>';
  }
  const delta = (a, b, unit, dec = 0) => {
    if (!b) return '';
    const d = a - b; const sign = d > 0 ? '▲' : d < 0 ? '▼' : '＝';
    return `<span class="delta ${d > 0 ? 'up' : d < 0 ? 'down' : ''}">${sign} ${Math.abs(d).toFixed(dec)}${unit} vs last week</span>`;
  };

  function weekLine() {
    const a = summarize(lastNDays(7));
    return `7 days: avg ${(a.avgWater / 1000).toFixed(1)} L · goal ${a.goalDays}/7 · ${a.stands} stand-ups · streak ${streak()}`;
  }

  function workSessionsHTML() {
    const r = today(), segs = (r.segments || []).slice();
    if (r.segStart) segs.push([r.segStart, null]);
    if (!segs.length) return '';
    const stands = (r.log || []).filter((e) => e.k === 'stand').map((e) => e.t);
    return `<h3>Work sessions</h3><ul class="timeline">${segs.map(([a, b]) => {
      const end = b || Date.now(), n = stands.filter((t) => t >= a && t <= end).length;
      return `<li><span>${fmtTime(new Date(a))} – ${b ? fmtTime(new Date(b)) : 'now'}<br><span class="muted small">${n} stand-up${n === 1 ? '' : 's'}</span></span><span class="muted">${fmtDur(end - a)}</span></li>`;
    }).join('')}</ul>`;
  }

  function renderStats() {
    const t = dayStats(logicalKey());
    const tw = t;
    const pctStand = t.expected ? Math.round(100 * Math.min(1, t.stands / t.expected)) : null;
    $('statToday').innerHTML = `
      <div class="kpis">
        <div class="kpi w-only"><div class="kv water-c">${liters(tw.water)}</div><div class="kl">of ${liters(settings.waterGoal)} · ${tw.glasses} glasses</div></div>
        <div class="kpi s-only"><div class="kv stand-c">${t.stands}${t.expected ? '/' + t.expected : ''}</div><div class="kl">stand-ups${pctStand !== null ? ' · ' + pctStand + '%' : ''}</div></div>
        <div class="kpi s-only"><div class="kv">${t.workMs ? fmtDur(t.longest) : '—'}</div><div class="kl">longest sitting stretch</div></div>
        <div class="kpi s-only"><div class="kv">${t.workMs ? fmtDur(t.workMs) : '—'}</div><div class="kl">work time tracked</div></div>
      </div>
      <p class="small">Reminders answered: <b>${t.answered}/${t.reminders}</b>${t.missed ? ` · <span class="miss">${t.missed} missed</span>` : ''}</p>
      <div class="s-only">${workSessionsHTML()}</div>
      <p class="muted small">${t.fromNotif + tw.log.filter((e) => e.k === 'water' && e.src === 'notif' && tw.key !== t.key).length} confirmed from notifications · ${t.snoozes + (tw.key !== t.key ? tw.snoozes : 0)} snoozed · ${t.skips + (tw.key !== t.key ? tw.skips : 0)} skipped</p>`;
    const names = { dayoff: '🏖 Day off', endwork: '✅ Done working', pause: '⏸ Paused', water: '💧 Drank a glass', stand: '🧍 Stood up', snooze_w: '💤 Snoozed water', snooze_s: '💤 Snoozed stand-up', skip_w: '⏭ Skipped water', skip_s: '⏭ Skipped stand-up' };
    const evs = (tw.key === t.key ? t.log : tw.log.concat(t.log)).slice().sort((a, b) => b.t - a.t).slice(0, 30);
    $('statTimeline').innerHTML = evs.length
      ? evs.map((e) => `<li><span>${e.drink === 'coffee' ? `☕ Coffee (${e.ml} ml)` : names[e.k] || e.k}</span><span class="muted">${fmtTime(new Date(e.t))}${e.src === 'notif' ? ' · 🔔' : ''}</span></li>`).join('')
      : '<li class="muted">Nothing logged yet today.</li>';

    const wk = lastNDays(7), prev = lastNDays(7, 7);
    const a = summarize(wk), b = summarize(prev);
    const hasPrev = prev.some((x) => x.s.water || x.s.stands);
    $('statWeek').innerHTML = `
      <div class="kpis">
        <div class="kpi w-only"><div class="kv water-c">${liters(a.avgWater)}</div><div class="kl">avg water / day</div>${hasPrev ? delta(a.avgWater / 1000, b.avgWater / 1000, ' L', 2) : ''}</div>
        <div class="kpi w-only"><div class="kv">${a.goalDays}/7</div><div class="kl">days goal met · streak ${streak()}</div>${hasPrev ? delta(a.goalDays, b.goalDays, ' days') : ''}</div>
        <div class="kpi s-only"><div class="kv stand-c">${a.stands}${a.expected ? '/' + a.expected : ''}</div><div class="kl">stand-ups${a.expected ? ' · ' + Math.round(100 * Math.min(1, a.stands / a.expected)) + '%' : ''}</div>${hasPrev ? delta(a.stands, b.stands, '') : ''}</div>
        <div class="kpi s-only"><div class="kv">${a.avgLongest ? fmtDur(a.avgLongest) : '—'}</div><div class="kl">avg longest sit</div></div>
      </div>
      <div class="w-only"><h3>Water (L) — dashed line = goal</h3>
      ${bars(wk, (s) => s.water / 1000, settings.waterGoal / 1000, 'var(--water)', (v) => v.toFixed(1))}</div>
      <div class="s-only"><h3>Stand-ups</h3>
      ${bars(wk, (s) => s.stands, 0, 'var(--stand)', (v) => v)}</div>
      <p class="small">Reminders answered this week: <b>${a.reminders ? Math.round(100 * a.answered / a.reminders) + '%' : '—'}</b> (${a.answered}/${a.reminders})${a.missed ? ` · <span class="miss">${a.missed} missed</span>` : ''}</p>
      <p class="muted small">Work time this week: ${fmtDur(a.work)} · snoozes ${a.snoozes} · skips ${a.skips}</p>`;
  }

  // ---------- Rendering ----------
  function updateNextLabel(list) {
    const now = Date.now();
    const next = (kind) => list.filter((x) => x.extra.kind === kind && !x.extra.follow && x.at > now).sort((a, b) => a.at - b.at)[0];
    const s = next('stand'), w = next('water'), nd = next('nudge');
    const parts = [];
    if (s) parts.push(`Next stand-up ${fmtTime(new Date(s.at))}`);
    if (w) parts.push(`${parts.length ? "next" : "Next"} water ${fmtTime(new Date(w.at))}`);
    if (!parts.length && nd) parts.push(`Next nudge ${new Date(nd.at).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`);
    $('nextLabel').textContent = parts.join(' · ');
    if ($('nextStand')) $('nextStand').textContent = s ? `Next stand-up ${fmtTime(new Date(s.at))}` : (today().status === 'active' ? '' : 'Start work to turn them on');
    if ($('nextWater')) $('nextWater').textContent = w ? `Next glass ${fmtTime(new Date(w.at))}` : '';
  }

  function render() {
    const t = today();
    $('todayLabel').textContent = new Date().toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' });

    const pill = $('statusPill');
    pill.className = 'pill';
    const btns = $('sessionButtons');
    btns.innerHTML = '';
    const mk = (label, cls, fn) => {
      const b = document.createElement('button'); b.className = 'btn ' + cls; b.textContent = label;
      b.onclick = async () => { fn(); await save(); render(); await reschedule(); };
      btns.appendChild(b);
    };

    const st = dayStats(logicalKey());
    const sinceStart = t.startedAt ? fmtDur(Date.now() - (t.segStart || t.startedAt)) : '';
    if (t.status === 'active') {
      pill.textContent = 'Working'; pill.classList.add('active');
      $('statusHeadline').textContent = sinceStart;
      $('sessionInfo').textContent = `since ${fmtTime(new Date(t.segStart || t.startedAt))}`;
      mk('Pause', 'ghost', pauseSession); mk('Done ✓', 'primary', endSession);
    } else if (t.status === 'paused') {
      pill.textContent = 'Paused'; pill.classList.add('paused');
      $('statusHeadline').textContent = 'On a break';
      $('sessionInfo').textContent = `${fmtDur(st.workMs)} worked`;
      mk('Resume', 'primary', startSession); mk('Done ✓', 'ghost', endSession);
    } else if (t.status === 'ended') {
      pill.textContent = 'Done';
      $('statusHeadline').textContent = `${fmtDur(st.workMs)} worked`;
      $('sessionInfo').textContent = 'stand-ups off';
      mk('Results', 'ghost', showWorkSummary); mk('▶ Work', 'primary', startSession);
    } else if (t.status === 'off') {
      pill.textContent = 'Day off'; pill.classList.add('off');
      $('statusHeadline').textContent = 'Rest day';
      $('sessionInfo').textContent = 'stand-ups off';
      mk('▶ Start work', 'primary', startSession);
    } else {
      pill.textContent = 'Off';
      $('statusHeadline').textContent = 'Not started';
      $('sessionInfo').textContent = `nudge ${fmtTime(atTime(new Date(), settings.nudgeTime))}`;
      mk('Day off', 'ghost', dayOff); mk('▶ Start work', 'primary', startSession);
    }
    $('statusSub').textContent = '';

    // water (today's start → bedtime)
    const wt = waterRec();
    const pct = Math.min(1, wt.water / settings.waterGoal);
    $('waterRing').style.strokeDashoffset = String(326.7 * (1 - pct));
    $('waterAmount').textContent = liters(wt.water);
    const left = settings.waterGoal - wt.water;
    $('waterLeft').textContent = left > 0 ? `${liters(left)} to go` : 'Goal reached 🎉';
    $('waterGoalLabel').textContent = `Goal ${liters(settings.waterGoal)}`;
    const total = totalGlasses(), gl = glassesLeft(wt.water);
    const cwin = currentWindow();
    const pace = waterPace(wt, cwin, Date.now());
    const chip = !pace || gl === 0 || !cwin.start ? '' : pace.diff >= 2 ? `<span class="chip-s warn">Ahead by ${pace.diff} · slow down</span>`
      : pace.diff <= -2 ? `<span class="chip-s bad">Behind by ${-pace.diff} · no rush</span>` : '<span class="chip-s ok">On pace</span>';
    const fitsToday = gl && cwin.start ? autoWaterTimes(wt, cwin, Date.now(), gl).length : gl;
    const safeNote = gl && cwin.start && fitsToday < gl ? ` · <span class="safe" title="${gl - fitsToday} glass${gl - fitsToday > 1 ? 'es' : ''} won't be forced">🫘 ${liters(wt.water + fitsToday * settings.glass)} safe today</span>` : '';
    $('waterPlan').innerHTML = gl === 0 ? `All ${total} glasses done 🎉`
      : `Glass ${total - gl + 1} of ${total} ${chip}<div class="stat-line">${gl} × ${settings.glass} ml to go${safeNote}</div>`;
    $('bedLabel').textContent = `Bed ${fmtTime(new Date(cwin.bedAt))} · change`;
    $('bedEdit').title = `Last glass ${fmtTime(new Date(cwin.end))}`;
    const burst = waterBurst(wt);
    $('waterBurst').hidden = !burst;
    if (burst) {
      $('waterBurst').innerHTML = `<b>${burst.evs.length} glasses logged within ${Math.max(1, Math.round((burst.last - burst.first) / 60000))} min.</b> Drank them earlier?
        <div class="burst-btns"><button class="chip on" data-burst="spread">Spread since ${fmtTime(new Date(burst.from))}</button><button class="chip" data-burst="pick">Pick times</button><button class="chip" data-burst="now">Just now</button></div>`;
      $('waterBurst').querySelectorAll('[data-burst]').forEach((x) => { x.onclick = () => fixBurst(x.dataset.burst); });
    }
    $('waterPlus').textContent = `+ ${settings.glass} ml`;
    const cf = coffeesToday(wt);
    $('coffeeLine').hidden = !cf.length;
    if (cf.length) { const mg = cf.reduce((a, e) => a + (e.mg || caffeinePerMug()), 0); $('coffeeLine').innerHTML = `☕ ${mg > CAFFEINE_MAX ? '<b style="color:var(--danger)">' + mg + ' mg</b>' : mg + ' mg'}`; $('coffeeLine').title = `${cf.length} coffee${cf.length > 1 ? 's' : ''} · ~${mg} mg caffeine today`; }

    // stand
    const working = t.status === 'active' || t.status === 'paused';
    $('standCount').textContent = t.stands;
    $('standOf').textContent = st.expected ? `of ${st.expected}` : 'today';
    $('standRing').style.strokeDashoffset = String(326.7 * (1 - (st.expected ? Math.min(1, t.stands / st.expected) : (t.stands ? 1 : 0))));
    $('standEveryLabel').textContent = `Every ${settings.standEvery} min`;
    $('standInfo').textContent = t.status === 'active' ? (st.expected ? `${Math.round(100 * Math.min(1, t.stands / st.expected))}% · longest sit ${fmtDur(st.longest)}` : `Working · longest sit ${fmtDur(st.longest)}`)
      : t.status === 'paused' ? 'Paused — reminders on hold'
      : t.status === 'ended' ? `Done for today · longest sit ${fmtDur(st.longest)}`
      : 'Not working — reminders off';
    if ($('view-stats').classList.contains('active')) renderStats();
    applyFeatures();
    // car parts needing attention, shown on Today
    const cs = Car && Car.summary();
    const ca = $('carAlert');
    if (cs && feats().car && (cs.overdue || cs.soon)) {
      ca.hidden = false;
      ca.className = 'car-badge' + (cs.overdue ? ' overdue' : '');
      ca.textContent = `🚗 ${cs.overdue ? cs.overdue + ' overdue' : cs.soon + ' due soon'}`;
      ca.title = cs.names.join(', ');
      ca.onclick = () => showTab('car');
    } else ca.hidden = true;
  }

  function renderSettings() {
    $('s-standEvery').value = settings.standEvery;
    $('s-waterEvery').value = settings.waterEvery;
    modeDraft = null; rateDraft = null;
    $('s-waterGoal').value = settings.waterGoal;
    $('s-glass').value = settings.glass;
    $('s-mug').value = settings.mug;
    document.querySelectorAll('[data-ctype]').forEach((b) => { b.classList.toggle('on', b.dataset.ctype === (settings.coffeeType || 'brewed')); b.onclick = () => document.querySelectorAll('[data-ctype]').forEach((x) => x.classList.toggle('on', x === b)); });
    $('s-nudgeTime').value = settings.nudgeTime;
    $('s-nudgeRepeat').value = settings.nudgeRepeat;
    $('s-nudgeMax').value = settings.nudgeMax;
    $('s-checkTime').value = settings.checkTime;
    const F = feats(); ['water', 'stand', 'car', 'family'].forEach((k) => { $('f-' + k).checked = F[k]; });
    $('s-ringSilent').checked = settings.ringOnSilent !== false;
    followDraft = { f: settings.followUp, r: settings.followUpRepeats };
    renderFollow();
    bedDraft = null;
    renderWaterPlanner();
    const wrap = $('s-days'); wrap.innerHTML = '';
    ['S', 'M', 'T', 'W', 'T', 'F', 'S'].forEach((l, i) => {
      const b = document.createElement('button');
      b.className = 'day' + (settings.nudgeDays.includes(i) ? ' on' : ''); b.textContent = l;
      b.onclick = () => {
        settings.nudgeDays = settings.nudgeDays.includes(i)
          ? settings.nudgeDays.filter((x) => x !== i) : [...settings.nudgeDays, i];
        b.classList.toggle('on');
      };
      wrap.appendChild(b);
    });
  }

  let modeDraft = null;
  let bedDraft = null;
  let rateDraft = null;
  let followDraft = null;
  function renderFollow() {
    const mk = (el, vals, cur, label, set) => {
      el.innerHTML = '';
      vals.forEach((v) => {
        const b = document.createElement('button'); b.className = 'chip' + (v === cur ? ' on' : ''); b.textContent = label(v);
        b.onclick = () => { set(v); renderFollow(); }; el.appendChild(b);
      });
    };
    mk($('s-follow'), [0, 5, 10, 15], followDraft.f, (v) => v ? `${v} min` : 'Off', (v) => { followDraft.f = v; });
    mk($('s-followN'), [1, 2, 3], followDraft.r, (v) => `${v}×`, (v) => { followDraft.r = v; });
    $('s-followNRow').style.display = followDraft.f ? '' : 'none';
    $('s-followHint').textContent = followDraft.f
      ? `If you don't tap Done / Drank within ${followDraft.f} min, it asks again — up to ${followDraft.r}×. After that it counts as missed in Stats.`
      : 'No follow-ups. Unanswered reminders still count as missed in Stats.';
  }
  const BEDTIMES = ['21:00', '22:00', '23:00', '00:00', '01:00', '02:00'];
  function bedChips(container, current, onPick) {
    container.innerHTML = '';
    BEDTIMES.forEach((bt) => {
      const b = document.createElement('button');
      b.className = 'chip' + (bt === current ? ' on' : ''); b.textContent = fmtTime(atTime(new Date(), bt));
      b.onclick = () => onPick(bt);
      container.appendChild(b);
    });
  }
  // Plan from right now: how much time is left until the last glass, and how many glasses remain
  // Auto water plan: the glasses still needed, spaced EVENLY from your last glass (or start) to the
  // last-glass time before bed — so the final glass lands right at bedtime minus 1 h, never hours early.
  // If you're behind, the next one comes within 15 min and the rest spread over the time left.
  // Safety: never schedule faster than ~0.8 L per hour (kidneys clear roughly 0.8–1 L/h)
  // KIDNEY-SAFE: kidneys clear only ~0.8–1.0 L per hour. Drinking faster dilutes blood sodium (hyponatremia).
  // So Upkeep never plans faster than your safe pace (default 500 ml/h), counts glasses you logged by hand in the
  // last hour, and if you fall behind it does NOT compress the rest — glasses that don't fit safely roll off.
  const KIDNEY_MAX = 1000;                                                   // ml per hour, hard physiological limit
  const safeRate = () => Math.min(800, Math.max(300, Number(settings.safeRate) || 500));
  const minWaterGap = (glass) => Math.max(30, Math.ceil(glass / safeRate() * 60)) * 60000;
  const waterDrinks = (r) => (r.log || []).filter((e) => e.k === 'water').map((e) => ({ t: e.t, ml: e.ml || settings.glass })).sort((a, b) => a.t - b.t);
  const recentMl = (r, now) => waterDrinks(r).filter((d) => d.t > now - 3600000).reduce((a, d) => a + d.ml, 0);
  // earliest moment the next glass keeps the last 60 minutes within the safe pace (and a minimum gap after the last glass)
  function earliestSafe(r, now, glass) {
    const ds = waterDrinks(r); const last = ds.length ? ds[ds.length - 1].t : 0;
    let t = Math.max(now + 60000, last ? last + minWaterGap(glass) : 0);
    const recent = ds.filter((d) => d.t > now - 3600000);
    let sum = recent.reduce((a, d) => a + d.ml, 0);
    for (let i = 0; i < recent.length && sum + glass > safeRate(); i++) { t = Math.max(t, recent[i].t + 3600000); sum -= recent[i].ml; }
    return t;
  }
  function autoWaterTimes(r, cw, now, left, glass = settings.glass) {
    if (!left || !cw.end || cw.end <= now) return [];
    const minGap = minWaterGap(glass);
    const ds = waterDrinks(r);
    const anchor = Math.max(ds.length ? ds[ds.length - 1].t : (cw.start || now), cw.start || 0);
    let step = Math.max(minGap, (cw.end - anchor) / left);
    let first = anchor + step;
    if (first < now + 60000) first = now + Math.min(15 * 60000, Math.max(60000, (cw.end - now) / left)); // behind: one glass soon, no rush after
    first = Math.max(first, earliestSafe(r, now, glass));
    if (left > 1) step = Math.max(minGap, (cw.end - first) / (left - 1));
    const out = [];
    for (let k = 0; k < left; k++) out.push(Math.round(first + k * step));
    return out.filter((t) => t <= cw.end + 1000);
  }
  // Where you should be right now if drinking evenly from start to last-glass time
  function waterPace(r, cw, now) {
    if (!cw.start || !cw.end || cw.end <= cw.start) return null;
    const f = Math.min(1, Math.max(0, (now - cw.start) / (cw.end - cw.start)));
    const target = settings.waterGoal * f;
    const diff = Math.round(((r.water || 0) - target) / settings.glass);
    return { target, diff };
  }

  function planFromNow(goal, glass, every, fixed, bed) {
    const now = Date.now();
    const w = currentWindow(bed);
    const from = now;
    const minsLeft = Math.max(0, Math.round((w.end - from) / 60000));
    const drank = waterRec().water;
    const left = Math.max(0, Math.ceil((goal - drank) / glass));
    let times = [];
    if (!fixed && left) {
      times = autoWaterTimes(waterRec(), { ...w, start: w.start || now }, now, left, glass);
    }
    const iv = fixed ? every : (times.length > 1 ? Math.round((times[1] - times[0]) / 60000) : minsLeft);
    return { w, from, minsLeft, left, iv, times, fits: fixed ? Math.floor(minsLeft / Math.max(every, Math.ceil(minWaterGap(glass) / 60000))) : times.length };
  }
  const TEMPLATES = [
    { label: '2.0 L · 8 × 250', goal: 2000, glass: 250 },
    { label: '2.5 L · 10 × 250', goal: 2500, glass: 250 },
    { label: '3.0 L · 12 × 250', goal: 3000, glass: 250 },
    { label: '3.0 L · 6 × 500', goal: 3000, glass: 500 },
    { label: '3.5 L · 10 × 350', goal: 3500, glass: 350 },
  ];

  function renderWaterPlanner() {
    const tpl = $('s-templates'); tpl.innerHTML = '';
    TEMPLATES.forEach((x) => {
      const b = document.createElement('button');
      b.className = 'chip' + (Number($('s-waterGoal').value) === x.goal && Number($('s-glass').value) === x.glass ? ' on' : '');
      b.textContent = x.label;
      b.onclick = () => { $('s-waterGoal').value = x.goal; $('s-glass').value = x.glass; renderWaterPlanner(); };
      tpl.appendChild(b);
    });
    const bed = bedDraft || settings.bedTime;
    bedChips($('s-bed'), bed, (bt) => { bedDraft = bt; renderWaterPlanner(); });
    const rateBox = $('s-rate'); rateBox.innerHTML = '';
    const rate = rateDraft || settings.safeRate || 500;
    [[400, 'Gentle'], [500, 'Standard'], [600, 'Active'], [700, 'Hot day / sweating']].forEach(([v, l]) => {
      const b = document.createElement('button'); b.className = 'chip' + (v === rate ? ' on' : ''); b.textContent = `${v} ml/h · ${l}`;
      b.onclick = () => { rateDraft = v; renderWaterPlanner(); }; rateBox.appendChild(b);
    });
    const fixed = (modeDraft || settings.waterMode) === 'fixed';
    $('s-waterMode-auto').classList.toggle('on', !fixed);
    $('s-waterMode-fixed').classList.toggle('on', fixed);
    $('s-waterEveryRow').style.display = fixed ? '' : 'none';
    // live preview from the current (unsaved) inputs
    const goal = Number($('s-waterGoal').value) || settings.waterGoal;
    const glass = Number($('s-glass').value) || settings.glass;
    const n = Math.ceil(goal / glass);
    const every = Number($('s-waterEvery').value) || settings.waterEvery;
    const saved = settings.safeRate; settings.safeRate = rate;     // preview with the pace being picked
    const p = planFromNow(goal, glass, every, fixed, bed);
    const minIv = Math.ceil(minWaterGap(glass) / 60000);
    settings.safeRate = saved;
    const h = (m) => `${Math.floor(m / 60)} h ${pad(m % 60)} m`;
    let msg = `${(goal / 1000).toFixed(2)} L = ${n} glasses × ${glass} ml. Safe gap: at least ${minIv} min between glasses. `;
    if (goal > 4000) msg += `\n⚠ Over 4 L a day is a lot for most adults — only if your doctor or heavy sweating calls for it.\n`;
    if (p.left === 0) msg += 'Goal already reached today. 🎉';
    else if (p.minsLeft === 0) msg += `It's past your last-glass time (${fmtTime(new Date(p.w.end))}). Tomorrow's plan starts when you start your day.`;
    else {
      msg += `${p.left} glass${p.left > 1 ? 'es' : ''} left until ${fmtTime(new Date(p.w.end))} (1 h before your ${fmtTime(new Date(p.w.bedAt))} bedtime) = ${h(p.minsLeft)} → one every ${p.iv} min, last glass at ${p.times.length ? fmtTime(new Date(p.times[p.times.length - 1])) : fmtTime(new Date(p.w.end))}.`;
      if (!fixed && p.times.length) msg += `\nPlan: ${p.times.map((t) => fmtTime(new Date(t))).join(' · ')}`;
      if (!fixed && p.fits < p.left) msg += `\n🫘 Only ${p.fits} of ${p.left} fit at your ${rate} ml/h kidney-safe pace before bed. The rest won't be forced — start earlier tomorrow.`;
      if (fixed && every < minIv) msg += `\n🫘 ${every} min is too fast for ${glass} ml glasses at ${rate} ml/h — it will be raised to ${minIv} min.`;
      if (fixed && p.fits < p.left) msg += ` ⚠ Only ${p.fits} fit before bed at every ${Math.max(every, minIv)} min.`;
      else if (fixed || p.fits >= p.left) msg += '\nReminders stop once the goal is met.';
    }
    $('s-waterPreview').textContent = msg;
  }

  function readSettings() {
    const num = (id, min, max, def) => {
      const v = Number($(id).value); return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : def;
    };
    settings.standEvery = num('s-standEvery', 10, 180, DEFAULTS.standEvery);
    settings.waterEvery = num('s-waterEvery', 15, 240, DEFAULTS.waterEvery);
    settings.waterMode = $('s-waterMode-fixed').classList.contains('on') ? 'fixed' : 'auto';
    settings.waterGoal = num('s-waterGoal', 1000, 5000, DEFAULTS.waterGoal);
    settings.safeRate = rateDraft || settings.safeRate || DEFAULTS.safeRate;
    settings.glass = num('s-glass', 100, 1000, DEFAULTS.glass);
    settings.mug = num('s-mug', 100, 600, DEFAULTS.mug);
    { const on = document.querySelector('[data-ctype].on'); settings.coffeeType = on ? on.dataset.ctype : 'brewed'; }
    { const minIv = Math.ceil(minWaterGap(settings.glass) / 60000); if (settings.waterEvery < minIv) { settings.waterEvery = minIv; toast(`Interval raised to ${minIv} min — kidney-safe for ${settings.glass} ml glasses`, 5000); } }
    settings.nudgeRepeat = num('s-nudgeRepeat', 15, 180, DEFAULTS.nudgeRepeat);
    settings.nudgeMax = num('s-nudgeMax', 1, 10, DEFAULTS.nudgeMax);
    settings.nudgeTime = $('s-nudgeTime').value || DEFAULTS.nudgeTime;
    settings.checkTime = $('s-checkTime').value || DEFAULTS.checkTime;
    settings.bedTime = bedDraft || settings.bedTime;
    if (followDraft) { settings.followUp = followDraft.f; settings.followUpRepeats = followDraft.r; }
  }

  // ---------- Wire UI ----------
  function wire() {
    document.querySelectorAll('.tab').forEach((tab) => {
      tab.onclick = () => {
        showTab(tab.dataset.view);
      };
    });
    // Every + or − re-plans the rest of today's glasses up to bedtime, and says when the next one is
    const replanNote = (msg) => { const n = $('nextWater') ? $('nextWater').textContent : ''; toast(n ? `${msg} · ${n.replace('Next glass', 'next glass')}` : msg); };
    $('waterPlus').onclick = async () => {
      confirmWater('app'); await save(); render(); await reschedule();
      const hr = recentMl(waterRec(), Date.now());
      if (waterBurst(waterRec())) toast(`+${settings.glass} ml · logged ${waterBurst(waterRec()).evs.length} quickly — drank them earlier? Use "Spread" on the water card`, 4000);
      else if (hr > safeRate()) { const n = $('nextWater') ? $('nextWater').textContent.replace('Next glass', 'next glass') : ''; toast(`${hr > KIDNEY_MAX ? '⚠ ' : 'Easy — '}${liters(hr)} in the last hour${hr > KIDNEY_MAX ? ' (kidneys clear ~1 L/h). Pause water for now' : ''}${n ? ' · ' + n : ''}`, 6000); }
      else replanNote(`+${settings.glass} ml`);
    };
    $('coffeePlus').onclick = async () => { confirmCoffee('app'); await save(); render(); await reschedule(); };
    $('waterMinus').onclick = async () => { undoWater(); await save(); render(); await reschedule(); replanNote(`−${settings.glass} ml · re-planned`); };
    $('standPlus').onclick = async () => { confirmStand('app'); await save(); render(); await reschedule(); };
    $('backupNow').onclick = async () => {
      try { const r = await saveRestorePoint('manual', true); toast(`Backup saved · ${r.where || r.name}`); }
      catch (e) { toast('Could not save: ' + (e.message || e)); }
    };
    $('backupRestoreOpen').onclick = openRestoreList;
    $('resetOpen').onclick = openReset;
    $('backupFile').onchange = async (e) => {
      const f = e.target.files && e.target.files[0]; if (!f) return;
      const buf = new Uint8Array(await f.arrayBuffer());
      let bin = ''; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
      previewRestore(buf[0] === 0x50 && buf[1] === 0x4b ? { b64: btoa(bin) } : { text: new TextDecoder().decode(buf) }, 'file'); e.target.value = '';
    };
    $('sheet').onclick = (e) => { if (e.target.id === 'sheet') closeSheet(); };
    $('saveSettings').onclick = async () => { readSettings(); await save(); render(); await reschedule(); toast('Saved — reminders updated'); };
    $('testAlarm').onclick = () => testNotif('stand');
    $('testWater').onclick = () => testNotif('water');
    $('s-waterMode-auto').onclick = () => { modeDraft = 'auto'; renderWaterPlanner(); };
    $('s-waterMode-fixed').onclick = () => { modeDraft = 'fixed'; renderWaterPlanner(); };
    $('bedEdit').onclick = openBedSheet;
    $('s-ringSilent').onchange = async () => { settings.ringOnSilent = $('s-ringSilent').checked; await save(); toast(settings.ringOnSilent ? 'Stand-ups & water ring on Silent (not during Do Not Disturb)' : 'Reminders follow your Silent mode'); };
    // Feature toggles save and apply immediately
    ['water', 'stand', 'car', 'family'].forEach((k) => {
      $('f-' + k).onchange = async () => {
        settings.features = { ...feats(), [k]: $('f-' + k).checked };
        if (k === 'stand' && !settings.features.stand && ['active', 'paused'].includes(today().status)) {
          const t = today(); closeSegment(t, Date.now()); t.status = 'ended'; t.pausedAt = null; logEvent(t, 'endwork', 'app');
        }
        await save(); render(); applyFeatures(); await reschedule();
        if (k === 'family' && isNative) Widget.healthSchedule({}).catch(() => {});
        toast(`${{ water: 'Water', stand: 'Stand-ups', car: 'Car', family: 'Family health' }[k]} ${settings.features[k] ? 'on' : 'off'}`);
      };
    });
    ['s-waterGoal', 's-glass', 's-waterEvery'].forEach((id) => { $(id).oninput = renderWaterPlanner; });
  }

  // ---------- "x min ago" since your last tap (live) ----------
  const agoText = (t) => {
    const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
    if (s < 60) return `${s}s ago`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ${pad(s % 60)}s ago`;
    return `${Math.floor(m / 60)}h ${pad(m % 60)}m ago`;
  };
  const SRC = { notif: 'notification', widget: 'widget', app: 'app' };
  function tickAgo() {
    const r = today();
    const last = (k) => (r.log || []).filter((e) => e.k === k).sort((a, b) => b.t - a.t)[0];
    const st = last('stand'), wa = last('water');
    if ($('standAgo')) $('standAgo').textContent = st ? `Last stood up ${agoText(st.t)}` : 'No stand-up yet today';
    if ($('waterAgo')) $('waterAgo').textContent = wa ? `Last ${wa.drink === 'coffee' ? 'coffee' : 'glass'} ${agoText(wa.t)}` : 'No glass yet today';
    if ($('standAgo')) $('standAgo').title = st ? `${fmtTime(new Date(st.t))} via ${SRC[st.src] || st.src}` : '';
    if ($('waterAgo')) $('waterAgo').title = wa ? `${fmtTime(new Date(wa.t))} via ${SRC[wa.src] || wa.src}` : '';
  }


  // ======================= Restore points, reset & restore =======================
  const FEAT_NAME = { water: '💧 Water', stand: '🧍 Stand-ups', car: '🚗 Car' };
  const WATER_K = ['water', 'skip_w', 'snooze_w'];
  const STAND_K = ['stand', 'skip_s', 'snooze_s', 'endwork', 'dayoff'];
  function showSheet(html, mount) {
    $('sheetBody').innerHTML = html;
    $('sheet').classList.add('show');
    if (mount) mount($('sheetBody'));
  }
  const stamp = () => { const d = new Date(); return `${dayKey(d)}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`; };
  const REASON = { 'before-reset': 'Auto · before reset', 'before-restore': 'Auto · before restore', manual: 'Manual backup', file: 'From file' };

  // Backups are ZIP files: data.json + receipts/ (photos and PDFs you attached) + README.txt
  const MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', pdf: 'application/pdf' };
  async function buildBackupZip(reason) {
    const zip = new JSZip();
    const meta = { app: 'fitdad', v: 3, at: new Date().toISOString(), reason };
    zip.file('data.json', JSON.stringify({ ...meta, settings, days, car: extraData.car }, null, 1));
    let receipts = {};
    try { if (Car && extraData.car) receipts = await Car.exportReceipts(); } catch (_) { }
    const folder = zip.folder('receipts');
    Object.keys(receipts).forEach((id) => { const d = receipts[id]; if (d) folder.file(id, d.slice(d.indexOf(',') + 1), { base64: true }); });
    zip.file('README.txt', `Upkeep backup\nMade: ${new Date().toString()}\nReason: ${reason}\n\ndata.json  — water, stand-ups, car records, settings\nreceipts/  — ${Object.keys(receipts).length} receipt file(s)\n\nRestore it from Upkeep → Settings → Restore… → Upload a backup file.\n`);
    return zip.generateAsync({ type: 'base64', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  }
  // Read a backup from a ZIP (base64) or an older .json backup (text) → one object incl. receipts as data URLs
  async function parseBackup(input) {
    if (input.b64 && input.b64.startsWith('UEsD')) { // "PK\x03\x04"
      const zip = await JSZip.loadAsync(input.b64, { base64: true });
      const f = zip.file('data.json'); if (!f) throw new Error('no data.json in the ZIP');
      const b = JSON.parse(await f.async('string'));
      b.receipts = {};
      const files = zip.folder('receipts').file(/.*/);
      for (const x of files) {
        const id = x.name.split('/').pop(), ext = id.split('.').pop().toLowerCase();
        b.receipts[id] = `data:${MIME[ext] || 'application/octet-stream'};base64,` + (await x.async('base64'));
      }
      return b;
    }
    const text = input.text != null ? input.text : new TextDecoder().decode(Uint8Array.from(atob(input.b64 || ''), (ch) => ch.charCodeAt(0)));
    return JSON.parse(String(text).trim());
  }
  async function saveRestorePoint(reason, toDownloads) {
    const name = `upkeep-backup-${stamp()}-${reason}.zip`;
    const b64 = await buildBackupZip(reason);
    if (isNative) {
      const r = await Widget.backupSave({ name, b64, downloads: !!toDownloads });
      if (toDownloads && !r.downloads) throw new Error(r.downloadsError || 'could not write to Downloads');
      return { name, where: r.downloads || null };
    }
    let store = {}; try { store = JSON.parse(localStorage.getItem('upkeep_backups') || '{}'); } catch (_) { }
    store[name] = { b64, mtime: Date.now() };
    try { localStorage.setItem('upkeep_backups', JSON.stringify(store)); } catch (_) { }
    if (toDownloads) {
      const a = document.createElement('a');
      a.href = 'data:application/zip;base64,' + b64; a.download = name; a.click();
    }
    return { name, where: toDownloads ? 'Downloads/' + name : null };
  }

  async function listRestorePoints() {
    if (isNative) return ((await Widget.backupList()).items || []);
    let store = {}; try { store = JSON.parse(localStorage.getItem('upkeep_backups') || '{}'); } catch (_) { }
    return Object.keys(store).map((name) => ({ name, mtime: store[name].mtime, size: (store[name].b64 || store[name].data || "").length })).sort((a, b) => b.mtime - a.mtime);
  }
  async function readRestorePoint(name) {
    if (isNative) { const r = await Widget.backupRead({ name }); return r.b64 ? { b64: r.b64 } : { text: r.data }; }
    const e = JSON.parse(localStorage.getItem('upkeep_backups') || '{}')[name];
    return e.b64 ? { b64: e.b64 } : { text: e.data };
  }


  // ---- per-feature pieces of a day record (water and stand-ups share one record per day) ----
  function clearFeatureDay(r, f) {
    const keep = (arr, ks) => (arr || []).filter((e) => !ks.includes(e.k));
    if (f === 'water') {
      r.water = 0; r.log = keep(r.log, WATER_K);
      r.fired = (r.fired || []).filter((x) => x.k !== 'water'); r.plan = (r.plan || []).filter((x) => x.k !== 'water');
    } else if (f === 'stand') {
      Object.assign(r, { stands: 0, status: 'idle', startedAt: null, pausedAt: null, pausedMs: 0, segStart: null, segments: [] });
      r.log = keep(r.log, STAND_K);
      r.fired = (r.fired || []).filter((x) => x.k !== 'stand'); r.plan = (r.plan || []).filter((x) => x.k !== 'stand');
    }
  }
  function copyFeatureDay(dst, src, f) {
    clearFeatureDay(dst, f);
    if (!src) return;
    const ks = f === 'water' ? WATER_K : STAND_K, k1 = f === 'water' ? 'water' : 'stand';
    dst.log = (dst.log || []).concat((src.log || []).filter((e) => ks.includes(e.k))).sort((a, b) => a.t - b.t);
    dst.fired = (dst.fired || []).concat((src.fired || []).filter((x) => x.k === k1));
    if (f === 'water') dst.water = src.water || 0;
    else ['stands', 'status', 'startedAt', 'pausedAt', 'pausedMs', 'segStart', 'segments'].forEach((key) => { if (src[key] !== undefined) dst[key] = src[key]; });
    if (src.dayStart && !dst.dayStart) dst.dayStart = src.dayStart;
  }

  // ---- what a backup contains (for the preview) ----
  function summarizeBackup(b) {
    const ds = b.days || {}, keys = Object.keys(ds).sort();
    const wDays = keys.filter((k) => (ds[k].water || 0) > 0);
    const sDays = keys.filter((k) => (ds[k].stands || 0) > 0 || (ds[k].segments || []).length);
    const range = (ks) => (ks.length ? `${fmtDay(ks[0])} – ${fmtDay(ks[ks.length - 1])}` : '');
    const totalL = wDays.reduce((a, k) => a + (ds[k].water || 0), 0) / 1000;
    const totalS = sDays.reduce((a, k) => a + (ds[k].stands || 0), 0);
    const workMs = sDays.reduce((a, k) => a + (ds[k].segments || []).reduce((x, sg) => x + Math.max(0, (sg[1] || 0) - sg[0]), 0), 0);
    const car = b.car || null, cars = car && car.cars ? car.cars : [];
    const fills = cars.reduce((a, c) => a + ((c.fuel || []).length), 0);
    const services = car && car.history ? car.history.length : 0;
    const parts = car && car.items ? car.items.length : 0;
    return {
      water: wDays.length ? { has: true, text: `${wDays.length} day${wDays.length > 1 ? 's' : ''} · ${totalL.toFixed(1)} L total · ${range(wDays)}` } : { has: false, text: 'No water data' },
      stand: sDays.length ? { has: true, text: `${sDays.length} day${sDays.length > 1 ? 's' : ''} · ${totalS} stand-ups · ${fmtDur(workMs)} worked · ${range(sDays)}` } : { has: false, text: 'No stand-up data' },
      car: cars.length ? { has: true, text: `${cars.map((c) => c.name).join(', ')} · ${parts} parts · ${fills} fill-ups · ${services} records · ${(car.checks || []).length} checks · ${Object.keys(b.receipts || {}).length} receipts` } : { has: false, text: 'No car data' },
      rows: keys.filter((k) => (ds[k].water || 0) > 0 || (ds[k].stands || 0) > 0).reverse().slice(0, 30)
        .map((k) => ({ k, water: (ds[k].water || 0) / 1000, stands: ds[k].stands || 0 })),
    };
  }
  const fmtDay = (k) => new Date(k + 'T12:00:00').toLocaleDateString([], { month: 'short', day: 'numeric', year: '2-digit' });
  const fmtStamp = (t) => new Date(t).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  const checks = (opts) => opts.map((o) => `
    <label class="checkrow"><input type="checkbox" data-f="${o.f}" ${o.on ? 'checked' : ''} ${o.disabled ? 'disabled' : ''}/>
      <span><b>${o.label}</b><br><span class="muted small">${o.sub || ''}</span></span></label>`).join('');

  // ---- RESET ----
  function openReset() {
    showSheet(`<div class="sheet-icon">🗑</div><h2>Reset data</h2>
      <p class="muted small">Choose what to delete. A backup is saved to <b>Downloads/Upkeep</b> first, so you can restore it anytime. Settings are kept.</p>
      <div class="checklist">${checks([
        { f: 'all', label: 'Everything', sub: 'Water, stand-ups and car' },
        { f: 'water', label: FEAT_NAME.water, sub: 'Glasses and water history' },
        { f: 'stand', label: FEAT_NAME.stand, sub: 'Stand-ups, work sessions, day off' },
        { f: 'car', label: FEAT_NAME.car, sub: 'Cars, parts, fuel and service history' }])}</div>
      <div class="sheet-btns"><button class="btn primary" id="rsNext">Back up &amp; continue</button><button class="btn ghost" id="rsCancel">Cancel</button></div>`, (body) => {
      const box = (f) => body.querySelector(`[data-f="${f}"]`);
      box('all').onchange = () => ['water', 'stand', 'car'].forEach((f) => { box(f).checked = box('all').checked; });
      ['water', 'stand', 'car'].forEach((f) => { box(f).onchange = () => { box('all').checked = ['water', 'stand', 'car'].every((x) => box(x).checked); }; });
      $('rsCancel').onclick = closeSheet;
      $('rsNext').onclick = async () => {
        const sel = ['water', 'stand', 'car'].filter((f) => box(f).checked);
        if (!sel.length) { toast('Tick at least one'); return; }
        let saved;
        try { saved = await saveRestorePoint('before-reset', true); }
        catch (e) { toast('Backup failed — nothing was deleted (' + (e.message || e) + ')'); return; }
        showSheet(`<div class="sheet-icon">✅</div><h2>Backup saved</h2>
          <p class="small"><b>${saved.where || saved.name}</b></p>
          <p class="muted small">Also kept inside Upkeep under Restore.</p>
          <p>Delete <b>${sel.length === 3 ? 'everything' : sel.map((f) => FEAT_NAME[f]).join(' and ')}</b> now? This can't be undone except by restoring the backup.</p>
          <div class="sheet-btns"><button class="btn danger" id="rsDo">Delete now</button><button class="btn ghost" id="rsNo">Cancel — keep my data</button></div>`, () => {
          $('rsNo').onclick = () => { closeSheet(); toast('Nothing deleted'); };
          $('rsDo').onclick = async () => {
            Object.values(days).forEach((r) => { if (sel.includes('water')) clearFeatureDay(r, 'water'); if (sel.includes('stand')) clearFeatureDay(r, 'stand'); });
            if (sel.length === 3) days = {};
            if (sel.includes('car')) extraData.car = null;
            closeSheet(); await save(); render(); renderSettings(); await reschedule();
            if (Car && $('view-car').classList.contains('active')) Car.render();
            toast('Deleted · backup is in Restore');
          };
        });
      };
    });
  }

  // ---- RESTORE ----
  async function openRestoreList() {
    let items = [];
    try { items = await listRestorePoints(); } catch (_) { }
    showSheet(`<div class="sheet-icon">⟲</div><h2>Restore</h2>
      <p class="muted small">Pick a restore point to preview it. You choose which features to bring back.</p>
      <ul class="carlist rp-list">${items.length ? items.map((it) => {
        const m = it.name.match(/(\d{4}-\d{2}-\d{2})-(\d{2})(\d{2})(\d{2})-([a-z-]+)\.(json|zip)$/);
        const when = m ? fmtStamp(new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}`).getTime()) : fmtStamp(it.mtime);
        return `<li class="caritem" data-rp="${it.name}"><span class="ci-icon">🗂</span><span class="ci-main"><b>${when}</b><span class="muted small">${REASON[m && m[5]] || 'Backup'} · ${/\.zip$/.test(it.name) ? 'ZIP' : 'JSON'} · ${it.size > 1048576 ? (it.size / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(it.size / 1024)) + ' KB'}</span></span><span>›</span></li>`;
      }).join('') : '<li class="muted small">No restore points yet. One is made automatically before every reset and restore.</li>'}</ul>
      <div class="sheet-btns"><button class="btn ghost" id="rpFile">⬆ Upload a backup file…</button><button class="btn ghost" id="rpClose">Close</button></div>`, (body) => {
      $('rpClose').onclick = closeSheet;
      $('rpFile').onclick = async () => {
        if (isNative) {
          try {
            const r = await Widget.importBackup();
            if (r && r.b64) previewRestore(r.b64.startsWith('UEsD') ? { b64: r.b64 } : { text: new TextDecoder().decode(Uint8Array.from(atob(r.b64), (ch) => ch.charCodeAt(0))) }, 'file');
          } catch (e) { toast('Could not open: ' + (e.message || e)); }
        } else $('backupFile').click();
      };
      body.querySelectorAll('[data-rp]').forEach((li) => { li.onclick = async () => { try { previewRestore(await readRestorePoint(li.dataset.rp), li.dataset.rp); } catch (e) { toast('Could not read: ' + (e.message || e)); } }; });
    });
  }

  async function previewRestore(input, source) {
    let b;
    try { b = await parseBackup(input); if (b.app !== 'fitdad' || !b.days) throw new Error('not an Upkeep backup'); }
    catch (e) { toast('Invalid backup: ' + e.message); return; }
    const sm = summarizeBackup(b);
    showSheet(`<div class="sheet-icon">🔍</div><h2>Restore point</h2>
      <p class="small"><b>${b.at ? fmtStamp(b.at) : 'Unknown date'}</b>${b.reason ? ' · ' + (REASON[b.reason] || b.reason) : ''}</p>
      <p class="muted small">Ticked features are replaced with this backup. Unticked ones stay as they are now. Your current data is backed up first.</p>
      <div class="checklist">${checks([
        { f: 'water', label: FEAT_NAME.water, sub: sm.water.text, on: sm.water.has, disabled: !sm.water.has },
        { f: 'stand', label: FEAT_NAME.stand, sub: sm.stand.text, on: sm.stand.has, disabled: !sm.stand.has },
        { f: 'car', label: FEAT_NAME.car, sub: sm.car.text, on: sm.car.has, disabled: !sm.car.has },
        { f: 'settings', label: '⚙️ Settings', sub: 'Goals, intervals, bedtime, features', on: false }])}</div>
      ${sm.rows.length ? `<details class="paste"><summary>View data day by day (${sm.rows.length})</summary>
        <div class="tablewrap"><table class="lb"><thead><tr><th>Day</th><th>💧 L</th><th>🧍</th></tr></thead>
        <tbody>${sm.rows.map((r) => `<tr><td>${fmtDay(r.k)}</td><td>${r.water ? r.water.toFixed(2) : '—'}</td><td>${r.stands || '—'}</td></tr>`).join('')}</tbody></table></div></details>` : ''}
      ${sm.car.has ? `<details class="paste"><summary>View car data</summary>${(b.car.cars || []).map((c) => `<p class="small"><b>${c.name}</b> · ${(c.odo || []).length ? Math.max(...c.odo.map((o) => o.km)).toLocaleString() + ' km' : 'no km'} · ${(c.fuel || []).length} fill-ups</p>`).join('')}
        <ul class="timeline small">${(b.car.history || []).slice(-10).reverse().map((h) => `<li><span>${h.icon || '🔧'} ${h.name}</span><span class="muted">${new Date(h.t).toLocaleDateString()}</span></li>`).join('') || '<li class="muted">No service history</li>'}</ul></details>` : ''}
      <div class="sheet-btns"><button class="btn primary" id="rsGo">Restore selected</button><button class="btn ghost" id="rsBack">Back</button></div>`, (body) => {
      $('rsBack').onclick = openRestoreList;
      $('rsGo').onclick = async () => {
        const sel = [...body.querySelectorAll('[data-f]')].filter((x) => x.checked && !x.disabled).map((x) => x.dataset.f);
        if (!sel.length) { toast('Tick at least one'); return; }
        try { await saveRestorePoint('before-restore', false); } catch (_) { }
        const bd = b.days || {};
        ['water', 'stand'].forEach((f) => {
          if (!sel.includes(f)) return;
          new Set([...Object.keys(days), ...Object.keys(bd)]).forEach((k) => {
            if (!days[k] && !bd[k]) return;
            copyFeatureDay(rec(k), bd[k], f);
          });
        });
        if (sel.includes('car')) { extraData.car = b.car || null; if (Car && b.receipts) await Car.importReceipts(b.receipts); }
        if (sel.includes('settings')) settings = { ...DEFAULTS, ...(b.settings || {}) };
        closeSheet(); await save(); render(); renderSettings(); await reschedule();
        if (Car && $('view-car').classList.contains('active')) Car.render();
        toast(`Restored: ${sel.map((f) => f === 'settings' ? 'Settings' : FEAT_NAME[f]).join(', ')} ✓`);
      };
    });
  }

  // ---------- Boot ----------
  async function boot() {
    wire();
    if (window.UpkeepCar) {
      Car = window.UpkeepCar({ $, toast, fmtTime, pad, root: () => extraData, save, reschedule, showTab, native: isNative ? Widget : null });
    }
    await load();
    autoEndIfNeeded();
    render();
    if (window.UpkeepHealth) {
      Health = window.UpkeepHealth({ $, toast, fmtTime, showSheet, closeSheet, showTab,
        help: (k) => (window.UpkeepHelp ? window.UpkeepHelp.btn(k) : ''),
        native: isNative ? { prefs: Prefs, healthSchedule: () => Widget.healthSchedule({}), scheduleExtra: (o) => Widget.scheduleExtra(o), ocr: (o) => Widget.ocr(o) } : null });
      Health.init();
    }
    if (window.UpkeepHelp) {
      const hasData = Object.values(days).some((r) => (r.log && r.log.length) || r.startedAt) || !!(extraData.car && extraData.car.cars && extraData.car.cars.length);
      window.UpkeepHelp.init({ get: () => ({ seenTour: settings.seenTour, seenNews: settings.seenNews, hasData }),
        set: async (patch) => { Object.assign(settings, patch); await save(); } });
      $('helpAll').onclick = () => window.UpkeepHelp.index();
      $('helpNew').onclick = () => window.UpkeepHelp.whatsNew(0, true);
      $('helpTour').onclick = () => window.UpkeepHelp.tour(0);
    }
    await setupNative();
    await save();
    await reschedule();
    await serial(drainActions);
    tickAgo(); setInterval(tickAgo, 1000);
    // refresh UI every minute (day rollover, next-reminder label)
    setInterval(() => { autoEndIfNeeded(); render(); updateNextLabel(buildNotifications()); }, 60000);
  }

  if (!isNative) window.__fitdad = { openSheet, build: () => buildNotifications() };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
