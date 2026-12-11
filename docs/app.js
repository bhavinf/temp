'use strict';

/* ============================================================
   FitTrack — personal workout & nutrition tracker (offline PWA)
   All data stays on this device (localStorage + IndexedDB).
   ============================================================ */

// ---------- Storage ----------
const STORE_KEY = 'fittrack.v1';

const DEFAULT_STATE = {
  settings: {
    name: '',
    goal: 'maintain', // lose | maintain | gain
    calorieTarget: 2200,
    proteinTarget: 130,
    workoutsPerWeek: 4,
    unit: 'kg',
    // Body profile (used to calculate targets automatically)
    sex: '',            // male | female
    age: '',
    heightCm: '',
    heightUnit: 'ftin', // cm | ftin
    activity: 'moderate',
    autoTargets: true,
    useWatchActivity: true,
    mealTimes: { breakfast: '08:30', lunch: '13:00', dinner: '19:30' },
  },
  workouts: [],       // {id, start, end, notes, exercises:[{name, group, sets:[{reps, weight}]}]}
  meals: [],          // {id, date, time, type, text, kcal, protein, sugar, photoId}
  weights: [],        // {date, value}
  customExercises: [],// {name, group}
  activeWorkoutId: null,
  chat: [],           // {id, role:'user'|'model', text, photoId, actions, origin, ts}
  ai: { key: '', model: '', models: [] },
  coachTip: null,     // {date, text}
  health: {},         // {'YYYY-MM-DD': {steps, active, exercise, rhr, syncedAt}} from Apple Health
  healthPendingAt: null,
};

let state = load();

function load() {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY));
    if (!raw) return structuredClone(DEFAULT_STATE);
    return {
      ...structuredClone(DEFAULT_STATE),
      ...raw,
      settings: {
        ...DEFAULT_STATE.settings,
        ...raw.settings,
        mealTimes: { ...DEFAULT_STATE.settings.mealTimes, ...(raw.settings || {}).mealTimes },
      },
      ai: { ...DEFAULT_STATE.ai, ...raw.ai },
    };
  } catch {
    return structuredClone(DEFAULT_STATE);
  }
}
function save() {
  syncTargets();
  localStorage.setItem(STORE_KEY, JSON.stringify(state));
}

// ---------- Body-based targets ----------
const ACTIVITY = {
  sedentary: [1.2, 'Sedentary (desk job, little exercise)'],
  light: [1.375, 'Light (exercise 1–3 days/week)'],
  moderate: [1.55, 'Moderate (exercise 3–5 days/week)'],
  very: [1.725, 'Very active (hard exercise 6–7 days/week)'],
  extra: [1.9, 'Extra active (physical job + training)'],
};
const GOAL_KCAL = { lose: -450, maintain: 0, gain: 350 };
const GOAL_PROTEIN = { lose: 2.0, maintain: 1.6, gain: 2.0 }; // g per kg

function latestWeightKg() {
  const w = [...(state.weights || [])].sort((a, b) => a.date.localeCompare(b.date)).pop();
  if (!w) return null;
  return state.settings.unit === 'lb' ? w.value * 0.453592 : w.value;
}

// Mifflin-St Jeor resting burn × activity, adjusted for the goal.
function bodyTargets() {
  const s = state.settings;
  const kg = latestWeightKg();
  const cm = num(s.heightCm), age = num(s.age);
  if (!kg || !cm || !age || !['male', 'female'].includes(s.sex)) return null;
  const bmr = 10 * kg + 6.25 * cm - 5 * age + (s.sex === 'male' ? 5 : -161);
  const factor = (ACTIVITY[s.activity] || ACTIVITY.moderate)[0];
  const watch = typeof healthActivity === 'function' ? healthActivity() : null;
  // With Apple Watch data: resting burn + ~10% for digesting food + real average active calories.
  const maintenance = watch ? bmr * 1.1 + watch.avg : bmr * factor;
  const floor = s.sex === 'male' ? 1500 : 1200;
  const kcal = Math.max(floor, Math.round((maintenance + (GOAL_KCAL[s.goal] || 0)) / 10) * 10);
  const protein = Math.round((kg * (GOAL_PROTEIN[s.goal] || 1.6)) / 5) * 5;
  const bmi = kg / Math.pow(cm / 100, 2);
  return { bmr: Math.round(bmr), maintenance: Math.round(maintenance / 10) * 10, kcal, protein, bmi: Math.round(bmi * 10) / 10, kg, watch };
}

function syncTargets() {
  if (!state || !state.settings || !state.settings.autoTargets) return;
  const t = bodyTargets();
  if (!t) return;
  state.settings.calorieTarget = t.kcal;
  state.settings.proteinTarget = t.protein;
}

// Daily sugar guide: about 10% of calories (WHO's limit for added/free sugar), 4 kcal per gram.
function sugarLimit() { return Math.max(25, Math.round((num(state.settings.calorieTarget) * 0.1) / 4 / 5) * 5); }

function cmToFtIn(cm) {
  const totalIn = num(cm) / 2.54;
  let ft = Math.floor(totalIn / 12), inch = Math.round((totalIn - ft * 12) * 2) / 2;
  if (inch >= 12) { ft += 1; inch -= 12; }
  return [ft, inch];
}

// Photos live in IndexedDB (too large for localStorage).
const photoDB = (() => {
  let dbp;
  const open = () => dbp || (dbp = new Promise((res, rej) => {
    const req = indexedDB.open('fittrack-photos', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('photos');
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  }));
  const tx = async (mode, fn) => {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction('photos', mode);
      const r = fn(t.objectStore('photos'));
      t.oncomplete = () => res(r && r.result);
      t.onerror = () => rej(t.error);
    });
  };
  return {
    put: (id, blob) => tx('readwrite', (s) => s.put(blob, id)),
    get: (id) => tx('readonly', (s) => s.get(id)),
    del: (id) => tx('readwrite', (s) => s.delete(id)),
    all: async () => {
      const db = await open();
      return new Promise((res, rej) => {
        const out = {};
        const req = db.transaction('photos').objectStore('photos').openCursor();
        req.onsuccess = () => {
          const c = req.result;
          if (c) { out[c.key] = c.value; c.continue(); } else res(out);
        };
        req.onerror = () => rej(req.error);
      });
    },
  };
})();

const photoURLs = new Map();
async function photoURL(id) {
  if (!id) return null;
  if (photoURLs.has(id)) return photoURLs.get(id);
  const blob = await photoDB.get(id);
  if (!blob) return null;
  const url = URL.createObjectURL(blob);
  photoURLs.set(id, url);
  return url;
}
// Fill <img data-photo="id"> elements after render.
function hydratePhotos(root = document) {
  root.querySelectorAll('img[data-photo]').forEach(async (img) => {
    const url = await photoURL(img.dataset.photo);
    if (url) img.src = url; else img.remove();
  });
}

// Shrink camera photos so storage stays small.
function compressImage(file, max = 1024, quality = 0.72) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.round(img.naturalWidth * scale);
      c.height = Math.round(img.naturalHeight * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      c.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not process photo'))), 'image/jpeg', quality);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read photo')); };
    img.src = url;
  });
}

// ---------- Helpers ----------
const $ = (sel, root = document) => root.querySelector(sel);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = (n) => String(n).padStart(2, '0');
const dateKey = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseKey = (k) => { const [y, m, d] = k.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const daysBetween = (a, b) => Math.round((parseKey(dateKey(b)) - parseKey(dateKey(a))) / 86400000);
const nowTime = () => { const d = new Date(); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const minutesOf = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };
const fmtDate = (d, opts = { weekday: 'short', month: 'short', day: 'numeric' }) => new Date(d).toLocaleDateString(undefined, opts);
const fmtTime = (d) => new Date(d).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
const round1 = (n) => Math.round(n * 10) / 10;
const startOfWeek = (d = new Date()) => { const x = parseKey(dateKey(d)); const day = (x.getDay() + 6) % 7; return addDays(x, -day); }; // Monday
const MEAL_TYPES = ['breakfast', 'lunch', 'dinner', 'snack'];
const MEAL_ICON = { breakfast: '🍳', lunch: '🥗', dinner: '🍲', snack: '🍎' };
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (t.hidden = true), 2200);
}

function allExercises() {
  const seen = new Set();
  return [...state.customExercises, ...EXERCISES].filter((e) => !seen.has(e.name.toLowerCase()) && seen.add(e.name.toLowerCase()));
}
function groupOf(name) {
  const e = allExercises().find((x) => x.name.toLowerCase() === name.toLowerCase());
  return e ? e.group : 'Other';
}
const isCardio = (group) => group === 'Cardio';
const unitLabels = (group) => (isCardio(group) ? ['min', 'km'] : ['reps', state.settings.unit]);

function finishedWorkouts() {
  return state.workouts.filter((w) => w.end).sort((a, b) => new Date(b.start) - new Date(a.start));
}
function activeWorkout() {
  return state.workouts.find((w) => w.id === state.activeWorkoutId) || null;
}
// Most recent completed performance of an exercise (excluding a given workout).
function lastPerformance(name, excludeId) {
  for (const w of finishedWorkouts()) {
    if (w.id === excludeId) continue;
    const ex = w.exercises.find((e) => e.name.toLowerCase() === name.toLowerCase() && e.sets.length);
    if (ex) return { date: w.start, sets: ex.sets };
  }
  return null;
}
const est1RM = (w, r) => (r <= 1 ? w : w * (1 + r / 30)); // Epley
function volume(w) {
  return w.exercises.reduce((sum, e) => sum + (isCardio(e.group) ? 0 : e.sets.reduce((s, x) => s + num(x.reps) * num(x.weight), 0)), 0);
}
function setCount(w) { return w.exercises.reduce((s, e) => s + e.sets.length, 0); }
// Set weights are stored in the app's unit (settings.unit) so totals and PRs stay consistent.
// A set entered in the other unit also keeps what was typed: {raw, unit}.
const KG_PER_LB = 0.453592;
function convertWeight(v, from, to) { return from === to ? v : from === 'lb' ? v * KG_PER_LB : v / KG_PER_LB; }
function setWeightText(st) {
  if (st.unit && st.unit !== state.settings.unit && num(st.raw)) return `${num(st.raw)} ${st.unit}`;
  return num(st.weight) || '—';
}

