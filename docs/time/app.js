// TimeTrack: see where your time goes. All data stays on this device (localStorage).
'use strict';

const APP_VERSION = '1.0';
const KEY = 'timetrack:v1';
const HOUR = 3600e3, DAY = 24 * HOUR;
const MAX_APP_SESSION = 3 * HOUR; // an app "open" without a "close" is capped at this

// ---------- categories ----------
const BUILTIN = [
  { id: 'cooking',  name: 'Cooking',   emoji: '🍳', color: '#f97316', group: 'activity' },
  { id: 'meals',    name: 'Meals',     emoji: '🍽️', color: '#facc15', group: 'activity' },
  { id: 'groceries',name: 'Groceries', emoji: '🛒', color: '#a3e635', group: 'activity' },
  { id: 'friends',  name: 'Friends',   emoji: '🧑‍🤝‍🧑', color: '#ec4899', group: 'activity' },
  { id: 'family',   name: 'Family',    emoji: '👨‍👩‍👧', color: '#c084fc', group: 'activity' },
  { id: 'work',     name: 'Work',      emoji: '💼', color: '#3b82f6', group: 'activity' },
  { id: 'meetings', name: 'Meetings',  emoji: '🗓️', color: '#06b6d4', group: 'activity' },
  { id: 'study',    name: 'Study',     emoji: '📚', color: '#22c55e', group: 'activity' },
  { id: 'commute',  name: 'Commute',   emoji: '🚗', color: '#eab308', group: 'activity' },
  { id: 'other',    name: 'Other',     emoji: '✨', color: '#94a3b8', group: 'activity' },
  { id: 'calls',    name: 'Calls',     emoji: '📞', color: '#14b8a6', group: 'phone' },
  { id: 'instagram',name: 'Instagram', emoji: '📸', color: '#e1306c', group: 'phone' },
  { id: 'youtube',  name: 'YouTube',   emoji: '▶️', color: '#ef4444', group: 'phone' },
  { id: 'whatsapp', name: 'WhatsApp',  emoji: '💬', color: '#25d366', group: 'phone' },
];
const PALETTE = ['#f59e0b', '#10b981', '#8b5cf6', '#0ea5e9', '#f43f5e', '#84cc16', '#d946ef', '#64748b', '#fb7185', '#2dd4bf'];

// ---------- state ----------
let state = load();
let tab = 'today';
let dayOffset = 0;   // 0 = today, -1 = yesterday ...
let weekOffset = 0;  // 0 = last 7 days ending today
let weekGroup = 'activity';

function load() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY));
    if (s && Array.isArray(s.entries)) return Object.assign(blank(), s);
  } catch (e) { /* fall through */ }
  return blank();
}
function blank() { return { entries: [], running: null, customCats: [], deletedKeys: [], lastAppImport: null, lastCallImport: null }; }
function save() {
  try { localStorage.setItem(KEY, JSON.stringify(state)); }
  catch (e) { toast('Storage is full. Export a backup from More, then remove old data.'); }
}

function cats() { return BUILTIN.concat(state.customCats); }
function cat(id) { return cats().find((c) => c.id === id) || { id, name: id, emoji: '•', color: '#64748b', group: 'activity' }; }
function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }

// ---------- helpers ----------
const $ = (s) => document.querySelector(s);
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function startOfDay(t) { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); }
function addDays(t, n) { const d = new Date(t); d.setDate(d.getDate() + n); return d.getTime(); }
function selectedDay() { return addDays(startOfDay(Date.now()), dayOffset); }
function fmtDur(ms) {
  const m = Math.round(ms / 60000);
  if (ms > 0 && m < 1) return '<1m';
  const h = Math.floor(m / 60), mm = m % 60;
  return h ? `${h}h ${String(mm).padStart(2, '0')}m` : `${mm}m`;
}
function fmtClock(ms) {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0');
}
function fmtTime(t) { return new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); }
function dayTitle(t) {
  const today = startOfDay(Date.now());
  if (t === today) return 'Today';
  if (t === addDays(today, -1)) return 'Yesterday';
  return new Date(t).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
}
function dateInput(t) { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
function timeInput(t) { const d = new Date(t); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; }
function toast(msg, ms = 3200) {
  const el = $('#toast'); el.textContent = msg; el.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => (el.hidden = true), ms);
}

