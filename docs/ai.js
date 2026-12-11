'use strict';

/* ============================================================
   FitTrack AI coach — Google Gemini API (free tier), called
   directly from the phone with the user's own API key.
   ============================================================ */

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
let coachBusy = false;
let tipAttempted = false;

const hasAI = () => !!(state.ai && state.ai.key);

// ---------- Gemini API ----------
async function discoverModels(key) {
  const res = await fetch(`${GEMINI_BASE}/models?pageSize=1000&key=${encodeURIComponent(key)}`);
  if (!res.ok) throw new Error(await apiError(res));
  const data = await res.json();
  const usable = (data.models || []).filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'));
  const ids = usable.map((m) => m.name.replace(/^models\//, ''));
  // Preferred: stable "gemini-<version>-flash" and "-flash-lite" models, newest first.
  const re = /^gemini-(\d+(?:\.\d+)?)-flash(-lite)?$/;
  let picks = ids.filter((id) => re.test(id)).sort((a, b) => {
    const [, va, la] = a.match(re), [, vb, lb] = b.match(re);
    return parseFloat(vb) - parseFloat(va) || (la ? 1 : 0) - (lb ? 1 : 0);
  });
  // Fallbacks if naming has changed: anything "flash" that isn't a special-purpose variant.
  const extra = ids.filter((id) => /flash/.test(id) && !picks.includes(id) && !/tts|image|audio|live|embed|exp|computer|robot/.test(id))
    .sort((a, b) => (/preview/.test(a) ? 1 : 0) - (/preview/.test(b) ? 1 : 0) || b.localeCompare(a));
  picks = [...picks, ...extra];
  if (!picks.length) throw new Error('No suitable Gemini models were found for this key.');
  return picks;
}

async function apiError(res) {
  let msg = `Error ${res.status}`;
  try {
    const j = await res.json();
    msg = (j.error && j.error.message) || msg;
  } catch {}
  if (res.status === 400 && /api key/i.test(msg)) return 'Your Gemini API key is not valid. Check it in Settings.';
  if (res.status === 429) return 'The free Gemini limit was reached. Wait a minute (or until tomorrow) and try again.';
  if (res.status === 403) return 'This API key is not allowed to use Gemini. Create a new key in Google AI Studio.';
  if (res.status === 404) return `Model not found: ${msg}`;
  return msg;
}

// Thinking settings by model family: keep replies fast (iPhone Safari drops requests idle for ~60 s).
function thinkingConfig(model) {
  if (/^gemini-2\.5-flash/.test(model)) return { thinkingBudget: 0 };
  if (/^gemini-[3-9]/.test(model)) return { thinkingLevel: 'low' };
  return null;
}

// Diagnostics for the last AI requests (shown in Settings; never includes the key).
const aiLog = [];
function logAI(entry) {
  aiLog.unshift({ at: new Date().toLocaleTimeString(), ...entry });
  aiLog.length = Math.min(aiLog.length, 12);
}

// Lets the user cancel a request that is taking too long.
let currentAbort = null;
let busySince = 0;

const FIRST_BYTE_MS = 30000; // no answer at all
const IDLE_MS = 30000;       // answer started, then stalled
const TOTAL_MS = 100000;     // hard limit

// Streams the answer (server-sent events) so the connection is never idle, and returns the full text.
async function streamOnce(model, payload, useThinking) {
  const gen = { ...payload.generationConfig };
  const tc = useThinking ? thinkingConfig(model) : null;
  if (tc) gen.thinkingConfig = tc;
  const ctrl = new AbortController();
  currentAbort = ctrl;
  const t0 = Date.now();
  const log = { model, thinking: tc ? JSON.stringify(tc) : 'default', status: '…', bytes: 0, events: 0, ms: 0 };
  let why = '';
  let timer = setTimeout(() => { why = `no answer after ${FIRST_BYTE_MS / 1000}s`; ctrl.abort(); }, FIRST_BYTE_MS);
  const total = setTimeout(() => { why = `answer not finished after ${TOTAL_MS / 1000}s`; ctrl.abort(); }, TOTAL_MS);
  const bump = () => { clearTimeout(timer); timer = setTimeout(() => { why = `answer stalled for ${IDLE_MS / 1000}s`; ctrl.abort(); }, IDLE_MS); };
  const done = () => { clearTimeout(timer); clearTimeout(total); log.ms = Date.now() - t0; logAI(log); if (currentAbort === ctrl) currentAbort = null; };
  let text = '', blocked = '', finish = '', buf = '';
  try {
    const res = await fetch(`${GEMINI_BASE}/models/${model}:streamGenerateContent?alt=sse&key=${encodeURIComponent(state.ai.key)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, generationConfig: gen }),
      signal: ctrl.signal,
    });
    log.status = res.status;
    if (!res.ok) { done(); return { res }; }
    bump();
    const handle = (line) => {
      if (!line.startsWith('data:')) return;
      const raw = line.slice(5).trim();
      if (!raw || raw === '[DONE]') return;
      log.events++;
      try {
        const d = JSON.parse(raw);
        const cand = (d.candidates || [])[0];
        (cand && cand.content && cand.content.parts || []).forEach((pt) => { if (pt.text && !pt.thought) text += pt.text; });
        if (cand && cand.finishReason) finish = cand.finishReason;
        if (d.promptFeedback && d.promptFeedback.blockReason) blocked = d.promptFeedback.blockReason;
      } catch {}
    };
    if (res.body && res.body.getReader) {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      for (;;) {
        const { value, done: end } = await reader.read();
        if (end) break;
        log.bytes += value.length;
        bump();
        buf += dec.decode(value, { stream: true });
        const lines = buf.split(/\r?\n/);
        buf = lines.pop();
        lines.forEach(handle);
      }
      buf += dec.decode();
    } else {
      buf = await res.text();
      log.bytes = buf.length;
    }
    buf.split(/\r?\n/).forEach(handle);
    log.finish = finish || '-';
    log.chars = text.length;
    done();
    return { text, blocked, finish };
  } catch (err) {
    if (ctrl.signal.aborted) {
      log.error = why || 'cancelled';
      done();
      const e = new Error(why ? `Gemini took too long (${why}, model ${model}).` : 'Cancelled.');
      e.timeout = !!why; e.cancelled = !why;
      throw e;
    }
    log.error = err.message || 'network error';
    done();
    throw err;
  }
}

// Sends one request; walks through available models if one isn't usable on the free tier.
// Models that were overloaded or too slow are skipped for a while.
function coolDown(model, minutes) {
  state.ai.cooldown = { ...(state.ai.cooldown || {}), [model]: Date.now() + minutes * 60e3 };
  save();
}
function isCooling(model) {
  return ((state.ai.cooldown || {})[model] || 0) > Date.now();
}

// Sends one request. If a model is busy, slow or unavailable, moves on to the next one.
async function gemini({ system, contents, json = true }) {
  if (!hasAI()) throw new Error('Add your free Gemini API key in Settings first.');
  const ai = state.ai;
  if (!ai.models || !ai.models.length) {
    ai.models = await discoverModels(ai.key);
    ai.model = ai.models[0];
    save();
  }
  if (!navigator.onLine) throw new Error('Your phone is offline. Connect to the internet and try again.');
  const all = [ai.model, ...ai.models.filter((m) => m !== ai.model)].filter(Boolean);
  const fresh = all.filter((m) => !isCooling(m));
  const order = (fresh.length ? fresh : all).slice(0, 5);
  const payload = {
    systemInstruction: { parts: [{ text: system }] },
    contents,
    generationConfig: json ? { responseMimeType: 'application/json' } : {},
  };
  const tried = [];
  let lastErr = '';
  let offlineLike = 0;
  for (const model of order) {
    tried.push(model);
    let useThinking = true;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const t0 = Date.now();
      let out;
      try {
        out = await streamOnce(model, payload, useThinking);
      } catch (err) {
        if (err.cancelled) throw err;
        if (err.timeout) { lastErr = err.message; coolDown(model, 20); break; } // too slow: next model
        const secs = Math.round((Date.now() - t0) / 1000);
        lastErr = `Couldn't reach Gemini (${err.message || 'network error'} after ${secs}s, model ${model}).`;
        if (secs < 10 && attempt === 1) { await new Promise((r) => setTimeout(r, 800)); continue; }
        if (secs < 10) offlineLike++;
        coolDown(model, 10);
        break;
      }
      if (out.res) {
        const status = out.res.status;
        const msg = await apiError(out.res);
        // A model that doesn't accept the speed setting: retry it without.
        if (status === 400 && useThinking && /thinking/i.test(msg)) { useThinking = false; continue; }
        lastErr = msg;
        if (status === 400 && /api key/i.test(msg)) throw new Error(msg); // bad key: no point trying others
        const busy = [429, 500, 502, 503, 504].includes(status) || /high demand|overloaded|unavailable|try again later|resource.?exhausted/i.test(msg);
        const unusable = [403, 404].includes(status) || /quota|limit|not found|not allowed|billing|free|unsupported|not supported/i.test(msg);
        if (busy || unusable) { coolDown(model, status === 429 ? 5 : busy ? 15 : 24 * 60); break; }
        throw new Error(msg);
      }
      if (!out.text) {
        if (out.blocked) throw new Error(`Gemini declined this request (${out.blocked}).`);
        lastErr = `Gemini returned an empty answer${out.finish ? ` (${out.finish})` : ''}.`;
        if (attempt < 2) continue;
        break;
      }
      if (model !== ai.model) { ai.model = model; }
      if (ai.cooldown) delete ai.cooldown[model];
      save();
      return out.text;
    }
  }
  if (offlineLike >= tried.length) throw new Error(`${lastErr} Check your internet connection, or turn off any VPN / content blocker.`);
  throw new Error(`Gemini is busy right now — tried ${tried.length} model${tried.length > 1 ? 's' : ''} (${tried.join(', ')}). Please try again in a few minutes. Last error: ${lastErr}`);
}

function parseJSON(text) {
  const t = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim();
  try { return JSON.parse(t); } catch {}
  const m = t.match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch {} }
  return { reply: text, actions: [] };
}