function summarizeSets(sets, group) {
  if (!sets.length) return 'no sets';
  const [rl, wl] = unitLabels(group);
  if (isCardio(group)) return sets.map((s) => `${num(s.reps)} ${rl}${num(s.weight) ? ` · ${num(s.weight)} ${wl}` : ''}`).join(', ');
  const same = sets.every((s) => s.reps === sets[0].reps && s.weight === sets[0].weight);
  if (same) return `${sets.length} × ${num(sets[0].reps)}${num(sets[0].weight) ? ` @ ${num(sets[0].weight)} ${wl}` : ''}`;
  return sets.map((s) => `${num(s.reps)}${num(s.weight) ? `×${num(s.weight)}` : ''}`).join(', ') + (sets.some((s) => num(s.weight)) ? ` ${wl}` : ` ${rl}`);
}

function mealsOn(key) { return state.meals.filter((m) => m.date === key); }
function totals(meals) {
  return meals.reduce((t, m) => ({ kcal: t.kcal + num(m.kcal), protein: t.protein + num(m.protein), sugar: t.sugar + num(m.sugar) }), { kcal: 0, protein: 0, sugar: 0 });
}

// ---------- Suggestions engine ----------
function overloadTip(name, sets, group) {
  if (isCardio(group) || !sets.length) return null;
  const wl = state.settings.unit;
  const reps = sets.map((s) => num(s.reps));
  const weight = Math.max(...sets.map((s) => num(s.weight)));
  const minReps = Math.min(...reps);
  const step = wl === 'kg' ? (group === 'Legs' || name.match(/deadlift|squat|press/i) ? 5 : 2.5) : (group === 'Legs' ? 10 : 5);
  if (!weight) {
    if (minReps >= 15) return `Hit ${minReps}+ reps on every set — add weight or a harder variation.`;
    return `Try for ${minReps + 1}–${minReps + 2} reps per set this time.`;
  }
  if (minReps >= 12) return `All sets hit 12+ reps — go up to ${round1(weight + step)} ${wl}.`;
  if (minReps >= 8) return `Stay at ${weight} ${wl} and aim for ${minReps + 1}+ reps on every set.`;
  if (minReps < 5) return `Reps dropped below 5 — keep ${weight} ${wl} (or drop ~10%) and build reps back up.`;
  return `Keep ${weight} ${wl} until you get 8+ reps on every set.`;
}

function buildSuggestions() {
  const s = state.settings;
  const out = [];
  const today = new Date();
  const todayKey = dateKey(today);
  const done = finishedWorkouts();
  const nowMin = today.getHours() * 60 + today.getMinutes();

  // Training frequency
  const weekStart = startOfWeek();
  const thisWeek = done.filter((w) => new Date(w.start) >= weekStart).length;
  const daysLeft = 7 - ((today.getDay() + 6) % 7) - 1;
  const trainedToday = done.some((w) => dateKey(new Date(w.start)) === todayKey);
  if (!done.length) {
    out.push({ ico: '🏁', title: 'Log your first workout', text: 'Tap Workout → Start workout. Add each exercise and its sets as you go.', prio: 9 });
  } else if (thisWeek < s.workoutsPerWeek && !trainedToday) {
    const need = s.workoutsPerWeek - thisWeek;
    out.push({
      ico: '📅',
      title: `${thisWeek}/${s.workoutsPerWeek} workouts this week`,
      text: need > daysLeft + 1 ? `You'd need ${need} sessions in ${daysLeft + 1} days — do what you can, consistency beats perfection.` : `${need} more to hit your goal. Today is a good day for one.`,
      prio: 7,
    });
  } else if (thisWeek >= s.workoutsPerWeek) {
    out.push({ ico: '🏆', title: 'Weekly goal reached', text: `${thisWeek} workouts this week. Prioritise sleep and recovery.`, prio: 3 });
  }

  // Muscle group balance & recovery
  if (done.length >= 2) {
    const lastHit = {};
    done.forEach((w) => w.exercises.forEach((e) => { if (e.sets.length && !lastHit[e.group]) lastHit[e.group] = new Date(w.start); }));
    const neglected = ['Chest', 'Back', 'Legs', 'Shoulders', 'Arms'].filter((g) => !lastHit[g] || daysBetween(lastHit[g], today) >= 7);
    if (neglected.length) {
      out.push({ ico: '⚖️', title: `Not trained in 7+ days: ${neglected.join(', ')}`, text: `Try including ${suggestExercises(neglected).join(', ')} in your next session.`, prio: 6 });
    }
    const yesterday = done.filter((w) => daysBetween(new Date(w.start), today) === 1);
    const sore = new Set();
    yesterday.forEach((w) => w.exercises.forEach((e) => { if (e.sets.length >= 4 && !['Cardio', 'Core'].includes(e.group)) sore.add(e.group); }));
    if (sore.size && !trainedToday) out.push({ ico: '🛌', title: `Let ${[...sore].join(' & ')} recover today`, text: 'You trained them hard yesterday. Pick other muscle groups or do light cardio.', prio: 5 });
  }

  // Progressive overload from the latest session
  const last = done[0];
  if (last && !trainedToday) {
    const tips = last.exercises.map((e) => ({ name: e.name, tip: overloadTip(e.name, e.sets, e.group) })).filter((x) => x.tip).slice(0, 2);
    tips.forEach((t) => out.push({ ico: '📈', title: `Next time: ${t.name}`, text: t.tip, prio: 4 }));
  }

  // Nutrition — today
  const tMeals = mealsOn(todayKey);
  const t = totals(tMeals);
  const mt = s.mealTimes;
  const missed = ['breakfast', 'lunch', 'dinner'].filter((m) => nowMin > minutesOf(mt[m]) + 60 && !tMeals.some((x) => x.type === m));
  if (missed.length) out.push({ ico: '📝', title: `Log your ${missed.join(' & ')}`, text: 'Quick text or a photo is enough — details can come later.', prio: 8, action: 'add-meal', arg: missed[0] });

  if (nowMin > minutesOf(mt.dinner) + 30 && tMeals.length) {
    const gap = s.proteinTarget - t.protein;
    if (gap > 15) out.push({ ico: '🥚', title: `${Math.round(gap)} g protein short today`, text: `A snack like Greek yogurt (20 g), a protein shake (24 g) or cottage cheese (25 g) would close the gap.`, prio: 6 });
    if (t.sugar > sugarLimit()) out.push({ ico: '🍬', title: `${Math.round(t.sugar)} g sugar today`, text: `Above your ~${sugarLimit()} g guide. Swap sweet drinks and desserts for fruit, yogurt or nuts.`, prio: 4 });
    if (t.kcal > s.calorieTarget * 1.1) out.push({ ico: '🍽️', title: `${Math.round(t.kcal - s.calorieTarget)} kcal over target`, text: 'No stress — balance it out over the week, not with a crash day tomorrow.', prio: 4 });
  } else if (tMeals.length && t.protein < s.proteinTarget * 0.35 && nowMin > minutesOf(mt.lunch) + 60) {
    out.push({ ico: '🍗', title: 'Protein is low so far today', text: `${Math.round(t.protein)} g of ${s.proteinTarget} g. Build dinner around a protein source.`, prio: 5 });
  }

  // Nutrition — 7-day trend
  const last7 = [...Array(7)].map((_, i) => dateKey(addDays(today, -i - 1))).filter((k) => mealsOn(k).length);
  if (last7.length >= 3) {
    const avgP = last7.reduce((a, k) => a + totals(mealsOn(k)).protein, 0) / last7.length;
    const avgK = last7.reduce((a, k) => a + totals(mealsOn(k)).kcal, 0) / last7.length;
    if (avgP < s.proteinTarget * 0.8) out.push({ ico: '💪', title: `Protein averaging ${Math.round(avgP)} g/day`, text: `Below your ${s.proteinTarget} g target. Adding a protein source to breakfast is the easiest fix.`, prio: 5 });
    if (s.goal === 'lose' && avgK > s.calorieTarget * 1.05) out.push({ ico: '🎯', title: `Calories averaging ${Math.round(avgK)}/day`, text: `A bit above your ${s.calorieTarget} target for fat loss. Watch drinks, oils and snacks first.`, prio: 4 });
    if (s.goal === 'gain' && avgK < s.calorieTarget * 0.9) out.push({ ico: '🎯', title: `Calories averaging ${Math.round(avgK)}/day`, text: `Under your ${s.calorieTarget} target for muscle gain. Add a calorie-dense snack like nuts or milk.`, prio: 4 });
  }

  // Body weight trend
  const ws = [...state.weights].sort((a, b) => a.date.localeCompare(b.date));
  if (ws.length >= 4) {
    const recent = ws.filter((w) => daysBetween(parseKey(w.date), today) <= 7);
    const prior = ws.filter((w) => { const d = daysBetween(parseKey(w.date), today); return d > 7 && d <= 21; });
    if (recent.length && prior.length) {
      const avg = (a) => a.reduce((x, w) => x + w.value, 0) / a.length;
      const delta = avg(recent) - avg(prior);
      const u = s.unit;
      if (s.goal === 'lose' && delta >= 0) out.push({ ico: '⚖️', title: 'Weight not trending down', text: `Recent average is ${delta >= 0 ? '+' : ''}${round1(delta)} ${u}. Try trimming ~200 kcal/day.`, prio: 5 });
      if (s.goal === 'gain' && delta <= 0) out.push({ ico: '⚖️', title: 'Weight not trending up', text: `Recent average is ${round1(delta)} ${u}. Try adding ~200 kcal/day.`, prio: 5 });
      if (s.goal === 'lose' && delta < 0) out.push({ ico: '✅', title: `Down ${round1(-delta)} ${u}`, text: 'Weight is trending the right way. Keep it up.', prio: 2 });
      if (s.goal === 'gain' && delta > 0) out.push({ ico: '✅', title: `Up ${round1(delta)} ${u}`, text: 'Weight is trending the right way. Keep it up.', prio: 2 });
    }
  } else if (!state.weights.length) {
    out.push({ ico: '⚖️', title: 'Log your body weight', text: 'Weigh in a few times a week (same time of day) so trends become visible. Progress tab → Log weight.', prio: 2 });
  }

  // Streak
  const streak = loggingStreak();
  if (streak >= 3) out.push({ ico: '🔥', title: `${streak}-day logging streak`, text: "Don't break the chain.", prio: 1 });

  return out.sort((a, b) => b.prio - a.prio);
}

