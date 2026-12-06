'use strict';

/* ============================================================
   Apple Watch / Apple Health bridge (via the Shortcuts app).
   A web app can't read Health directly, so a shortcut named
   "FitTrack Health" reads it and copies a small text block:
     FITTRACK
     date=2026-12-06
     steps=8532
     active=412
     exercise=38
     rhr=58
     weight=54.2
   FitTrack then reads that from the clipboard.
   ============================================================ */

const HEALTH_SHORTCUT = 'FitTrack Health';
const HEALTH_KEYS = ['steps', 'active', 'exercise', 'rhr', 'weight'];
const HEALTH_RANGE = { steps: [1, 200000], active: [1, 10000], exercise: [1, 1440], rhr: [25, 220], weight: [20, 400] };

function healthNum(v, whole) {
  let s = String(v || '');
  if (whole) s = s.replace(/[.,](?=\d{3}\b)/g, ''); // "12.345 steps" in some regions
  s = s.replace(/[\s  '’](?=\d{3}\b)/g, '').replace(/,(?=\d{3}\b)/g, '');
  s = s.replace(',', '.');
  const m = s.match(/-?\d+(\.\d+)?/);
  return m ? parseFloat(m[0]) : 0;
}

function healthDate(v) {
  const s = String(v || '').trim();
  let m = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${pad(+m[2])}-${pad(+m[3])}`;
  const t = Date.parse(s);
  return s && Number.isFinite(t) ? dateKey(new Date(t)) : null;
}

// Returns { date, values } or null if the text isn't FitTrack Health data.
function parseHealthText(txt) {
  if (!txt || !/(steps|active|exercise|rhr|weight)\s*[=:]/i.test(txt)) return null;
  const raw = {};
  const re = /\b(date|steps|active|exercise|rhr|weight)\s*[=:]\s*([^\n|;]*)/gi;
  let m;
  while ((m = re.exec(txt))) raw[m[1].toLowerCase()] = m[2].trim();
  const date = healthDate(raw.date) || dateKey();
  const values = {};
  for (const k of HEALTH_KEYS) {
    if (raw[k] == null) continue;
    let n = healthNum(raw[k], k === 'steps');
    if (k === 'active' && /kj/i.test(raw[k])) n /= 4.184;
    if (k === 'weight') {
      const kg = /lb/i.test(raw[k]) ? n * 0.453592 : n; // Health gives kg or lb
      n = state.settings.unit === 'lb' ? kg / 0.453592 : kg;
      n = round1(n);
      const [lo, hi] = HEALTH_RANGE.weight;
      if (kg < lo || kg > hi) continue;
    } else {
      n = Math.round(n);
      const [lo, hi] = HEALTH_RANGE[k];
      if (n < lo || n > hi) continue; // 0 / empty = phone was locked or no data
    }
    values[k] = n;
  }
  return { date, values };
}

function importHealth(txt) {
  const p = parseHealthText(txt);
  if (!p) return { error: 'That isn’t FitTrack Health data. Run the “FitTrack Health” shortcut first, then paste.' };
  if (!Object.keys(p.values).length) return { error: 'The shortcut found no Health data. Your iPhone must be unlocked when it runs. Try ⌚ Sync again.' };
  state.health = state.health || {};
  const prev = state.health[p.date] || {};
  const { weight, ...rest } = p.values;
  state.health[p.date] = { ...prev, ...rest, syncedAt: new Date().toISOString() };
  if (weight) {
    state.weights = state.weights.filter((w) => w.date !== p.date);
    state.weights.push({ date: p.date, value: weight });
  }
  // Keep about 3 months
  const cutoff = dateKey(addDays(new Date(), -100));
  Object.keys(state.health).forEach((k) => { if (k < cutoff) delete state.health[k]; });
  state.healthPendingAt = null;
  save();
  return p;
}

function healthSummary(v, weight) {
  const parts = [];
  if (v.steps) parts.push(`${v.steps.toLocaleString()} steps`);
  if (v.active) parts.push(`${v.active} active kcal`);
  if (v.exercise) parts.push(`${v.exercise} min exercise`);
  if (v.rhr) parts.push(`resting HR ${v.rhr}`);
  if (weight) parts.push(`${weight} ${state.settings.unit}`);
  return parts.join(' · ');
}

// 7-day average active calories from complete days (today excluded, it's partial).
function healthActivity() {
  if (!state.settings.useWatchActivity) return null;
  const days = [...Array(7)].map((_, i) => dateKey(addDays(new Date(), -(i + 1))))
    .map((k) => (state.health || {})[k]).filter((d) => d && d.active > 0);
  if (days.length < 3) return null;
  return { avg: Math.round(days.reduce((a, d) => a + d.active, 0) / days.length), days: days.length };
}

function hasHealth() { return Object.keys(state.health || {}).length > 0; }
function healthPending() { return state.healthPendingAt && Date.now() - state.healthPendingAt < 15 * 60000; }

// ---------- UI ----------
function healthTodayCard() {
  if (!hasHealth() && !healthPending()) return '';
  const k = Object.keys(state.health || {}).sort().pop();
  const d = k ? state.health[k] : null;
  const label = !k ? '' : k === dateKey() ? 'Today' : k === dateKey(addDays(new Date(), -1)) ? 'Yesterday' : fmtDate(parseKey(k));
  return `<div class="card">
    <div class="row between"><h2 style="margin:0">⌚ Apple Watch${label ? ` <span class="pill">${label}</span>` : ''}</h2>
      <button class="btn-sm" data-action="health-sync">Sync</button></div>
    ${healthPending() ? `<button class="btn-primary btn-block" data-action="health-paste" style="margin-top:10px">📋 Tap to bring in your Watch data</button>` : ''}
    ${d ? `<div class="grid2" style="margin-top:10px">
      <div class="stat" style="background:var(--card2)"><div class="label">Steps</div><div class="value">${d.steps ? d.steps.toLocaleString() : '—'}</div></div>
      <div class="stat" style="background:var(--card2)"><div class="label">Active calories</div><div class="value">${d.active || '—'} <small>kcal</small></div></div>
      <div class="stat" style="background:var(--card2)"><div class="label">Exercise</div><div class="value">${d.exercise || '—'} <small>min</small></div></div>
      <div class="stat" style="background:var(--card2)"><div class="label">Resting HR</div><div class="value">${d.rhr || '—'} <small>bpm</small></div></div>
    </div>
    <div class="row between" style="margin-top:6px"><span class="muted small">Synced ${fmtTime(d.syncedAt)}</span>${healthPending() ? '' : '<button class="btn-ghost btn-sm" data-action="health-paste">📋 Paste</button>'}</div>` : ''}
  </div>`;
}

function healthSettingsCard() {
  const k = Object.keys(state.health || {}).sort().pop();
  const act = healthActivity();
  return `<div class="card">
    <h2>⌚ Apple Watch & Health</h2>
    <p class="muted small" style="margin-top:0">${k ? `Last synced: <b style="color:var(--text)">${fmtDate(parseKey(k))}</b>, ${fmtTime(state.health[k].syncedAt)}.` : 'Not connected yet. Set up the shortcut below once (about 5 minutes).'}${act ? ` Calorie target uses your Watch: avg ${act.avg} active kcal/day over ${act.days} days.` : ''}</p>
    <div class="grid2">
      <button class="btn-primary" data-action="health-sync">⌚ Sync now</button>
      <button data-action="health-paste">📋 Paste data</button>
    </div>
    <label class="row" style="margin-top:10px;color:var(--text)"><input type="checkbox" data-setting-bool="useWatchActivity" ${state.settings.useWatchActivity ? 'checked' : ''} style="width:auto"> Use my Watch activity for my calorie target</label>
    <p class="muted small" style="margin:2px 0 0">Needs 3+ synced days. Replaces the activity-level guess with your real average.</p>
    <details style="margin-top:10px"><summary><b>1. Build the shortcut (once)</b></summary>
      <ol class="steps">
        <li>Open <b>Shortcuts</b> → <b>＋</b>. Name it exactly <span class="pill">${HEALTH_SHORTCUT}</span>.</li>
        <li>Add <b>Find Health Samples</b>: Type <b>Steps</b>, add filter <b>Start Date is today</b>. Then add <b>Calculate Statistics</b> → <b>Sum</b>.</li>
        <li>Repeat step 2 for <b>Active Energy</b> and <b>Exercise Minutes</b> (both <b>Sum</b>).</li>
        <li>Add <b>Find Health Samples</b>: Type <b>Resting Heart Rate</b>, Sort by <b>Start Date</b>, <b>Latest First</b>, Limit <b>1</b>. Do the same for <b>Weight</b> (optional).</li>
        <li>Add a <b>Text</b> action and type exactly this, inserting each result as a variable (tap above the keyboard to pick it):
          <pre class="small" style="background:var(--bg);padding:8px;border-radius:8px;white-space:pre-wrap;color:var(--text)">FITTRACK
date=<i>Current Date</i>
steps=<i>Statistics</i>
active=<i>Statistics 2</i>
exercise=<i>Statistics 3</i>
rhr=<i>Health Samples (resting HR)</i>
weight=<i>Health Samples (weight)</i></pre>
          Tap the <i>Current Date</i> variable → Date Format <b>Custom</b> → <span class="pill">yyyy-MM-dd</span>.</li>
        <li>Add <b>Copy to Clipboard</b>. Optionally add <b>Show Notification</b> “Watch data ready for FitTrack”.</li>
        <li>Run it once and tap <b>Allow</b> when it asks for Health access.</li>
      </ol>
    </details>
    <details style="margin-top:6px"><summary><b>2. Make it run every day (optional)</b></summary>
      <ol class="steps">
        <li>Shortcuts → <b>Automation</b> → <b>＋</b> → <b>Time of Day</b>, e.g. 9:30 PM, <b>Daily</b>.</li>
        <li>Choose <b>Run Immediately</b>, turn off <b>Notify When Run</b> if you like, then pick <b>${HEALTH_SHORTCUT}</b>.</li>
        <li>It runs in the background. Next time you open FitTrack, tap <b>📋 Paste</b> on the Watch card.</li>
      </ol>
      <p class="muted small">Health can only be read while your iPhone is unlocked. If it ran while locked, FitTrack ignores the empty result instead of saving zeros.</p>
    </details>
  </div>`;
}

function healthProgressCards() {
  if (!hasHealth()) return '';
  const days = [...Array(7)].map((_, i) => { const k = dateKey(addDays(new Date(), i - 6)); return { k, ...((state.health || {})[k] || {}) }; });
  const lbl = (k) => fmtDate(parseKey(k), { weekday: 'narrow' });
  return `<div class="card"><h2>⌚ Steps, last 7 days</h2>${barChart(days.map((d) => ({ label: lbl(d.k), value: d.steps || 0 })), 0)}</div>
    <div class="card"><h2>⌚ Active calories, last 7 days</h2>${barChart(days.map((d) => ({ label: lbl(d.k), value: d.active || 0 })), 0)}</div>`;
}

function healthContext() {
  if (!hasHealth()) return undefined;
  return Object.keys(state.health).sort().slice(-7).map((k) => {
    const d = state.health[k];
    return { date: k, steps: d.steps, active_kcal: d.active, exercise_min: d.exercise, resting_hr: d.rhr };
  });
}

function healthPasteSheet(msg) {
  openSheet(`
    <h2>Paste Watch data</h2>
    ${msg ? `<p class="small" style="color:var(--warn)">${esc(msg)}</p>` : ''}
    <p class="muted small">Run the “${HEALTH_SHORTCUT}” shortcut, then long-press the box below and tap <b>Paste</b>.</p>
    <textarea id="health-text" placeholder="FITTRACK&#10;steps=…"></textarea>
    <button class="btn-primary btn-block" id="health-save" style="margin-top:10px">Save</button>`, (sheet) => {
    $('#health-save', sheet).addEventListener('click', () => {
      const r = importHealth($('#health-text', sheet).value);
      if (r.error) { toast(r.error); return; }
      closeSheet(); render(); toast(`⌚ ${healthSummary(r.values, r.values.weight)}`);
    });
  });
}

Object.assign(ACTIONS, {
  'health-sync': () => {
    state.healthPendingAt = Date.now();
    save();
    location.href = `shortcuts://run-shortcut?name=${encodeURIComponent(HEALTH_SHORTCUT)}`;
  },
  'health-paste': async () => {
    let txt = '';
    try {
      if (!navigator.clipboard || !navigator.clipboard.readText) throw new Error('no clipboard');
      txt = await navigator.clipboard.readText();
    } catch {
      return healthPasteSheet();
    }
    const r = importHealth(txt);
    if (r.error) return healthPasteSheet(r.error);
    render();
    toast(`⌚ ${healthSummary(r.values, r.values.weight)}`);
  },
});