// All entries, plus the running timer as a live entry.
function allEntries() {
  const list = state.entries.slice();
  if (state.running) list.push({ id: '__running', cat: state.running.cat, start: state.running.start, end: Date.now(), src: 'timer', running: true });
  return list;
}
// Time per category inside [a, b)
function totals(a, b, group) {
  const out = {};
  for (const e of allEntries()) {
    const c = cat(e.cat);
    if (group && c.group !== group) continue;
    const ov = Math.min(e.end, b) - Math.max(e.start, a);
    if (ov > 0) out[e.cat] = (out[e.cat] || 0) + ov;
  }
  return out;
}
function sum(obj) { return Object.values(obj).reduce((x, y) => x + y, 0); }

// ---------- timer ----------
function startTimer(catId) {
  const now = Date.now();
  if (state.running) {
    const was = state.running.cat;
    stopTimer(false);
    if (was === catId) { save(); render(); return; } // tapping the running one just stops it
  }
  state.running = { cat: catId, start: now };
  save(); render();
}
function stopTimer(rerender = true) {
  const r = state.running; if (!r) return;
  const end = Date.now();
  if (end - r.start >= 30e3) state.entries.push({ id: uid(), cat: r.cat, start: r.start, end, src: 'timer', note: '' });
  else toast('Timer was under 30 seconds, so it was not saved.');
  state.running = null;
  if (rerender) { save(); render(); }
}

// ---------- parsing: Shortcuts app log ----------
// Lines look like: 2026-12-06T21:14:03+05:30 | Instagram | open
function parseWhen(s) {
  s = s.trim();
  let t = Date.parse(s);
  if (!isNaN(t)) return t;
  // "2026-12-06 21:14(:03)" without timezone -> local time
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)).getTime();
  t = Date.parse(s.replace(' at ', ' '));
  return t;
}
function parseAppLog(text, now = Date.now()) {
  const events = [];
  let bad = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split('|').map((x) => x.trim());
    if (parts.length < 3) { bad++; continue; }
    const t = parseWhen(parts[0]);
    const act = parts[2].toLowerCase();
    const type = act.startsWith('open') ? 'open' : act.startsWith('clos') ? 'close' : null;
    if (isNaN(t) || !type || !parts[1]) { bad++; continue; }
    events.push({ t, app: parts[1], type });
  }
  events.sort((a, b) => a.t - b.t || (a.type === 'close' ? -1 : 1));
  const sessions = [];
  let cur = null;
  const push = (s, end) => { if (end - s.start >= 3000) sessions.push({ app: s.app, start: s.start, end }); };
  for (const e of events) {
    const same = cur && cur.app.toLowerCase() === e.app.toLowerCase();
    if (e.type === 'open') {
      if (same && e.t - cur.start < 2000) continue; // duplicate trigger
      if (cur) push(cur, Math.min(e.t, cur.start + MAX_APP_SESSION)); // missed "close": end at next open
      cur = { app: e.app, start: e.t };
    } else if (same) {
      push(cur, Math.min(e.t, cur.start + MAX_APP_SESSION));
      cur = null;
    }
  }
  // An app still open at the end of the log is picked up on a later import, once its "close" is logged.
  if (cur && now - cur.start > MAX_APP_SESSION) push(cur, cur.start + MAX_APP_SESSION);
  return { sessions, bad, events: events.length };
}
function appCatId(appName) {
  const n = appName.trim().toLowerCase();
  const found = cats().find((c) => c.group === 'phone' && c.name.toLowerCase() === n);
  if (found) return found.id;
  const id = 'app_' + n.replace(/[^a-z0-9]+/g, '_');
  state.customCats.push({ id, name: appName.trim(), emoji: '📱', color: PALETTE[state.customCats.length % PALETTE.length], group: 'phone' });
  return id;
}
function importAppLog(text) {
  const { sessions, bad, events } = parseAppLog(text);
  if (!events) { toast('No app events found in that file. Check the format in the setup guide.', 5000); return; }
  const have = new Set(state.entries.map((e) => e.key).filter(Boolean).concat(state.deletedKeys));
  let added = 0, dup = 0;
  for (const s of sessions) {
    const key = `app:${s.app.toLowerCase()}:${s.start}`;
    if (have.has(key)) { dup++; continue; }
    state.entries.push({ id: uid(), cat: appCatId(s.app), start: s.start, end: s.end, src: 'app', key, note: '' });
    have.add(key); added++;
  }
  state.lastAppImport = Date.now();
  save(); render();
  toast(`Added ${added} app session${added === 1 ? '' : 's'}` + (dup ? `, ${dup} already imported` : '') + (bad ? `. Skipped ${bad} unreadable line${bad === 1 ? '' : 's'}.` : '.'), 5000);
}