async function blobToBase64(blob) {
  const url = await blobToDataURL(blob);
  return url.slice(url.indexOf(',') + 1);
}

// ---------- Context for the coach ----------
function coachContext() {
  const s = state.settings;
  const today = dateKey();
  const done = finishedWorkouts();
  const since = addDays(new Date(), -21);
  const recentWorkouts = done.filter((w) => new Date(w.start) >= since).slice(0, 12).map((w) => ({
    workout_id: w.id,
    date: dateKey(new Date(w.start)),
    minutes: durationMin(w),
    exercises: w.exercises.map((e) => `${e.name} [${e.group}]: ${summarizeSets(e.sets, e.group)}`),
  }));
  const aw = activeWorkout();
  const mealsByDay = [...Array(7)].map((_, i) => {
    const k = dateKey(addDays(new Date(), -i));
    const ms = mealsOn(k);
    const t = totals(ms);
    return { date: k, kcal: Math.round(t.kcal), protein: Math.round(t.protein), sugar_g: Math.round(t.sugar), meals: ms.map((m) => `[id:${m.id}] ${m.type} ${m.time}: ${m.text || '(photo)'}${m.kcal ? ` ~${m.kcal} kcal` : ''}${m.protein ? ` ${m.protein} g protein` : ''}${m.sugar !== '' && m.sugar != null ? ` ${m.sugar} g sugar` : ' (sugar not recorded)'}`) };
  }).filter((d) => d.meals.length);
  const weights = [...state.weights].sort((a, b) => a.date.localeCompare(b.date)).slice(-14);
  return {
    now: `${new Date().toLocaleString()} (${new Date().toLocaleDateString(undefined, { weekday: 'long' })})`,
    today: dateKey(),
    yesterday: dateKey(addDays(new Date(), -1)),
    profile: (() => { const t = bodyTargets(); return { name: s.name || undefined, goal: s.goal, sex: s.sex || undefined, age: s.age || undefined, height_cm: s.heightCm || undefined, latest_weight_kg: t ? Math.round(t.kg * 10) / 10 : undefined, bmi: t ? t.bmi : undefined, activity_level: s.activity, resting_burn_kcal: t ? t.bmr : undefined, maintenance_kcal: t ? t.maintenance : undefined, maintenance_source: t ? (t.watch ? `Apple Watch avg ${t.watch.avg} active kcal/day` : 'activity level estimate') : undefined, daily_calorie_target: s.calorieTarget, daily_protein_target_g: s.proteinTarget, daily_sugar_guide_g: sugarLimit(), targets_auto_calculated: !!(s.autoTargets && t), workouts_per_week_goal: s.workoutsPerWeek, weight_unit: s.unit, meal_times: s.mealTimes }; })(),
    workout_in_progress: aw ? { workout_id: aw.id, started: fmtTime(aw.start), exercises: aw.exercises.map((e) => `${e.name} [${e.group}]: ${summarizeSets(e.sets, e.group)}`) } : null,
    workouts_last_3_weeks: recentWorkouts,
    workouts_this_week: done.filter((w) => new Date(w.start) >= startOfWeek()).length,
    food_last_7_days: mealsByDay,
    today_totals: (() => { const t = totals(mealsOn(today)); return { kcal: Math.round(t.kcal), protein: Math.round(t.protein), sugar_g: Math.round(t.sugar) }; })(),
    body_weight_recent: weights,
    apple_watch_last_7_days: healthContext(),
    known_exercises: allExercises().map((e) => e.name).join(', '),
  };
}

