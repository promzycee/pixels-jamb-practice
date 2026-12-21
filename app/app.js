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
"use strict";
/* Local engine: replaces the Windows server API with on-device logic.
   State lives in localStorage; data ships as data.json.gz, precached by
   the service worker so everything works offline after first load. */
const _p1 = [171, 8, 183, 224, 153, 128, 219, 111, 15, 117, 16, 252, 77, 120, 187, 72, 190, 193, 192, 211, 188, 72, 185, 8, 117, 148, 147, 223, 186, 2, 67, 175], _p2 = [171, 158, 241, 90, 176, 240, 97, 67, 131, 17, 121, 169, 200, 169, 246, 168, 213, 231, 243, 130, 74, 109, 61, 186, 53, 57, 22, 213, 36, 98, 119, 163];
const _k = () => Uint8Array.from(_p1, (v, i) => v ^ _p2[i]);
const LS_KEY = "pixels-jamb-v1";
let BANK = null, BY_CODE = {}, STATE = null;
function defaultState() {
  return {identity: null, deviceCode: null, name: "", activated: false,
    demoCompleted: {}, savedAttempt: null, history: [], fontScale: 1};
}
function loadState() {
  try {
    const s = JSON.parse(localStorage.getItem(LS_KEY));
    if (s && typeof s === "object") return Object.assign(defaultState(), s);
  } catch (e) {}
  return defaultState();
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
  return {version: "1.0.0", name: STATE.name, activated: STATE.activated,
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
    secondsRemaining: att.secondsRemaining};
}
function startExam(req) {
  const sa = STATE.savedAttempt;
  if (req.mode === "RESUME") {
    if (!sa) throw new Error("nothing to resume");
    return examPayload(sa);
  }
  if (sa) {
    const sameDemo = req.mode === "DEMO" && sa.mode === "DEMO" &&
      req.codes && req.codes[0] === sa.subjectCodes[0];
    if (sameDemo) return examPayload(sa);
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
  if (req.secondsRemaining >= 0 && req.secondsRemaining <= 14400) {
    sa.secondsRemaining = req.secondsRemaining;
  }
  saveState();
}
function submitExam(req) {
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
    case "/api/exam/start": return startExam(body || {});
    case "/api/exam/save": applySave(body); return {ok: true};
    case "/api/exam/submit": return submitExam(body);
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
// Safe JS string literal inside a double-quoted HTML onclick attribute.
const jsArg = s => esc(JSON.stringify(String(s)));
const esc = s => String(s ?? "").replace(/[&<>"']/g, c =>
  ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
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
  modal(`<h3>${esc(what)} is part of the full app</h3>
    <p>Activate Pixels JAMB Practice on this iPhone to open everything:
    8,700 questions, all 307 study notes, practice tests and full mocks.</p>
    <p class="muted">Your Device Code is <b>${esc(B.deviceCode)}</b>.
    WhatsApp it to Promise on <b>0706 704 4589</b> after payment and he will
    send your Unlock Code.</p>
    <div class="row"><button class="btn" onclick="closeModal();showActivate()">Activate now</button>
    <button class="btn secondary" onclick="closeModal()">Later</button></div>`);
}
async function refresh() {
  B = await api("/api/bootstrap");
  document.documentElement.style.setProperty("--font", (16 * (B.fontScale || 1)) + "px");
  const chip = document.getElementById("statusChip");
  chip.textContent = B.activated ? "Full app activated" : "Free version";
  chip.className = "chip" + (B.activated ? " on" : "");
}
function stopTimer() { if (examTimer) { clearInterval(examTimer); examTimer = null; } }
/* ---------------- home ---------------- */
function showHome() {
  stopTimer(); exam = null;
  const name = B.name ? `, ${esc(B.name.split(" ")[0])}` : "";
  const demoSub = B.demoDone >= 14 ? "All subject demos completed"
    : `${14 - B.demoDone} subject demos left, 10 questions each`;
  let resume = "";
  if (B.savedAttempt) {
    resume = `<div class="card resume"><div class="row">
      <div class="grow"><b>Test in progress:</b> ${esc(B.savedAttempt.title)}
      <span class="muted">(${B.savedAttempt.answered} of ${B.savedAttempt.total} answered)</span></div>
      <button class="btn amber" onclick="startExam({mode:'RESUME'})">Resume test</button>
      ${B.savedAttempt.mode !== "DEMO" ? `<button class="btn secondary" onclick="discardSaved()">Discard</button>` : ""}
      </div></div>`;
  }
  const block = (badge, color, title, sub, fn) =>
    `<button class="block" onclick="${fn}"><span class="badge" style="background:${color}">${badge}</span>
     <span class="t">${title}</span><span class="s">${sub}</span></button>`;
  const installHint = (window.matchMedia("(display-mode: standalone)").matches ||
      window.navigator.standalone) ? "" :
    `<div class="card resume"><b>Install on your iPhone:</b> tap the Share button
     in Safari, then <b>Add to Home Screen</b>. The app then opens full-screen
     and works offline.</div>`;
  view.innerHTML = `
    <h2 class="page">Welcome${name}</h2>
    ${installHint}
    <p class="lede">${B.activated
      ? "Full app activated on this iPhone. Study, practise and take full mocks offline."
      : "Try the free demos and study notes. Activate to open everything."}</p>
    ${resume}
    <div class="blocks">
      ${block("S", "#1450b4", "Study Mode", "307 topic notes, 3 free per subject", "showStudy()")}
      ${block("D", "#b97a0a", B.demoDone >= 14 ? "Demos Completed" : "Free Demo", demoSub, "showDemo()")}
      ${block("P", "#5b4cad", "Practice Test", "One subject, 20 timed questions", "showPractice('SUBJECT')")}
      ${block("M", "#b3261e", "Full Mock", "180 questions, 2 hours, scored /400", "showMock()")}
      ${block("T", "#137333", "Topic Practice", "Drill one syllabus topic", "showPractice('TOPIC')")}
      ${block("R", "#0b7285", "My Results", "Scores, corrections and weak topics", "showResults()")}
      ${B.activated
        ? block("✓", "#137333", "Activated", "Full app open on this iPhone", "showActivate()")
        : block("A", "#0b2a5b", "Activate Full App", "Unlock everything with your code", "showActivate()")}
      ${block("?", "#5a6b82", "Help &amp; Contact", "How activation works, contact Promise", "showHelp()")}
    </div>`;
  window.scrollTo(0, 0);
}
async function discardSaved() {
  if (!confirm("Discard this saved test? Your progress in it will be lost.")) return;
  const r = await api("/api/exam/discard", {});
  if (r.error) { alert("A free demo cannot be discarded. Resume and submit it."); return; }
  await refresh(); showHome();
}
/* ---------------- study ---------------- */
function showStudy() {
  view.innerHTML = `<button class="back" onclick="showHome()">&larr; Home</button>
    <h2 class="page">Study Mode</h2>
    <p class="lede">Pick a subject. The first ${B.freeTopics} topics in every subject are free
    (${B.freeTopics * 14} free notes). ${B.activated ? "All notes are open." : "Activate to open all 307 notes."}</p>
    <input class="search" id="topicSearch" placeholder="Search topics across all subjects, e.g. photosynthesis">
    <div id="searchOut"></div>
    <div class="list">${B.subjects.map(s => `
      <button class="item" onclick="showTopics('${s.code}')">
        <span class="grow"><span class="t">${esc(s.name)}</span>
        <span class="muted small"> &middot; ${s.topics.length} topics &middot; ${s.questions} questions</span></span>
        <span class="tag info">${s.topics.length} topics</span></button>`).join("")}
    </div>`;
  const input = document.getElementById("topicSearch");
  input.addEventListener("input", () => {
    const q = input.value.trim().toLowerCase();
    const out = document.getElementById("searchOut");
    if (q.length < 2) { out.innerHTML = ""; return; }
    const hits = [];
    for (const s of B.subjects) s.topics.forEach((t, i) => {
      if (t.name.toLowerCase().includes(q)) hits.push({s, t, i});
    });
    out.innerHTML = hits.length
      ? `<div class="list" style="margin-bottom:14px">${hits.slice(0, 30).map(h => `
          <button class="item" onclick="showNote('${h.s.code}', ${jsArg(h.t.name)})">
            <span class="grow"><span class="t">${esc(h.t.name)}</span>
            <span class="muted small"> &middot; ${esc(h.s.name)}</span></span>
            ${noteTag(h.i)}</button>`).join("")}</div>`
      : `<p class="muted">No topic matches that search.</p>`;
  });
  window.scrollTo(0, 0);
}
function noteTag(i) {
  if (B.activated) return `<span class="tag free">Open</span>`;
  return i < B.freeTopics ? `<span class="tag free">FREE</span>` : `<span class="tag lock">Locked</span>`;
}
function subj(code) { return B.subjects.find(s => s.code === code); }
function showTopics(code) {
  const s = subj(code);
  view.innerHTML = `<button class="back" onclick="showStudy()">&larr; Study Mode</button>
    <h2 class="page">${esc(s.name)}</h2>
    <p class="lede">${s.topics.length} syllabus topics. First ${B.freeTopics} are free.</p>
    <div class="list">${s.topics.map((t, i) => `
      <button class="item" onclick="showNote('${code}', ${jsArg(t.name)})">
        <span class="grow"><span class="t">${esc(t.name)}</span>
        <span class="muted small"> &middot; ${t.count} questions</span></span>
        ${noteTag(i)}</button>`).join("")}
    </div>`;
  window.scrollTo(0, 0);
}
async function showNote(code, topic) {
  const r = await api(`/api/study/note?code=${code}&topic=${encodeURIComponent(topic)}`);
  if (r.locked) {
    modal(`<h3>${esc(topic)} is locked</h3>
      <p>The first ${B.freeTopics} topics in every subject are free.
      Activate the full app to read all 307 notes and practise every topic.</p>
      <div class="row"><button class="btn" onclick="closeModal();showActivate()">Activate</button>
      <button class="btn secondary" onclick="closeModal();showNote('${code}', ${jsArg(subj(code).topics[0].name)})">Read a free topic</button>
      <button class="btn secondary" onclick="closeModal()">Close</button></div>`);
    return;
  }
  const n = r.note;
  view.innerHTML = `<button class="back" onclick="showTopics('${code}')">&larr; ${esc(r.subjectName)} topics</button>
    <div class="card note">
      <h2 class="page">${esc(r.topic)}</h2>
      <p class="muted">${esc(r.subjectName)} &middot; ${r.questionCount} practice questions on this topic</p>
      <h3>Overview</h3><p>${esc(n.overview)}</p>
      <h3>Key points</h3><ul>${n.keyPoints.map(k => `<li>${esc(k)}</li>`).join("")}</ul>
      <h3>Example</h3><div class="example">${esc(n.example)}</div>
      <h3>Exam tip</h3><div class="tip">${esc(n.examTip)}</div>
      <div class="row" style="margin-top:20px">
        <button class="btn" onclick="practiceTopic('${code}', ${jsArg(r.topic)})">Practice this topic</button>
        <span class="spacer"></span>
        ${r.prevTopic ? `<button class="btn secondary" onclick="showNote('${code}', ${jsArg(r.prevTopic)})">&larr; Previous</button>` : ""}
        ${r.nextTopic ? `<button class="btn secondary" onclick="showNote('${code}', ${jsArg(r.nextTopic)})">Next topic &rarr;</button>` : ""}
      </div>
    </div>`;
  window.scrollTo(0, 0);
}
function practiceTopic(code, topic) {
  if (!B.activated) { lockedPrompt("Topic practice"); return; }
  startExam({mode: "TOPIC", codes: [code], topic});
}
/* ---------------- demo / practice pickers ---------------- */
function showDemo() {
  view.innerHTML = `<button class="back" onclick="showHome()">&larr; Home</button>
    <h2 class="page">Free Demo</h2>
    <p class="lede">Pick any subject: 10 questions, 10 minutes, once per subject.
    ${B.demoDone} of 14 subject demos completed.</p>
    <div class="list">${B.subjects.map(s => {
      const tag = s.demoState === "completed" ? `<span class="tag done">Completed</span>`
        : s.demoState === "inprogress" ? `<span class="tag prog">In progress, tap to resume</span>`
        : `<span class="tag free">Available</span>`;
      return `<button class="item" onclick="demoTap('${s.code}','${s.demoState}')">
        <span class="grow"><span class="t">${esc(s.name)}</span>
        <span class="muted small"> &middot; 10 questions</span></span>${tag}</button>`;
    }).join("")}</div>`;
  window.scrollTo(0, 0);
}
function demoTap(code, state) {
  if (state === "completed" && !B.activated) {
    modal(`<h3>${esc(subj(code).name)} demo completed</h3>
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
    <div class="list">${B.subjects.map(s => `
      <button class="item" onclick="${mode === "TOPIC" ? `showTopicPick('${s.code}')` : `startExam({mode:'SUBJECT',codes:['${s.code}']})`}">
        <span class="grow"><span class="t">${esc(s.name)}</span>
        <span class="muted small"> &middot; ${s.questions} questions</span></span>
        <span class="tag info">${s.topics.length} topics</span></button>`).join("")}
    </div>`;
  window.scrollTo(0, 0);
}
function showTopicPick(code) {
  const s = subj(code);
  view.innerHTML = `<button class="back" onclick="showPractice('TOPIC')">&larr; Subjects</button>
    <h2 class="page">${esc(s.name)} topics</h2>
    <p class="lede">Pick a topic. Up to 20 timed questions.</p>
    <div class="list">${s.topics.map(t => `
      <button class="item" onclick="startExam({mode:'TOPIC',codes:['${code}'],topic:${jsArg(t.name)}})">
        <span class="grow"><span class="t">${esc(t.name)}</span></span>
        <span class="tag info">${t.count} questions</span></button>`).join("")}
    </div>`;
  window.scrollTo(0, 0);
}
function showMock() {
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
      <span class="grow"><span class="t">${esc(s.name)}</span></span></label>`).join("")}
    </div>
    <div class="row" style="margin-top:16px">
      <button class="btn" id="mockStart" disabled onclick="startMock()">Start full mock</button>
    </div></div>`;
  window.scrollTo(0, 0);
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
      <p><b>${esc(r.savedTitle)}</b> is still in progress. Resume and submit it
      before starting another test${r.savedMode === "DEMO" ? "" : ", or discard it from the home screen"}.</p>
      <div class="row"><button class="btn" onclick="closeModal();startExam({mode:'RESUME'})">Resume saved test</button>
      <button class="btn secondary" onclick="closeModal()">Later</button></div>`);
    return;
  }
  exam = r;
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
      index: exam.index, secondsRemaining: exam.secondsRemaining});
  } catch (e) { /* autosave retries on next answer */ }
}
function renderExam() {
  const q = exam.questions[exam.index];
  const answered = exam.answers.filter(a => a >= 0).length;
  const letters = ["A", "B", "C", "D"];
  view.innerHTML = `
    <div class="exam-head">
      <div class="grow" style="flex:1"><b>${esc(exam.title)}</b>
        <span class="muted"> &middot; Question ${exam.index + 1} of ${exam.questions.length}
        &middot; ${answered} answered</span></div>
      <span id="timer" class="timer${exam.secondsRemaining <= 60 ? " low" : ""}">${fmtTime(exam.secondsRemaining)}</span>
      <button class="btn secondary" onclick="showCalc()">Calculator</button>
      <button class="btn secondary" onclick="leaveExam()">Save &amp; leave</button>
      <button class="btn" onclick="confirmSubmit()">Submit</button>
    </div>
    <div class="progress"><div style="width:${answered * 100 / exam.questions.length}%"></div></div>
    <div class="card">
      <div class="qmeta">${esc(q.subjectName)} &middot; ${esc(q.topic)}</div>
      <p class="qtext">${esc(q.question)}</p>
      ${q.options.map((o, i) => `
        <button class="opt${exam.answers[exam.index] === i ? " sel" : ""}" onclick="answer(${i})">
          <span class="letter">${letters[i]}.</span><span>${esc(o)}</span></button>`).join("")}
      <div class="row" style="margin-top:14px">
        <button class="btn secondary" ${exam.index === 0 ? "disabled" : ""} onclick="goQ(${exam.index - 1})">&larr; Previous</button>
        <button class="btn secondary" onclick="toggleFlag()">${exam.flags[exam.index] ? "Unflag" : "Flag for review"}</button>
        <span class="spacer"></span>
        ${exam.index < exam.questions.length - 1
          ? `<button class="btn" onclick="goQ(${exam.index + 1})">Next &rarr;</button>`
          : `<button class="btn amber" onclick="confirmSubmit()">Finish &amp; submit</button>`}
      </div>
    </div>
    <div class="card"><b>Question navigator</b>
      <span class="muted small">Blue = answered, amber = flagged.</span>
      <div class="navgrid">${exam.questions.map((_, i) => `
        <button class="${exam.answers[i] >= 0 ? "answered" : ""}${i === exam.index ? " current" : ""}${exam.flags[i] ? " flagged" : ""}"
          onclick="goQ(${i})">${i + 1}</button>`).join("")}
      </div></div>`;
  window.scrollTo(0, 0);
}
function answer(i) { exam.answers[exam.index] = i; saveExam(); renderExam(); }
function goQ(i) { exam.index = i; saveExam(); renderExam(); }
function toggleFlag() { exam.flags[exam.index] = !exam.flags[exam.index]; saveExam(); renderExam(); }
async function leaveExam() { await saveExam(); stopTimer(); exam = null; await refresh(); showHome(); }
function confirmSubmit() {
  const unanswered = exam.answers.filter(a => a < 0).length;
  modal(`<h3>Submit ${esc(exam.title)}?</h3>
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
    index: exam.index, secondsRemaining: exam.secondsRemaining});
  exam = null;
  submitInFlight = false;
  await refresh();
  showResult(r, timedOut);
}
function showResult(r, timedOut) {
  const letters = ["A", "B", "C", "D"];
  const wrong = r.corrections.filter(c => c.chosen !== c.answer).length;
  view.innerHTML = `
    <button class="back" onclick="showHome()">&larr; Home</button>
    <div class="card" style="text-align:center">
      <p class="muted" style="margin:0">${esc(r.title)}${timedOut ? " &middot; time up" : ""}</p>
      <p class="score-big">${esc(r.scoreText)}</p>
      <p>${r.correct} correct of ${r.total}${B.name ? ` &middot; Licensed to ${esc(B.name)}` : ""}</p>
      ${r.subjects.length > 1 ? `<p class="muted">${r.subjects.map(s =>
        `${esc(s.name)}: ${s.correct}/${s.total} (${s.scaled}/100)`).join(" &middot; ")}</p>` : ""}
      ${r.weakTopics.length ? `<p><b>Revise these topics:</b>
        ${r.weakTopics.map(t => `${esc(t.topic)} (${esc(t.subject)}, ${t.correct}/${t.total})`).join("; ")}</p>` : ""}
      <div class="row" style="justify-content:center">
        ${r.mode === "DEMO" && r.demoSubjectsDone < 14
          ? `<button class="btn amber" onclick="showDemo()">Try another free subject demo</button>` : ""}
        ${!B.activated ? `<button class="btn" onclick="showActivate()">Activate full app</button>` : ""}
        <button class="btn secondary" onclick="showResults()">My Results</button>
      </div>
    </div>
    <div class="row"><h2 class="page" style="flex:1">Corrections</h2>
      <button class="btn secondary" onclick="filterCorr(false)">All (${r.total})</button>
      <button class="btn secondary" onclick="filterCorr(true)">Wrong only (${wrong})</button>
    </div>
    <div id="corrList">${r.corrections.map((c, i) => corrHTML(c, i, letters)).join("")}</div>`;
  window.scrollTo(0, 0);
}
function corrHTML(c, i, letters) {
  const ok = c.chosen === c.answer;
  return `<div class="card corr${ok ? "" : " wrong"}" data-wrong="${ok ? 0 : 1}">
    <div class="qmeta">${i + 1}. ${esc(c.subjectName)} &middot; ${esc(c.topic)} &middot;
      ${ok ? '<span class="ok">Correct</span>' : c.chosen < 0 ? '<span class="err">Not answered</span>' : '<span class="err">Wrong</span>'}</div>
    <p class="qtext">${esc(c.question)}</p>
    ${c.options.map((o, j) => `<div class="opt${j === c.answer ? " correct" : (j === c.chosen ? " chosen-wrong" : "")}">
      <span class="letter">${letters[j]}.</span><span>${esc(o)}${j === c.answer ? " ✓" : (j === c.chosen ? " ✗ your answer" : "")}</span></div>`).join("")}
    <p class="muted">${esc(c.explanation)}</p></div>`;
}
function filterCorr(wrongOnly) {
  document.querySelectorAll("#corrList .corr").forEach(el => {
    el.style.display = (!wrongOnly || el.dataset.wrong === "1") ? "" : "none";
  });
}
/* calculator */
function showCalc() {
  calcExpr = "";
  modal(`<h3>Calculator</h3><div class="calc-display" id="calcDisp">0</div>
    <div class="calc">${["7","8","9","/","4","5","6","*","1","2","3","-","0",".","=","+","C","(",")","⌫"]
      .map(k => `<button class="${/[0-9.]/.test(k) ? "" : "op"}" onclick="calcKey('${k}')">${k === "*" ? "×" : k === "/" ? "÷" : k}</button>`).join("")}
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
  view.innerHTML = `<button class="back" onclick="showHome()">&larr; Home</button>
    <h2 class="page">My Results</h2>
    <p class="lede">Tap a result to see its corrections again.</p>
    ${B.history.length === 0
      ? `<div class="card">No results yet. Take a free demo or a practice test and your scores will appear here.</div>`
      : `<div class="list">${B.history.map(h => `
          <button class="item" onclick="showHistory(${jsArg(h.id)})">
            <span class="grow"><span class="t">${esc(h.title)}</span>
            <span class="muted small"> &middot; ${esc(h.date)}</span></span>
            <span class="tag info">${esc(h.scoreText)}</span></button>`).join("")}</div>`}`;
  window.scrollTo(0, 0);
}
async function showHistory(id) {
  const r = await api("/api/history/detail?id=" + id);
  showResult(r, false);
}
/* ---------------- activate / help ---------------- */
function showActivate() {
  const waText = encodeURIComponent(
    `Hello Promise, I want to unlock Pixels JAMB Practice on my iPhone.\nName: ${B.name || ""}\nDevice Code: ${B.deviceCode}`);
  view.innerHTML = `<button class="back" onclick="showHome()">&larr; Home</button>
    <h2 class="page">${B.activated ? "Activated" : "Activate Full App"}</h2>
    ${B.activated
      ? `<div class="card"><p class="ok"><b>The full app is activated on this iPhone.</b></p>
         <p>All 8,700 questions, 307 study notes, practice tests and full mocks are open,
         permanently, with no internet needed.</p>
         <p class="muted">Device Code: <b>${esc(B.deviceCode)}</b>${B.name ? ` &middot; Licensed to ${esc(B.name)}` : ""}</p></div>`
      : `<div class="card">
        <label class="f">Your name</label>
        <input class="text" id="actName" value="${esc(B.name)}" placeholder="e.g. Aisha Bello" oninput="waLink()">
        <p><b>Step 1.</b> This iPhone's Device Code is:</p>
        <div class="code">${esc(B.deviceCode)}</div>
        <div class="row" style="margin:12px 0">
          <button class="btn secondary" onclick="copyCode()">Copy Device Code</button>
          <a class="btn" id="waBtn" style="text-decoration:none" target="_blank"
             href="https://wa.me/2347067044589?text=${waText}">WhatsApp Promise</a>
        </div>
        <p><b>Step 2.</b> Pay by transfer using the payment details Promise sends you
        privately on WhatsApp (<b>0706 704 4589</b>), then send him your name, this
        Device Code and your payment proof.</p>
        <p><b>Step 3.</b> Enter the three-block Unlock Code he sends back:</p>
        <label class="f">Unlock Code</label>
        <input class="text" id="actCode" placeholder="JAMB-XXXX-XXXX-XXXX" autocomplete="off"
          onkeydown="if(event.key==='Enter')doActivate()">
        <p id="actMsg"></p>
        <button class="btn" onclick="doActivate()">Unlock full app</button>
        <p class="muted small">Activation is permanent on this iPhone and works fully offline.
        Your Unlock Code only works on this iPhone, so sharing it will not unlock another one.
        Need help? Email <a href="mailto:apromisechidiebube@gmail.com">apromisechidiebube@gmail.com</a>.</p>
      </div>`}`;
  window.scrollTo(0, 0);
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
    modal(`<h3>Full app unlocked 🎉</h3>
      <p>Everything is open on this iPhone: 8,700 questions, 307 study notes,
      practice tests and full mocks. Good luck with your preparation!</p>
      <button class="btn" onclick="closeModal();showHome()">Start studying</button>`);
  } else {
    msg.className = "err"; msg.textContent = r.message;
  }
}
function showHelp() {
  view.innerHTML = `<button class="back" onclick="showHome()">&larr; Home</button>
    <h2 class="page">Help &amp; Contact</h2>
    <div class="card">
      <p>Pixels JAMB Practice helps you practise JAMB-style questions offline:
      8,700 practice questions (900 Use of English and 600 in each of 13 other
      subjects), 307 study notes, timed practice tests and full mocks scored /400
      with corrections and explanations.</p>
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
      <p>WhatsApp: <b>0706 704 4589</b><br>
      Email: <a href="mailto:apromisechidiebube@gmail.com">apromisechidiebube@gmail.com</a></p>
      <p class="muted small">Independent practice app. Not affiliated with JAMB.
      Questions are original practice questions in JAMB style, not official JAMB questions.</p>
      <p class="muted small">Keep the app on your Home Screen and open it regularly.
      If iPhone storage is cleared, your Device Code and activation may reset;
      WhatsApp Promise for a replacement code.</p>
      <p class="muted small">Version ${esc(B.version)} for iPhone.</p>
    </div>`;
  window.scrollTo(0, 0);
}
/* ---------------- boot ---------------- */
document.getElementById("brandHome").onclick = () => { if (!exam) showHome(); };
async function setFont(delta) {
  const next = Math.min(1.4, Math.max(0.85, (B.fontScale || 1) + delta));
  B.fontScale = next;
  document.documentElement.style.setProperty("--font", (16 * next) + "px");
  api("/api/settings", {fontScale: next}).catch(() => {});
}
document.getElementById("fontUp").onclick = () => setFont(0.1);
document.getElementById("fontDown").onclick = () => setFont(-0.1);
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