// ---------- parsing: calls CSV (from tools/export_iphone_calls.py) ----------
function parseCSV(text) {
  const rows = []; let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; }
      else f += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(f); rows.push(row); row = []; f = '';
    } else f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim()));
}
function importCalls(text) {
  const rows = parseCSV(text.replace(/^﻿/, ''));
  if (!rows.length) { toast('That file is empty.'); return; }
  const head = rows[0].map((h) => h.trim().toLowerCase());
  const col = (n) => head.indexOf(n);
  const iStart = col('start'), iDur = col('duration_sec');
  if (iStart < 0 || iDur < 0) { toast('This does not look like the calls file from the Windows script (missing start / duration_sec columns).', 6000); return; }
  const iDir = col('direction'), iNum = col('number'), iName = col('name'), iSvc = col('service');
  const have = new Set(state.entries.map((e) => e.key).filter(Boolean).concat(state.deletedKeys));
  let added = 0, dup = 0, missed = 0;
  for (const r of rows.slice(1)) {
    const start = Date.parse(r[iStart]);
    const dur = parseFloat(r[iDur]);
    if (isNaN(start) || isNaN(dur)) continue;
    if (dur < 1) { missed++; continue; }
    const num = iNum >= 0 ? r[iNum] : '';
    const key = `call:${start}:${num}`;
    if (have.has(key)) { dup++; continue; }
    const dir = iDir >= 0 ? r[iDir] : '';
    const who = (iName >= 0 && r[iName]) || num || 'Unknown';
    const svc = iSvc >= 0 ? r[iSvc] : '';
    const note = `${dir === 'outgoing' ? '↗' : dir === 'incoming' ? '↙' : ''} ${who}${svc && svc !== 'Phone' ? ' · ' + svc : ''}`.trim();
    state.entries.push({ id: uid(), cat: 'calls', start, end: start + dur * 1000, src: 'call', key, note });
    have.add(key); added++;
  }
  state.lastCallImport = Date.now();
  save(); render();
  toast(`Added ${added} call${added === 1 ? '' : 's'}` + (dup ? `, ${dup} already imported` : '') + (missed ? `, skipped ${missed} missed/unanswered` : '') + '.', 5000);
}

// ---------- rendering ----------
function render() {
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  const showNav = tab === 'today' || tab === 'week';
  $('#prev-day').style.visibility = $('#next-day').style.visibility = showNav ? 'visible' : 'hidden';
  if (tab === 'today') {
    $('#title').textContent = dayTitle(selectedDay());
    $('#next-day').disabled = dayOffset >= 0;
    $('#view').innerHTML = renderDay();
  } else if (tab === 'week') {
    const end = addDays(startOfDay(Date.now()), weekOffset * 7);
    $('#title').textContent = weekOffset === 0 ? 'Last 7 days' : `${new Date(addDays(end, -6)).toLocaleDateString([], { day: 'numeric', month: 'short' })} – ${new Date(end).toLocaleDateString([], { day: 'numeric', month: 'short' })}`;
    $('#next-day').disabled = weekOffset >= 0;
    $('#view').innerHTML = renderWeek();
  } else if (tab === 'import') {
    $('#title').textContent = 'Import';
    $('#view').innerHTML = renderImport();
  } else {
    $('#title').textContent = 'More';
    $('#view').innerHTML = renderMore();
  }
}

function renderRunning() {
  const r = state.running; if (!r) return '';
  const c = cat(r.cat);
  const long = Date.now() - r.start > 12 * HOUR;
  return `<div class="card running" style="--c:${c.color}">
    <div class="emoji">${c.emoji}</div>
    <div class="spacer"><div class="muted small">${esc(c.name)} · since ${fmtTime(r.start)}</div>
      <div class="big" id="run-elapsed">${fmtClock(Date.now() - r.start)}</div>
      ${long ? '<div class="small" style="color:var(--danger)">Still going? You can stop it and fix the end time.</div>' : ''}</div>
    <button class="btn primary" data-act="stop">Stop</button>
  </div>`;
}