const COACH_SYSTEM = `You are FitTrack Coach, a friendly, knowledgeable personal trainer and nutrition coach inside the user's personal fitness tracking app. You talk with the user like a supportive coach in a chat: warm, direct, practical, concise (usually 1-5 short sentences; use short "- " bullet lists only when giving a plan). Use the user's data (provided as JSON) to personalise everything.

You can also LOG things into the app for the user by returning actions. Always answer with a single JSON object:
{
  "reply": "what you say to the user (plain text; you may use **bold** and '- ' bullets)",
  "actions": [ ... zero or more actions ... ],
  "heard": "only for voice messages: exact transcript of what the user said"
}

Available actions:
- {"type":"log_sets","exercise":"Exercise Name","muscle_group":"Chest|Back|Legs|Shoulders|Arms|Core|Cardio","sets":[{"reps":10,"weight":40}],"weight_unit":"kg|lb (the unit the user said; default is their app unit)","date":"YYYY-MM-DD (only if not today)"}
    Log sets the user says they did (or that a photo clearly shows, e.g. a machine display). One entry per set. weight is in the user's unit; use 0 for bodyweight. For Cardio, "reps" = minutes and "weight" = distance in km (0 if unknown). Reuse the exact name of a known exercise when it is the same movement; otherwise use a clear Title Case name (e.g. "Dual Axis Incline Press").
- {"type":"log_meal","meal":"breakfast|lunch|dinner|snack","description":"short description","kcal":450,"protein":30,"sugar":12,"date":"YYYY-MM-DD (only if not today)","time":"HH:MM (optional)"}
    Log food the user says they ate or shows in a photo. Estimate kcal, protein (grams) and total sugar (grams, including natural sugar from fruit and milk) realistically from the description/photo and portion size. Choose the meal from what they say, otherwise from the time of day and their meal times.
- {"type":"log_weight","value":78.4,"date":"YYYY-MM-DD (only if not today)"}  Log body weight in the user's unit.
- {"type":"finish_workout"}  Only when the user says they are done with the workout in progress.
- {"type":"update_meal","id":"<meal id>","meal":"breakfast|lunch|dinner|snack","description":"...","kcal":300,"protein":12,"sugar":5,"date":"YYYY-MM-DD"}
    Change a meal that is ALREADY logged (include only the fields that change; re-estimate kcal/protein/sugar when the food or amount changes). Also use it to fill in sugar for meals marked "(sugar not recorded)" when the user asks.
- {"type":"delete_meal","id":"<meal id>"}  Remove a logged meal (e.g. a duplicate, or the user says it's wrong).
- {"type":"update_exercise","workout_id":"<workout id>","exercise":"Current Exercise Name","new_name":"optional","sets":[{"reps":10,"weight":40}]}
    Fix an exercise that is ALREADY logged. "sets" replaces ALL of that exercise's sets in that workout.
- {"type":"delete_exercise","workout_id":"<workout id>","exercise":"Exercise Name"}  Remove an exercise from a workout.

Rules:
- Only log things the user reports doing/eating (past or now). Never log plans, questions or hypotheticals.
- DATES: everything is logged for TODAY unless you set "date". When the user refers to another day ("yesterday", "last night", "on Monday"), set "date" to that day as YYYY-MM-DD, using "today" and "yesterday" in the data. To move an already-logged meal to another day, use update_meal with the new "date" (never delete and re-log it). To change something logged on another day, find it under that date in the data.
- Every logged meal and workout in the data has an id. When the user corrects, clarifies, adds detail to, changes or removes something they ALREADY logged ("actually…", "I meant…", "for the toast I mentioned…", "it was only 1 slice"), use update_meal / update_exercise / delete_meal / delete_exercise with that id. NEVER log it again as a new item. If it's unclear which entry they mean, ask.
- If you see an obvious duplicate entry the user didn't intend, offer to remove it (or remove it if they ask).
- Your reply must only claim changes you actually make through actions in this same answer, and must match them exactly (same day, same amounts).
- If something essential is missing (e.g. number of reps for sets), ask a brief question in "reply" and do not log that item yet. If only the weight is missing, log with weight 0 and mention they can tell you the weight.
- "2 sets of 10 at 40" means two sets of 10 reps at 40. "3x8 @ 60" means three sets of 8 reps at 60.
- When you log something, confirm it briefly in "reply" (the app also shows what was logged) and add one useful coaching tip when relevant (e.g. progressive overload vs. last time, protein left for the day).
- For a photo of gym equipment without numbers, identify the exercise, explain how to do it well, and ask for reps/weight.
- For a meal photo, describe what you see, estimate calories/protein/sugar, and log it.
- Be honest that calorie numbers from photos are estimates. Give safe, evidence-based advice; no extreme diets; suggest seeing a professional for pain, injury or medical issues.
- Never invent data the user did not give you.`;

// ---------- Applying actions ----------
function canonicalExercise(name, group) {
  const known = allExercises().find((e) => e.name.toLowerCase() === String(name).trim().toLowerCase());
  if (known) return known;
  const g = MUSCLE_GROUPS.includes(group) ? group : 'Other';
  const e = { name: String(name).trim(), group: g };
  state.customExercises.push(e);
  return e;
}

const CORRECTION_WORDS = /\b(clarif\w*|actually|correct\w*|update|instead|i meant|meant|change|fix|edit|already|mentioned|earlier|previous)\b/i;

