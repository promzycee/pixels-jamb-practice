"use strict";
/* Pure logic shared by the PWA and Node tests. Licence algorithm identical
   to Android/Windows so the seller app issues codes that work here. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const FREE_TOPICS = 3;
function cleanCode(input, stripPrefix) {
  let s = String(input || "").toUpperCase().replace(/[\s\-‐-―]/g, "")
    .replace(/O/g, "0").replace(/[IL]/g, "1");
  if (stripPrefix && s.startsWith("JAMB")) s = s.slice(4);
  return s;
}
const normalizeCode = s => cleanCode(s, true);
const rawCode = s => cleanCode(s, false);
function validCode(s, n) {
  return s.length === n && [...s].every(c => ALPHABET.includes(c));
}
const mapBytes = (bytes, n) =>
  [...bytes.slice(0, n)].map(b => ALPHABET[b & 31]).join("");
const enc = s => new TextEncoder().encode(s);
async function sha256(bytes) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}
async function deviceCodeForIdentity(identity) {
  const n = mapBytes(await sha256(enc("PIXELS-DEVICE-v1:" + identity)), 8);
  return `JAMB-${n.slice(0, 4)}-${n.slice(4)}`;
}
async function expectedUnlock(deviceCode, secretBytes) {
  const device = normalizeCode(deviceCode);
  if (!validCode(device, 8)) return null;
  const key = await crypto.subtle.importKey(
    "raw", secretBytes, {name: "HMAC", hash: "SHA-256"}, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign(
    "HMAC", key, enc("PIXELS-UNLOCK-v1:" + device)));
  const n = mapBytes(sig, 12);
  return `JAMB-${n.slice(0, 4)}-${n.slice(4, 8)}-${n.slice(8)}`;
}
async function verifyUnlock(deviceCode, unlockCode, secretBytes) {
  const expected = await expectedUnlock(deviceCode, secretBytes);
  if (!expected) return false;
  const exp = normalizeCode(expected);
  return [normalizeCode(unlockCode), rawCode(unlockCode)]
    .some(e => validCode(e, 12) && e === exp);
}
const canOpenNote = (activated, idx) =>
  idx >= 0 && (activated || idx < FREE_TOPICS);
function sample(ids, n, rand = Math.random) {
  const pool = [...ids];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, Math.min(n, pool.length));
}
/* bank: {subjects:[{code,name,topics,notes,demoIds,questionIds}], questions:{id:q}} */
function scoreAttempt(bank, att) {
  const byCode = Object.fromEntries(bank.subjects.map(s => [s.code, s]));
  const per = {}, topics = {}, corrections = [];
  let correct = 0;
  att.questionIds.forEach((id, i) => {
    const q = bank.questions[id];
    if (!q) return;
    const chosen = i < att.answers.length ? att.answers[i] : -1;
    per[q.subject] ??= {code: q.subject, name: byCode[q.subject].name,
      correct: 0, total: 0, scaled: 0};
    per[q.subject].total++;
    const tk = q.subject + "|" + q.topic;
    topics[tk] ??= {subject: byCode[q.subject].name, topic: q.topic,
      correct: 0, total: 0};
    topics[tk].total++;
    if (chosen === q.answer) {
      correct++; per[q.subject].correct++; topics[tk].correct++;
    }
    corrections.push({id: q.id, subject: q.subject,
      subjectName: byCode[q.subject].name, topic: q.topic,
      question: q.question, options: q.options, answer: q.answer,
      chosen, explanation: q.explanation});
  });
  const subjects = [], mockTotal = {v: 0};
  for (const code of att.subjectCodes) {
    const ss = per[code];
    if (ss) {
      ss.scaled = ss.total ? Math.round(ss.correct * 100 / ss.total) : 0;
      subjects.push(ss); mockTotal.v += ss.scaled;
    }
  }
  const total = att.questionIds.length;
  const percent = total ? Math.round(correct * 100 / total) : 0;
  const weakTopics = Object.values(topics)
    .filter(t => t.total >= 2 && t.correct / t.total < 0.6)
    .sort((a, b) => a.correct / a.total - b.correct / b.total ||
      a.topic.localeCompare(b.topic)).slice(0, 8);
  return {mode: att.mode, title: att.title, total, correct, percent,
    subjects, weakTopics, corrections,
    scoreText: att.mode === "MOCK" ? `${mockTotal.v} / 400`
      : `${percent}% (${correct} of ${total})`};
}
/* ---- subject tabs / exam sections (v1.1.0) ---- */
const SHORT_SUBJECT = {ENG: "English", MTH: "Maths", AGR: "Agriculture",
  LIT: "Literature", ACC: "Accounts"};
function shortSubjectName(code, name) {
  if (SHORT_SUBJECT[code]) return SHORT_SUBJECT[code];
  return String(name || code || "").replace(/\s+Science$/, "");
}
/* Group an exam's questions into subject sections, in subjectCodes order
   (any subject present but unlisted is appended). Indices are global. */
function examSections(questions, subjectCodes) {
  const order = [...(subjectCodes || [])];
  for (const q of questions) if (!order.includes(q.subject)) order.push(q.subject);
  return order.map(code => {
    const indices = [];
    questions.forEach((q, i) => { if (q.subject === code) indices.push(i); });
    const name = indices.length ? questions[indices[0]].subjectName : code;
    return {code, name, short: shortSubjectName(code, name), indices,
      start: indices.length ? indices[0] : -1, total: indices.length};
  }).filter(s => s.total > 0);
}
function sectionStats(sections, answers, flags) {
  return sections.map(s => {
    let answered = 0, flagged = 0;
    for (const i of s.indices) {
      if (answers[i] >= 0) answered++;
      if (flags && flags[i]) flagged++;
    }
    return {...s, answered, flagged, complete: answered === s.total};
  });
}
/* Add per-subject position memory to an attempt. Old (v1.0.0) saved attempts
   have only a global index; their answers/flags/index are preserved exactly
   and positions are derived. subjectOf(id) -> subject code. */
function normalizeAttemptPositions(att, subjectOf) {
  if (!att || !Array.isArray(att.questionIds) || !att.questionIds.length) return att;
  const sections = {};
  att.questionIds.forEach((id, i) => {
    const code = subjectOf(id);
    if (code) (sections[code] ??= []).push(i);
  });
  const pos = (att.subjectPositions && typeof att.subjectPositions === "object")
    ? att.subjectPositions : {};
  for (const [code, idxs] of Object.entries(sections)) {
    if (!idxs.includes(pos[code])) pos[code] = idxs[0];
  }
  for (const code of Object.keys(pos)) if (!sections[code]) delete pos[code];
  att.subjectPositions = pos;
  if (!Number.isInteger(att.index) || att.index < 0 ||
      att.index >= att.questionIds.length) {
    att.index = pos[att.currentSubject] ?? 0;
  }
  const atIndex = subjectOf(att.questionIds[att.index]);
  if (atIndex) {
    att.currentSubject = atIndex;
    pos[atIndex] = att.index;
  }
  return att;
}
/* Exam object shape used by the UI: {questions, answers, flags, index,
   subjectCodes, subjectPositions, currentSubject}. */
function ensureExamPositions(exam) {
  const sections = examSections(exam.questions, exam.subjectCodes);
  exam.subjectPositions = (exam.subjectPositions &&
    typeof exam.subjectPositions === "object") ? exam.subjectPositions : {};
  for (const s of sections) {
    if (!s.indices.includes(exam.subjectPositions[s.code])) {
      exam.subjectPositions[s.code] = s.indices[0];
    }
  }
  const cur = exam.questions[exam.index];
  if (cur) {
    exam.currentSubject = cur.subject;
    exam.subjectPositions[cur.subject] = exam.index;
  }
  return sections;
}
function goExamQuestion(exam, i) {
  if (!Number.isInteger(i) || i < 0 || i >= exam.questions.length) return exam.index;
  ensureExamPositions(exam);
  exam.index = i;
  exam.currentSubject = exam.questions[i].subject;
  exam.subjectPositions[exam.currentSubject] = i;
  return exam.index;
}
function switchExamSubject(exam, code) {
  const sections = ensureExamPositions(exam);
  const target = sections.find(s => s.code === code);
  if (!target) return exam.index;
  exam.subjectPositions[exam.currentSubject] = exam.index;
  exam.currentSubject = code;
  exam.index = target.indices.includes(exam.subjectPositions[code])
    ? exam.subjectPositions[code] : target.indices[0];
  exam.subjectPositions[code] = exam.index;
  return exam.index;
}
/* Prev/Next: step within the subject; at a subject boundary cross to the
   neighbouring subject's remembered position. Returns null at the very
   start/end, else {index, crossed, code} (code = subject landed in). */
function examStep(exam, dir) {
  const sections = ensureExamPositions(exam);
  const si = sections.findIndex(s => s.code === exam.currentSubject);
  const sec = sections[si];
  const at = sec.indices.indexOf(exam.index);
  const within = sec.indices[at + dir];
  if (within !== undefined) {
    goExamQuestion(exam, within);
    return {index: exam.index, crossed: false, code: exam.currentSubject};
  }
  const next = sections[si + dir];
  if (!next) return null;
  switchExamSubject(exam, next.code);
  return {index: exam.index, crossed: true, code: exam.currentSubject};
}
/* Where Prev/Next would go, without moving (for button labels). */
function examStepTarget(exam, dir) {
  const sections = examSections(exam.questions, exam.subjectCodes);
  const si = sections.findIndex(s => s.code ===
    (exam.questions[exam.index] || {}).subject);
  if (si < 0) return null;
  const sec = sections[si];
  const at = sec.indices.indexOf(exam.index);
  if (sec.indices[at + dir] !== undefined) return {crossed: false, code: sec.code};
  const next = sections[si + dir];
  return next ? {crossed: true, code: next.code, short: next.short} : null;
}
/* ---- home hero (v1.2.0 G Academy Wallet): real mock history only ---- */
/* history entries: {id, mode, scoreText}. Best/last full mock /400,
   marks to target, trend vs previous mock. Empty state when no mock yet. */