function legendRows(t, total) {
  return Object.entries(t).sort((a, b) => b[1] - a[1]).map(([id, ms]) => {
    const c = cat(id);
    return `<div><span class="dot" style="background:${c.color}"></span>${c.emoji} ${esc(c.name)}</div><div class="muted">${total ? Math.round(ms / total * 100) : 0}%</div><div class="n"><b>${fmtDur(ms)}</b></div>`;
  }).join('');
}
function bar(t, total, scale) {
  return Object.entries(t).sort((a, b) => b[1] - a[1]).map(([id, ms]) => `<div style="width:${ms / scale * 100}%;background:${cat(id).color}"></div>`).join('');
}
function timeline(a, group, cls = '') {
  const segs = allEntries().filter((e) => cat(e.cat).group === group && e.end > a && e.start < a + DAY).map((e) => {
    const s = Math.max(e.start, a), en = Math.min(e.end, a + DAY);
    return `<div style="left:${(s - a) / DAY * 100}%;width:${(en - s) / DAY * 100}%;background:${cat(e.cat).color}"></div>`;
  }).join('');
  return `<div class="tl ${cls}">${segs}</div>`;
}

function renderDay() {
  const a = selectedDay(), b = a + DAY;
  const isToday = dayOffset === 0;
  const act = totals(a, b, 'activity'), ph = totals(a, b, 'phone');
  const actTot = sum(act), phTot = sum(ph);
  const elapsed = isToday ? Date.now() - a : DAY;

  let html = '';
  if (isToday) {
    html += renderRunning();
    html += `<div class="card"><h2>What are you doing now?</h2><div class="grid">` +
      cats().filter((c) => c.group === 'activity' && !c.hidden).map((c) =>
        `<button class="act ${state.running && state.running.cat === c.id ? 'on' : ''}" style="--c:${c.color}" data-act="start" data-cat="${c.id}"><span class="e">${c.emoji}</span>${esc(c.name)}</button>`
      ).join('') + `</div>
      <button class="btn block" data-act="add">＋ Add something you already did</button></div>`;
  } else {
    html += `<div class="card"><button class="btn block" style="margin:0" data-act="add">＋ Add an activity to this day</button></div>`;
  }

  html += `<div class="card"><h2>Activities <span class="muted small">· ${fmtDur(actTot)} tracked of ${fmtDur(elapsed)}</span></h2>
    <div class="daybar">${bar(act, actTot, elapsed)}</div>
    ${actTot ? `<div class="legend">${legendRows(act, actTot)}</div>` : '<div class="muted small">Nothing yet. Tap an activity above to start a timer.</div>'}</div>`;

  html += `<div class="card"><h2>Phone <span class="muted small">· ${fmtDur(phTot)}</span></h2>
    ${phTot ? `<div class="daybar">${bar(ph, phTot, phTot)}</div><div class="legend">${legendRows(ph, phTot)}</div>` :
      `<div class="muted small">No app or call time for this day. Import your Shortcuts log and calls on the Import tab.</div>`}</div>`;

  html += `<div class="card"><h2>Timeline</h2>
    <div class="small muted">Activities</div>${timeline(a, 'activity')}
    <div class="small muted" style="margin-top:6px">Phone</div>${timeline(a, 'phone', 'apps')}
    <div class="tlticks"><span>12am</span><span>6am</span><span>12pm</span><span>6pm</span><span>12am</span></div></div>`;

  // Entry list: activities and calls one by one; app sessions grouped per app.
  const dayEntries = state.entries.filter((e) => e.end > a && e.start < b).sort((x, y) => x.start - y.start);
  const appGroups = {};
  const rows = [];
  for (const e of dayEntries) {
    if (e.src === 'app') { (appGroups[e.cat] = appGroups[e.cat] || []).push(e); continue; }
    const c = cat(e.cat);
    rows.push(`<div class="entry" data-act="edit" data-id="${e.id}"><div class="e">${c.emoji}</div>
      <div class="info"><div>${esc(c.name)}${e.src === 'call' ? '<span class="tag">imported</span>' : ''}</div>
      <div class="note">${fmtTime(e.start)} – ${fmtTime(e.end)}${e.note ? ' · ' + esc(e.note) : ''}</div></div>
      <div class="dur">${fmtDur(e.end - e.start)}</div></div>`);
  }
  for (const [id, list] of Object.entries(appGroups)) {
    const c = cat(id);
    const ms = list.reduce((s, e) => s + Math.min(e.end, b) - Math.max(e.start, a), 0);
    rows.push(`<div class="entry" data-act="appsessions" data-cat="${id}"><div class="e">${c.emoji}</div>
      <div class="info"><div>${esc(c.name)}<span class="tag">app</span></div>
      <div class="note">Opened ${list.length} time${list.length === 1 ? '' : 's'} · tap for details</div></div>
      <div class="dur">${fmtDur(ms)}</div></div>`);
  }
  html += `<div class="card"><h2>Entries</h2>${rows.length ? rows.join('') : '<div class="muted small">No entries.</div>'}</div>`;
  return html;
}