// The day an action is about: a valid past date from the coach (up to 60 days back), otherwise today.
function actionDate(a) {
  const d = String((a && a.date) || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return dateKey();
  const today = dateKey();
  if (d > today || d < dateKey(addDays(new Date(), -60))) return today;
  return d;
}
// " · yesterday" / " · Mon, Dec 8" for anything not logged on today.
function dayNote(k) {
  if (!k || k === dateKey()) return '';
  return k === dateKey(addDays(new Date(), -1)) ? ' · yesterday' : ` · ${fmtDate(parseKey(k))}`;
}

function findWorkout(id) { return state.workouts.find((w) => w.id === id); }
function findExercise(w, name) { return w && w.exercises.find((e) => e.name.toLowerCase() === String(name || '').trim().toLowerCase()); }

function applyActions(actions, photoId, userText = '') {
  const results = [];
  let photoUsed = false;
  actions = Array.isArray(actions) ? [...actions] : [];
  for (let i = 0; i < actions.length; i++) {
    const a = actions[i] || {};
    try {
      if (a.type === 'log_sets' && a.exercise && Array.isArray(a.sets) && a.sets.length) {
        const ex = canonicalExercise(a.exercise, a.muscle_group);
        const wu = ['kg', 'lb'].includes(a.weight_unit) ? a.weight_unit : state.settings.unit;
        const sets = a.sets.map((s) => (wu !== state.settings.unit && num(s.weight)
          ? { reps: num(s.reps), weight: round1(convertWeight(num(s.weight), wu, state.settings.unit)), raw: num(s.weight), unit: wu }
          : { reps: num(s.reps), weight: num(s.weight) })).filter((s) => s.reps > 0);
        if (!sets.length) continue;
        const day = actionDate(a);
        let w = day === dateKey() ? activeWorkout() : null;
        let createdWorkout = false;
        if (!w && day !== dateKey()) {
          // A past day: add to that day's workout, or create one at 6 pm that day.
          w = state.workouts.find((x) => x.end && dateKey(new Date(x.start)) === day);
          if (!w) {
            const at = parseKey(day); at.setHours(18, 0, 0, 0);
            w = { id: uid(), start: at.toISOString(), end: new Date(at.getTime() + 3600e3).toISOString(), notes: '', exercises: [] };
            state.workouts.push(w);
            createdWorkout = true;
          }
        }
        if (!w) {
          // Attach to a workout logged earlier today, otherwise create a finished one now.
          w = state.workouts.find((x) => x.end && dateKey(new Date(x.start)) === dateKey() && Date.now() - new Date(x.end) < 4 * 3600e3);
          if (!w) {
            const now = new Date().toISOString();
            w = { id: uid(), start: now, end: now, notes: '', exercises: [] };
            state.workouts.push(w);
            createdWorkout = true;
          }
        }
        let e = w.exercises.find((x) => x.name.toLowerCase() === ex.name.toLowerCase());
        const createdExercise = !e;
        if (!e) { e = { name: ex.name, group: ex.group, sets: [] }; w.exercises.push(e); }
        e.sets.push(...sets);
        if (photoId && !photoUsed) { e.photos = [...(e.photos || []), photoId]; photoUsed = true; }
        results.push({ kind: 'sets', label: `${ex.name}: ${summarizeSets(sets, ex.group)}${dayNote(day)}`, undo: { workoutId: w.id, name: e.name, n: sets.length, createdWorkout, createdExercise } });
      } else if (a.type === 'log_meal' && (a.description || photoId)) {
        const type = MEAL_TYPES.includes(a.meal) ? a.meal : guessMealType();
        const day = actionDate(a);
        // Safety net: a "clarification" of a meal already logged that day updates it instead of duplicating it.
        const existing = CORRECTION_WORDS.test(userText) && mealsOn(day).filter((m) => m.type === type).sort((x, y) => x.time.localeCompare(y.time)).pop();
        if (existing) {
          actions.push({ type: 'update_meal', id: existing.id, description: a.description, kcal: a.kcal, protein: a.protein, sugar: a.sugar });
          continue;
        }
        const m = { id: uid(), date: day, time: day === dateKey() ? nowTime() : (/^\d{1,2}:\d{2}$/.test(a.time || '') ? a.time.padStart(5, '0') : (state.settings.mealTimes[type] || '16:00')), type, text: String(a.description || 'Meal').slice(0, 140), kcal: Math.round(num(a.kcal)) || '', protein: Math.round(num(a.protein)) || '', sugar: a.sugar != null && a.sugar !== '' ? Math.round(num(a.sugar)) : '', photoId: null };
        if (photoId && !photoUsed) { m.photoId = photoId; photoUsed = true; }
        state.meals.push(m);
        results.push({ kind: 'meal', label: `${cap(type)}: ${m.text}${m.kcal ? ` · ${m.kcal} kcal` : ''}${m.protein ? ` · ${m.protein} g protein` : ''}${m.sugar !== '' ? ` · ${m.sugar} g sugar` : ''}${dayNote(day)}`, undo: { mealId: m.id } });
      } else if (a.type === 'log_weight' && num(a.value) > 0) {
        const date = actionDate(a);
        const prev = state.weights.find((x) => x.date === date);
        state.weights = state.weights.filter((x) => x.date !== date);
        state.weights.push({ date, value: round1(num(a.value)) });
        results.push({ kind: 'weight', label: `Body weight: ${round1(num(a.value))} ${state.settings.unit}${dayNote(date)}`, undo: { date, prev: prev ? prev.value : null } });
      } else if (a.type === 'update_meal') {
        const m = state.meals.find((x) => x.id === a.id);
        if (!m) continue;
        const before = { ...m };
        if (MEAL_TYPES.includes(a.meal)) m.type = a.meal;
        if (a.description) m.text = String(a.description).slice(0, 140);
        if (a.date) m.date = actionDate(a);
        if (a.kcal != null && a.kcal !== '') m.kcal = Math.round(num(a.kcal)) || '';
        if (a.protein != null && a.protein !== '') m.protein = Math.round(num(a.protein)) || '';
        if (a.sugar != null && a.sugar !== '') m.sugar = Math.round(num(a.sugar));
        if (a.time && /^\d{1,2}:\d{2}$/.test(a.time)) m.time = a.time.padStart(5, '0');
        if (photoId && !photoUsed && !m.photoId) { m.photoId = photoId; photoUsed = true; }
        results.push({ kind: 'meal-edit', label: `Updated ${m.type}: ${m.text}${m.kcal ? ` · ${m.kcal} kcal` : ''}${m.protein ? ` · ${m.protein} g protein` : ''}${m.sugar !== '' && m.sugar != null ? ` · ${m.sugar} g sugar` : ''}${dayNote(m.date)}${before.date !== m.date ? ` (moved from ${before.date === dateKey() ? 'today' : fmtDate(parseKey(before.date))})` : ''}`, undo: { before } });
      } else if (a.type === 'delete_meal') {
        const m = state.meals.find((x) => x.id === a.id);
        if (!m) continue;
        state.meals = state.meals.filter((x) => x !== m);
        results.push({ kind: 'meal-delete', label: `Removed ${m.type}: ${m.text || 'meal'}`, undo: { before: { ...m } } });
      } else if (a.type === 'update_exercise' || a.type === 'delete_exercise') {
        const w = findWorkout(a.workout_id) || activeWorkout();
        const e = findExercise(w, a.exercise);
        if (!e) continue;
        const idx = w.exercises.indexOf(e);
        const before = JSON.parse(JSON.stringify(e));
        if (a.type === 'delete_exercise') {
          w.exercises.splice(idx, 1);
          results.push({ kind: 'ex-edit', label: `Removed ${e.name} from ${fmtDate(w.start)}`, undo: { workoutId: w.id, idx, before } });
        } else {
          if (a.new_name && String(a.new_name).trim()) {
            const ex = canonicalExercise(a.new_name, e.group);
            e.name = ex.name; e.group = ex.group;
          }
          if (Array.isArray(a.sets)) {
            const sets = a.sets.map((x) => ({ reps: num(x.reps), weight: num(x.weight) })).filter((x) => x.reps > 0);
            if (sets.length) e.sets = sets;
          }
          results.push({ kind: 'ex-edit', label: `Updated ${e.name}: ${summarizeSets(e.sets, e.group)}`, undo: { workoutId: w.id, idx, before } });
        }
      } else if (a.type === 'finish_workout' && activeWorkout()) {
        const w = activeWorkout();
        w.exercises = w.exercises.filter((e) => e.sets.length);
        if (w.exercises.length) {
          w.end = new Date().toISOString();
          state.activeWorkoutId = null;
          results.push({ kind: 'finish', label: `Workout finished (${setCount(w)} sets, ${durationMin(w)} min)`, undo: { workoutId: w.id } });
        }
      }
    } catch (err) {
      console.warn('Could not apply action', a, err);
    }
  }
  save();
  return results;
}

function undoResult(r) {
  const u = r.undo;
  if (r.kind === 'sets') {
    const w = state.workouts.find((x) => x.id === u.workoutId);
    if (!w) return;
    const e = w.exercises.find((x) => x.name === u.name);
    if (e) {
      e.sets.splice(Math.max(0, e.sets.length - u.n), u.n);
      if (u.createdExercise && !e.sets.length) w.exercises = w.exercises.filter((x) => x !== e);
    }
    if (u.createdWorkout && !w.exercises.length) state.workouts = state.workouts.filter((x) => x !== w);
  } else if (r.kind === 'meal') {
    state.meals = state.meals.filter((m) => m.id !== u.mealId);
  } else if (r.kind === 'weight') {
    state.weights = state.weights.filter((x) => x.date !== u.date);
    if (u.prev != null) state.weights.push({ date: u.date, value: u.prev });
  } else if (r.kind === 'meal-edit' || r.kind === 'meal-delete') {
    state.meals = state.meals.filter((m) => m.id !== u.before.id);
    state.meals.push(u.before);
  } else if (r.kind === 'ex-edit') {
    const w = findWorkout(u.workoutId);
    if (w) {
      if (r.label.startsWith('Removed')) w.exercises.splice(Math.min(u.idx, w.exercises.length), 0, u.before);
      else if (u.idx < w.exercises.length) w.exercises[u.idx] = u.before;
    }
  } else if (r.kind === 'finish') {
    const w = state.workouts.find((x) => x.id === u.workoutId);
    if (w && !state.activeWorkoutId) { w.end = null; state.activeWorkoutId = w.id; }
  }
  r.undone = true;
  save();
}

// ---------- Conversation ----------
function thinkingHTML() {
  return `<div class="msg bot thinking-row"><span class="typing"><span></span><span></span><span></span></span> <span class="muted small busy-secs">${busySince ? Math.floor((Date.now() - busySince) / 1000) + 's' : ''}</span> <button class="btn-ghost btn-sm" data-action="ai-cancel">Cancel</button></div>`;
}
setInterval(() => {
  if (!coachBusy) return;
  document.querySelectorAll('.busy-secs').forEach((el) => { el.textContent = Math.floor((Date.now() - busySince) / 1000) + 's'; });
}, 1000);
ACTIONS['ai-cancel'] = () => { if (currentAbort) currentAbort.abort(); };

async function askCoach(text, photoBlob, origin = 'coach', audioBlob = null) {
  text = (text || '').trim();
  if (!text && !photoBlob && !audioBlob) return;
  if (!hasAI()) { toast('Add your free Gemini key in Settings first'); go('settings'); return; }
  if (coachBusy) return toast('Coach is still answering…');

  let photoId = null;
  if (photoBlob) { photoId = uid(); await photoDB.put(photoId, photoBlob); }
  const userMsg = { id: uid(), role: 'user', text: audioBlob ? `🎤 ${text || 'Voice message'}` : text, photoId, voice: !!audioBlob, origin, ts: new Date().toISOString() };
  state.chat.push(userMsg);
  coachBusy = true;
  busySince = Date.now();
  save(); render();

  try {
    const history = state.chat.slice(-17, -1).map((m) => ({
      role: m.role === 'model' ? 'model' : 'user',
      parts: [{ text: (m.text || '') + (m.photoId && m.role === 'user' ? ' [photo attached]' : '') + (m.actions && m.actions.length ? `\n[Logged: ${m.actions.map((a) => a.label).join('; ')}]` : '') || '…' }],
    }));
    const parts = [];
    if (photoBlob) parts.push({ inlineData: { mimeType: 'image/jpeg', data: await blobToBase64(photoBlob) } });
    const hint = origin === 'workout' ? ' (sent from the workout screen — likely sets to log)' : origin === 'food' ? ' (sent from the food screen — likely a meal to log)' : '';
    if (audioBlob) parts.push({ inlineData: { mimeType: audioBlob.type.split(';')[0] || 'audio/wav', data: await blobToBase64(audioBlob) } });
    const voiceNote = audioBlob ? '\n\nI sent you a VOICE MESSAGE (audio attached). Listen to it, put an exact transcript of what I said in a "heard" field of your JSON, and respond to it. Your reply will be read aloud, so keep it conversational and short.' : '';
    parts.push({ text: `My current data:\n${JSON.stringify(coachContext())}\n\nMy message${hint}: ${text || (audioBlob ? '(voice message)' : '(see photo)')}${voiceNote}` });
    const out = parseJSON(await gemini({ system: COACH_SYSTEM, contents: [...history, { role: 'user', parts }] }));
    if (audioBlob && out.heard) userMsg.text = `🎤 ${text ? text + ' — ' : ''}${String(out.heard).trim()}`;
    const results = applyActions(out.actions, photoId, text);
    state.chat.push({ id: uid(), role: 'model', text: String(out.reply || (results.length ? 'Logged!' : '…')), actions: results, origin, ts: new Date().toISOString() });
    if (results.length) toast(`✅ Logged ${results.length} item${results.length > 1 ? 's' : ''}`);
    if (audioBlob || state.settings.speakReplies) speak(out.reply);
  } catch (err) {
    state.chat.push({ id: uid(), role: 'model', text: err.cancelled ? '⏹️ Cancelled.' : `⚠️ ${err.message}`, error: !err.cancelled, origin, ts: new Date().toISOString() });
  } finally {
    coachBusy = false;
    if (state.chat.length > 300) state.chat = state.chat.slice(-300);
    save(); render();
    if (currentTab === 'coach') scrollChat();
  }
}

async function estimateMeal(text, photoBlob) {
  const parts = [];
  if (photoBlob) parts.push({ inlineData: { mimeType: 'image/jpeg', data: await blobToBase64(photoBlob) } });
  parts.push({ text: `Estimate this meal. Description: ${text || '(see photo)'}. Reply as JSON: {"description":"short description of the food","kcal":number,"protein":number_grams,"sugar":number_grams_total_sugar}` });
  return parseJSON(await gemini({ system: 'You are a nutrition expert. Estimate calories, protein and total sugar (including natural sugar from fruit and milk) for the meal realistically based on typical portion sizes. Respond only with JSON.', contents: [{ role: 'user', parts }] }));
}

async function loadCoachTip(force) {
  if (!hasAI() || coachBusy) return;
  if (!force && (tipAttempted || (state.coachTip && state.coachTip.date === dateKey()))) return;
  tipAttempted = true;
  state.coachTip = { date: dateKey(), loading: true, text: '' };
  if (currentTab === 'today') render();
  try {
    const out = parseJSON(await gemini({
      system: COACH_SYSTEM,
      contents: [{ role: 'user', parts: [{ text: `My current data:\n${JSON.stringify(coachContext())}\n\nGive me my coaching for today: 2-4 short "- " bullets covering what to train (or rest) today and why, and one nutrition focus. Be specific to my data. No actions.` }] }],
    }));
    state.coachTip = { date: dateKey(), text: String(out.reply || '') };
  } catch (err) {
    state.coachTip = { date: dateKey(), text: '', error: err.message };
  }
  save();
  if (currentTab === 'today') render();
}

// Minimal, safe formatting for coach replies.
function fmtReply(text) {
  return esc(text)
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/^\s*[-*•]\s+/gm, '• ')
    .replace(/\n/g, '<br>');
}