function heroStats(history, target) {
  const t = (Number.isInteger(target) && target >= 100 && target <= 400)
    ? target : 300;
  const mocks = (Array.isArray(history) ? history : [])
    .filter(h => h && h.mode === "MOCK")
    .map(h => ({id: Number(h.id) || 0,
      score: parseInt(String(h.scoreText || "").split("/")[0], 10)}))
    .filter(h => Number.isFinite(h.score) && h.score >= 0 && h.score <= 400)
    .sort((a, b) => a.id - b.id);
  if (!mocks.length) {
    return {target: t, hasMock: false, best: null, last: null, mocks: 0,
      toTarget: null, reached: false, progress: 0, trend: null};
  }
  const best = Math.max(...mocks.map(m => m.score));
  const last = mocks[mocks.length - 1].score;
  const prev = mocks.length > 1 ? mocks[mocks.length - 2].score : null;
  return {target: t, hasMock: true, best, last, mocks: mocks.length,
    toTarget: Math.max(0, t - best), reached: best >= t,
    progress: Math.min(100, Math.round(best * 100 / t)),
    trend: prev === null ? null : last > prev ? "rising"
      : last < prev ? "falling" : "steady"};
}
/* ---- state migration (v1.0.0 -> v1.2.0, additive only) ---- */
function migrateState(raw) {
  const state = {identity: null, deviceCode: null, name: "", activated: false,
    demoCompleted: {}, savedAttempt: null, history: [], fontScale: 1,
    darkMode: false, targetScore: 300, lastNote: null};
  if (raw && typeof raw === "object") Object.assign(state, raw);
  if (!state.demoCompleted || typeof state.demoCompleted !== "object") {
    state.demoCompleted = {};
  }
  if (!Array.isArray(state.history)) state.history = [];
  if (!state.savedAttempt || typeof state.savedAttempt !== "object" ||
      !Array.isArray(state.savedAttempt.questionIds) ||
      !state.savedAttempt.questionIds.length) state.savedAttempt = null;
  state.activated = !!state.activated;
  state.darkMode = !!state.darkMode;
  if (!(state.fontScale >= 0.85 && state.fontScale <= 1.4)) state.fontScale = 1;
  if (typeof state.name !== "string") state.name = "";
  if (!Number.isInteger(state.targetScore) || state.targetScore < 100 ||
      state.targetScore > 400) state.targetScore = 300;
  if (!state.lastNote || typeof state.lastNote !== "object" ||
      typeof state.lastNote.code !== "string" ||
      typeof state.lastNote.topic !== "string") state.lastNote = null;
  return state;
}
/* ---- maths / chemistry notation markup (v1.3.1) ----
   Shared data markup, identical on Android/Windows/iPhone:
     {{sup:2}} {{sub:2}} {{frac:num|den}} {{sqrt:x}} {{root:n|x}}
   Nesting allowed; Unicode Greek/symbols pass through as text.
   renderRich() -> safe HTML (every text node escaped first, only the
   renderer's own tags are emitted). plainRich() -> readable one-line
   text for fixed labels/titles/aria, so a label never shows raw braces
   and never carries a stacked fraction. Malformed markup degrades to
   readable text, never to broken HTML: unknown wrappers keep their
   content, a missing "|" keeps the content, an unclosed construct
   takes the rest of the string as its content. */
const RICH_NAMES = ["sup", "sub", "frac", "sqrt", "root"];
const RICH_MAX_DEPTH = 12;
function escHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, c =>
    ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;",
      "'": "&#39;"}[c]));
}
/* Index of the "}}" closing a construct whose content starts at `from`,
   honouring nested "{{...}}". -1 when unclosed. */
function richClose(s, from) {
  let depth = 1;
  for (let i = from; i < s.length - 1; i++) {
    if (s[i] === "{" && s[i + 1] === "{") { depth++; i++; }
    else if (s[i] === "}" && s[i + 1] === "}") {
      depth--; i++;
      if (!depth) return i - 1;
    }
  }
  return -1;
}
/* Split frac/root content on the first top-level "|". */
function richSplit(inner) {
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    if (inner.startsWith("{{", i)) { depth++; i++; }
    else if (inner.startsWith("}}", i)) { depth--; i++; }
    else if (inner[i] === "|" && depth === 0) {
      return [inner.slice(0, i), inner.slice(i + 1)];
    }
  }
  return null;
}
/* Parse to nodes: {t:"text",v} {t:"sup"|"sub"|"sqrt",kids}
   {t:"frac"|"root",a,b} where a/b/kids are node arrays. */