function renderWeek() {
  const end = addDays(startOfDay(Date.now()), weekOffset * 7) + DAY;
  const start = addDays(end, -7);
  const days = [];
  for (let i = 0; i < 7; i++) {
    const a = addDays(start, i);
    days.push({ a, t: totals(a, addDays(a, 1), weekGroup) });
  }
  const max = Math.max(HOUR, ...days.map((d) => sum(d.t)));
  const cols = days.map((d) => {
    const tot = sum(d.t);
    const segs = Object.entries(d.t).map(([id, ms]) => `<div style="height:${ms / max * 100}%;background:${cat(id).color}"></div>`).join('');
    return `<div class="col"><div class="tot">${tot ? (tot / HOUR).toFixed(1) + 'h' : ''}</div>
      <div class="stack" style="flex:none;height:${tot / max * 140}px">${segs}</div>
      <div class="lbl">${new Date(d.a).toLocaleDateString([], { weekday: 'narrow' })}</div></div>`;
  }).join('');

  const wk = totals(start, end, weekGroup);
  const prev = totals(addDays(start, -7), start, weekGroup);
  const ids = Array.from(new Set(Object.keys(wk).concat(Object.keys(prev)))).sort((x, y) => (wk[y] || 0) - (wk[x] || 0));
  const rows = ids.map((id) => {
    const c = cat(id), now = wk[id] || 0, was = prev[id] || 0;
    const diff = now - was;
    const d = Math.abs(diff) < 60e3 ? '<span class="muted">same</span>' : `<span style="color:${diff > 0 ? '#4ade80' : '#f87171'}">${diff > 0 ? '▲' : '▼'} ${fmtDur(Math.abs(diff))}</span>`;
    return `<tr><td><span class="dot" style="background:${c.color}"></span>${c.emoji} ${esc(c.name)}</td>
      <td class="n"><b>${fmtDur(now)}</b></td><td class="n muted">${fmtDur(now / 7)}/day</td><td class="n small">${d}</td></tr>`;
  }).join('');

  return `<div class="card"><div class="row">
      <button class="btn ${weekGroup === 'activity' ? 'primary' : ''}" data-act="group" data-g="activity">Activities</button>
      <button class="btn ${weekGroup === 'phone' ? 'primary' : ''}" data-act="group" data-g="phone">Phone</button></div>
    <div class="week">${cols}</div></div>
    <div class="card"><h2>Totals <span class="muted small">· ${fmtDur(sum(wk))} this week, compared with the week before</span></h2>
    ${rows ? `<table class="sum">${rows}</table>` : '<div class="muted small">Nothing tracked in these 7 days.</div>'}</div>`;
}

function ago(t) { return t ? new Date(t).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }) : 'never'; }