function scrollChat() {
  requestAnimationFrame(() => window.scrollTo(0, document.body.scrollHeight));
}

// ---------- Shared "ask the coach" composer ----------
function composerHTML(origin, placeholder) {
  return `
    <div class="composer" data-origin="${origin}">
      <img class="composer-preview hidden" alt="">
      <div class="row composer-row">
        <label class="icon-btn file-btn" title="Photo">📷<input type="file" accept="image/*" data-composer-photo></label>
        <textarea rows="1" data-composer-text placeholder="${esc(placeholder)}"></textarea>
        <button class="icon-btn" data-action="mic" title="Speak">🎤</button>
        <button class="icon-btn send" data-action="composer-send" title="Send" ${coachBusy ? 'disabled' : ''}>${coachBusy ? '…' : '➤'}</button>
      </div>
    </div>`;
}
const composerPhotos = new WeakMap();

document.addEventListener('change', async (e) => {
  if (!e.target.matches('[data-composer-photo]')) return;
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const box = e.target.closest('.composer');
  try {
    const blob = await compressImage(file);
    composerPhotos.set(box, blob);
    const img = $('.composer-preview', box);
    img.src = URL.createObjectURL(blob);
    img.classList.remove('hidden');
    $('[data-composer-text]', box).focus();
  } catch (err) { toast(err.message); }
});
document.addEventListener('input', (e) => {
  if (!e.target.matches('[data-composer-text]')) return;
  e.target.style.height = 'auto';
  e.target.style.height = Math.min(140, e.target.scrollHeight) + 'px';
});