function suggestExercises(groups) {
  const pick = { Chest: 'Bench Press', Back: 'Barbell Row or Pull-ups', Legs: 'Squat or Leg Press', Shoulders: 'Overhead Press', Arms: 'Curls & Tricep Pushdowns' };
  return groups.map((g) => pick[g] || g);
}

function loggingStreak() {
  let n = 0;
  for (let i = 0; ; i++) {
    const k = dateKey(addDays(new Date(), -i));
    const any = mealsOn(k).length || state.workouts.some((w) => dateKey(new Date(w.start)) === k);
    if (any) n++;
    else if (i === 0) continue; // today not logged yet shouldn't break the streak
    else break;
  }
  return n;
}

// ---------- Rendering ----------
let currentTab = 'today';
let foodDay = dateKey();
let timerHandle = null;

const TITLES = { today: 'Today', workout: 'Workout', coach: 'Coach', food: 'Food', progress: 'Progress', settings: 'Settings' };

function render() {
  clearInterval(timerHandle);
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === currentTab));
  $('#title').textContent = TITLES[currentTab];
  const view = $('#view');
  view.innerHTML = VIEWS[currentTab]();
  hydratePhotos(view);
  if (currentTab === 'workout' && activeWorkout()) startTimer();
  if (currentTab === 'today') loadCoachTip();
  document.body.classList.toggle('on-coach', currentTab === 'coach');
}

function go(tab) {
  currentTab = tab;
  render();
  if (tab === 'coach') scrollChat(); else window.scrollTo(0, 0);
}

// While typing, hide the tab bar so the message box sits right above the keyboard.
document.addEventListener('focusin', (e) => { if (e.target.matches('textarea, input:not([type=file])')) document.body.classList.add('kb-open'); });
document.addEventListener('focusout', () => setTimeout(() => { if (!document.activeElement || !document.activeElement.matches('textarea, input')) document.body.classList.remove('kb-open'); }, 100));