function renderImport() {
  const scriptUrl = new URL('tools/export_iphone_calls.py', location.href).href;
  return `
  <div class="card"><h2>📱 App time (Instagram, YouTube, WhatsApp)</h2>
    <p class="small muted">Your Shortcuts automations write each app open/close to <code>timelog.txt</code>. Import it once a day. Importing the same file again is safe: nothing is counted twice.</p>
    <label class="btn primary block" style="text-align:center">Import timelog.txt<input type="file" id="applog-file" accept=".txt,text/plain" hidden></label>
    <button class="btn block" data-act="paste-applog">Paste log text instead</button>
    <p class="small muted">Last import: ${ago(state.lastAppImport)}</p>
    <details><summary>One-time setup on your iPhone (about 15 minutes)</summary>
      <p class="small">You need 6 automations: one when each app <b>opens</b> and one when it <b>closes</b>. Here is the first one, for Instagram opening:</p>
      <ol class="steps small">
        <li>Open the <b>Shortcuts</b> app and go to the <b>Automation</b> tab.</li>
        <li>Tap <b>＋</b> (or <b>New Automation</b>), then choose <b>App</b>.</li>
        <li>Tap <b>Choose</b>, pick <b>Instagram</b>, tap Done. Make sure only <b>Is Opened</b> is ticked.</li>
        <li>Choose <b>Run Immediately</b> and turn <b>Notify When Run</b> off. Tap <b>Next</b>.</li>
        <li>Tap <b>New Blank Automation</b>, then search for and add the action <b>Append to Text File</b>.</li>
        <li>Tap the text field. Tap <b>Current Date</b> in the bar above the keyboard (under Variables if you don't see it). Then type exactly: <code> | Instagram | open</code></li>
        <li>Tap the blue <b>Current Date</b> you just added, set <b>Date Format</b> to <b>ISO 8601</b> and turn on <b>Include ISO 8601 Time</b>.</li>
        <li>Expand the action (the arrow) and set the file path to <code>timelog.txt</code>. Keep <b>Make New Line</b> on. Tap <b>Done</b>.</li>
      </ol>
      <p class="small">Repeat for <b>Is Closed</b> with <code> | Instagram | close</code>, then the same two for <b>YouTube</b> and <b>WhatsApp</b>. Each line in the file should look like:<br><code>2026-12-06T21:14:03+05:30 | Instagram | open</code></p>
      <p class="small">To import: tap <b>Import timelog.txt</b> above → <b>Browse</b> → <b>iCloud Drive</b> → <b>Shortcuts</b> → <b>timelog.txt</b>. To track another app later, add two more automations with its name; it shows up here on its own.</p>
      <p class="small muted">Tip: open and close Instagram once, then import, to check the setup works before doing the other apps.</p>
    </details>
  </div>

  <div class="card"><h2>📞 Phone calls</h2>
    <p class="small muted">iPhones can't share call history with apps. The way round it is your Windows laptop: it reads the calls from an iPhone backup and saves them as <code>iphone_calls.csv</code>, which you import here.</p>
    <label class="btn primary block" style="text-align:center">Import iphone_calls.csv<input type="file" id="calls-file" accept=".csv,text/csv,text/plain" hidden></label>
    <button class="btn block" data-act="add" data-cat="calls">＋ Add a call by hand</button>
    <p class="small muted">Last import: ${ago(state.lastCallImport)}</p>
    <details><summary>Setup on your Windows laptop</summary>
      <ol class="steps small">
        <li>Install <b>Python</b> from the Microsoft Store (search "Python 3.12" or newer).</li>
        <li>Install the <b>Apple Devices</b> app (or iTunes) from the Microsoft Store.</li>
        <li>Plug in your iPhone, open Apple Devices, choose <b>Back up all of the data on your iPhone to this computer</b>, tick <b>Encrypt local backup</b> and pick a password. <b>Remember it.</b> Apple only includes call history in encrypted backups. Then click <b>Back Up Now</b>.</li>
        <li>On the laptop, download the script:<br><code style="word-break:break-all">${esc(scriptUrl)}</code></li>
        <li>Open <b>Command Prompt</b> and run once: <code>py -m pip install iphone_backup_decrypt</code></li>
        <li>Then, in the folder with the script, run: <code>py export_iphone_calls.py</code> and type your backup password. It saves <code>iphone_calls.csv</code> on your Desktop.</li>
        <li>Get the file onto your iPhone (email it to yourself, or save it to iCloud Drive/OneDrive), then tap <b>Import iphone_calls.csv</b> above.</li>
      </ol>
      <p class="small muted">Do this as often as you like, for example weekly. Calls are never imported twice. Missed calls are skipped. WhatsApp and FaceTime calls are included when iOS lists them in your call history.</p>
    </details>
  </div>`;
}

function renderMore() {
  const custom = state.customCats.filter((c) => c.group === 'activity');
  const used = (localStorage.getItem(KEY) || '').length;
  return `<div class="card"><h2>Activities</h2>
    <p class="small muted">Add your own activities (for example Gym, Reading, Chores).</p>
    ${custom.map((c) => `<div class="entry"><div class="e">${c.emoji}</div><div class="info">${esc(c.name)}</div><button class="btn danger" data-act="delcat" data-cat="${c.id}">Remove</button></div>`).join('')}
    <div class="row" style="margin-top:8px"><input type="text" id="newcat-emoji" placeholder="😀" style="width:60px;text-align:center" maxlength="4">
      <input type="text" id="newcat-name" placeholder="Activity name"><button class="btn primary" data-act="addcat">Add</button></div>
  </div>
  <div class="card"><h2>Backup</h2>
    <p class="small muted">Your data lives only on this phone, in this app. Export a backup now and then. ${state.entries.length} entries, ${(used / 1024).toFixed(0)} KB used.</p>
    <button class="btn block" data-act="export">Export backup (.json)</button>
    <label class="btn block" style="text-align:center">Restore from backup<input type="file" id="restore-file" accept=".json,application/json" hidden></label>
    <button class="btn block danger" data-act="wipe">Erase all data</button>
  </div>
  <div class="card small muted">TimeTrack ${APP_VERSION}. Install: in Safari tap Share → Add to Home Screen.</div>`;
}