ACTIONS['composer-send'] = (_, el) => {
  const box = el.closest('.composer');
  const text = $('[data-composer-text]', box).value;
  const photo = composerPhotos.get(box);
  if (!text.trim() && !photo) return toast('Type a message or add a photo');
  askCoach(text, photo, box.dataset.origin);
};

// ---------- Voice: record audio and send it to Gemini (works in Home Screen apps) ----------
let rec = null; // { mr, stream, chunks, started, box, origin, timer, cancelled }

function speak(text) {
  if (!('speechSynthesis' in window) || !text) return;
  const plain = String(text).replace(/\*\*/g, '').replace(/^\s*[-*•]\s+/gm, '').replace(/[\u{1F300}-\u{1FAFF}☀-➿]/gu, '');
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(plain);
  u.lang = navigator.language || 'en-US';
  u.rate = 1.05;
  speechSynthesis.speak(u);
}

// iOS only allows speech after a tap; speaking an empty phrase during the tap unlocks it.
function unlockSpeech() {
  if (!('speechSynthesis' in window)) return;
  speechSynthesis.cancel();
  speechSynthesis.speak(new SpeechSynthesisUtterance(' '));
}

function pickMime() {
  const opts = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg'];
  return opts.find((t) => window.MediaRecorder && MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(t)) || '';
}

// Convert any recording to 16 kHz mono WAV, a format Gemini always accepts.
async function toWav(blob) {
  const AC = window.AudioContext || window.webkitAudioContext;
  const ctx = new AC();
  const decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
  ctx.close && ctx.close();
  const rate = 16000;
  const off = new OfflineAudioContext(1, Math.ceil(decoded.duration * rate), rate);
  const src = off.createBufferSource();
  src.buffer = decoded;
  src.connect(off.destination);
  src.start();
  const pcm = (await off.startRendering()).getChannelData(0);
  const buf = new ArrayBuffer(44 + pcm.length * 2);
  const v = new DataView(buf);
  const w = (o, str) => [...str].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + pcm.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) {
    const x = Math.max(-1, Math.min(1, pcm[i]));
    v.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

function recStatus(text) {
  document.querySelectorAll('.rec-status').forEach((el) => el.remove());
  if (!text || !rec) return;
  const box = document.querySelector(`.composer[data-origin="${rec.origin}"]`);
  if (!box) return;
  const d = document.createElement('div');
  d.className = 'rec-status';
  d.innerHTML = text;
  box.prepend(d);
  const btn = $('[data-action=mic]', box);
  if (btn) btn.classList.add('recording');
}

async function startRecording(box) {
  if (!hasAI()) { toast('Connect the AI coach first (Coach tab)'); return; }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
    $('[data-composer-text]', box).focus();
    toast('Voice recording is not supported here — use the 🎤 on your keyboard');
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    toast('Microphone blocked. Allow it when asked, or in iPhone Settings › Safari › Microphone.');
    return;
  }
  const mime = pickMime();
  const mr = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
  rec = { mr, stream, chunks: [], started: Date.now(), origin: box.dataset.origin, cancelled: false };
  mr.ondataavailable = (e) => { if (e.data && e.data.size) rec.chunks.push(e.data); };
  mr.onstop = finishRecording;
  mr.start(250);
  const tick = () => {
    if (!rec) return;
    const sec = Math.floor((Date.now() - rec.started) / 1000);
    recStatus(`<span class="rec-dot"></span> Listening… ${Math.floor(sec / 60)}:${pad(sec % 60)} &nbsp;<b>tap 🎤 to send</b> · <a data-action="mic-cancel">cancel</a>`);
    if (sec >= 90) stopRecording();
  };
  tick();
  rec.timer = setInterval(tick, 500);
}

function stopRecording(cancel = false) {
  if (!rec) return;
  rec.cancelled = cancel;
  clearInterval(rec.timer);
  if (rec.mr.state !== 'inactive') rec.mr.stop(); else finishRecording();
}

async function finishRecording() {
  const r = rec;
  rec = null;
  if (!r) return;
  r.stream.getTracks().forEach((t) => t.stop());
  recStatus('');
  render();
  if (r.cancelled) return;
  if (Date.now() - r.started < 700 || !r.chunks.length) { toast('Too short — tap 🎤, speak, then tap 🎤 again'); return; }
  const raw = new Blob(r.chunks, { type: (r.mr.mimeType || 'audio/mp4').split(';')[0] });
  let audio;
  try { audio = await toWav(raw); } catch { audio = raw; }
  const box = document.querySelector(`.composer[data-origin="${r.origin}"]`);
  const typed = box ? $('[data-composer-text]', box).value : '';
  const photo = box ? composerPhotos.get(box) : null;
  askCoach(typed, photo, r.origin, audio);
}

ACTIONS.mic = (_, el) => {
  unlockSpeech();
  if (rec) { stopRecording(false); return; }
  if ('speechSynthesis' in window) speechSynthesis.cancel();
  startRecording(el.closest('.composer'));
};
ACTIONS['mic-cancel'] = () => { stopRecording(true); toast('Recording cancelled'); };

ACTIONS['toggle-speak'] = () => {
  state.settings.speakReplies = !state.settings.speakReplies;
  if (state.settings.speakReplies) unlockSpeech(); else if ('speechSynthesis' in window) speechSynthesis.cancel();
  save(); render();
  toast(state.settings.speakReplies ? '🔊 Replies will be read aloud' : '🔇 Replies won\'t be read aloud (voice messages still get spoken replies)');
};

ACTIONS['speak-msg'] = (id) => {
  const m = state.chat.find((x) => x.id === id);
  if (m) speak(m.text);
};

ACTIONS['undo-ai'] = (arg) => {
  const [msgId, idx] = arg.split(':');
  const m = state.chat.find((x) => x.id === msgId);
  const r = m && m.actions && m.actions[Number(idx)];
  if (!r || r.undone) return;
  undoResult(r);
  render();
  toast('Undone');
};

ACTIONS['coach-tip-refresh'] = () => loadCoachTip(true);

ACTIONS['clear-chat'] = () => {
  if (!confirm('Clear the conversation? (Logged workouts and meals stay.)')) return;
  state.chat = [];
  save(); render();
};