const VIEWS = {
  today() {
    const s = state.settings;
    const t = totals(mealsOn(dateKey()));
    const weekCount = finishedWorkouts().filter((w) => new Date(w.start) >= startOfWeek()).length;
    const pct = (a, b) => Math.min(100, b ? (a / b) * 100 : 0);
    const hour = new Date().getHours();
    const greet = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
    const aw = activeWorkout();
    const suggestions = buildSuggestions();

    return `
      <p class="muted" style="margin:0">${greet}${s.name ? `, ${esc(s.name)}` : ''} · ${fmtDate(new Date(), { weekday: 'long', month: 'long', day: 'numeric' })}</p>
      ${aw ? `<div class="banner row between"><span>🏋️ Workout in progress</span><button class="btn-primary btn-sm" data-action="tab" data-arg="workout">Resume</button></div>` : ''}
      <div class="grid2" style="margin-top:12px">
        <div class="stat"><div class="label">Calories</div><div class="value">${Math.round(t.kcal)} <small>/ ${s.calorieTarget}</small></div>
          <div class="bar"><i class="${t.kcal > s.calorieTarget ? 'over' : ''}" style="width:${pct(t.kcal, s.calorieTarget)}%"></i></div></div>
        <div class="stat"><div class="label">Protein</div><div class="value">${Math.round(t.protein)} <small>/ ${s.proteinTarget} g</small></div>
          <div class="bar"><i style="width:${pct(t.protein, s.proteinTarget)}%"></i></div></div>
        <div class="stat"><div class="label">Workouts this week</div><div class="value">${weekCount} <small>/ ${s.workoutsPerWeek}</small></div>
          <div class="bar"><i style="width:${pct(weekCount, s.workoutsPerWeek)}%"></i></div></div>
        <div class="stat"><div class="label">Logging streak</div><div class="value">${loggingStreak()} <small>days</small></div></div>
      </div>

      <div class="card">
        <div class="actions">
          <button data-action="${aw ? 'tab' : 'start-workout'}" data-arg="workout"><span>🏋️</span>${aw ? 'Resume' : 'Start'} workout</button>
          <button data-action="add-meal"><span>🍽️</span>Log meal</button>
          <button data-action="add-meal" data-arg="photo"><span>📸</span>Snap meal</button>
        </div>
      </div>

      ${healthTodayCard()}

      ${coachTipCard()}

      <div class="card">
        <h2>Quick reminders</h2>
        ${suggestions.length ? suggestions.slice(0, 6).map((x) => `
          <div class="suggestion" ${x.action ? `data-action="${x.action}" data-arg="${x.arg || ''}"` : ''}>
            <div class="ico">${x.ico}</div><div><b>${esc(x.title)}</b><p>${esc(x.text)}</p></div>
          </div>`).join('') : '<p class="muted">You\'re all caught up. Nice work!</p>'}
      </div>

      ${todayMealsCard()}
    `;
  },

  workout() {
    const aw = activeWorkout();
    if (aw) return activeWorkoutView(aw);
    const done = finishedWorkouts();
    return `
      ${hasAI() ? `<div class="card"><h3>💬 Tell the coach what you did</h3><p class="muted small" style="margin:0 0 6px">e.g. “2 sets of dual axis incline press, 10 reps at 40 kg” — or send a photo.</p>${composerHTML('workout', 'Describe your sets…')}${recentReplyHTML('workout')}</div>` : ''}
      <button class="btn-primary btn-block" data-action="start-workout" style="margin-top:8px">＋ Start workout</button>
      ${done.length ? `<button class="btn-block" data-action="repeat-workout" data-arg="${done[0].id}" style="margin-top:8px">↻ Repeat last workout (${esc(done[0].exercises.map((e) => e.name).slice(0, 3).join(', '))}${done[0].exercises.length > 3 ? '…' : ''})</button>` : ''}
      <div class="card">
        <h2>History</h2>
        ${done.length ? done.slice(0, 50).map((w) => `
          <div class="list-item" data-action="view-workout" data-arg="${w.id}">
            <div class="grow">
              <div class="title">${fmtDate(w.start)} <span class="muted small">· ${fmtTime(w.start)}</span></div>
              <div class="muted small">${esc(w.exercises.map((e) => e.name).join(', ') || 'No exercises')}</div>
            </div>
            <div class="muted small" style="text-align:right">${setCount(w)} sets<br>${durationMin(w)} min</div>
          </div>`).join('') : '<div class="empty">No workouts yet.<br>Start one and log every set as you go.</div>'}
      </div>`;
  },

  food() {
    const key = foodDay;
    const isToday = key === dateKey();
    const meals = mealsOn(key);
    const t = totals(meals);
    const s = state.settings;
    return `
      ${hasAI() && isToday ? `<div class="card"><h3>💬 What did you eat?</h3><p class="muted small" style="margin:0 0 6px">Snap or describe it — the coach estimates calories, protein & sugar and logs it.</p>${composerHTML('food', 'e.g. paneer wrap and a mango lassi')}${recentReplyHTML('food')}</div>` : ''}
      <div class="daynav">
        <button data-action="food-day" data-arg="-1">‹</button>
        <b>${isToday ? 'Today' : fmtDate(parseKey(key), { weekday: 'long', month: 'short', day: 'numeric' })}</b>
        <button data-action="food-day" data-arg="1" ${isToday ? 'disabled style="opacity:.3"' : ''}>›</button>
      </div>
      <div class="grid2">
        <div class="stat"><div class="label">Calories</div><div class="value">${Math.round(t.kcal)} <small>/ ${s.calorieTarget}</small></div>
          <div class="bar"><i class="${t.kcal > s.calorieTarget ? 'over' : ''}" style="width:${Math.min(100, (t.kcal / s.calorieTarget) * 100)}%"></i></div></div>
        <div class="stat"><div class="label">Protein</div><div class="value">${Math.round(t.protein)} <small>/ ${s.proteinTarget} g</small></div>
          <div class="bar"><i style="width:${Math.min(100, (t.protein / s.proteinTarget) * 100)}%"></i></div></div>
        <div class="stat" style="grid-column:span 2"><div class="label">Sugar <span class="small">(guide: under ~${sugarLimit()} g)</span></div><div class="value">${Math.round(t.sugar)} <small>/ ${sugarLimit()} g</small></div>
          <div class="bar"><i class="${t.sugar > sugarLimit() ? 'over' : ''}" style="width:${Math.min(100, (t.sugar / sugarLimit()) * 100)}%"></i></div></div>
      </div>
      ${MEAL_TYPES.map((type) => {
        const list = meals.filter((m) => m.type === type).sort((a, b) => a.time.localeCompare(b.time));
        const mt = totals(list);
        return `
          <div class="card">
            <div class="row between">
              <h2 style="margin:0">${MEAL_ICON[type]} ${cap(type)}</h2>
              <span class="muted small">${list.length ? `${Math.round(mt.kcal)} kcal · ${Math.round(mt.protein)} g protein${mt.sugar ? ` · ${Math.round(mt.sugar)} g sugar` : ''}` : ''}</span>
            </div>
            ${list.map(mealRow).join('')}
            <div class="row" style="margin-top:8px">
              <button class="btn-sm" data-action="add-meal" data-arg="${type}">＋ Add</button>
              <button class="btn-sm" data-action="add-meal" data-arg="photo:${type}">📸 Photo</button>
            </div>
          </div>`;
      }).join('')}`;
  },

  progress() {
    const done = finishedWorkouts();
    const u = state.settings.unit;
    const ws = [...state.weights].sort((a, b) => a.date.localeCompare(b.date));
    const latest = ws[ws.length - 1];

    // Workouts per week, last 8 weeks
    const weeks = [...Array(8)].map((_, i) => {
      const start = addDays(startOfWeek(), -7 * (7 - i));
      const end = addDays(start, 7);
      return { label: fmtDate(start, { month: 'numeric', day: 'numeric' }), n: done.filter((w) => new Date(w.start) >= start && new Date(w.start) < end).length };
    });

    // Sets per muscle group, last 7 days
    const since = addDays(new Date(), -7);
    const groupSets = {};
    done.filter((w) => new Date(w.start) >= since).forEach((w) => w.exercises.forEach((e) => { groupSets[e.group] = (groupSets[e.group] || 0) + e.sets.length; }));

    // Personal records
    const prs = {};
    done.forEach((w) => w.exercises.forEach((e) => {
      if (isCardio(e.group)) return;
      e.sets.forEach((st) => {
        const wt = num(st.weight), r = num(st.reps);
        if (!wt || !r) return;
        const e1 = est1RM(wt, r);
        if (!prs[e.name] || e1 > prs[e.name].e1) prs[e.name] = { e1, wt, r, date: w.start };
      });
    }));
    const prList = Object.entries(prs).sort((a, b) => b[1].e1 - a[1].e1);

    // Nutrition last 7 days
    const days = [...Array(7)].map((_, i) => { const k = dateKey(addDays(new Date(), i - 6)); return { k, ...totals(mealsOn(k)) }; });

    return `
      <div class="card">
        <div class="row between"><h2 style="margin:0">Body weight</h2><button class="btn-primary btn-sm" data-action="log-weight">＋ Log weight</button></div>
        ${latest ? `<p class="muted small" style="margin:6px 0 0">Latest: <b style="color:var(--text)">${latest.value} ${u}</b> on ${fmtDate(parseKey(latest.date))}</p>` : ''}
        ${ws.length >= 2 ? lineChart(ws.slice(-30)) : '<div class="empty">Log your weight a few times to see a trend.</div>'}
        ${ws.length ? `<details><summary class="muted small">All entries</summary>${[...ws].reverse().map((w) => `<div class="list-item"><span class="grow">${fmtDate(parseKey(w.date))}</span><b>${w.value} ${u}</b><button class="x" data-action="del-weight" data-arg="${w.date}">✕</button></div>`).join('')}</details>` : ''}
      </div>

      ${healthProgressCards()}

      <div class="card"><h2>Workouts per week</h2>${barChart(weeks.map((w) => ({ label: w.label, value: w.n })), state.settings.workoutsPerWeek)}</div>

      <div class="card"><h2>Calories, last 7 days</h2>${barChart(days.map((d) => ({ label: fmtDate(parseKey(d.k), { weekday: 'narrow' }), value: Math.round(d.kcal) })), state.settings.calorieTarget)}
        <p class="muted small" style="margin:4px 0 0">${(() => { const l = days.filter((d) => d.kcal || d.protein); const avg = (f) => (l.length ? Math.round(l.reduce((a, d) => a + d[f], 0) / l.length) : 0); return `Avg per logged day: protein ${avg('protein')} g · sugar ${avg('sugar')} g`; })()}</p>
      </div>

      <div class="card"><h2>Sets per muscle group (7 days)</h2>
        ${Object.keys(groupSets).length ? MUSCLE_GROUPS.filter((g) => groupSets[g]).map((g) => `
          <div class="row" style="margin:6px 0"><span style="width:84px" class="small">${g}</span>
            <div class="bar grow" style="margin:0;height:10px"><i style="width:${Math.min(100, (groupSets[g] / 20) * 100)}%"></i></div>
            <span class="small muted" style="width:28px;text-align:right">${groupSets[g]}</span></div>`).join('') + '<p class="muted small">Roughly 10–20 hard sets per muscle per week works well for most people.</p>'
          : '<div class="empty">No workouts in the last 7 days.</div>'}
      </div>

      <div class="card"><h2>Personal records</h2>
        ${prList.length ? prList.slice(0, 15).map(([name, p]) => `
          <div class="list-item"><div class="grow"><div class="title">${esc(name)}</div><div class="muted small">${fmtDate(p.date)}</div></div>
          <div style="text-align:right"><b>${p.wt} ${u} × ${p.r}</b><div class="muted small">est. 1RM ${Math.round(p.e1)}</div></div></div>`).join('')
          : '<div class="empty">Log weighted sets to see your PRs.</div>'}
      </div>`;
  },

  settings() {
    const s = state.settings;
    const mt = s.mealTimes;
    return `
      ${aiSettingsCard()}
      ${healthSettingsCard()}
      <div class="card">
        <h2>Profile & goals</h2>
        <label>Your name</label><input data-setting="name" value="${esc(s.name)}" placeholder="Optional">
        <label>Goal</label>
        <select data-setting="goal">
          ${[['lose', 'Lose fat'], ['maintain', 'Maintain / recomp'], ['gain', 'Gain weight & build muscle']].map(([v, l]) => `<option value="${v}" ${s.goal === v ? 'selected' : ''}>${l}</option>`).join('')}
        </select>
        <div class="grid2">
          <div><label>Sex</label><select data-setting="sex"><option value="" ${!s.sex ? 'selected' : ''}>Select…</option><option value="male" ${s.sex === 'male' ? 'selected' : ''}>Male</option><option value="female" ${s.sex === 'female' ? 'selected' : ''}>Female</option></select></div>
          <div><label>Age</label><input data-setting="age" type="number" inputmode="numeric" min="13" max="100" value="${esc(s.age)}"></div>
        </div>
        <label>Height <button class="btn-ghost btn-sm" data-action="toggle-height-unit" style="padding:0 4px">${s.heightUnit === 'cm' ? 'use ft/in' : 'use cm'}</button></label>
        ${s.heightUnit === 'cm'
          ? `<input data-height="cm" type="number" inputmode="decimal" step="0.5" placeholder="cm" value="${s.heightCm ? Math.round(num(s.heightCm) * 2) / 2 : ''}">`
          : (() => { const [ft, inch] = s.heightCm ? cmToFtIn(s.heightCm) : ['', '']; return `<div class="grid2"><input data-height="ft" type="number" inputmode="numeric" placeholder="feet" value="${ft}"><input data-height="in" type="number" inputmode="decimal" step="0.5" placeholder="inches" value="${inch}"></div>`; })()}
        <div class="grid2">
          <div><label>Body weight (${s.unit})</label><input data-profile-weight type="number" inputmode="decimal" step="0.1" value="${(() => { const w = [...state.weights].sort((a, b) => a.date.localeCompare(b.date)).pop(); return w ? w.value : ''; })()}"></div>
          <div><label>Weight unit</label><select data-setting="unit"><option ${s.unit === 'kg' ? 'selected' : ''}>kg</option><option ${s.unit === 'lb' ? 'selected' : ''}>lb</option></select></div>
        </div>
        <label>Activity level${bodyTargets() && bodyTargets().watch ? ' (not used: your Apple Watch data is used instead)' : ''}</label>
        <select data-setting="activity">${Object.entries(ACTIVITY).map(([k, [, l]]) => `<option value="${k}" ${s.activity === k ? 'selected' : ''}>${l}</option>`).join('')}</select>
        ${(() => {
          const t = bodyTargets();
          if (!t) return '<p class="muted small">Fill in sex, age, height and weight to get calorie and protein targets calculated for your body.</p>';
          const goalTxt = { gain: `+${GOAL_KCAL.gain} kcal surplus to gain ~0.25–0.5 kg/week`, lose: `${GOAL_KCAL.lose} kcal deficit to lose ~0.4 kg/week`, maintain: 'no surplus or deficit' }[s.goal];
          return `<div class="card" style="background:var(--card2);margin:12px 0 4px">
            <div class="small" style="line-height:1.6">
              BMI <b>${t.bmi}</b> · Resting burn <b>${t.bmr}</b> kcal<br>
              ${t.watch ? `Maintenance (resting burn + Apple Watch avg ${t.watch.avg} active kcal) <b>${t.maintenance}</b> kcal<br>` : `Maintenance (with activity) <b>${t.maintenance}</b> kcal<br>`}
              Your target: <b>${t.kcal} kcal</b> (${goalTxt})<br>
              Protein: <b>${t.protein} g</b> (${GOAL_PROTEIN[s.goal]} g per kg)
            </div>
            <label class="row" style="margin-top:8px;color:var(--text)"><input type="checkbox" data-setting-bool="autoTargets" ${s.autoTargets ? 'checked' : ''} style="width:auto"> Use these targets automatically</label>
          </div>`;
        })()}
        <div class="grid2">
          <div><label>Daily calories${s.autoTargets && bodyTargets() ? ' (auto)' : ''}</label><input data-setting="calorieTarget" type="number" inputmode="numeric" value="${s.calorieTarget}" ${s.autoTargets && bodyTargets() ? 'disabled' : ''}></div>
          <div><label>Daily protein (g)${s.autoTargets && bodyTargets() ? ' (auto)' : ''}</label><input data-setting="proteinTarget" type="number" inputmode="numeric" value="${s.proteinTarget}" ${s.autoTargets && bodyTargets() ? 'disabled' : ''}></div>
          <div><label>Workouts / week</label><input data-setting="workoutsPerWeek" type="number" inputmode="numeric" min="1" max="14" value="${s.workoutsPerWeek}"></div>
        </div>
        <p class="muted small">Targets are estimates from the Mifflin-St Jeor formula. Log your weight weekly: they update automatically, and if your weight isn't moving the way you want, the app suggests adjusting by ~200 kcal.</p>
      </div>

      <div class="card">
        <h2>Meal reminders</h2>
        <div class="grid2">
          <div><label>Breakfast</label><input type="time" data-meal-time="breakfast" value="${mt.breakfast}"></div>
          <div><label>Lunch</label><input type="time" data-meal-time="lunch" value="${mt.lunch}"></div>
          <div><label>Dinner</label><input type="time" data-meal-time="dinner" value="${mt.dinner}"></div>
        </div>
        <p class="muted small">The app shows a reminder an hour after each meal time if you haven't logged it. To get <b>iPhone notifications</b>, use one of these:</p>
        <h3 style="margin-top:12px">Option A — Calendar alerts (easiest)</h3>
        <button class="btn-primary btn-block" data-action="download-ics">📅 Add reminders to my Calendar</button>
        <p class="muted small">Downloads 3 daily repeating events with an alert at your meal times. Tap <b>Add All</b> when iPhone asks. If nothing happens, open this app's address in Safari and tap the button there. If you change the times, delete the old “FitTrack” events first.</p>
        <h3 style="margin-top:12px">Option B — Shortcuts automation</h3>
        <ol class="steps">
          <li>Open the <b>Shortcuts</b> app → <b>Automation</b> → <b>＋</b> → <b>Time of Day</b>.</li>
          <li>Set the time (e.g. ${fmt12(mt.breakfast)}), <b>Daily</b>, choose <b>Run Immediately</b>.</li>
          <li>Add the action <b>Show Notification</b> with text like “Log your breakfast 🍳”.</li>
          <li>Optionally add <b>Open URLs</b> with <span class="pill">${esc(appURL())}</span> so it opens FitTrack.</li>
          <li>Repeat for lunch and dinner.</li>
        </ol>
      </div>

      <div class="card">
        <h2>Your data</h2>
        <p class="muted small">Everything is stored only on this iPhone. Export a backup now and then (it can be saved to Files or iCloud Drive).</p>
        <div class="grid2">
          <button data-action="export">⬇️ Export backup</button>
          <label class="btn file-btn center" style="margin:0;color:var(--text);font-size:16px">⬆️ Import backup<input type="file" accept="application/json,.json" data-action-change="import"></label>
        </div>
        <button class="btn-danger btn-block" data-action="reset" style="margin-top:10px">Delete all data</button>
      </div>
      <p class="center muted small">FitTrack v${APP_VERSION} · works offline · no account needed</p>`;
  },
};