// ---------- sheets ----------
function openSheet(html) { $('#sheet').innerHTML = html; $('#sheet').hidden = false; $('#sheet-backdrop').hidden = false; }
function closeSheet() { $('#sheet').hidden = true; $('#sheet-backdrop').hidden = true; $('#sheet').innerHTML = ''; }

function entrySheet(entry, presetCat) {
  const isNew = !entry;
  const day = selectedDay();
  const now = Date.now();
  let start, end;
  if (entry) { start = entry.start; end = entry.end; }
  else if (dayOffset === 0) { end = Math.floor(now / 60000) * 60000; start = end - 30 * 60000; if (start < day) start = day; }
  else { start = day + 12 * HOUR; end = start + 30 * 60000; }
  const selCat = entry ? entry.cat : (presetCat || 'cooking');
  const list = cats().filter((c) => !c.hidden);
  openSheet(`<h2>${isNew ? 'Add time' : 'Edit'}</h2>
    <label class="f">What</label>
    <div class="catpick" id="catpick">${list.map((c) => `<button type="button" data-cat="${c.id}" style="--c:${c.color}" class="${c.id === selCat ? 'sel' : ''}">${c.emoji}<br>${esc(c.name)}</button>`).join('')}</div>
    <label class="f">Date</label><input type="date" id="f-date" value="${dateInput(start)}">
    <div class="row"><div class="spacer"><label class="f">From</label><input type="time" id="f-start" value="${timeInput(start)}"></div>
      <div class="spacer"><label class="f">To</label><input type="time" id="f-end" value="${timeInput(end)}"></div></div>
    <label class="f">Note (optional)</label><input type="text" id="f-note" value="${esc(entry ? entry.note : '')}" placeholder="e.g. dinner with Sam">
    <button class="btn primary block" data-sheet="save" data-id="${entry ? entry.id : ''}">Save</button>
    ${isNew ? '' : '<button class="btn danger block" data-sheet="delete" data-id="' + entry.id + '">Delete</button>'}
    <button class="btn block" data-sheet="close">Cancel</button>`);
  $('#sheet').dataset.cat = selCat;
}

function saveEntry(id) {
  const catId = $('#sheet').dataset.cat;
  const [y, mo, d] = $('#f-date').value.split('-').map(Number);
  const [sh, sm] = $('#f-start').value.split(':').map(Number);
  const [eh, em] = $('#f-end').value.split(':').map(Number);
  if (!y || isNaN(sh) || isNaN(eh)) { toast('Please fill in the date and times.'); return; }
  const start = new Date(y, mo - 1, d, sh, sm).getTime();
  let end = new Date(y, mo - 1, d, eh, em).getTime();
  if (end <= start) end = addDays(end, 1); // crosses midnight
  if (end - start > 20 * HOUR) { toast('That is over 20 hours. Please check the times.'); return; }
  const note = $('#f-note').value.trim();
  if (id) {
    const e = state.entries.find((x) => x.id === id);
    Object.assign(e, { cat: catId, start, end, note });
  } else {
    state.entries.push({ id: uid(), cat: catId, start, end, note, src: 'manual' });
  }
  save(); closeSheet(); render();
}
function deleteEntry(id) {
  const e = state.entries.find((x) => x.id === id);
  if (!e) return;
  if (e.key) state.deletedKeys.push(e.key); // so a re-import doesn't bring it back
  state.entries = state.entries.filter((x) => x.id !== id);
  save(); render();
}

function appSessionsSheet(catId) {
  const a = selectedDay(), b = a + DAY, c = cat(catId);
  const list = state.entries.filter((e) => e.cat === catId && e.src === 'app' && e.end > a && e.start < b).sort((x, y) => x.start - y.start);
  openSheet(`<h2>${c.emoji} ${esc(c.name)}</h2><p class="small muted">Each time the app was open, from your Shortcuts log.</p>
    ${list.map((e) => `<div class="entry"><div class="info">${fmtTime(e.start)} – ${fmtTime(e.end)}</div><div class="dur">${fmtDur(e.end - e.start)}</div>
      <button class="btn danger" data-sheet="delapp" data-id="${e.id}" data-cat="${catId}">✕</button></div>`).join('')}
    <button class="btn block" data-sheet="close">Close</button>`);
}