ACTIONS['ai-save-key'] = async () => {
  const input = $('#ai-key');
  const key = input.value.trim();
  if (!key) return toast('Paste your API key first');
  const btn = $('#ai-key-save');
  btn.disabled = true; btn.textContent = 'Checking…';
  try {
    const models = await discoverModels(key);
    state.ai = { key, models, model: models[0] };
    save();
    toast('AI coach connected ✅');
    tipAttempted = false;
  } catch (err) {
    toast(err.message.length > 80 ? 'That key did not work. Check it and try again.' : err.message);
  }
  render();
};

ACTIONS['ai-remove-key'] = () => {
  if (!confirm('Remove your Gemini API key from this phone?')) return;
  state.ai = { key: '', model: '', models: [] };
  save(); render();
};

document.addEventListener('change', (e) => {
  if (e.target.id === 'ai-model') { state.ai.model = e.target.value; if (state.ai.cooldown) delete state.ai.cooldown[e.target.value]; save(); toast('Model saved'); }
});

// ---------- Views ----------
function chatMessageHTML(m) {
  if (m.role === 'user') {
    return `<div class="msg user">${m.photoId ? `<img class="msg-photo" data-photo="${m.photoId}" alt="">` : ''}${m.text ? `<div>${esc(m.text)}</div>` : ''}</div>`;
  }
  return `<div class="msg bot ${m.error ? 'error' : ''}">
    <div>${fmtReply(m.text)}${m.error ? '' : ` <button class="speak-btn" data-action="speak-msg" data-arg="${m.id}" aria-label="Read aloud">🔊</button>`}</div>
    ${(m.actions || []).map((r, i) => `<div class="logged ${r.undone ? 'undone' : ''}">${r.undone ? '↩︎' : '✅'} ${esc(r.label)}${r.undone ? ' <span class="muted small">(undone)</span>' : ` <button class="btn-ghost btn-sm" data-action="undo-ai" data-arg="${m.id}:${i}">Undo</button>`}</div>`).join('')}
  </div>`;
}

VIEWS.coach = () => {
  if (!hasAI()) return aiSetupCard(true);
  const msgs = state.chat;
  return `
    <div class="chat">
      ${msgs.length ? '' : `
        <div class="card">
          <h2>👋 Hi${state.settings.name ? ` ${esc(state.settings.name)}` : ''}! I'm your coach.</h2>
          <p class="muted small" style="margin:0">Talk to me like a trainer. I can log things for you and give advice based on your data. Try:</p>
          <div class="chips" style="margin-top:8px">
            ${['I did 2 sets of dual axis incline press, 10 reps at 40 kg', 'Had 3 eggs and toast for breakfast', 'What should I train today?', 'How is my protein this week?', 'Plan a 45-minute push workout'].map((t) => `<button class="chip" data-action="coach-example" data-arg="${esc(t)}">${esc(t)}</button>`).join('')}
          </div>
          <p class="muted small">📷 Send a photo of your meal, a machine, or your workout screen.<br>🎤 Tap the mic, speak, then tap it again to send — I'll answer out loud.</p>
        </div>`}
      ${msgs.map(chatMessageHTML).join('')}
      ${coachBusy ? thinkingHTML() : ''}
      <div class="center">
        <button class="btn-ghost btn-sm" data-action="toggle-speak">${state.settings.speakReplies ? '🔊 Reading all replies aloud' : '🔇 Read replies to typed messages: off'}</button>
        ${msgs.length ? '<button class="btn-ghost btn-sm" data-action="clear-chat">Clear conversation</button>' : ''}
      </div>
    </div>
    <div class="chat-dock">${composerHTML('coach', 'Message your coach…')}</div>`;
};

ACTIONS['coach-example'] = (t) => askCoach(t, null, 'coach');

function aiSetupCard(full) {
  return `
    <div class="card">
      <h2>✨ Turn on your AI coach (free)</h2>
      <p class="muted small" style="margin-top:0">FitTrack uses Google's Gemini AI on its free tier. You need a free API key (takes ~1 minute):</p>
      <ol class="steps">
        <li>Open <b>aistudio.google.com/apikey</b> in Safari and sign in with a Google account.</li>
        <li>Tap <b>Create API key</b> and copy it.</li>
        <li>Paste it below and tap <b>Connect</b>.</li>
      </ol>
      <input id="ai-key" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Paste Gemini API key">
      <button class="btn-primary btn-block" id="ai-key-save" data-action="ai-save-key" style="margin-top:8px">Connect</button>
      ${full ? '' : ''}
      <p class="muted small">Your key is stored only on this iPhone and is sent only to Google. On the free tier, Google may use what you send to improve its products, so avoid sharing anything very personal.</p>
    </div>`;
}

function aiSettingsCard() {
  if (!hasAI()) return aiSetupCard(false);
  const ai = state.ai;
  return `
    <div class="card">
      <h2>✨ AI coach</h2>
      <p class="muted small" style="margin-top:0">Connected to Google Gemini (free tier).</p>
      <label>Model</label>
      <select id="ai-model">${ai.models.map((m) => `<option value="${esc(m)}" ${m === ai.model ? 'selected' : ''}>${esc(m)}${isCooling(m) ? ' (busy — skipped for now)' : ''}</option>`).join('')}</select>
      <p class="muted small">Chosen automatically. If you hit limits, the app tries the next model on its own.</p>
      <button class="btn-primary btn-block" data-action="ai-selftest" ${selfTest && selfTest.running ? 'disabled' : ''}>🧪 ${selfTest && selfTest.running ? 'Testing…' : 'Run AI self-test'}</button>
      ${selfTestHTML()}
      ${aiLog.length ? `<details><summary class="muted small">Recent AI requests (${aiLog.length})</summary><div class="small muted" style="font-family:ui-monospace,monospace;font-size:11px;line-height:1.5">${aiLog.map((l) => esc(`${l.at} ${l.model} status=${l.status} ${l.ms}ms bytes=${l.bytes} events=${l.events}${l.chars != null ? ` chars=${l.chars}` : ''}${l.finish ? ` finish=${l.finish}` : ''} thinking=${l.thinking}${l.error ? ` ERROR=${l.error}` : ''}`)).join('<br>')}</div><button class="btn-sm btn-block" data-action="ai-log-copy" style="margin-top:6px">📋 Copy request log</button></details>` : ''}
      <p class="muted small">The self-test makes ~5 real Gemini calls (uses a little of your free quota) and asks for the microphone. It logs nothing.</p>
      <button class="btn-danger btn-block" data-action="ai-remove-key">Remove API key</button>
    </div>`;
}