function fmt12(hhmm) { const [h, m] = hhmm.split(':').map(Number); return `${((h + 11) % 12) + 1}:${pad(m)} ${h < 12 ? 'AM' : 'PM'}`; }
function appURL() { return location.origin + location.pathname.replace(/index\.html$/, ''); }
function durationMin(w) { return Math.max(1, Math.round((new Date(w.end || Date.now()) - new Date(w.start)) / 60000)); }

function mealRow(m) {
  return `
    <div class="list-item" data-action="edit-meal" data-arg="${m.id}">
      ${m.photoId ? `<img class="thumb" data-photo="${m.photoId}" alt="">` : ''}
      <div class="grow">
        <div class="title">${esc(m.text || 'Meal')}</div>
        <div class="muted small">${fmt12(m.time)}${m.kcal ? ` · ${num(m.kcal)} kcal` : ''}${m.protein ? ` · ${num(m.protein)} g protein` : ''}${m.sugar ? ` · ${num(m.sugar)} g sugar` : ''}</div>
      </div>
    </div>`;
}

function todayMealsCard() {
  const meals = mealsOn(dateKey()).sort((a, b) => a.time.localeCompare(b.time));
  return `
    <div class="card">
      <div class="row between"><h2 style="margin:0">Today's meals</h2><button class="btn-ghost" data-action="tab" data-arg="food">See all</button></div>
      ${meals.length ? meals.map((m) => mealRow({ ...m, text: `${MEAL_ICON[m.type]} ${m.text || cap(m.type)}` })).join('') : '<div class="empty">Nothing logged yet today.</div>'}
    </div>`;
}

function activeWorkoutView(w) {
  return `
    <div class="card row between">
      <div><div class="muted small">Started ${fmtTime(w.start)}</div><div class="timer" id="timer">0:00</div></div>
      <button class="btn-primary" data-action="finish-workout">Finish</button>
    </div>
    ${hasAI() ? `<div class="card"><h3>💬 Log by talking or photo</h3>${composerHTML('workout', 'e.g. 2 sets of 10 at 40 kg on dual axis incline press')}${recentReplyHTML('workout')}</div>` : ''}
    ${w.exercises.map((e, i) => {
      const [rl, wl] = unitLabels(e.group);
      const prev = lastPerformance(e.name, w.id);
      const tip = prev && overloadTip(e.name, prev.sets, e.group);
      return `
        <div class="card">
          <div class="row between">
            <div class="grow"><h2 style="margin:0">${esc(e.name)}</h2><span class="pill">${esc(e.group)}</span></div>
            <button class="x" data-action="remove-exercise" data-arg="${i}" aria-label="Remove exercise">🗑</button>
          </div>
          ${prev ? `<div class="muted small" style="margin-top:6px">Last time (${fmtDate(prev.date, { month: 'short', day: 'numeric' })}): ${esc(summarizeSets(prev.sets, e.group))}</div>` : ''}
          ${tip ? `<div class="hint">💡 ${esc(tip)}</div>` : ''}
          ${e.sets.length ? `
            <table class="sets"><tr><th>Set</th><th>${rl}</th><th>${wl}</th><th></th></tr>
              ${e.sets.map((st, j) => `<tr data-action="edit-set" data-arg="${i}:${j}"><td>${j + 1}</td><td>${num(st.reps)}</td><td>${setWeightText(st)}</td>
                <td><button class="x" data-action="remove-set" data-arg="${i}:${j}" aria-label="Remove set">✕</button></td></tr>`).join('')}
            </table>` : ''}
          ${(e.photos || []).length ? `<div class="photo-strip">${e.photos.map((p) => `<img class="thumb" data-photo="${p}" alt="">`).join('')}</div>` : ''}
          <div class="row" style="margin-top:6px">
            <button class="btn-sm grow" data-action="add-set" data-arg="${i}">＋ Add set</button>
            <label class="btn btn-sm file-btn" style="margin:0;color:var(--text)">📷 Photo<input type="file" accept="image/*" data-exercise-photo="${i}"></label>
          </div>
        </div>`;
    }).join('')}
    <button class="btn-primary btn-block" data-action="add-exercise">＋ Add exercise</button>
    <label>Notes</label>
    <textarea data-workout-notes placeholder="How did it feel?">${esc(w.notes || '')}</textarea>
    <button class="btn-danger btn-block" data-action="discard-workout" style="margin-top:12px">Discard workout</button>`;
}

function startTimer() {
  const w = activeWorkout();
  const tick = () => {
    const el = $('#timer');
    if (!el || !w) return;
    const sec = Math.floor((Date.now() - new Date(w.start)) / 1000);
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    el.textContent = h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  };
  tick();
  timerHandle = setInterval(tick, 1000);
}