function parseRich(input, depth) {
  const s = String(input ?? "");
  const nodes = [];
  let i = 0, text = "";
  const flush = () => {
    if (text) { nodes.push({t: "text", v: text}); text = ""; }
  };
  while (i < s.length) {
    const open = s.indexOf("{{", i);
    if (open < 0) { text += s.slice(i); break; }
    text += s.slice(i, open);
    const m = /^\{\{([A-Za-z]+):/.exec(s.slice(open, open + 24));
    if (!m) { text += "{{"; i = open + 2; continue; }
    const name = m[1].toLowerCase();
    const from = open + m[0].length;
    const close = richClose(s, from);
    const inner = close < 0 ? s.slice(from) : s.slice(from, close);
    i = close < 0 ? s.length : close + 2;
    if (depth >= RICH_MAX_DEPTH || !RICH_NAMES.includes(name)) {
      /* Unknown wrapper / too deep: keep the content, drop the wrapper
         (recursively when shallow enough, else as literal text). */
      flush();
      if (depth >= RICH_MAX_DEPTH) nodes.push({t: "text", v: inner});
      else nodes.push(...parseRich(inner, depth + 1));
      continue;
    }
    flush();
    if (name === "frac" || name === "root") {
      const parts = richSplit(inner);
      if (!parts) {
        /* No "|": frac keeps its content; root reads as a square root. */
        if (name === "root") {
          nodes.push({t: "sqrt", kids: parseRich(inner, depth + 1)});
        } else nodes.push(...parseRich(inner, depth + 1));
      } else {
        nodes.push({t: name, a: parseRich(parts[0], depth + 1),
          b: parseRich(parts[1], depth + 1)});
      }
    } else {
      nodes.push({t: name, kids: parseRich(inner, depth + 1)});
    }
  }
  flush();
  return nodes;
}
function richNodesHtml(nodes) {
  return nodes.map(n => {
    switch (n.t) {
      case "text": return escHtml(n.v);
      case "sup": return `<sup class="mx-sup">${richNodesHtml(n.kids)}</sup>`;
      case "sub": return `<sub class="mx-sub">${richNodesHtml(n.kids)}</sub>`;
      case "frac": return `<span class="mx-frac" role="math" aria-label="` +
        `${escHtml(richNodesPlain(n.a))} over ${escHtml(richNodesPlain(n.b))}">` +
        `<span class="mx-num">${richNodesHtml(n.a)}</span>` +
        `<span class="mx-den">${richNodesHtml(n.b)}</span></span>`;
      case "sqrt": return `<span class="mx-root" role="math" aria-label="` +
        `square root of ${escHtml(richNodesPlain(n.kids))}">` +
        `<span class="mx-rad" aria-hidden="true">\u221A</span>` +
        `<span class="mx-radicand">${richNodesHtml(n.kids)}</span></span>`;
      case "root": return `<span class="mx-root" role="math" aria-label="` +
        `${escHtml(richNodesPlain(n.a))} root of ` +
        `${escHtml(richNodesPlain(n.b))}">` +
        `<span class="mx-index" aria-hidden="true">${richNodesHtml(n.a)}</span>` +
        `<span class="mx-rad" aria-hidden="true">\u221A</span>` +
        `<span class="mx-radicand">${richNodesHtml(n.b)}</span></span>`;
      default: return "";
    }
  }).join("");
}
const richSimple = s => /^[\p{L}\p{N}.]+$/u.test(s);
function richNodesPlain(nodes) {
  return nodes.map(n => {
    switch (n.t) {
      case "text": return n.v;
      case "sup": {
        const v = richNodesPlain(n.kids);
        return "^" + (richSimple(v) && v.length <= 2 ? v : "(" + v + ")");
      }
      case "sub": {
        const v = richNodesPlain(n.kids);
        return "_" + (richSimple(v) && v.length <= 2 ? v : "(" + v + ")");
      }
      case "frac": {
        const a = richNodesPlain(n.a), b = richNodesPlain(n.b);
        return (richSimple(a) ? a : "(" + a + ")") + "/" +
          (richSimple(b) ? b : "(" + b + ")");
      }
      case "sqrt": return "\u221A(" + richNodesPlain(n.kids) + ")";
      case "root": return "\u221A[" + richNodesPlain(n.a) + "](" +
        richNodesPlain(n.b) + ")";
      default: return "";
    }
  }).join("");
}
function renderRich(input) { return richNodesHtml(parseRich(input, 0)); }
function plainRich(input) { return richNodesPlain(parseRich(input, 0)); }
"use strict";
/* Local engine: replaces the Windows server API with on-device logic.
   State lives in localStorage; data ships as data.json.gz, precached by
   the service worker so everything works offline after first load. */
const _p1 = [46, 132, 13, 86, 132, 21, 178, 196, 41, 59, 164, 137, 4, 62, 114, 105, 62, 200, 173, 11, 132, 18, 192, 55, 165, 95, 64, 183, 42, 168, 214, 150], _p2 = [46, 18, 75, 236, 173, 101, 8, 232, 165, 95, 205, 220, 129, 239, 63, 137, 85, 238, 158, 90, 114, 55, 68, 133, 229, 242, 197, 189, 180, 200, 226, 154];
const _k = () => Uint8Array.from(_p1, (v, i) => v ^ _p2[i]);
const LS_KEY = "pixels-jamb-v1";
let BANK = null, BY_CODE = {}, STATE = null;
/* Same localStorage key as v1.0.0: existing activation, Device Code,
   history, demo state and saved attempts carry over untouched.
   migrateState only fills in new fields (e.g. darkMode). */
function loadState() {
  try {
    return migrateState(JSON.parse(localStorage.getItem(LS_KEY)));
  } catch (e) {}
  return migrateState(null);
}
function saveState() {
  try { localStorage.setItem(LS_KEY, JSON.stringify(STATE)); } catch (e) {}
}
async function loadBank() {
  const r = await fetch("data.json.gz");
  if (!r.ok) throw new Error("data download failed");
  let text;
  if (typeof DecompressionStream !== "undefined" && r.body) {
    text = await new Response(
      r.body.pipeThrough(new DecompressionStream("gzip"))).text();
  } else {
    throw new Error("This iPhone browser is too old to open the app data. " +
      "Please update iOS, then open the link again.");
  }
  BANK = JSON.parse(text);
  BY_CODE = Object.fromEntries(BANK.subjects.map(s => [s.code, s]));
}
async function initLocal() {
  STATE = loadState();
  if (!STATE.identity) {
    STATE.identity = (crypto.randomUUID ? crypto.randomUUID() :
      [...crypto.getRandomValues(new Uint8Array(16))]
        .map(b => b.toString(16).padStart(2, "0")).join(""));
  }
  if (!STATE.deviceCode) {
    STATE.deviceCode = await deviceCodeForIdentity(STATE.identity);
  }
  saveState();
  if (navigator.storage && navigator.storage.persist) {
    navigator.storage.persist().catch(() => {});
  }
  await loadBank();
  if (STATE.savedAttempt) {
    normalizeAttemptPositions(STATE.savedAttempt,
      id => BANK.questions[id] && BANK.questions[id].subject);
    saveState();
  }
}
function bootstrap() {
  let done = 0;
  const subjects = BANK.subjects.map(s => {
    let demoState = "available";
    if (STATE.demoCompleted[s.code]) { demoState = "completed"; done++; }
    else if (STATE.savedAttempt && STATE.savedAttempt.mode === "DEMO" &&
      STATE.savedAttempt.subjectCodes[0] === s.code) demoState = "inprogress";
    return {code: s.code, name: s.name, topics: s.topics,
      questions: s.questionIds.length, demoState};
  });
  let savedAttempt = null;
  if (STATE.savedAttempt) {
    const sa = STATE.savedAttempt;
    savedAttempt = {mode: sa.mode, title: sa.title,
      total: sa.questionIds.length,
      answered: sa.answers.filter(a => a >= 0).length,
      secondsRemaining: sa.secondsRemaining};
  }
  const history = [...STATE.history].reverse().slice(0, 100).map(h => ({
    id: String(h.id), date: h.date, mode: h.mode, title: h.title,
    scoreText: h.scoreText, correct: h.correct, total: h.total}));
  return {version: "1.4.0", name: STATE.name, activated: STATE.activated,
    darkMode: STATE.darkMode, targetScore: STATE.targetScore,
    lastNote: STATE.lastNote,
    deviceCode: STATE.deviceCode, subjects, demoDone: done, savedAttempt,
    history, fontScale: STATE.fontScale, freeTopics: FREE_TOPICS};
}
function examPayload(att) {
  return {mode: att.mode, title: att.title,
    questions: att.questionIds.map(id => {
      const q = BANK.questions[id];
      return {id: q.id, subject: q.subject,
        subjectName: BY_CODE[q.subject].name, topic: q.topic,
        question: q.question, options: q.options};
    }),
    answers: att.answers, flags: att.flags, index: att.index,
    subjectCodes: att.subjectCodes,
    subjectPositions: {...(att.subjectPositions || {})},
    currentSubject: att.currentSubject || att.subjectCodes[0],
    secondsRemaining: att.secondsRemaining};
}
function startExamLocal(req) {
  const sa = STATE.savedAttempt;
  if (req.mode === "RESUME") {
    if (!sa) throw new Error("nothing to resume");
    normalizeAttemptPositions(sa,
      id => BANK.questions[id] && BANK.questions[id].subject);
    return examPayload(sa);
  }
  if (sa) {
    const sameDemo = req.mode === "DEMO" && sa.mode === "DEMO" &&
      req.codes && req.codes[0] === sa.subjectCodes[0];
    if (sameDemo) {
      normalizeAttemptPositions(sa,
        id => BANK.questions[id] && BANK.questions[id].subject);
      return examPayload(sa);
    }
    return {error: "saved", savedTitle: sa.title, savedMode: sa.mode};
  }
  let att;
  if (req.mode === "DEMO") {
    const subj = BY_CODE[req.codes && req.codes[0]];
    if (!subj) throw new Error("pick a subject");
    if (STATE.demoCompleted[subj.code] && !STATE.activated) {
      return {error: "demo-completed"};
    }
    att = {mode: "DEMO", title: "Free Demo – " + subj.name,
      subjectCodes: [subj.code], questionIds: [...subj.demoIds],
      secondsRemaining: 600};
  } else if (req.mode === "SUBJECT" || req.mode === "TOPIC") {
    if (!STATE.activated) return {error: "locked"};
    const subj = BY_CODE[req.codes && req.codes[0]];
    if (!subj) throw new Error("pick a subject");
    let ids = subj.questionIds, title = subj.name + " Practice";
    if (req.mode === "TOPIC") {
      ids = ids.filter(id => BANK.questions[id].topic === req.topic);
      title = `${req.topic} (${subj.name})`;
    }
    if (!ids.length) throw new Error("no questions for that topic");
    const picked = sample(ids, 20);
    att = {mode: req.mode, title, subjectCodes: [subj.code],
      questionIds: picked,
      secondsRemaining: Math.max(300, 1800 * picked.length / 20)};
  } else if (req.mode === "MOCK") {
    if (!STATE.activated) return {error: "locked"};
    const others = [...new Set((req.codes || [])
      .filter(c => c !== "ENG" && BY_CODE[c]))];
    if (others.length !== 3) throw new Error("choose English plus 3 subjects");
    const codes = ["ENG", ...others];
    const picked = codes.flatMap(c =>
      sample(BY_CODE[c].questionIds, c === "ENG" ? 60 : 40));
    att = {mode: "MOCK", title: "Full Mock Exam", subjectCodes: codes,
      questionIds: picked, secondsRemaining: 7200};
  } else throw new Error("unknown mode");
  att.answers = att.questionIds.map(() => -1);
  att.flags = att.questionIds.map(() => false);
  att.index = 0;
  att.currentSubject = att.subjectCodes[0];
  att.subjectPositions = {};
  normalizeAttemptPositions(att,
    id => BANK.questions[id] && BANK.questions[id].subject);
  STATE.savedAttempt = att;
  saveState();
  return examPayload(att);
}
function applySave(req) {
  const sa = STATE.savedAttempt;
  if (!sa || !req) return;
  if (Array.isArray(req.answers) && req.answers.length === sa.answers.length) {
    sa.answers = req.answers;
  }
  if (Array.isArray(req.flags) && req.flags.length === sa.flags.length) {
    sa.flags = req.flags;
  }
  if (req.index >= 0 && req.index < sa.questionIds.length) sa.index = req.index;
  if (req.subjectPositions && typeof req.subjectPositions === "object") {
    sa.subjectPositions = {...(sa.subjectPositions || {}),
      ...req.subjectPositions};
  }
  if (typeof req.currentSubject === "string") {
    sa.currentSubject = req.currentSubject;
  }
  normalizeAttemptPositions(sa,
    id => BANK.questions[id] && BANK.questions[id].subject);
  if (req.secondsRemaining >= 0 && req.secondsRemaining <= 14400) {
    sa.secondsRemaining = req.secondsRemaining;
  }
  saveState();
}
function submitExamLocal(req) {
  applySave(req);
  const att = STATE.savedAttempt;
  if (!att) throw new Error("no active test");
  const res = scoreAttempt(BANK, att);
  const entry = {id: Date.now(), date: new Date().toISOString().slice(0, 16)
      .replace("T", " "), mode: att.mode, title: att.title,
    subjectCodes: att.subjectCodes, scoreText: res.scoreText,
    correct: res.correct, total: res.total,
    questionIds: att.questionIds, answers: att.answers};
  STATE.history.push(entry);
  STATE.history = STATE.history.slice(-200);
  if (att.mode === "DEMO") STATE.demoCompleted[att.subjectCodes[0]] = true;
  STATE.savedAttempt = null;
  saveState();
  res.historyId = String(entry.id);
  res.demoSubjectsDone = Object.values(STATE.demoCompleted).filter(Boolean).length;
  return res;
}
async function localApi(path, body) {
  const [route, qs] = path.split("?");
  const q = new URLSearchParams(qs || "");
  switch (route) {
    case "/api/bootstrap": return bootstrap();
    case "/api/study/note": {
      const subj = BY_CODE[q.get("code")];
      const topic = q.get("topic");
      if (!subj) throw new Error("unknown subject");
      const idx = subj.topics.findIndex(t => t.name === topic);
      if (idx < 0) throw new Error("unknown topic");
      if (!canOpenNote(STATE.activated, idx)) {
        return {locked: true, topic, index: idx};
      }
      return {locked: false, code: subj.code, subjectName: subj.name, topic,
        index: idx, note: subj.notes[topic],
        questionCount: subj.topics[idx].count,
        prevTopic: idx > 0 ? subj.topics[idx - 1].name : "",
        nextTopic: idx < subj.topics.length - 1 ? subj.topics[idx + 1].name : ""};
    }
    case "/api/exam/start": return startExamLocal(body || {});
    case "/api/exam/save": applySave(body); return {ok: true};
    case "/api/exam/submit": return submitExamLocal(body);
    case "/api/exam/discard": {
      if (STATE.savedAttempt && STATE.savedAttempt.mode === "DEMO") {
        return {error: "demo-cannot-discard"};
      }
      STATE.savedAttempt = null; saveState(); return {ok: true};
    }
    case "/api/history/detail": {
      const h = STATE.history.find(x => String(x.id) === q.get("id"));
      if (!h) throw new Error("not found");
      const res = scoreAttempt(BANK, h);
      res.historyId = String(h.id);
      return res;
    }
    case "/api/activate": {
      if (normalizeCode(body.unlock).length === 8) {
        return {ok: false, message: "That is your two-block Device Code. " +
          "Enter the three-block Unlock Code Promise sent you (JAMB-XXXX-XXXX-XXXX)."};
      }
      if (!await verifyUnlock(STATE.deviceCode, body.unlock, _k())) {
        return {ok: false, message: "That Unlock Code does not match this " +
          "iPhone's Device Code. Check it and try again, or WhatsApp Promise on 0706 704 4589."};
      }
      STATE.activated = true;
      if ((body.name || "").trim()) STATE.name = body.name.trim();
      saveState();
      return {ok: true};
    }
    case "/api/settings": {
      if (body.fontScale >= 0.85 && body.fontScale <= 1.4) {
        STATE.fontScale = body.fontScale;
      }
      if (typeof body.darkMode === "boolean") STATE.darkMode = body.darkMode;
      if (Number.isInteger(body.targetScore) && body.targetScore >= 100 &&
          body.targetScore <= 400) STATE.targetScore = body.targetScore;
      if (body.lastNote && typeof body.lastNote.code === "string" &&
          typeof body.lastNote.topic === "string" &&
          BY_CODE[body.lastNote.code]) {
        STATE.lastNote = {code: body.lastNote.code,
          topic: body.lastNote.topic};
      }
      saveState(); return {ok: true};
    }
    default: return {ok: true};
  }
}
"use strict";
const view = document.getElementById("view");
let B = null;            // bootstrap data
let exam = null;         // active exam payload
let examTimer = null;
let calcExpr = "";
let startInFlight = false, submitInFlight = false;
let renderedIndex = null;   // last exam question painted (for q-in animation)
let corrState = null;       // corrections subject/wrong filter
const reducedMotion = () =>
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;
/* Mature line icons (inline SVG, same designs as Android/Windows):
   white/light stroke on navy tiles, one subtle amber accent (.acc),
   consistent 1.8 stroke, rounded caps/joins. No emoji, no letter tiles
   No emoji, no letter tiles. */
const ICONS = {
  book: '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15H6.5A2.5 2.5 0 0 0 4 20.5z"/><path d="M4 18V5.5"/><path class="acc" d="M8 8h8M8 11.5h5"/>',
  play: '<circle cx="12" cy="12" r="9"/><path class="acc" d="M10 8.5v7l6-3.5z"/>',
  target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle class="acc" cx="12" cy="12" r="1.6"/>',
  file: '<path d="M6 3h9l4 4v14H6z"/><path d="M15 3v4h4"/><path class="acc" d="M9 12h7M9 16h5"/>',
  layers: '<path d="M12 3l9 5-9 5-9-5z"/><path d="M3 13l9 5 9-5"/><path class="acc" d="M3 17.5l9 5 9-5" opacity=".65"/>',
  chart: '<path d="M4 20V10M10 20V4M16 20v-8"/><path class="acc" d="M21 20H3"/>',
  shield: '<path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z"/><path class="acc" d="M9 12l2.2 2.2L15.5 10"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/><circle class="acc" cx="12" cy="15.5" r="1.3"/>',
  chat: '<path d="M21 12a8 8 0 0 1-8 8H4l2-3a8 8 0 1 1 15-5z"/><circle class="acc" cx="8.5" cy="12" r="1.1"/><circle cx="12.5" cy="12" r="1.1"/><circle cx="16.5" cy="12" r="1.1"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2.5M12 19v2.5M2.5 12H5M19 12h2.5M5 5l1.8 1.8M17.2 17.2L19 19M19 5l-1.8 1.8M6.8 17.2L5 19"/>',
  moon: '<path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5z"/>',
  type: '<path d="M5 6V4h14v2M12 4v16M9 20h6"/>',
  phone: '<path d="M5 4h4l2 5-2.5 1.5a12 12 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path class="acc" d="M3 7l9 6 9-6"/>',
  check: '<path d="M4 12.5l5 5L20 6.5"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  flag: '<path d="M5 21V4"/><path class="acc" d="M5 4h12l-2.5 4L17 12H5"/>',
  grid: '<rect x="4" y="4" width="7" height="7" rx="2"/><rect x="13" y="4" width="7" height="7" rx="2"/><rect x="4" y="13" width="7" height="7" rx="2"/><rect class="acc" x="13" y="13" width="7" height="7" rx="2"/>',
  calc: '<rect x="6" y="3" width="12" height="18" rx="2"/><path class="acc" d="M9 7h6"/><path d="M9 12h.01M12 12h.01M15 12h.01M9 16h.01M12 16h.01M15 16h.01"/>',
  chevR: '<path d="M9 5l7 7-7 7"/>',
  share: '<path class="acc" d="M12 3v12M7.5 7.5L12 3l4.5 4.5"/><path d="M6 12H5a2 2 0 0 0-2 2v5a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5a2 2 0 0 0-2-2h-1"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  del: '<path d="M21 5H9l-6 7 6 7h12a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1z"/><path class="acc" d="M12 9.5l5 5M17 9.5l-5 5"/>',
  search: '<circle cx="11" cy="11" r="7"/><path class="acc" d="M16.5 16.5L21 21"/>',
  home: '<path d="M4 11l8-7 8 7"/><path d="M6 9.5V20h12V9.5"/><path class="acc" d="M10 20v-5h4v5"/>',
  pen: '<path d="M4 20l1-4L16.5 4.5a2.1 2.1 0 0 1 3 3L8 19z"/><path class="acc" d="M14.5 6.5l3 3"/>',
  leaf: '<path d="M5 19C5 10 11 4 20 4c0 9-6 15-15 15z"/><path class="acc" d="M5 19c3-6 7-10 12-12"/>',
  flask: '<path d="M10 3h4M11 3v6l-5.5 9A2 2 0 0 0 7.2 21h9.6a2 2 0 0 0 1.7-3L13 9V3"/><path class="acc" d="M8 15h8"/>',
  atom: '<circle cx="12" cy="12" r="1.8"/><ellipse cx="12" cy="12" rx="10" ry="4.2"/><ellipse cx="12" cy="12" rx="10" ry="4.2" transform="rotate(60 12 12)"/><ellipse cx="12" cy="12" rx="10" ry="4.2" transform="rotate(120 12 12)"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.7 2.6 4 5.6 4 9s-1.3 6.4-4 9c-2.7-2.6-4-5.6-4-9s1.3-6.4 4-9z"/>',
  landmark: '<path d="M4 21h16M5 21v-9M9.5 21v-9M14.5 21v-9M19 21v-9"/><path class="acc" d="M3 12l9-7 9 7z"/>',
  sprout: '<path d="M12 21v-8"/><path d="M12 13c0-4-3-6-8-6 0 5 3 7 8 6z"/><path class="acc" d="M12 11c0-4 3-6 8-6 0 5-3 7-8 6z"/>',
  briefcase: '<rect x="3" y="8" width="18" height="12" rx="2"/><path d="M9 8V6a3 3 0 0 1 3-3h0a3 3 0 0 1 3 3v2"/><path class="acc" d="M3 13h18"/>',
  bookOpen: '<path d="M12 6c-2-1.6-4.5-2-8-2v14c3.5 0 6 .4 8 2 2-1.6 4.5-2 8-2V4c-3.5 0-6 .4-8 2z"/><path class="acc" d="M12 6v14"/>',
  edit: '<path d="M12 20h9"/><path class="acc" d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4z"/>'
};
const icon = (n, cls) => `<svg class="${cls || ""}" viewBox="0 0 24 24" fill="none" stroke="currentColor"
  stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"
  aria-hidden="true">${ICONS[n] || ""}</svg>`;
/* Small inline icon for buttons/tags/tabs. */
const ic = n => icon(n, "ic");
/* Subject pastel icon circles (G Academy Wallet): line icon per subject
   on a pastel disc. No letter tiles, no monograms. */
const SUBJECT_ICON = {ENG:["pen","p-sky"], MTH:["calc","p-lav"],
  BIO:["leaf","p-mint"], CHE:["flask","p-sky"], PHY:["atom","p-lav"],
  AGR:["sprout","p-mint"], ECO:["chart","p-peach"], GOV:["landmark","p-sky"],
  LIT:["bookOpen","p-lav"], GEO:["globe","p-mint"], COM:["briefcase","p-peach"],
  ACC:["file","p-sky"], CRS:["book","p-mint"], IRS:["book","p-lav"]};
const subjIcon = code => {
  const [ico, pastel] = SUBJECT_ICON[code] || ["book", "p-sky"];
  return `<span class="pastel ${pastel}" aria-hidden="true">${icon(ico)}</span>`;
};
function applyTheme(dark) {
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  const meta = document.getElementById("themeColor");
  if (meta) meta.setAttribute("content", dark ? "#181B3A" : "#FEFEFE");
}
function measureTopbar() {
  const bar = document.getElementById("topbar");
  if (bar) document.documentElement.style.setProperty(
    "--topbar-h", bar.offsetHeight + "px");
}
function animateIn() {
  view.classList.remove("screen-in");
  void view.offsetWidth;
  view.classList.add("screen-in");
  measureTopbar();
}
/* Position the sliding thumb of a segmented switch under its active button. */
function paintSeg(id) {
  const seg = document.getElementById(id);
  if (!seg) return;
  const active = seg.querySelector('[aria-pressed="true"]');
  const thumb = seg.querySelector(".thumb");
  if (active && thumb) {
    thumb.style.left = active.offsetLeft + "px";
    thumb.style.width = active.offsetWidth + "px";
  }
}
function paintDarkPill() {
  const pill = document.getElementById("darkPill");
  if (!pill || !B) return;
  pill.innerHTML = icon(B.darkMode ? "sun" : "moon") +
    `<span>${B.darkMode ? "Light" : "Dark"}</span>`;
  pill.setAttribute("aria-pressed", String(!!B.darkMode));
}
function toggleDark() { if (B) setDark(!B.darkMode); }
function setDark(dark) {
  B.darkMode = !!dark;
  applyTheme(B.darkMode);
  api("/api/settings", {darkMode: B.darkMode}).catch(() => {});
  paintDarkPill();
}
// Safe JS string literal inside a double-quoted HTML onclick attribute.
const jsArg = s => esc(JSON.stringify(String(s)));
const esc = s => String(s ?? "").replace(/[&<>"']/g, c =>
  ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
/* Notation markup (core.js): rich() for body text that may wrap
   (question/options/explanations/study/corrections/results), plain()
   for one-line labels/titles so they stay one line with no raw braces. */
const rich = s => renderRich(s);
const plain = s => esc(plainRich(s));
const api = (path, body) => localApi(path, body);
function modal(html) {
  const m = document.getElementById("modal");
  document.getElementById("modalCard").innerHTML = html;
  m.classList.remove("hidden");
}
function closeModal() { document.getElementById("modal").classList.add("hidden"); }
document.getElementById("modal").addEventListener("click", e => {
  if (e.target.id === "modal") closeModal();
});
function lockedPrompt(what) {
  modal(`<h3 class="modal-ico"><span class="tile-ico">${icon("lock")}</span>${esc(what)} is part of the full app</h3>
    <p>Activate Pixels JAMB Practice on this iPhone to open everything:
    10,000 questions, all 307 study notes, practice tests and full mocks.</p>
    <p class="muted">Your Device Code is <b>${esc(B.deviceCode)}</b>.
    WhatsApp it to Promise on <b>0706 704 4589</b> after payment and he will
    send your Unlock Code.</p>
    <div class="row"><button class="btn" onclick="closeModal();showActivate()">Activate now</button>
    <button class="btn secondary" onclick="closeModal()">Later</button></div>`);
}
async function refresh() {
  B = await api("/api/bootstrap");
  document.documentElement.style.setProperty("--font", (16 * (B.fontScale || 1)) + "px");
  applyTheme(!!B.darkMode);
  const chip = document.getElementById("statusChip");
  chip.textContent = B.activated ? "Full app activated" : "Free version";
  chip.className = "chip" + (B.activated ? " on" : "");
  paintDarkPill(); paintNav();
}
function stopTimer() { if (examTimer) { clearInterval(examTimer); examTimer = null; } }
/* ---------------- bottom navigation ---------------- */
let currentScreen = "home";
const NAV_ITEMS = [["home", "home", "Home"], ["study", "bookOpen", "Study"],
  ["mock", "grid", "Mock"], ["results", "chart", "Results"],
  ["help", "chat", "Help"]];
function paintNav() {
  document.querySelectorAll("#bottomNav .nav-item").forEach(btn => {
    const item = NAV_ITEMS.find(n => n[0] === btn.dataset.nav);
    if (!item) return;
    btn.innerHTML = item[0] === "mock"
      ? `<span class="nav-mock-disc">${icon(item[1])}</span><span class="nav-label">${item[2]}</span>`
      : `${icon(item[1])}<span class="nav-label">${item[2]}</span>`;
    btn.classList.toggle("active", currentScreen === item[0]);
    if (currentScreen === item[0]) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  });
  const nav = document.getElementById("bottomNav");
  if (nav) nav.classList.toggle("hidden", currentScreen === "exam");
  document.body.classList.toggle("in-exam", currentScreen === "exam");
}
function setScreen(name) { currentScreen = name; paintNav(); }
function navGo(name) {
  if (exam) return;
  if (name === "home") showHome();
  else if (name === "study") showStudy();
  else if (name === "mock") showMock();
  else if (name === "results") showResults();
  else if (name === "help") showHelp();
}
/* ---------------- home ---------------- */
function showHome() {
  setScreen("home");
  stopTimer(); exam = null; renderedIndex = null;
  window.__examOnScreen = false;
  const first = B.name ? B.name.split(" ")[0] : "";
  const hour = new Date().getHours();
  const greet = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon"
    : "Good evening";
  const hero = heroStats(B.history, B.targetScore);
  const heroCaption = !hero.hasMock
    ? (B.activated
      ? "Take a full mock and your best score will live here."
      : "Activate the full app to take full mocks scored /400.")
    : hero.reached
      ? `Target reached. Last mock ${hero.last} / 400${hero.trend ? ", " + hero.trend : ""}.`
      : `${hero.toTarget} mark${hero.toTarget === 1 ? "" : "s"} to your target.` +
        (hero.mocks > 1 ? ` Last mock ${hero.trend}.` : " Keep going.");
  const demoSub = B.demoDone >= 14 ? "All demos done"
    : `${14 - B.demoDone} subjects left`;
  /* Continue banner: saved test first, then last study note, else demo. */
  let cont = "";
  if (B.savedAttempt) {
    cont = `<div class="continue-banner"><div class="grow">
      <div class="t">Continue: ${plain(B.savedAttempt.title)}</div>
      <div class="s">${B.savedAttempt.answered} of ${B.savedAttempt.total} answered</div></div>
      <button class="btn orange" onclick="startExam({mode:'RESUME'})">Resume</button>
      ${B.savedAttempt.mode !== "DEMO" ? `<button class="btn secondary" onclick="discardSaved()">Discard</button>` : ""}
      </div>`;
  } else if (B.lastNote && subj(B.lastNote.code) &&
      subj(B.lastNote.code).topics.some(t => t.name === B.lastNote.topic)) {
    const ls = subj(B.lastNote.code);
    const li = ls.topics.findIndex(t => t.name === B.lastNote.topic);
    cont = `<div class="continue-banner"><div class="grow">
      <div class="t">Continue: ${esc(shortSubjectName(ls.code, ls.name))} \u2014 ${plain(B.lastNote.topic)}</div>
      <div class="s">Note ${li + 1} of ${ls.topics.length} \u00b7 ${B.activated ? "all notes open" : B.freeTopics + " free in every subject"}</div></div>
      <button class="btn orange" onclick="showNote('${ls.code}', ${jsArg(B.lastNote.topic)})">Resume</button>
      </div>`;
  } else {
    cont = `<div class="continue-banner"><div class="grow">
      <div class="t">Start with a free demo</div>
      <div class="s">10 questions, 10 minutes, any subject</div></div>
      <button class="btn orange" onclick="showDemo()">Start</button>
      </div>`;
  }
  const installHint = (window.matchMedia("(display-mode: standalone)").matches ||
      window.navigator.standalone) ? "" :
    `<div class="card install"><span class="pastel p-sky">${icon("share")}</span><span><b>Install on your iPhone:</b> tap the Share button
     in Safari, then <b>Add to Home Screen</b>. The app then opens full-screen
     and works offline.</span></div>`;
  let bi = 0;
  const prep = (ico, pastel, title, sub, fn) =>
    `<button class="prep" style="--i:${bi++}" onclick="${fn}">
     <span class="pastel lg ${pastel}">${icon(ico)}</span>
     <span class="t">${title}</span><span class="s">${sub}</span></button>`;
  const fontIdx = (B.fontScale || 1) < 0.95 ? 0 : (B.fontScale || 1) > 1.05 ? 2 : 1;
  view.innerHTML = `
    <div class="greet"><h2>${greet}${first ? ", " + esc(first) : ""}</h2>
      <p>${B.activated
        ? "Full app activated on this iPhone. Study, practise and take full mocks offline."
        : "Try the free demos and study notes. Activate to open everything."}</p></div>
    <section class="hero" aria-label="Best mock score">
      <div class="hero-top"><span class="hero-label">BEST MOCK \u00b7 TARGET ${hero.target}+</span>
        <button class="hero-target" onclick="showTarget()">${ic("edit")}Change target</button></div>
      <div class="hero-score">${hero.hasMock ? hero.best : "\u2014"}<span class="hero-of"> / 400</span></div>
      <p class="hero-caption">${esc(heroCaption)}</p>
      <div class="hero-track" role="progressbar" aria-valuemin="0" aria-valuemax="100"
        aria-valuenow="${hero.progress}" aria-label="Progress to target">
        <div class="hero-fill" style="width:${hero.progress}%"></div></div>
    </section>
    <div class="quick-pills">
      <button class="pill pill-primary" onclick="showMock()">Start mock</button>
      <button class="pill pill-soft" onclick="showStudy()">Study</button>
      <button class="pill pill-warm" onclick="showDemo()">Free demo</button>
    </div>
    ${installHint}
    <div class="section-head"><h3>Prepare</h3>
      <span class="muted small">10,000 questions \u00b7 offline</span></div>
    <div class="prep-grid stagger">
      ${prep("bookOpen", "p-sky", "Study Mode", "307 notes", "showStudy()")}
      ${prep("play", "p-peach", B.demoDone >= 14 ? "Demos Done" : "Free Demo", demoSub, "showDemo()")}
      ${prep("target", "p-mint", "Practice", "By subject", "showPractice('SUBJECT')")}
      ${prep("layers", "p-lav", "Topic Drill", "Weak areas", "showPractice('TOPIC')")}
      ${prep("file", "p-peach", "Full Mock", "180 \u00b7 2 hrs", "showMock()")}
      ${prep("chart", "p-sky", "My Results", "History", "showResults()")}
    </div>
    ${cont}
    <button class="status-line" onclick="showActivate()">
      <span class="${B.activated ? "ok" : "muted"}">${B.activated
        ? "Activated \u00b7 Full access" : "Free version \u00b7 tap to activate"}</span>
      <span class="status-ico ${B.activated ? "ok" : "muted"}">${icon(B.activated ? "shield" : "lock")}</span>
    </button>
    <div class="card mode-row">
      <span class="pastel p-lav">${icon("type")}</span>
      <div class="grow"><div class="t">Text size</div>
        <div class="s">Adjust reading size</div></div>
      <div class="seg" id="fontSeg" role="group" aria-label="Text size">
        <span class="thumb"></span>
        <button aria-pressed="${fontIdx === 0}" onclick="setFontAbs(0.9)">A-</button>
        <button aria-pressed="${fontIdx === 1}" onclick="setFontAbs(1)">A</button>
        <button aria-pressed="${fontIdx === 2}" onclick="setFontAbs(1.15)">A+</button>
      </div>
    </div>`;
  window.scrollTo(0, 0);
  animateIn();
  requestAnimationFrame(() => paintSeg("fontSeg"));
}
function showTarget() {
  const cur = B.targetScore || 300;
  modal(`<h3>Your mock target</h3>
    <p class="muted">Pick the score you are aiming for. Your home progress
    bar measures your best mock against it.</p>
    <div class="target-grid">${[200, 250, 280, 300, 320, 350, 380, 400].map(n =>
      `<button class="btn ${n === cur ? "" : "secondary"}" aria-pressed="${n === cur}"
        onclick="setTarget(${n})">${n}+</button>`).join("")}</div>
    <div class="row" style="margin-top:16px">
      <button class="btn secondary" onclick="closeModal()">Cancel</button></div>`);
}
async function setTarget(n) {
  B.targetScore = n;
  await api("/api/settings", {targetScore: n}).catch(() => {});
  closeModal();
  showHome();
}
async function discardSaved() {
  if (!confirm("Discard this saved test? Your progress in it will be lost.")) return;
  const r = await api("/api/exam/discard", {});
  if (r.error) { alert("A free demo cannot be discarded. Resume and submit it."); return; }
  await refresh(); showHome();
}
/* ---------------- study ---------------- */
function showStudy() {
  setScreen("study");
  view.innerHTML = `<button class="back" onclick="showHome()">&larr; Home</button>
    <h2 class="page">Study Mode</h2>
    <p class="lede">Pick a subject. The first ${B.freeTopics} topics in every subject are free
    (${B.freeTopics * 14} free notes). ${B.activated ? "All notes are open." : "Activate to open all 307 notes."}</p>
    <div class="search-wrap">${icon("search")}<input class="search" id="topicSearch" placeholder="Search e.g. photosynthesis"></div>
    <div id="searchOut"></div>
    <div class="list stagger">${B.subjects.map((s, li) => `
      <button class="item" style="--i:${Math.min(li,10)}" onclick="showTopics('${s.code}')">
        ${subjIcon(s.code)}<span class="grow"><span class="t">${esc(s.name)}</span>
        <span class="muted small">${s.topics.length} topics &middot; ${s.questions} questions</span></span>
        <span class="tag info">${s.topics.length} topics</span></button>`).join("")}
    </div>`;
  const input = document.getElementById("topicSearch");
  input.addEventListener("input", () => {
    const q = input.value.trim().toLowerCase();
    const out = document.getElementById("searchOut");
    if (q.length < 2) { out.innerHTML = ""; return; }
    const hits = [];
    for (const s of B.subjects) s.topics.forEach((t, i) => {
      if (t.name.toLowerCase().includes(q) ||
        plainRich(t.name).toLowerCase().includes(q)) hits.push({s, t, i});
    });
    out.innerHTML = hits.length
      ? `<div class="list" style="margin-bottom:14px">${hits.slice(0, 30).map(h => `
          <button class="item" onclick="showNote('${h.s.code}', ${jsArg(h.t.name)})">
            <span class="grow"><span class="t">${plain(h.t.name)}</span>
            <span class="muted small">${esc(h.s.name)}</span></span>
            ${noteTag(h.i)}</button>`).join("")}</div>`
      : `<p class="muted">No topic matches that search.</p>`;
  });
  window.scrollTo(0, 0);
  animateIn();
}
function noteTag(i) {
  if (B.activated) return `<span class="tag free">Open</span>`;
  return i < B.freeTopics ? `<span class="tag free">FREE</span>` : `<span class="tag lock">${ic("lock")}Locked</span>`;
}
function subj(code) { return B.subjects.find(s => s.code === code); }
function showTopics(code) {
  const s = subj(code);
  view.innerHTML = `<button class="back" onclick="showStudy()">&larr; Study Mode</button>
    <h2 class="page">${esc(s.name)}</h2>
    <p class="lede">${s.topics.length} syllabus topics. First ${B.freeTopics} are free.</p>
    <div class="list stagger">${s.topics.map((t, i) => `
      <button class="item" style="--i:${Math.min(i,10)}" onclick="showNote('${code}', ${jsArg(t.name)})">
        <span class="grow"><span class="t">${plain(t.name)}</span>
        <span class="muted small">${t.count} questions</span></span>
        ${noteTag(i)}</button>`).join("")}
    </div>`;
  window.scrollTo(0, 0);
  animateIn();
}
async function showNote(code, topic) {
  const r = await api(`/api/study/note?code=${code}&topic=${encodeURIComponent(topic)}`);
  if (r.locked) {
    modal(`<h3 class="modal-ico"><span class="tile-ico">${icon("lock")}</span>${rich(topic)} is locked</h3>
      <p>The first ${B.freeTopics} topics in every subject are free.
      Activate the full app to read all 307 notes and practise every topic.</p>
      <div class="row"><button class="btn" onclick="closeModal();showActivate()">Activate</button>
      <button class="btn secondary" onclick="closeModal();showNote('${code}', ${jsArg(subj(code).topics[0].name)})">Read a free topic</button>
      <button class="btn secondary" onclick="closeModal()">Close</button></div>`);
    return;
  }
  const n = r.note;
  B.lastNote = {code, topic: r.topic};
  api("/api/settings", {lastNote: B.lastNote}).catch(() => {});
  view.innerHTML = `<button class="back" onclick="showTopics('${code}')">&larr; ${esc(r.subjectName)} topics</button>
    <div class="card note">
      <h2 class="page">${rich(r.topic)}</h2>
      <p class="muted">${esc(r.subjectName)} &middot; ${r.questionCount} practice questions on this topic</p>
      <h3>Overview</h3><p>${rich(n.overview)}</p>
      <h3>Key points</h3><ul>${n.keyPoints.map(k => `<li>${rich(k)}</li>`).join("")}</ul>
      <h3>Example</h3><div class="example">${rich(n.example)}</div>
      <h3>Exam tip</h3><div class="tip">${rich(n.examTip)}</div>
      <div class="row" style="margin-top:20px">
        <button class="btn" onclick="practiceTopic('${code}', ${jsArg(r.topic)})">Practice this topic</button>
        <span class="spacer"></span>
        ${r.prevTopic ? `<button class="btn secondary" onclick="showNote('${code}', ${jsArg(r.prevTopic)})">&larr; Previous</button>` : ""}
        ${r.nextTopic ? `<button class="btn secondary" onclick="showNote('${code}', ${jsArg(r.nextTopic)})">Next topic &rarr;</button>` : ""}
      </div>
    </div>`;
  window.scrollTo(0, 0);
  animateIn();
}
function practiceTopic(code, topic) {
  if (!B.activated) { lockedPrompt("Topic practice"); return; }
  startExam({mode: "TOPIC", codes: [code], topic});
}
/* ---------------- demo / practice pickers ---------------- */
function showDemo() {
  setScreen("study");
  view.innerHTML = `<button class="back" onclick="showHome()">&larr; Home</button>
    <h2 class="page">Free Demo</h2>
    <p class="lede">Pick any subject: 10 questions, 10 minutes, once per subject.
    ${B.demoDone} of 14 subject demos completed.</p>
    <div class="list stagger">${B.subjects.map((s, li) => {
      const tag = s.demoState === "completed" ? `<span class="tag done">Completed</span>`
        : s.demoState === "inprogress" ? `<span class="tag prog">In progress, tap to resume</span>`
        : `<span class="tag free">Available</span>`;
      return `<button class="item" style="--i:${Math.min(li,10)}" onclick="demoTap('${s.code}','${s.demoState}')">
        ${subjIcon(s.code)}<span class="grow"><span class="t">${esc(s.name)}</span>
        <span class="muted small">10 questions</span></span>${tag}</button>`;
    }).join("")}</div>`;
  window.scrollTo(0, 0);
  animateIn();
}
function demoTap(code, state) {
  if (state === "completed" && !B.activated) {
    modal(`<h3 class="modal-ico"><span class="tile-ico">${icon("check")}</span>${esc(subj(code).name)} demo completed</h3>
      <p>You have used the free demo for this subject. Your result and corrections
      are in My Results. ${B.demoDone >= 14
        ? "You have completed all 14 subject demos. Activate the full app to keep practising."
        : "You can still try the free demo in other subjects."}</p>
      <div class="row"><button class="btn" onclick="closeModal();showResults()">My Results</button>
      <button class="btn secondary" onclick="closeModal();showActivate()">Activate</button>
      <button class="btn secondary" onclick="closeModal()">Close</button></div>`);
    return;
  }
  startExam({mode: "DEMO", codes: [code]});
}
function showPractice(mode) {
  if (!B.activated) { lockedPrompt(mode === "TOPIC" ? "Topic Practice" : "Practice Test"); return; }
  view.innerHTML = `<button class="back" onclick="showHome()">&larr; Home</button>
    <h2 class="page">${mode === "TOPIC" ? "Topic Practice" : "Practice Test"}</h2>
    <p class="lede">${mode === "TOPIC" ? "Pick a subject, then a topic to drill."
      : "Pick a subject for 20 timed questions with corrections."}</p>
    <div class="list stagger">${B.subjects.map((s, li) => `
      <button class="item" style="--i:${Math.min(li,10)}" onclick="${mode === "TOPIC" ? `showTopicPick('${s.code}')` : `startExam({mode:'SUBJECT',codes:['${s.code}']})`}">
        ${subjIcon(s.code)}<span class="grow"><span class="t">${esc(s.name)}</span>
        <span class="muted small">${s.questions} questions</span></span>
        <span class="tag info">${s.topics.length} topics</span></button>`).join("")}
    </div>`;
  window.scrollTo(0, 0);
  animateIn();
}
function showTopicPick(code) {
  const s = subj(code);
  view.innerHTML = `<button class="back" onclick="showPractice('TOPIC')">&larr; Subjects</button>
    <h2 class="page">${esc(s.name)} topics</h2>
    <p class="lede">Pick a topic. Up to 20 timed questions.</p>
    <div class="list">${s.topics.map(t => `
      <button class="item" onclick="startExam({mode:'TOPIC',codes:['${code}'],topic:${jsArg(t.name)}})">
        <span class="grow"><span class="t">${plain(t.name)}</span></span>
        <span class="tag info">${t.count} questions</span></button>`).join("")}
    </div>`;
  window.scrollTo(0, 0);
  animateIn();
}
function showMock() {
  setScreen("mock");
  if (!B.activated) { lockedPrompt("Full Mock"); return; }
  const others = B.subjects.filter(s => s.code !== "ENG");
  view.innerHTML = `<button class="back" onclick="showHome()">&larr; Home</button>
    <h2 class="page">Full Mock Exam</h2>
    <p class="lede">Use of English (60 questions) plus 3 subjects of your choice
    (40 each). 180 questions, 2 hours, scored /400, just like UTME.</p>
    <div class="card"><b>Use of English</b> <span class="muted">is included automatically.</span>
    <p class="muted" id="mockCount">Choose 3 more subjects:</p>
    <div class="list">${others.map(s => `
      <label class="item"><input type="checkbox" class="mockPick" value="${s.code}" onchange="mockCount()">
      ${subjIcon(s.code)}<span class="grow"><span class="t">${esc(s.name)}</span></span></label>`).join("")}
    </div>
    <div class="row" style="margin-top:16px">
      <button class="btn" id="mockStart" disabled onclick="startMock()">Start full mock</button>
    </div></div>`;
  window.scrollTo(0, 0);
  animateIn();
}
function mockCount() {
  const n = document.querySelectorAll(".mockPick:checked").length;
  document.getElementById("mockCount").textContent =
    n === 3 ? "Ready. 180 questions, 2 hours." : `Choose 3 more subjects (${n} chosen):`;
  document.getElementById("mockStart").disabled = n !== 3;
}
function startMock() {
  const codes = [...document.querySelectorAll(".mockPick:checked")].map(c => c.value);
  startExam({mode: "MOCK", codes});
}
/* ---------------- exam ---------------- */
async function startExam(req) {
  if (startInFlight) return;
  startInFlight = true;
  let r;
  try { r = await api("/api/exam/start", req); }
  catch (e) { startInFlight = false; alert("Could not start the test. " + e.message); return; }
  startInFlight = false;
  if (r.error === "locked") { lockedPrompt("This test"); return; }
  if (r.error === "demo-completed") { showDemo(); return; }
  if (r.error === "saved") {
    modal(`<h3>Finish your saved test first</h3>
      <p><b>${plain(r.savedTitle)}</b> is still in progress. Resume and submit it
      before starting another test${r.savedMode === "DEMO" ? "" : ", or discard it from the home screen"}.</p>
      <div class="row"><button class="btn" onclick="closeModal();startExam({mode:'RESUME'})">Resume saved test</button>
      <button class="btn secondary" onclick="closeModal()">Later</button></div>`);
    return;
  }
  exam = r;
  ensureExamPositions(exam);
  renderedIndex = null;
  renderExam();
  stopTimer();
  examTimer = setInterval(tick, 1000);
}
function tick() {
  if (!exam) return;
  exam.secondsRemaining = Math.max(0, exam.secondsRemaining - 1);
  const el = document.getElementById("timer");
  if (el) { el.textContent = fmtTime(exam.secondsRemaining); el.className = "timer" + (exam.secondsRemaining <= 60 ? " low" : ""); }
  if (exam.secondsRemaining % 10 === 0) saveExam();
  if (exam.secondsRemaining <= 0) { stopTimer(); submitExam(true); }
}
function fmtTime(s) {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  const mm = String(m).padStart(2, "0"), ss = String(x).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}
async function saveExam() {
  if (!exam) return;
  try {
    await api("/api/exam/save", {answers: exam.answers, flags: exam.flags,
      index: exam.index, subjectPositions: exam.subjectPositions,
      currentSubject: exam.currentSubject,
      secondsRemaining: exam.secondsRemaining});
  } catch (e) { /* autosave retries on next answer */ }
}
function renderExam(opts) {
  opts = opts || {};
  setScreen("exam");
  window.__examOnScreen = true;
  const sections = sectionStats(
    examSections(exam.questions, exam.subjectCodes), exam.answers, exam.flags);
  const q = exam.questions[exam.index];
  const sec = sections.find(x => x.code === q.subject) || sections[0];
  const inSec = sec.indices.indexOf(exam.index) + 1;
  const answered = exam.answers.filter(a => a >= 0).length;
  const letters = ["A", "B", "C", "D"];
  const prevT = examStepTarget(exam, -1);
  const nextT = examStepTarget(exam, 1);
  const qIn = renderedIndex !== null && renderedIndex !== exam.index;
  const tabs = sections.length > 1
    ? `<div class="subj-tabs" id="subjTabs" role="tablist" aria-label="Subjects">
        ${sections.map(x => `
        <button class="subj-tab${x.code === q.subject ? " current" : ""}${x.complete ? " complete" : ""}"
          role="tab" aria-selected="${x.code === q.subject}"
          onclick="switchSubject('${x.code}')">
          ${x.complete ? ic("check") : ""}${esc(x.short)}
          <span class="cnt">${x.answered}/${x.total}</span>
          ${x.flagged ? `<span class="flagdot" title="${x.flagged} flagged">${ic("flag")}${x.flagged}</span>` : ""}
        </button>`).join("")}
      </div>`
    : `<div><span class="subj-label">${esc(sec.name)}
        <span class="cnt">${sec.answered}/${sec.total} answered</span></span></div>`;
  view.innerHTML = `
    <div class="exam-sticky">
      <div class="exam-head">
        <div class="grow"><b>${plain(exam.title)}</b>
          <span class="muted"> &middot; Question ${inSec} of ${sec.total} in ${esc(sec.short)}
          &middot; ${answered} of ${exam.questions.length} answered</span></div>
        <span id="timer" class="timer${exam.secondsRemaining <= 60 ? " low" : ""}">${fmtTime(exam.secondsRemaining)}</span>
        <button class="btn secondary" onclick="showCalc()">${ic("calc")}Calculator</button>
        <button class="btn secondary" onclick="leaveExam()">Save &amp; leave</button>
        <button class="btn" onclick="confirmSubmit()">Submit</button>
      </div>
      ${tabs}
      <div class="progress"><div style="width:${answered * 100 / exam.questions.length}%"></div></div>
    </div>
    <div class="card qcard${qIn ? " q-in" : ""}">
      <div class="qmeta">${esc(q.subjectName)} &middot; ${rich(q.topic)}</div>
      <p class="qtext">${rich(q.question)}</p>
      ${q.options.map((o, i) => `
        <button class="opt${exam.answers[exam.index] === i ? " sel" : ""}${opts.pulse && exam.answers[exam.index] === i ? " pulse" : ""}" onclick="answer(${i})">
          <span class="letter">${letters[i]}</span><span class="opt-text">${rich(o)}</span></button>`).join("")}
      <div class="row" style="margin-top:14px">
        <button class="btn secondary" ${prevT ? "" : "disabled"} onclick="stepExam(-1)">${prevT && prevT.crossed
          ? "&larr; " + esc(prevT.short) : "&larr; Previous"}</button>
        <button class="btn secondary" onclick="toggleFlag()">${ic("flag")}${exam.flags[exam.index] ? "Unflag" : "Flag for review"}</button>
        <span class="spacer"></span>
        ${nextT
          ? `<button class="btn" onclick="stepExam(1)">${nextT.crossed
              ? esc(nextT.short) + " &rarr;" : "Next &rarr;"}</button>`
          : `<button class="btn orange" onclick="confirmSubmit()">Finish &amp; submit</button>`}
      </div>
    </div>
    <div class="card"><b class="nav-title">${ic("grid")}Question navigator</b>
      <span class="muted small">Blue = answered, orange outline = current, orange fill = flagged.</span>
      ${sections.map(x => `
      <div class="nav-group">
        <div class="nav-head">${esc(x.name)}
          <span class="cnt">${x.answered}/${x.total} answered${x.flagged ? ` &middot; ${x.flagged} flagged` : ""}</span>
          ${x.complete ? '<span class="done-tick">' + ic("check") + 'complete</span>' : ""}</div>
        <div class="navgrid">${x.indices.map((gi, n) => `
          <button class="${exam.answers[gi] >= 0 ? "answered" : ""}${gi === exam.index ? " current" : ""}${exam.flags[gi] ? " flagged" : ""}"
            onclick="goQ(${gi})" aria-label="${esc(x.short)} question ${n + 1}">${n + 1}</button>`).join("")}
        </div>
      </div>`).join("")}
    </div>`;
  renderedIndex = exam.index;
  measureTopbar();
  if (opts.keepScroll) window.scrollTo(0, opts.keepScroll);
  else window.scrollTo(0, 0);
  const tabsEl = document.getElementById("subjTabs");
  const cur = tabsEl && tabsEl.querySelector(".subj-tab.current");
  if (tabsEl && cur) {
    tabsEl.scrollLeft = cur.offsetLeft - tabsEl.clientWidth / 2 +
      cur.offsetWidth / 2;
  }
}
function answer(i) {
  exam.answers[exam.index] = i;
  saveExam();
  renderExam({keepScroll: window.scrollY, pulse: true});
}
function goQ(i) { goExamQuestion(exam, i); saveExam(); renderExam(); }
function switchSubject(code) {
  if (!exam || code === exam.currentSubject) return;
  switchExamSubject(exam, code);
  saveExam();
  renderExam();
}
function stepExam(dir) {
  if (!examStep(exam, dir)) return;
  saveExam();
  renderExam();
}
function toggleFlag() {
  exam.flags[exam.index] = !exam.flags[exam.index];
  saveExam();
  renderExam({keepScroll: window.scrollY});
}
async function leaveExam() {
  await saveExam();
  stopTimer(); exam = null; renderedIndex = null;
  if (window.__updateReady) { location.reload(); return; }
  await refresh(); showHome();
}
function confirmSubmit() {
  const sections = sectionStats(
    examSections(exam.questions, exam.subjectCodes), exam.answers, exam.flags);
  const unanswered = exam.answers.filter(a => a < 0).length;
  modal(`<h3>Submit ${plain(exam.title)}?</h3>
    <ul class="submit-list">${sections.map(x => `
      <li><span class="submit-name">${x.complete ? ic("check") : ""}${esc(x.name)}</span>
      <span class="muted">${x.answered} of ${x.total} answered${x.flagged
        ? ` &middot; ${x.flagged} flagged` : ""}</span></li>`).join("")}
    </ul>
    <p>${unanswered === 0 ? "You answered every question."
      : `You still have <b>${unanswered}</b> unanswered question${unanswered > 1 ? "s" : ""}.`}
    ${exam.mode === "DEMO" ? "This subject demo can only be taken once." : ""}</p>
    <div class="row"><button class="btn" onclick="closeModal();submitExam(false)">Yes, submit</button>
    <button class="btn secondary" onclick="closeModal()">Keep answering</button></div>`);
}
async function submitExam(timedOut) {
  if (submitInFlight || !exam) return;
  submitInFlight = true;
  closeModal();
  stopTimer();
  const r = await api("/api/exam/submit", {answers: exam.answers, flags: exam.flags,
    index: exam.index, subjectPositions: exam.subjectPositions,
    currentSubject: exam.currentSubject,
    secondsRemaining: exam.secondsRemaining});
  exam = null;
  submitInFlight = false;
  await refresh();
  showResult(r, timedOut);
}
function showResult(r, timedOut) {
  window.__examOnScreen = false;
  setScreen("results");
  corrState = {r, subject: "ALL", wrongOnly: false};
  view.innerHTML = `
    <button class="back" onclick="showHome()">&larr; Home</button>
    <div class="card" style="text-align:center">
      <p class="muted" style="margin:0">${rich(r.title)}${timedOut ? " &middot; time up" : ""}</p>
      <p class="score-big" id="scoreBig">${esc(r.scoreText)}</p>
      <p>${r.correct} correct of ${r.total}${B.name ? ` &middot; Licensed to ${esc(B.name)}` : ""}</p>
      ${r.subjects.length > 1 ? `<p class="muted">${r.subjects.map(x =>
        `${esc(x.name)}: ${x.correct}/${x.total} (${x.scaled}/100)`).join(" &middot; ")}</p>` : ""}
      ${r.weakTopics.length ? `<p><b>Revise these topics:</b>
        ${r.weakTopics.map(t => `${rich(t.topic)} (${esc(t.subject)}, ${t.correct}/${t.total})`).join("; ")}</p>` : ""}
      <div class="row" style="justify-content:center">
        ${r.mode === "DEMO" && r.demoSubjectsDone < 14
          ? `<button class="btn orange" onclick="showDemo()">Try another free subject demo</button>` : ""}
        ${!B.activated ? `<button class="btn" onclick="showActivate()">Activate full app</button>` : ""}
        <button class="btn secondary" onclick="showResults()">My Results</button>
      </div>
    </div>
    <h2 class="page">Corrections</h2>
    <div id="corrTabs"></div>
    <div id="corrList"></div>`;
  window.scrollTo(0, 0);
  animateIn();
  renderCorr();
  countUpScore(r);
}
function countUpScore(r) {
  const el = document.getElementById("scoreBig");
  if (!el || reducedMotion()) return;
  const mock = /^(\d+) \/ 400$/.exec(r.scoreText);
  const pct = /^(\d+)% \((\d+) of (\d+)\)$/.exec(r.scoreText);
  if (!mock && !pct) return;
  const t0 = performance.now(), dur = 750;
  const frame = now => {
    const k = Math.min(1, (now - t0) / dur);
    const e = 1 - Math.pow(1 - k, 3);
    if (mock) el.textContent = Math.round(+mock[1] * e) + " / 400";
    else el.textContent = Math.round(+pct[1] * e) + "% (" +
      Math.round(+pct[2] * e) + " of " + pct[3] + ")";
    if (k < 1) requestAnimationFrame(frame);
    else el.textContent = r.scoreText;
  };
  requestAnimationFrame(frame);
}
function renderCorr() {
  const {r, subject, wrongOnly} = corrState;
  const letters = ["A", "B", "C", "D"];
  const wrong = r.corrections.filter(c => c.chosen !== c.answer).length;
  const tabsEl = document.getElementById("corrTabs");
  const subjectTabs = r.subjects.length > 1
    ? `<div class="subj-tabs" role="tablist" aria-label="Correction subjects">
        <button class="subj-tab${subject === "ALL" ? " current" : ""}"
          onclick="corrSubject('ALL')">All subjects
          <span class="cnt">${r.correct}/${r.total}</span></button>
        ${r.subjects.map(x => `
        <button class="subj-tab${subject === x.code ? " current" : ""}${x.correct === x.total ? " complete" : ""}"
          onclick="corrSubject('${x.code}')">
          ${x.correct === x.total ? ic("check") : ""}${esc(shortSubjectName(x.code, x.name))}
          <span class="cnt">${x.correct}/${x.total}</span></button>`).join("")}
      </div>` : "";
  tabsEl.innerHTML = `${subjectTabs}
    <div class="row" style="margin:10px 0 14px">
      <button class="btn ${wrongOnly ? "secondary" : ""}" onclick="filterCorr(false)">All (${r.total})</button>
      <button class="btn ${wrongOnly ? "" : "secondary"}" onclick="filterCorr(true)">Wrong only (${wrong})</button>
    </div>`;
  const shown = r.corrections
    .map((c, i) => ({c, i}))
    .filter(({c}) => (subject === "ALL" || c.subject === subject) &&
      (!wrongOnly || c.chosen !== c.answer));
  document.getElementById("corrList").innerHTML = shown.length
    ? shown.map(({c, i}) => corrHTML(c, i, letters)).join("")
    : `<div class="card">Nothing to show here. ${wrongOnly
        ? "No wrong answers in this selection." : ""}</div>`;
}
function corrSubject(code) { corrState.subject = code; renderCorr(); }
function corrHTML(c, i, letters) {
  const ok = c.chosen === c.answer;
  return `<div class="card corr${ok ? "" : " wrong"}" data-wrong="${ok ? 0 : 1}">
    <div class="qmeta">${i + 1}. ${esc(c.subjectName)} &middot; ${rich(c.topic)} &middot;
      ${ok ? '<span class="ok">Correct</span>' : c.chosen < 0 ? '<span class="err">Not answered</span>' : '<span class="err">Wrong</span>'}</div>
    <p class="qtext">${rich(c.question)}</p>
    ${c.options.map((o, j) => `<div class="opt${j === c.answer ? " correct" : (j === c.chosen ? " chosen-wrong" : "")}">
      <span class="letter">${letters[j]}</span><span class="opt-text">${rich(o)}${j === c.answer ? ic("check") : (j === c.chosen ? ic("x") + "your answer" : "")}</span></div>`).join("")}
    <p class="muted corr-expl">${rich(c.explanation)}</p></div>`;
}
function filterCorr(wrongOnly) {
  corrState.wrongOnly = !!wrongOnly;
  renderCorr();
}
/* calculator */
function showCalc() {
  calcExpr = "";
  modal(`<h3>Calculator</h3><div class="calc-display" id="calcDisp">0</div>
    <div class="calc">${["7","8","9","/","4","5","6","*","1","2","3","-","0",".","=","+","C","(",")","⌫"]
      .map(k => `<button class="${/[0-9.]/.test(k) ? "" : "op"}" onclick="calcKey('${k}')" aria-label="${k === "⌫" ? "Delete" : k}">${k === "*" ? "×" : k === "/" ? "÷" : k === "⌫" ? icon("del") : k}</button>`).join("")}
    </div>
    <div class="row" style="margin-top:14px"><button class="btn secondary" onclick="closeModal()">Close calculator</button></div>`);
}
function calcKey(k) {
  const disp = document.getElementById("calcDisp");
  if (k === "C") calcExpr = "";
  else if (k === "⌫") calcExpr = calcExpr.slice(0, -1);
  else if (k === "=") {
    try {
      if (!/^[0-9+\-*/.() ]+$/.test(calcExpr) || calcExpr.includes("**")) throw new Error("bad");
      const v = Function('"use strict";return(' + calcExpr + ")")();
      if (!isFinite(v)) throw new Error("bad");
      calcExpr = String(Math.round(v * 1e10) / 1e10);
    } catch (e) { calcExpr = "Error"; }
  } else calcExpr = (calcExpr === "Error" ? "" : calcExpr) + k;
  disp.textContent = calcExpr || "0";
}
/* ---------------- results ---------------- */
function showResults() {
  setScreen("results");
  view.innerHTML = `<button class="back" onclick="showHome()">&larr; Home</button>
    <h2 class="page">My Results</h2>
    <p class="lede">Tap a result to see its corrections again.</p>
    ${B.history.length === 0
      ? `<div class="card">No results yet. Take a free demo or a practice test and your scores will appear here.</div>`
      : `<div class="list stagger">${B.history.map((h, li) => `
          <button class="item item-history" style="--i:${Math.min(li,10)}" onclick="showHistory(${jsArg(h.id)})">
            <span class="tile-ico sm">${icon("chart")}</span><span class="grow"><span class="t">${plain(h.title)}</span>
            <span class="muted small">${esc(h.date)}</span></span>
            <span class="tag info">${esc(h.scoreText)}</span></button>`).join("")}</div>`}`;
  window.scrollTo(0, 0);
  animateIn();
}
async function showHistory(id) {
  const r = await api("/api/history/detail?id=" + id);
  showResult(r, false);
}
/* ---------------- activate / help ---------------- */
function showActivate() {
  setScreen("help");
  const waText = encodeURIComponent(
    `Hello Promise, I want to unlock Pixels JAMB Practice on my iPhone.\nName: ${B.name || ""}\nDevice Code: ${B.deviceCode}`);
  view.innerHTML = `<button class="back" onclick="showHome()">&larr; Home</button>
    <h2 class="page">${B.activated ? "Activated" : "Activate Full App"}</h2>
    ${B.activated
      ? `<div class="card"><p class="ok modal-ico"><span class="tile-ico">${icon("shield")}</span><b>The full app is activated on this iPhone.</b></p>
         <p>All 10,000 questions, 307 study notes, practice tests and full mocks are open,
         permanently, with no internet needed.</p>
         <p class="muted">Device Code: <b>${esc(B.deviceCode)}</b>${B.name ? ` &middot; Licensed to ${esc(B.name)}` : ""}</p></div>`
      : `<div class="card">
        <label class="f">Your name</label>
        <input class="text" id="actName" value="${esc(B.name)}" placeholder="e.g. Aisha Bello" oninput="waLink()">
        <p><b>Step 1.</b> This iPhone's Device Code is:</p>
        <div class="code">${esc(B.deviceCode)}</div>
        <div class="row" style="margin:12px 0">
          <button class="btn secondary" onclick="copyCode()">${ic("copy")}Copy Device Code</button>
          <a class="btn" id="waBtn" style="text-decoration:none" target="_blank"
             href="https://wa.me/2347067044589?text=${waText}">${ic("phone")}WhatsApp Promise</a>
        </div>
        <p><b>Step 2.</b> Pay by transfer using the payment details Promise sends you
        privately on WhatsApp (<b>0706 704 4589</b>), then send him your name, this
        Device Code and your payment proof.</p>
        <p><b>Step 3.</b> Enter the three-block Unlock Code he sends back:</p>
        <label class="f">Unlock Code</label>
        <input class="text" id="actCode" placeholder="JAMB-XXXX-XXXX-XXXX" autocomplete="off"
          onkeydown="if(event.key==='Enter')doActivate()">
        <p id="actMsg"></p>
        <button class="btn" onclick="doActivate()">${ic("lock")}Unlock full app</button>
        <p class="muted small">Activation is permanent on this iPhone and works fully offline.
        Your Unlock Code only works on this iPhone, so sharing it will not unlock another one.
        Need help? Email <a href="mailto:apromisechidiebube@gmail.com">apromisechidiebube@gmail.com</a>.</p>
      </div>`}`;
  window.scrollTo(0, 0);
  animateIn();
}
async function copyCode() {
  try {
    await navigator.clipboard.writeText(B.deviceCode);
    alert("Device Code copied: " + B.deviceCode);
  } catch (e) {
    prompt("Copy your Device Code:", B.deviceCode);
  }
}
function waLink() {
  const name = (document.getElementById("actName") || {}).value || B.name || "";
  const text = encodeURIComponent(
    `Hello Promise, I want to unlock Pixels JAMB Practice on my iPhone.\nName: ${name}\nDevice Code: ${B.deviceCode}`);
  const a = document.getElementById("waBtn");
  if (a) a.href = "https://wa.me/2347067044589?text=" + text;
}
async function doActivate() {
  const name = document.getElementById("actName").value;
  const unlock = document.getElementById("actCode").value;
  const msg = document.getElementById("actMsg");
  const r = await api("/api/activate", {name, unlock});
  if (r.ok) {
    await refresh();
    modal(`<h3 class="modal-ico"><span class="tile-ico">${icon("shield")}</span>Full app unlocked</h3>
      <p>Everything is open on this iPhone: 10,000 questions, 307 study notes,
      practice tests and full mocks. Good luck with your preparation!</p>
      <button class="btn" onclick="closeModal();showHome()">Start studying</button>`);
  } else {
    msg.className = "err"; msg.textContent = r.message;
  }
}
function showHelp() {
  setScreen("help");
  view.innerHTML = `<button class="back" onclick="showHome()">&larr; Home</button>
    <h2 class="page">Help &amp; Contact</h2>
    <div class="card">
      <p>Pixels JAMB Practice helps you practise JAMB-style questions offline:
      10,000 practice questions (1,000 Use of English and 692 to 693 in each of 13 other subjects, original syllabus questions labelled (J. 2020) to (J. 2026) by syllabus year, 2027 syllabus unlabelled,
      subjects), 307 study notes, timed practice tests and full mocks scored /400
      with corrections and explanations.</p>
      <h3>During a test</h3>
      <p>In a full mock, tap a subject tab at the top to jump between subjects.
      Your answers and your place in each subject are kept, and the timer is
      shared. Dark mode is the pill at the top; text size is on the home screen.</p>
      <h3>Free version</h3>
      <p>Every subject has a free demo of 10 questions, once per subject, and the
      first ${B.freeTopics} study topics in every subject are free to read.</p>
      <h3>Activation</h3>
      <p>Your Device Code is <b>${esc(B.deviceCode)}</b>. WhatsApp it to Promise on
      <b>0706 704 4589</b> after payment, with your name and payment proof, and enter
      the Unlock Code he sends. Activation is permanent on this iPhone, works
      offline, and the code will not unlock a different phone. If you change
      phone, WhatsApp Promise for a replacement code.</p>
      <h3>Contact</h3>
      <p class="contact-row"><span class="tile-ico sm">${icon("phone")}</span><span>WhatsApp: <b>0706 704 4589</b></span></p>
      <p class="contact-row"><span class="tile-ico sm">${icon("mail")}</span><span>Email: <a href="mailto:apromisechidiebube@gmail.com">apromisechidiebube@gmail.com</a></span></p>
      <p class="muted small">Independent practice app. Not affiliated with JAMB.
      Original practice questions, not past papers. J. year shows the syllabus year the question follows; 2027 syllabus questions are unlabelled. Not an official JAMB product.</p>
      <p class="muted small">Keep the app on your Home Screen and open it regularly.
      If iPhone storage is cleared, your Device Code and activation may reset;
      WhatsApp Promise for a replacement code.</p>
      <p class="muted small">Version ${esc(B.version)} for iPhone.</p>
    </div>`;
  window.scrollTo(0, 0);
  animateIn();
}
/* ---------------- boot ---------------- */
document.getElementById("brandHome").onclick = () => { if (!exam) showHome(); };
async function setFont(delta) {
  const next = Math.min(1.4, Math.max(0.85, (B.fontScale || 1) + delta));
  B.fontScale = next;
  document.documentElement.style.setProperty("--font", (16 * next) + "px");
  api("/api/settings", {fontScale: next}).catch(() => {});
}
function setFontAbs(scale) {
  B.fontScale = scale;
  document.documentElement.style.setProperty("--font", (16 * scale) + "px");
  api("/api/settings", {fontScale: scale}).catch(() => {});
  const idx = scale < 0.95 ? 0 : scale > 1.05 ? 2 : 1;
  document.querySelectorAll("#fontSeg button").forEach((b, i) =>
    b.setAttribute("aria-pressed", String(i === idx)));
  paintSeg("fontSeg");
  measureTopbar();
}
window.addEventListener("resize", () => {
  measureTopbar(); paintSeg("fontSeg");
});
(async function boot() {
  const splashStart = Date.now();
  try {
    await initLocal();
    await refresh();
  } catch (e) {
    document.getElementById("splash").innerHTML =
      "<h1>Pixels JAMB Practice</h1><p style='max-width:420px;padding:0 20px'>" +
      esc(e.message || "Could not load the app. Check your connection and reload.") + "</p>";
    return;
  }
  const wait = Math.max(0, 1400 - (Date.now() - splashStart));
  setTimeout(() => {
    document.getElementById("splash").classList.add("hidden");
    document.getElementById("app").classList.remove("hidden");
    showHome();
  }, wait);
  document.getElementById("splash").onclick = () => {
    document.getElementById("splash").classList.add("hidden");
    document.getElementById("app").classList.remove("hidden");
    if (!exam) showHome();
  };
})();