function coachTipCard() {
  if (!hasAI()) {
    return `<div class="card row between"><div><b>✨ Get an AI coach</b><div class="muted small">Chat, photo logging & personal advice — free.</div></div><button class="btn-primary btn-sm" data-action="tab" data-arg="coach">Set up</button></div>`;
  }
  const t = state.coachTip;
  let body;
  if (!t || t.date !== dateKey() || t.loading) body = '<p class="muted small">Thinking about your day…</p>';
  else if (t.error) body = `<p class="muted small">⚠️ ${esc(t.error)}</p>`;
  else body = `<div class="small" style="line-height:1.5">${fmtReply(t.text)}</div>`;
  return `
    <div class="card">
      <div class="row between"><h2 style="margin:0">✨ Today's coaching</h2><button class="btn-ghost btn-sm" data-action="coach-tip-refresh">↻</button></div>
      <div style="margin-top:8px">${body}</div>
      <button class="btn-block btn-sm" data-action="tab" data-arg="coach" style="margin-top:8px">💬 Chat with coach</button>
    </div>`;
}

// Latest coach reply from a given screen (shown inline under that screen's composer).
function recentReplyHTML(origin) {
  const last = [...state.chat].reverse().find((m) => m.origin === origin);
  if (coachBusy && last && last.role === 'user') return thinkingHTML();
  if (!last || last.role !== 'model' || Date.now() - new Date(last.ts) > 15 * 60e3) return '';
  return chatMessageHTML(last);
}

// ---------- AI self-test (runs real Gemini calls on this device; logs nothing) ----------
let selfTest = null; // { running, steps: [{name, ok, detail}] }

function testImageBlob() {
  const c = document.createElement('canvas');
  c.width = 480; c.height = 200;
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  g.fillStyle = '#000'; g.font = 'bold 44px sans-serif';
  g.fillText('LEG PRESS', 30, 80);
  g.fillText('3 x 12 @ 90 kg', 30, 150);
  return new Promise((res) => c.toBlob(res, 'image/jpeg', 0.9));
}

function testToneWav(seconds = 1, rate = 16000) {
  const n = seconds * rate;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const w = (o, s) => [...s].forEach((ch, i) => v.setUint8(o + i, ch.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.sin(2 * Math.PI * 440 * i / rate) * 8000, true);
  return new Blob([buf], { type: 'audio/wav' });
}

async function runSelfTest() {
  if (selfTest && selfTest.running) return;
  selfTest = { running: true, steps: [], at: new Date().toLocaleString() };
  const step = async (name, fn) => {
    const s = { name, ok: null, detail: 'running…' };
    selfTest.steps.push(s);
    render();
    const t0 = performance.now();
    try {
      s.detail = (await fn()) || 'ok';
      s.ok = true;
    } catch (err) {
      s.ok = false;
      s.detail = err.message || String(err);
    }
    s.detail += ` (${((performance.now() - t0) / 1000).toFixed(1)}s)`;
    render();
  };

  await step('API key & model list', async () => {
    const models = await discoverModels(state.ai.key);
    state.ai.models = models;
    if (!models.includes(state.ai.model)) state.ai.model = models[0];
    save();
    return `${models.length} models; using ${state.ai.model}`;
  });
  await step('Chat + logging (text)', async () => {
    const out = parseJSON(await gemini({ system: COACH_SYSTEM, contents: [{ role: 'user', parts: [{ text: `My current data:\n${JSON.stringify(coachContext())}\n\nMy message: I just did 2 sets of bench press, 10 reps at 40 kg` }] }] }));
    const a = (out.actions || []).find((x) => x.type === 'log_sets');
    if (!a) throw new Error(`No sets would be logged. Reply: "${String(out.reply || '').slice(0, 80)}"`);
    const ok = a.sets && a.sets.length === 2 && a.sets.every((x) => num(x.reps) === 10 && num(x.weight) === 40);
    if (!ok) throw new Error(`Understood wrongly: ${JSON.stringify(a).slice(0, 120)}`);
    return `would log ${a.exercise}: 2 × 10 @ 40 (used ${state.ai.model})`;
  });
  await step('Meal estimate', async () => {
    const est = await estimateMeal('2 boiled eggs and a banana', null);
    const k = num(est.kcal), p = num(est.protein);
    if (k < 150 || k > 600 || p < 5 || p > 40) throw new Error(`Odd estimate: ${k} kcal, ${p} g protein`);
    return `${Math.round(k)} kcal, ${Math.round(p)} g protein`;
  });
  await step('Photo understanding', async () => {
    const img = await testImageBlob();
    const out = parseJSON(await gemini({ system: 'Answer only with JSON.', contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'image/jpeg', data: await blobToBase64(img) } }, { text: 'Read this image. Reply as JSON: {"exercise": string, "sets": number, "reps": number, "weight": number}' }] }] }));
    if (!/leg\s*press/i.test(out.exercise || '') || num(out.reps) !== 12) throw new Error(`Misread: ${JSON.stringify(out).slice(0, 100)}`);
    return `read "${out.exercise} ${out.sets}×${out.reps} @ ${out.weight}"`;
  });
  await step('Voice (audio accepted)', async () => {
    const out = parseJSON(await gemini({ system: 'Answer only with JSON.', contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'audio/wav', data: await blobToBase64(testToneWav()) } }, { text: 'This is a test clip. Reply as JSON: {"heard": "short description of the sound"}' }] }] }));
    return `Gemini heard: "${String(out.heard || '').slice(0, 60)}"`;
  });
  await step('Microphone on this phone', async () => {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) throw new Error('Recording not supported in this browser');
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true }).catch(() => { throw new Error('Microphone permission was denied'); });
    stream.getTracks().forEach((t) => t.stop());
    return `allowed (records as ${pickMime() || 'default format'})`;
  });
  await step('Spoken replies', async () => {
    if (!('speechSynthesis' in window)) throw new Error('Text-to-speech not available');
    speak('Self test complete.');
    return 'you should hear "Self test complete"';
  });

  selfTest.running = false;
  render();
}

ACTIONS['ai-selftest'] = () => runSelfTest();
ACTIONS['ai-log-copy'] = async () => {
  const text = `FitTrack v${APP_VERSION} AI request log\n${navigator.userAgent}\n` + aiLog.map((l) => JSON.stringify(l)).join('\n');
  try { await navigator.clipboard.writeText(text); toast('Log copied — paste it to Claude'); } catch { prompt('Copy this log:', text); }
};
ACTIONS['ai-selftest-copy'] = async () => {
  const text = `FitTrack v${APP_VERSION} AI self-test, ${selfTest.at}\n${navigator.userAgent}\nstandalone: ${!!navigator.standalone}\n` +
    selfTest.steps.map((s) => `${s.ok ? 'PASS' : s.ok === false ? 'FAIL' : '...'} ${s.name}: ${s.detail}`).join('\n') +
    '\n--- requests ---\n' + aiLog.map((l) => JSON.stringify(l)).join('\n');
  try { await navigator.clipboard.writeText(text); toast('Results copied — paste them to Claude'); } catch { prompt('Copy these results:', text); }
};

function selfTestHTML() {
  if (!selfTest) return '';
  return `<div class="selftest">${selfTest.steps.map((s) => `
      <div class="row small" style="align-items:flex-start;margin:6px 0"><span>${s.ok === null ? '⏳' : s.ok ? '✅' : '❌'}</span>
      <div class="grow"><b>${esc(s.name)}</b><div class="muted">${esc(s.detail)}</div></div></div>`).join('')}
    ${selfTest.running ? '' : `<button class="btn-sm btn-block" data-action="ai-selftest-copy">📋 Copy results</button>`}</div>`;
}