// ---------- Charts (plain SVG) ----------
function lineChart(points) {
  const W = 320, H = 140, P = 26;
  const vals = points.map((p) => p.value);
  let min = Math.min(...vals), max = Math.max(...vals);
  if (max - min < 2) { min -= 1; max += 1; }
  const x = (i) => P + (i * (W - P - 8)) / Math.max(1, points.length - 1);
  const y = (v) => 8 + (H - 30) * (1 - (v - min) / (max - min));
  const path = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join(' ');
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" style="margin-top:8px">
    <text x="0" y="${y(max) + 4}">${round1(max)}</text><text x="0" y="${y(min) + 4}">${round1(min)}</text>
    <path d="${path}" fill="none" stroke="var(--accent)" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>
    ${points.map((p, i) => `<circle cx="${x(i)}" cy="${y(p.value)}" r="3" fill="var(--accent)"/>`).join('')}
    <text x="${P}" y="${H - 4}">${fmtDate(parseKey(points[0].date), { month: 'short', day: 'numeric' })}</text>
    <text x="${W - 8}" y="${H - 4}" text-anchor="end">${fmtDate(parseKey(points[points.length - 1].date), { month: 'short', day: 'numeric' })}</text>
  </svg>`;
}

function barChart(items, target) {
  const W = 320, H = 130, top = 10, bottom = 20;
  const max = Math.max(target || 0, ...items.map((i) => i.value), 1);
  const bw = (W - 8) / items.length;
  const y = (v) => top + (H - top - bottom) * (1 - v / max);
  return `<svg viewBox="0 0 ${W} ${H}" width="100%">
    ${target ? `<line x1="0" x2="${W}" y1="${y(target)}" y2="${y(target)}" stroke="var(--muted)" stroke-dasharray="4 4" stroke-width="1"/>` : ''}
    ${items.map((it, i) => {
      const h = H - bottom - y(it.value);
      const cx = 4 + i * bw + bw / 2;
      return `<rect x="${cx - bw * 0.32}" y="${y(it.value)}" width="${bw * 0.64}" height="${Math.max(0, h)}" rx="4" fill="${target && it.value > target * 1.1 && target > 50 ? 'var(--warn)' : 'var(--accent)'}"/>
        ${it.value ? `<text x="${cx}" y="${y(it.value) - 3}" text-anchor="middle">${it.value}</text>` : ''}
        <text x="${cx}" y="${H - 5}" text-anchor="middle">${esc(it.label)}</text>`;
    }).join('')}
  </svg>`;
}

// ---------- Bottom sheet ----------
function openSheet(html, onMount) {
  const sheet = $('#sheet');
  sheet.innerHTML = html;
  sheet.hidden = false;
  $('#sheet-backdrop').hidden = false;
  document.body.classList.add('sheet-open');
  hydratePhotos(sheet);
  if (onMount) onMount(sheet);
}
// iPhone keeps fixed elements behind the keyboard: lift the sheet above it instead.
function fitSheetToKeyboard() {
  const vv = window.visualViewport, sheet = $('#sheet');
  if (!vv || sheet.hidden) return;
  const kb = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
  if (kb > 80) {
    sheet.style.bottom = `${kb}px`;
    sheet.style.maxHeight = `${Math.round(vv.height - 16)}px`;
    sheet.style.paddingBottom = '14px';
    const a = document.activeElement;
    if (a && sheet.contains(a)) {
      // Show the field with its label above it.
      const box = a.closest('div') || a;
      const top = box.getBoundingClientRect().top - sheet.getBoundingClientRect().top + sheet.scrollTop - 10;
      const bottom = a.getBoundingClientRect().bottom - sheet.getBoundingClientRect().top + sheet.scrollTop + 10;
      if (bottom > sheet.scrollTop + sheet.clientHeight || top < sheet.scrollTop) sheet.scrollTop = Math.max(0, top);
    }
  } else {
    sheet.style.bottom = sheet.style.maxHeight = sheet.style.paddingBottom = '';
  }
}
if (window.visualViewport) {
  visualViewport.addEventListener('resize', fitSheetToKeyboard);
  visualViewport.addEventListener('scroll', fitSheetToKeyboard);
}
document.addEventListener('focusin', (e) => { if (e.target.closest && e.target.closest('#sheet')) setTimeout(fitSheetToKeyboard, 50); });

function closeSheet() {
  $('#sheet').style.bottom = $('#sheet').style.maxHeight = $('#sheet').style.paddingBottom = '';
  $('#sheet').hidden = true;
  $('#sheet-backdrop').hidden = true;
  $('#sheet').innerHTML = '';
  $('#sheet').classList.remove('tall');
  document.body.classList.remove('sheet-open');
}

// ---------- Actions ----------
const ACTIONS = {
  tab: (arg) => go(arg),

  'start-workout': () => startWorkout(),
  'discard-workout': () => discardWorkout(false),
  'close-sheet': () => closeSheet(),
  'toggle-height-unit': () => { state.settings.heightUnit = state.settings.heightUnit === 'cm' ? 'ftin' : 'cm'; save(); render(); },
};

function startWorkout(presetExercises) {
  {
    if (activeWorkout()) return go('workout');
    const w = { id: uid(), start: new Date().toISOString(), end: null, notes: '', exercises: presetExercises || [] };
    state.workouts.push(w);
    state.activeWorkoutId = w.id;
    save();
    go('workout');
    if (!w.exercises.length) ACTIONS['add-exercise']();
  }
}

Object.assign(ACTIONS, {
  'repeat-workout': (id) => {
    const src = state.workouts.find((w) => w.id === id);
    startWorkout(src.exercises.map((e) => ({ name: e.name, group: e.group, sets: [] })));
  },

  'add-exercise': () => {
    const recent = [];
    finishedWorkouts().forEach((w) => w.exercises.forEach((e) => { if (!recent.includes(e.name)) recent.push(e.name); }));
    const groups = {};
    allExercises().forEach((e) => (groups[e.group] = groups[e.group] || []).push(e.name));
    openSheet(`
      <div class="row between"><h2>Add exercise</h2><button class="btn-ghost" data-action="close-sheet">Close</button></div>
      <input id="ex-search" placeholder="Search, or type any exercise name" autocomplete="off" enterkeyhint="done">
      <div id="ex-custom" class="hidden custom-ex">
        <button class="btn-primary btn-block" id="ex-create">＋ Add “<span></span>”</button>
        <div class="row" style="margin-top:6px"><span class="muted small">Muscle group:</span>
          <select id="ex-group" class="grow" style="padding:7px 10px">${[...MUSCLE_GROUPS, 'Other'].map((g) => `<option>${g}</option>`).join('')}</select></div>
      </div>
      <div id="ex-list">
        ${recent.length ? `<label>Recent</label><div class="chips">${recent.slice(0, 10).map((n) => `<button class="chip" data-pick="${esc(n)}">${esc(n)}</button>`).join('')}</div>` : ''}
        ${Object.entries(groups).map(([g, names]) => `<label>${g}</label><div class="chips">${names.map((n) => `<button class="chip" data-pick="${esc(n)}">${esc(n)}</button>`).join('')}</div>`).join('')}
      </div>`, (sheet) => {
      sheet.classList.add('tall');
      const search = $('#ex-search', sheet);
      search.focus();
      const pick = (name, group) => {
        const w = activeWorkout();
        w.exercises.push({ name, group: group || groupOf(name), sets: [] });
        save();
        closeSheet();
        render();
        setTimeout(() => window.scrollTo(0, document.body.scrollHeight), 50);
      };
      sheet.addEventListener('click', (e) => {
        const b = e.target.closest('[data-pick]');
        if (b) pick(b.dataset.pick);
      });
      search.addEventListener('input', () => {
        const q = search.value.trim().toLowerCase();
        let anyExact = false;
        sheet.querySelectorAll('[data-pick]').forEach((b) => {
          const n = b.dataset.pick.toLowerCase();
          b.classList.toggle('hidden', q && !n.includes(q));
          if (n === q) anyExact = true;
        });
        sheet.querySelectorAll('#ex-list label').forEach((l) => {
          const chips = l.nextElementSibling;
          l.classList.toggle('hidden', !chips.querySelector('[data-pick]:not(.hidden)'));
        });
        $('#ex-custom', sheet).classList.toggle('hidden', !q || anyExact);
        $('#ex-create span', sheet).textContent = search.value.trim();
        $('#ex-group', sheet).value = guessGroup(q);
      });
      search.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Enter') return;
        ev.preventDefault();
        const q = search.value.trim().toLowerCase();
        if (!q) return;
        const exact = allExercises().find((x) => x.name.toLowerCase() === q);
        if (exact) return pick(exact.name);
        $('#ex-create', sheet).click();
      });
      $('#ex-create', sheet).addEventListener('click', () => {
        const name = search.value.trim();
        const group = $('#ex-group', sheet).value;
        if (!name) return;
        const pretty = name.replace(/\b\w/g, (c) => c.toUpperCase());
        state.customExercises.push({ name: pretty, group });
        pick(pretty, group);
      });
    });
  },

  'remove-exercise': (i) => {
    const w = activeWorkout();
    if (w.exercises[i].sets.length && !confirm(`Remove ${w.exercises[i].name} and its sets?`)) return;
    w.exercises.splice(i, 1);
    save(); render();
  },

  'add-set': (i) => setSheet(Number(i), null),
  'edit-set': (arg) => { const [i, j] = arg.split(':').map(Number); setSheet(i, j); },

  'remove-set': (arg) => {
    const [i, j] = arg.split(':').map(Number);
    activeWorkout().exercises[i].sets.splice(j, 1);
    save(); render();
  },

  'finish-workout': () => {
    const w = activeWorkout();
    w.exercises = w.exercises.filter((e) => e.sets.length);
    if (!w.exercises.length) {
      if (!confirm('No sets logged. Discard this workout?')) return;
      return discardWorkout(true);
    }
    w.end = new Date().toISOString();
    state.activeWorkoutId = null;
    save();
    const prs = newPRs(w);
    go('workout');
    openSheet(`
      <h2>Workout complete 💪</h2>
      <div class="grid2" style="margin:10px 0">
        <div class="stat"><div class="label">Duration</div><div class="value">${durationMin(w)} <small>min</small></div></div>
        <div class="stat"><div class="label">Sets</div><div class="value">${setCount(w)}</div></div>
        <div class="stat"><div class="label">Exercises</div><div class="value">${w.exercises.length}</div></div>
        <div class="stat"><div class="label">Volume</div><div class="value">${Math.round(volume(w)).toLocaleString()} <small>${state.settings.unit}</small></div></div>
      </div>
      ${prs.length ? `<div class="card" style="background:var(--card2)"><h3>🏆 New personal records</h3>${prs.map((p) => `<div class="small">${esc(p)}</div>`).join('')}</div>` : ''}
      <p class="muted small">Eat a protein-rich meal in the next couple of hours to help recovery.</p>
      <button class="btn-primary btn-block" data-action="close-sheet">Done</button>`);
  },


  'view-workout': (id) => {
    const w = state.workouts.find((x) => x.id === id);
    openSheet(`
      <h2>${fmtDate(w.start, { weekday: 'long', month: 'long', day: 'numeric' })}</h2>
      <p class="muted small" style="margin:0">${fmtTime(w.start)} · ${durationMin(w)} min · ${setCount(w)} sets · ${Math.round(volume(w)).toLocaleString()} ${state.settings.unit} volume</p>
      ${w.exercises.map((e) => `<div class="list-item"><div class="grow"><div class="title">${esc(e.name)}</div><div class="muted small">${esc(summarizeSets(e.sets, e.group))}</div>${(e.photos || []).length ? `<div class="photo-strip">${e.photos.map((p) => `<img class="thumb" data-photo="${p}" alt="">`).join('')}</div>` : ''}</div></div>`).join('')}
      ${w.notes ? `<p><i>${esc(w.notes)}</i></p>` : ''}
      <button class="btn-primary btn-block" data-action="repeat-workout" data-arg="${w.id}" style="margin-top:10px">↻ Do this workout again</button>
      <button class="btn-danger btn-block" data-action="delete-workout" data-arg="${w.id}">Delete workout</button>`);
  },

  'delete-workout': (id) => {
    if (!confirm('Delete this workout?')) return;
    state.workouts = state.workouts.filter((w) => w.id !== id);
    save(); closeSheet(); render();
  },

  'add-meal': (arg) => {
    let type = null, photo = false;
    if (arg && arg.startsWith('photo')) { photo = true; type = arg.split(':')[1] || null; }
    else if (arg) type = arg;
    mealSheet(null, type || guessMealType(), photo);
  },

  'edit-meal': (id) => mealSheet(state.meals.find((m) => m.id === id)),

  'food-day': (delta) => {
    const next = addDays(parseKey(foodDay), Number(delta));
    if (next > new Date()) return;
    foodDay = dateKey(next);
    render();
  },

  'log-weight': () => {
    const last = [...state.weights].sort((a, b) => a.date.localeCompare(b.date)).pop();
    openSheet(`
      <h2>Log body weight</h2>
      <div class="grid2">
        <div><label>Weight (${state.settings.unit})</label><input id="w-val" type="number" inputmode="decimal" step="0.1" value="${last ? last.value : ''}"></div>
        <div><label>Date</label><input id="w-date" type="date" value="${dateKey()}" max="${dateKey()}"></div>
      </div>
      <button class="btn-primary btn-block" id="w-save" style="margin-top:14px">Save</button>`, (sheet) => {
      $('#w-val', sheet).focus();
      $('#w-save', sheet).addEventListener('click', () => {
        const value = num($('#w-val', sheet).value);
        const date = $('#w-date', sheet).value || dateKey();
        if (!value) return toast('Enter a weight');
        state.weights = state.weights.filter((w) => w.date !== date);
        state.weights.push({ date, value: round1(value) });
        save(); closeSheet(); render(); toast('Weight saved');
      });
    });
  },

  'del-weight': (date) => {
    state.weights = state.weights.filter((w) => w.date !== date);
    save(); render();
  },

  'download-ics': () => {
    const blob = new Blob([buildICS()], { type: 'text/calendar;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'fittrack-meal-reminders.ics';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  },

  export: async () => {
    toast('Preparing backup…');
    const photos = await photoDB.all();
    const photoData = {};
    for (const [id, blob] of Object.entries(photos)) photoData[id] = await blobToDataURL(blob);
    const data = JSON.stringify({ app: 'fittrack', version: 1, exportedAt: new Date().toISOString(), state: { ...state, ai: { key: '', model: '', models: [] } }, photos: photoData });
    const file = new File([data], `fittrack-backup-${dateKey()}.json`, { type: 'application/json' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: 'FitTrack backup' }); return; } catch (e) { if (e.name === 'AbortError') return; }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file);
    a.download = file.name;
    a.click();
  },

  reset: async () => {
    if (!confirm('Delete ALL workouts, meals, photos and settings from this device?')) return;
    if (!confirm('Are you sure? Export a backup first if you might want it.')) return;
    const photos = await photoDB.all();
    await Promise.all(Object.keys(photos).map((id) => photoDB.del(id)));
    state = structuredClone(DEFAULT_STATE);
    save(); go('today'); toast('All data deleted');
  },

});

function discardWorkout(skipConfirm) {
  if (!skipConfirm && !confirm('Discard this workout? This cannot be undone.')) return;
  state.workouts = state.workouts.filter((w) => w.id !== state.activeWorkoutId);
  state.activeWorkoutId = null;
  save(); render();
}

function newPRs(w) {
  const out = [];
  w.exercises.forEach((e) => {
    if (isCardio(e.group)) return;
    const best = (sets) => Math.max(0, ...sets.filter((s) => num(s.weight) && num(s.reps)).map((s) => est1RM(num(s.weight), num(s.reps))));
    const now = best(e.sets);
    if (!now) return;
    let prev = 0, seen = false;
    finishedWorkouts().forEach((o) => {
      if (o.id === w.id) return;
      o.exercises.filter((x) => x.name === e.name).forEach((x) => { seen = true; prev = Math.max(prev, best(x.sets)); });
    });
    if (seen && now > prev) {
      const top = e.sets.reduce((a, s) => (est1RM(num(s.weight), num(s.reps)) > est1RM(num(a.weight), num(a.reps)) ? s : a));
      out.push(`${e.name}: ${num(top.weight)} ${state.settings.unit} × ${num(top.reps)}`);
    }
  });
  return out;
}

function guessMealType() {
  const m = new Date().getHours() * 60 + new Date().getMinutes();
  const mt = state.settings.mealTimes;
  const pts = ['breakfast', 'lunch', 'dinner'].map((t) => [t, Math.abs(m - minutesOf(mt[t]))]).sort((a, b) => a[1] - b[1]);
  return pts[0][1] <= 120 ? pts[0][0] : 'snack';
}

function guessGroup(q) {
  const rules = [
    [/run|treadmill|cycl|bike|row(ing|er)\b|ellip|swim|walk|jump rope|stair|cardio|hiit/, 'Cardio'],
    [/squat|leg|lunge|calf|hip thrust|glute|hamstring|quad|deadlift|rdl|step.?up|adductor|abductor/, 'Legs'],
    [/curl|tricep|bicep|skull|kickback|forearm|wrist|hammer/, 'Arms'],
    [/shoulder|overhead|lateral|rear delt|arnold|upright|military|shrug/, 'Shoulders'],
    [/row|pull|lat\b|lats|chin|back|face pull/, 'Back'],
    [/bench|chest|incline|decline|fly|flye|pec|push.?up|dip|press/, 'Chest'],
    [/plank|crunch|ab\b|abs|core|sit.?up|oblique|twist|leg raise/, 'Core'],
  ];
  const hit = rules.find(([re]) => re.test(q));
  return hit ? hit[1] : 'Other';
}

function setSheet(i, j) {
  const w = activeWorkout();
  const e = w.exercises[i];
  const [rl, wl] = unitLabels(e.group);
  const editing = j !== null;
  const prev = lastPerformance(e.name, w.id);
  const base = editing ? e.sets[j] : e.sets[e.sets.length - 1] || (prev && prev.sets[Math.min(e.sets.length, prev.sets.length - 1)]) || { reps: '', weight: '' };
  const appUnit = state.settings.unit;
  state.exerciseUnits = state.exerciseUnits || {};
  // Start in the unit this set (or this exercise last time) was entered in.
  let unit = (base.unit && base.raw != null ? base.unit : null) || state.exerciseUnits[e.name] || appUnit;
  const baseWeight = base.weight === '' || base.weight == null ? '' : round1(base.unit === unit && base.raw != null ? num(base.raw) : convertWeight(num(base.weight), appUnit, unit));
  const step = () => (unit === 'lb' ? 5 : 2.5);
  openSheet(`
    <h2>${esc(e.name)} — set ${editing ? j + 1 : e.sets.length + 1}</h2>
    ${prev && !editing ? `<p class="muted small" style="margin:0">Last time: ${esc(summarizeSets(prev.sets, e.group))}</p>` : ''}
    <div class="grid2" style="align-items:end">
      <div><label>${cap(rl)}</label><input id="s-reps" type="number" inputmode="numeric" value="${base.reps ?? ''}"></div>
      <div>${isCardio(e.group) ? '<label>Distance (km)</label>' : `<div class="row between" style="margin:10px 0 4px;font-size:13px;color:var(--muted)">Weight <span class="seg" id="s-unit">${['kg', 'lb'].map((u) => `<button type="button" data-unit="${u}" class="${u === unit ? 'on' : ''}">${u}</button>`).join('')}</span></div>`}<input id="s-weight" type="number" inputmode="decimal" step="0.5" value="${isCardio(e.group) ? base.weight ?? '' : baseWeight}" placeholder="${isCardio(e.group) ? 'optional' : '0 = bodyweight'}"></div>
    </div>
    <div class="row" style="margin-top:8px;gap:6px">
      ${[-1, +1].map((d) => `<button class="btn-sm grow" data-bump="reps" data-d="${d}">${d > 0 ? '+' : '−'}1 ${rl}</button>`).join('')}
      ${isCardio(e.group) ? '' : [-1, +1].map((d) => `<button class="btn-sm grow" data-bump="weight" data-d="${d}">${d > 0 ? '+' : '−'}<span data-step>${step()}</span></button>`).join('')}
    </div>
    <button class="btn-primary btn-block" id="s-save" style="margin-top:14px">${editing ? 'Update set' : 'Save set'}</button>`, (sheet) => {
    const r = $('#s-reps', sheet), wt = $('#s-weight', sheet);
    r.focus(); r.select();
    sheet.addEventListener('click', (ev) => {
      const u = ev.target.closest('[data-unit]');
      if (u) {
        // Switching unit keeps the number as typed: it just says which unit it is in.
        unit = u.dataset.unit;
        sheet.querySelectorAll('[data-unit]').forEach((x) => x.classList.toggle('on', x === u));
        sheet.querySelectorAll('[data-step]').forEach((x) => (x.textContent = step()));
        return;
      }
      const b = ev.target.closest('[data-bump]');
      if (!b) return;
      const inp = b.dataset.bump === 'reps' ? r : wt;
      const d = b.dataset.bump === 'weight' ? Number(b.dataset.d) * step() : Number(b.dataset.d);
      inp.value = Math.max(0, round1(num(inp.value) + d));
    });
    const submit = () => {
      if (!num(r.value)) return toast(`Enter ${rl}`);
      let set = { reps: num(r.value), weight: num(wt.value) };
      if (!isCardio(e.group)) {
        state.exerciseUnits[e.name] = unit;
        if (unit !== appUnit && num(wt.value)) set = { reps: set.reps, weight: round1(convertWeight(num(wt.value), unit, appUnit)), raw: num(wt.value), unit };
      }
      if (editing) e.sets[j] = set; else e.sets.push(set);
      save(); closeSheet(); render();
      if (!editing) toast(`Set ${e.sets.length} saved`);
    };
    $('#s-save', sheet).addEventListener('click', submit);
    [r, wt].forEach((inp) => inp.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') submit(); }));
  });
}

function mealSheet(meal, defaultType, openCamera) {
  const editing = !!meal;
  const m = meal || { type: defaultType, date: foodDayForNewMeal(), time: nowTime(), text: '', kcal: '', protein: '', sugar: '', photoId: null };
  let pendingPhoto = null; // Blob
  let removePhoto = false;
  const recentFoods = [];
  [...state.meals].reverse().forEach((x) => { if (x.text && !recentFoods.some((r) => r.name === x.text)) recentFoods.push({ name: x.text, kcal: x.kcal, protein: x.protein, sugar: x.sugar }); });

  openSheet(`
    <h2>${editing ? 'Edit meal' : 'Log a meal'}</h2>
    <div class="grid2">
      <div><label>Meal</label><select id="m-type">${MEAL_TYPES.map((t) => `<option value="${t}" ${m.type === t ? 'selected' : ''}>${MEAL_ICON[t]} ${cap(t)}</option>`).join('')}</select></div>
      <div><label>Time</label><input id="m-time" type="time" value="${m.time}"></div>
    </div>
    <label>Day</label><input id="m-date" type="date" value="${m.date}" max="${dateKey()}">
    <label>What did you eat?</label>
    <input id="m-text" list="food-list" value="${esc(m.text)}" placeholder="e.g. Chicken breast with rice" autocomplete="off">
    <datalist id="food-list">${[...recentFoods, ...FOODS].map((f) => `<option value="${esc(f.name)}">`).join('')}</datalist>
    ${!editing && recentFoods.length ? `<div class="chips" style="margin-top:8px">${recentFoods.slice(0, 6).map((f, i) => `<button class="chip" data-recent="${i}">${esc(f.name)}</button>`).join('')}</div>` : ''}
    <div class="grid2" style="grid-template-columns:1fr 1fr 1fr">
      <div><label>Calories</label><input id="m-kcal" type="number" inputmode="numeric" value="${m.kcal || ''}" placeholder="kcal"></div>
      <div><label>Protein (g)</label><input id="m-protein" type="number" inputmode="numeric" value="${m.protein || ''}" placeholder="g"></div>
      <div><label>Sugar (g)</label><input id="m-sugar" type="number" inputmode="numeric" value="${m.sugar || ''}" placeholder="g"></div>
    </div>
    ${hasAI() ? '<button class="btn-sm btn-block" id="m-ai" style="margin-top:8px">✨ Estimate calories, protein & sugar with AI</button>' : ''}
    <label>Photo</label>
    <div class="row">
      <label class="btn btn-sm file-btn" style="margin:0;color:var(--text)">📸 Camera<input id="m-cam" type="file" accept="image/*" capture="environment"></label>
      <label class="btn btn-sm file-btn" style="margin:0;color:var(--text)">🖼️ Library<input id="m-lib" type="file" accept="image/*"></label>
      <button class="btn-sm btn-danger ${m.photoId ? '' : 'hidden'}" id="m-rmphoto">Remove</button>
    </div>
    <img id="m-preview" class="photo-preview ${m.photoId ? '' : 'hidden'}" ${m.photoId ? `data-photo="${m.photoId}"` : ''} alt="">
    <button class="btn-primary btn-block" id="m-save" style="margin-top:14px">${editing ? 'Save changes' : 'Save meal'}</button>
    ${editing ? '<button class="btn-danger btn-block" id="m-del">Delete meal</button>' : ''}`, (sheet) => {
    const text = $('#m-text', sheet), kcal = $('#m-kcal', sheet), prot = $('#m-protein', sheet), sug = $('#m-sugar', sheet), prev = $('#m-preview', sheet);

    const fill = (f) => { text.value = f.name; if (f.kcal) kcal.value = f.kcal; if (f.protein) prot.value = f.protein; if (f.sugar != null && f.sugar !== '') sug.value = f.sugar; };
    sheet.addEventListener('click', (e) => {
      const b = e.target.closest('[data-recent]');
      if (b) fill(recentFoods[Number(b.dataset.recent)]);
    });
    text.addEventListener('change', () => {
      const f = [...recentFoods, ...FOODS].find((x) => x.name === text.value);
      if (f && !kcal.value && !prot.value) fill(f);
    });

    const onFile = async (ev) => {
      const file = ev.target.files[0];
      if (!file) return;
      try {
        pendingPhoto = await compressImage(file);
        removePhoto = false;
        prev.src = URL.createObjectURL(pendingPhoto);
        prev.classList.remove('hidden');
        $('#m-rmphoto', sheet).classList.remove('hidden');
      } catch (err) { toast(err.message); }
    };
    $('#m-cam', sheet).addEventListener('change', onFile);
    $('#m-lib', sheet).addEventListener('change', onFile);
    $('#m-rmphoto', sheet).addEventListener('click', () => {
      pendingPhoto = null; removePhoto = true;
      prev.classList.add('hidden'); prev.removeAttribute('src');
      $('#m-rmphoto', sheet).classList.add('hidden');
    });

    const aiBtn = $('#m-ai', sheet);
    if (aiBtn) aiBtn.addEventListener('click', async () => {
      let photo = pendingPhoto;
      if (!photo && m.photoId && !removePhoto) photo = await photoDB.get(m.photoId);
      if (!text.value.trim() && !photo) return toast('Describe the meal or add a photo first');
      aiBtn.disabled = true; aiBtn.textContent = '✨ Estimating…';
      try {
        const est = await estimateMeal(text.value.trim(), photo);
        if (!text.value.trim() && est.description) text.value = est.description;
        if (est.kcal) kcal.value = Math.round(num(est.kcal));
        if (est.protein) prot.value = Math.round(num(est.protein));
        if (est.sugar != null) sug.value = Math.round(num(est.sugar));
        aiBtn.textContent = '✨ Estimated — edit if needed';
      } catch (err) {
        toast(err.message);
        aiBtn.textContent = '✨ Estimate calories, protein & sugar with AI';
      }
      aiBtn.disabled = false;
    });

    $('#m-save', sheet).addEventListener('click', async () => {
      if (!text.value.trim() && !pendingPhoto && !(m.photoId && !removePhoto)) return toast('Add a description or a photo');
      const rec = editing ? m : { id: uid(), date: m.date };
      Object.assign(rec, {
        type: $('#m-type', sheet).value,
        time: $('#m-time', sheet).value || nowTime(),
        date: $('#m-date', sheet).value && $('#m-date', sheet).value <= dateKey() ? $('#m-date', sheet).value : (rec.date || m.date),
        text: text.value.trim(),
        kcal: num(kcal.value) || '',
        protein: num(prot.value) || '',
        sugar: sug.value === '' ? '' : num(sug.value),
      });
      if ((pendingPhoto || removePhoto) && rec.photoId) { await photoDB.del(rec.photoId); photoURLs.delete(rec.photoId); rec.photoId = null; }
      if (pendingPhoto) { rec.photoId = uid(); await photoDB.put(rec.photoId, pendingPhoto); }
      if (!editing) state.meals.push(rec);
      save(); closeSheet(); render();
      toast(editing ? 'Meal updated' : `${cap(rec.type)} logged`);
    });

    const del = $('#m-del', sheet);
    if (del) del.addEventListener('click', async () => {
      if (!confirm('Delete this meal?')) return;
      if (m.photoId) await photoDB.del(m.photoId);
      state.meals = state.meals.filter((x) => x.id !== m.id);
      save(); closeSheet(); render();
    });

    if (openCamera) $('#m-cam', sheet).click();
  });
}
// When browsing a past day on the Food tab, new meals go to that day.
function foodDayForNewMeal() { return currentTab === 'food' ? foodDay : dateKey(); }

function buildICS() {
  const mt = state.settings.mealTimes;
  const url = appURL();
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  const first = new Date();
  const d = `${first.getFullYear()}${pad(first.getMonth() + 1)}${pad(first.getDate())}`;
  const events = [['breakfast', '🍳'], ['lunch', '🥗'], ['dinner', '🍲']].map(([meal, ico]) => {
    const [h, m] = mt[meal].split(':');
    return [
      'BEGIN:VEVENT',
      `UID:fittrack-${meal}-${stamp}@fittrack`,
      `DTSTAMP:${stamp}`,
      `DTSTART:${d}T${h}${m}00`,
      'DURATION:PT10M',
      'RRULE:FREQ=DAILY',
      `SUMMARY:${ico} FitTrack: log your ${meal}`,
      `DESCRIPTION:Open FitTrack and log what you ate (or snap a photo): ${url}`,
      `URL:${url}`,
      'TRANSP:TRANSPARENT',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      `DESCRIPTION:Log your ${meal} in FitTrack`,
      'TRIGGER:PT0M',
      'END:VALARM',
      'END:VEVENT',
    ].join('\r\n');
  });
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//FitTrack//Meal Reminders//EN', 'CALSCALE:GREGORIAN', ...events, 'END:VCALENDAR', ''].join('\r\n');
}

function blobToDataURL(blob) {
  return new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(blob); });
}

async function importBackup(file) {
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== 'fittrack' || !data.state) throw new Error('Not a FitTrack backup');
    if (!confirm('Replace all current data with this backup?')) return;
    for (const [id, url] of Object.entries(data.photos || {})) {
      const blob = await (await fetch(url)).blob();
      await photoDB.put(id, blob);
    }
    const ai = state.ai;
    localStorage.setItem(STORE_KEY, JSON.stringify({ ...data.state, ai }));
    state = load();
    photoURLs.clear();
    go('today');
    toast('Backup restored');
  } catch (e) {
    toast(e.message || 'Import failed');
  }
}

// ---------- Event wiring ----------
document.addEventListener('click', (e) => {
  const tabBtn = e.target.closest('#tabs button');
  if (tabBtn) return go(tabBtn.dataset.tab);
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const fn = ACTIONS[el.dataset.action];
  if (fn) { e.stopPropagation(); if (el.closest('#sheet') && !['close-sheet'].includes(el.dataset.action)) closeSheet(); fn(el.dataset.arg, el); }
});
$('#sheet-backdrop').addEventListener('click', closeSheet);

document.addEventListener('change', (e) => {
  const t = e.target;
  if (t.dataset.setting) {
    const k = t.dataset.setting;
    state.settings[k] = ['calorieTarget', 'proteinTarget', 'workoutsPerWeek', 'age'].includes(k) ? Math.max(1, Math.round(num(t.value))) : t.value;
    save(); toast('Saved');
    if (currentTab === 'settings') render();
  } else if (t.dataset.settingBool) {
    state.settings[t.dataset.settingBool] = t.checked;
    save(); render(); toast('Saved');
  } else if (t.dataset.height) {
    if (t.dataset.height === 'cm') state.settings.heightCm = num(t.value) || '';
    else {
      const box = t.closest('.grid2');
      const ft = num($('[data-height=ft]', box).value), inch = num($('[data-height=in]', box).value);
      state.settings.heightCm = ft || inch ? Math.round((ft * 12 + inch) * 2.54 * 10) / 10 : '';
    }
    save(); render(); toast('Saved');
  } else if (t.dataset.profileWeight !== undefined) {
    const v = round1(num(t.value));
    if (v > 0) {
      const d = dateKey();
      state.weights = state.weights.filter((w) => w.date !== d);
      state.weights.push({ date: d, value: v });
      save(); render(); toast('Weight saved (also logged in Progress)');
    }
  } else if (t.dataset.mealTime) {
    if (t.value) { state.settings.mealTimes[t.dataset.mealTime] = t.value; save(); toast('Saved'); }
  } else if (t.dataset.exercisePhoto !== undefined && t.files[0]) {
    const i = Number(t.dataset.exercisePhoto);
    const file = t.files[0];
    t.value = '';
    compressImage(file).then(async (blob) => {
      const id = uid();
      await photoDB.put(id, blob);
      const ex = activeWorkout().exercises[i];
      ex.photos = [...(ex.photos || []), id];
      save(); render(); toast('Photo added');
    }).catch((err) => toast(err.message));
  } else if (t.dataset.actionChange === 'import' && t.files[0]) {
    importBackup(t.files[0]);
    t.value = '';
  }
});
document.addEventListener('input', (e) => {
  if (e.target.matches('[data-workout-notes]')) { activeWorkout().notes = e.target.value; save(); }
});

// Refresh when returning to the app (e.g. from a reminder) so "today" is current.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && $('#sheet').hidden) { foodDay = foodDay > dateKey() ? dateKey() : foodDay; render(); }
});

// Deep links: ?log=lunch or #log opens the meal sheet straight away.
function handleDeepLink() {
  const p = new URLSearchParams(location.search);
  const log = p.get('log');
  if (log) { history.replaceState(null, '', location.pathname); ACTIONS['add-meal'](MEAL_TYPES.includes(log) ? log : null); }
}

// ---------- Boot (after ai.js has loaded) ----------
window.addEventListener('DOMContentLoaded', () => {
  if (activeWorkout()) currentTab = 'workout';
  render();
  handleDeepLink();
});
$('#settings-btn').addEventListener('click', () => go('settings'));
const APP_VERSION = '2.507';
if ('serviceWorker' in navigator) {
  const hadController = !!navigator.serviceWorker.controller;
  let reloaded = false;
  // When a new version takes over, reload once so it shows immediately.
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController && !reloaded) { reloaded = true; location.reload(); }
  });
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((reg) => reg.update()).catch(() => {});
}
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