// ---------- events ----------
document.addEventListener('click', (ev) => {
  const t = ev.target.closest('[data-act],[data-sheet],[data-tab],#catpick button');
  if (!t) return;
  if (t.dataset.tab) { tab = t.dataset.tab; render(); window.scrollTo(0, 0); return; }
  if (t.parentElement && t.parentElement.id === 'catpick') {
    $('#catpick').querySelectorAll('button').forEach((b) => b.classList.toggle('sel', b === t));
    $('#sheet').dataset.cat = t.dataset.cat; return;
  }
  const s = t.dataset.sheet;
  if (s === 'close') return closeSheet();
  if (s === 'save') return saveEntry(t.dataset.id);
  if (s === 'delete') { if (confirm('Delete this entry?')) { deleteEntry(t.dataset.id); closeSheet(); } return; }
  if (s === 'delapp') { deleteEntry(t.dataset.id); appSessionsSheet(t.dataset.cat); return; }
  if (s === 'paste-import') { const v = $('#paste-text').value; closeSheet(); if (v.trim()) importAppLog(v); return; }

  switch (t.dataset.act) {
    case 'start': return startTimer(t.dataset.cat);
    case 'stop': return stopTimer();
    case 'add': return entrySheet(null, t.dataset.cat);
    case 'edit': return entrySheet(state.entries.find((e) => e.id === t.dataset.id));
    case 'appsessions': return appSessionsSheet(t.dataset.cat);
    case 'group': weekGroup = t.dataset.g; return render();
    case 'paste-applog':
      return openSheet(`<h2>Paste app log</h2><p class="small muted">Open timelog.txt in the Files app, Select All, Copy, then paste here.</p>
        <textarea id="paste-text" rows="8"></textarea>
        <button class="btn primary block" data-sheet="paste-import">Import</button><button class="btn block" data-sheet="close">Cancel</button>`);
    case 'addcat': {
      const name = $('#newcat-name').value.trim();
      if (!name) return toast('Type a name first.');
      const emoji = $('#newcat-emoji').value.trim() || '⭐';
      state.customCats.push({ id: 'c_' + uid(), name, emoji, color: PALETTE[state.customCats.length % PALETTE.length], group: 'activity' });
      save(); render(); return toast(`Added ${name}.`);
    }
    case 'delcat':
      if (!confirm('Remove this activity? Time already logged keeps its entries.')) return;
      state.customCats = state.customCats.filter((c) => c.id !== t.dataset.cat);
      save(); return render();
    case 'export': {
      const blob = new Blob([JSON.stringify(state)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = `timetrack-backup-${dateInput(Date.now())}.json`;
      document.body.appendChild(a); a.click(); a.remove();
      return;
    }
    case 'wipe':
      if (!confirm('Erase ALL TimeTrack data on this phone? This cannot be undone.')) return;
      state = blank(); save(); render(); return toast('All data erased.');
  }
});
$('#sheet-backdrop').addEventListener('click', closeSheet);
$('#prev-day').addEventListener('click', () => { if (tab === 'week') weekOffset--; else dayOffset--; render(); });
$('#next-day').addEventListener('click', () => { if (tab === 'week') weekOffset = Math.min(0, weekOffset + 1); else dayOffset = Math.min(0, dayOffset + 1); render(); });

document.addEventListener('change', async (ev) => {
  const el = ev.target;
  if (!el.files || !el.files[0]) return;
  const text = await el.files[0].text();
  el.value = '';
  if (el.id === 'applog-file') importAppLog(text);
  else if (el.id === 'calls-file') importCalls(text);
  else if (el.id === 'restore-file') {
    try {
      const s = JSON.parse(text);
      if (!Array.isArray(s.entries)) throw new Error('bad');
      if (!confirm(`Replace everything on this phone with the backup (${s.entries.length} entries)?`)) return;
      state = Object.assign(blank(), s); save(); render(); toast('Backup restored.');
    } catch (e) { toast('That is not a TimeTrack backup file.'); }
  }
});

// live timer
setInterval(() => {
  const el = document.getElementById('run-elapsed');
  if (el && state.running) el.textContent = fmtClock(Date.now() - state.running.start);
}, 1000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { state = load(); render(); } });

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
render();
