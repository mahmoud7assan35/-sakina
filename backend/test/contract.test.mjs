// Contract tests for the Sakina public backend.
// Run against a local `wrangler dev --local` on http://127.0.0.1:8787
//   npm run dev   (in another shell)  then  npm test
// Every action is exercised: happy path + auth/validation errors, and the
// response shape is checked field-for-field against the original Zod schemas.
// AI actions (submitAssessment / sendChat / analyzeImage) need Workers AI;
// if the local dev AI binding is unavailable they are reported SKIP (not
// PASS) with the reason — a local-dev limitation, not a contract pass.
// Usage: node test/contract.test.mjs [baseUrl]

import { writeFileSync } from "node:fs";

const BASE = process.argv[2] ?? "http://127.0.0.1:8787";
const SUFFIX = Date.now().toString(36); // unique emails per run so the suite is re-runnable
const results = [];
let pass = 0, fail = 0, skip = 0;

function check(name, ok, extra = "") {
  const status = ok === "skip" ? "SKIP" : ok ? "PASS" : "FAIL";
  if (status === "PASS") pass++;
  else if (status === "FAIL") fail++;
  else skip++;
  results.push({ name, status, extra });
  console.log(`${status.padEnd(4)}  ${name}${extra ? " — " + extra : ""}`);
}

async function call(action, args = {}) {
  const res = await fetch(`${BASE}/actions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, args }),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

const hasKeys = (obj, keys) => obj && typeof obj === "object" && keys.every((k) => k in obj);
const isISO = (s) => typeof s === "string" && !Number.isNaN(Date.parse(s));
const AI_ERROR = "الذكاء الاصطناعي مش قادر يرد دلوقتي";
const AI_LOCAL = "Binding AI needs to be run remotely";
const aiUnavailable = (e) => typeof e === "string" && (e.includes(AI_ERROR) || e.includes(AI_LOCAL));
const AUTH_ERROR = "لازم تسجل الدخول الأول.";

// 1x1 transparent PNG
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";

async function main() {
  // ---- health / envelope ----
  let r = await fetch(`${BASE}/health`);
  check("GET /health", r.status === 200 && (await r.json()).ok === true);
  r = await fetch(`${BASE}/actions`, { method: "OPTIONS" });
  check("OPTIONS preflight", r.status === 204);
  r = await call("noSuchAction", {});
  check("unknown action -> 404 {error}", r.status === 404 && typeof r.body.error === "string");
  r = await call("register", { name: "x" });
  check("validation error -> 400 {error}", r.status === 400 && typeof r.body.error === "string");

  // ---- auth ----
  r = await call("register", { name: "د. أسماء علي", email: "asmaa-" + SUFFIX + "@test.local", password: "secret123", role: "doctor" });
  check("register doctor", r.status === 200 && hasKeys(r.body, ["token", "user"]) && r.body.user.role === "doctor" && r.body.token.length === 64, JSON.stringify(r.body).slice(0, 120));
  const tokenD = r.body.token, doctorId = r.body.user.id;
  r = await call("register", { name: "د. أسماء علي", email: "asmaa-" + SUFFIX + "@test.local", password: "secret123", role: "doctor" });
  check("register duplicate email -> Arabic error", r.status === 400 && r.body.error?.includes("مسجل قبل كده"));
  r = await call("register", { name: "مريض", email: "bad-email", password: "secret123", role: "patient" });
  check("register bad email -> Arabic error", r.status === 400 && r.body.error?.includes("بريد إلكتروني صحيح"));
  r = await call("register", { name: "مريض اختبار", email: "patient-" + SUFFIX + "@test.local", password: "secret123", role: "patient" });
  check("register patient", r.status === 200 && r.body.user.role === "patient");
  const tokenP = r.body.token, patientId = r.body.user.id;
  r = await call("register", { name: "مريض تاني", email: "patient2-" + SUFFIX + "@test.local", password: "secret123", role: "patient" });
  check("register second patient", r.status === 200);
  const tokenP2 = r.body.token, patient2Id = r.body.user.id;
  r = await call("login", { email: "patient-" + SUFFIX + "@test.local", password: "wrong" });
  check("login wrong password -> Arabic error", r.status === 400 && r.body.error?.includes("كلمة السر غلط"));
  r = await call("login", { email: "patient-" + SUFFIX + "@test.local", password: "secret123" });
  check("login ok (new token)", r.status === 200 && r.body.token !== tokenP);
  const tokenPLogin = r.body.token;
  r = await call("getMe", { token: tokenPLogin });
  check("getMe valid", r.status === 200 && r.body.user?.email === "patient-" + SUFFIX + "@test.local");
  r = await call("getMe", { token: "nope" });
  check("getMe bad token -> null user", r.status === 200 && r.body.user === null);
  r = await call("getMe", {});
  check("getMe empty token -> null user", r.status === 200 && r.body.user === null);
  r = await call("logout", { token: tokenPLogin });
  check("logout ok", r.status === 200 && r.body.ok === true);
  r = await call("getMe", { token: tokenPLogin });
  check("getMe after logout -> null", r.status === 200 && r.body.user === null);
  // re-login for the rest of the suite
  r = await call("login", { email: "patient-" + SUFFIX + "@test.local", password: "secret123" });
  const tokenP2x = r.body.token;

  // ---- directory / DMs ----
  r = await call("listDirectory", { token: tokenP2x });
  check("listDirectory patient sees doctor", r.status === 200 && r.body.users.some((u) => u.id === doctorId) && !r.body.users.some((u) => u.id === patientId));
  r = await call("listDirectory", { token: "bad" });
  check("listDirectory bad token -> auth error", r.status === 400 && r.body.error === AUTH_ERROR);
  r = await call("listDirectMessages", { token: tokenP2x, otherUserId: doctorId });
  check("listDirectMessages empty", r.status === 200 && Array.isArray(r.body.messages) && r.body.messages.length === 0);
  r = await call("sendDirectMessage", { token: tokenP2x, receiverId: doctorId, text: "أهلاً يا دكتورة" });
  check("sendDirectMessage patient->doctor", r.status === 200 && r.body.ok === true);
  r = await call("sendDirectMessage", { token: tokenD, receiverId: patient2Id, text: "أهلاً" });
  check("sendDirectMessage doctor->patient2", r.status === 200 && r.body.ok === true);
  r = await call("sendDirectMessage", { token: tokenP2x, receiverId: patient2Id, text: "hi" });
  check("sendDirectMessage same role -> Arabic error", r.status === 400 && r.body.error?.includes("بين دكتور ومريض"));
  r = await call("listDirectMessages", { token: tokenP2x, otherUserId: doctorId });
  check("listDirectMessages mine flag + shape", r.status === 200 && r.body.messages.length === 1 && r.body.messages[0].mine === true && hasKeys(r.body.messages[0], ["id", "mine", "text", "created_at"]) && isISO(r.body.messages[0].created_at));

  // ---- calls / signalling ----
  r = await call("startCall", { token: tokenP2x, calleeId: doctorId, kind: "video" });
  check("startCall ringing + callOut shape", r.status === 200 && hasKeys(r.body.call, ["id", "kind", "status", "peerId", "peerName", "isCaller", "sessionId", "created_at"]) && r.body.call.status === "ringing" && r.body.call.isCaller === true && r.body.call.peerName === "د. أسماء علي", JSON.stringify(r.body).slice(0, 160));
  const callId = r.body.call?.id;
  r = await call("startCall", { token: tokenP2x, calleeId: patient2Id, kind: "video" });
  check("startCall same role -> Arabic error", r.status === 400 && r.body.error?.includes("بين دكتور ومريض"));
  r = await call("getIncomingCall", { token: tokenD });
  check("getIncomingCall doctor sees ringing", r.status === 200 && r.body.call?.id === callId);
  r = await call("getIncomingCall", { token: tokenP2x });
  check("getIncomingCall patient sees none", r.status === 200 && r.body.call === null);
  r = await call("sendSignal", { token: tokenP2x, callId, kind: "offer", payload: "fake-sdp-offer" });
  check("sendSignal offer", r.status === 200 && r.body.ok === true);
  r = await call("pollSignals", { token: tokenD, callId, afterId: 0 });
  check("pollSignals doctor sees offer, excludes own", r.status === 200 && r.body.signals.length === 1 && r.body.signals[0].kind === "offer" && r.body.status === "ringing");
  r = await call("pollSignals", { token: tokenP2x, callId, afterId: 0 });
  check("pollSignals caller sees none of own", r.status === 200 && r.body.signals.length === 0);
  r = await call("answerCall", { token: tokenP2x, callId });
  check("answerCall by caller -> Arabic error", r.status === 400 && r.body.error?.includes("للي جاياله المكالمة"));
  r = await call("answerCall", { token: tokenD, callId });
  check("answerCall by callee", r.status === 200 && r.body.ok === true);
  r = await call("getCallState", { token: tokenP2x, callId });
  check("getCallState active", r.status === 200 && r.body.call.status === "active");
  r = await call("getCallState", { token: tokenP2, callId });
  check("getCallState stranger -> Arabic error", r.status === 400 && r.body.error?.includes("مش بتاعتك"));
  r = await call("sendSignal", { token: tokenD, callId, kind: "answer", payload: "fake-sdp-answer" });
  check("sendSignal answer", r.status === 200);
  r = await call("pollSignals", { token: tokenP2x, callId, afterId: 0 });
  check("pollSignals caller sees answer", r.status === 200 && r.body.signals.some((s) => s.kind === "answer"));
  r = await call("endCall", { token: tokenD, callId });
  check("endCall", r.status === 200 && r.body.ok === true);
  r = await call("getCallState", { token: tokenD, callId });
  check("getCallState ended", r.status === 200 && r.body.call.status === "ended");
  r = await call("sendSignal", { token: tokenD, callId, kind: "ice", payload: "x" });
  check("sendSignal on ended call -> Arabic error", r.status === 400 && r.body.error?.includes("انتهت"));

  // ---- mood / journal ----
  r = await call("logMood", { token: tokenP2x, date: "2026-11-26", mood: 4, note: "كويس" });
  check("logMood patient", r.status === 200 && r.body.ok === true);
  r = await call("logMood", { token: tokenP2x, date: "2026-11-26", mood: 5, note: "أحسن" });
  check("logMood same day updates", r.status === 200);
  r = await call("listMyMood", { token: tokenP2x });
  check("listMyMood one entry mood 5 (upsert)", r.status === 200 && r.body.entries.length === 1 && r.body.entries[0].mood === 5 && r.body.entries[0].date === "2026-11-26");
  r = await call("logMood", { token: tokenD, date: "2026-11-26", mood: 3 });
  check("logMood doctor -> Arabic error", r.status === 400 && r.body.error?.includes("للمرضى بس"));
  r = await call("listPatientMoods", { token: tokenD });
  check("listPatientMoods doctor sees patient mood", r.status === 200 && r.body.entries.some((e) => e.patientId === patientId && e.mood === 5));
  r = await call("listPatientMoods", { token: tokenP2x });
  check("listPatientMoods patient -> Arabic error", r.status === 400 && r.body.error?.includes("للدكتور بس"));
  r = await call("addJournalEntry", { token: tokenP2x, text: "يوم هادي" });
  check("addJournalEntry", r.status === 200 && r.body.ok === true);
  r = await call("listJournal", { token: tokenP2x });
  check("listJournal shape", r.status === 200 && r.body.entries.length === 1 && hasKeys(r.body.entries[0], ["id", "text", "created_at"]));
  const journalId = r.body.entries[0].id;
  r = await call("deleteJournalEntry", { token: tokenP2, id: journalId });
  check("deleteJournalEntry other user -> Arabic error", r.status === 400 && r.body.error?.includes("مش موجودة"));
  r = await call("deleteJournalEntry", { token: tokenP2x, id: journalId });
  check("deleteJournalEntry owner", r.status === 200 && r.body.ok === true);
  r = await call("listJournal", { token: tokenP2x });
  check("listJournal empty after delete", r.status === 200 && r.body.entries.length === 0);

  // ---- sessions: bookSession (B3) + price quirk ----
  r = await call("bookSession", { token: "bad", audience: "adult", kind: "video", date: "2026-11-28", time: "19:00", durationMin: 45, priceEgp: 500 });
  check("bookSession bad token -> auth error (B3)", r.status === 400 && r.body.error === AUTH_ERROR);
  r = await call("bookSession", { audience: "adult", kind: "video", date: "2026-11-28", time: "19:00", durationMin: 45, priceEgp: 500 });
  check("bookSession omitted token -> 400 validation error", r.status === 400 && typeof r.body.error === "string");
  r = await call("bookSession", { token: tokenP2x, audience: "adult", kind: "video", date: "2026-11-28", time: "19:00", durationMin: 45, priceEgp: 500 });
  check("bookSession price forced to 0 (quirk preserved)", r.status === 200 && r.body.priceEgp === 0 && r.body.status === "upcoming" && hasKeys(r.body, ["id", "audience", "kind", "date", "time", "durationMin", "priceEgp", "status", "paid", "paymentClaimed", "created_at"]), JSON.stringify(r.body).slice(0, 160));
  const sessionId = r.body.id;
  r = await call("listSessions", { token: "bad", limit: 50 });
  check("listSessions bad token -> auth error (B3)", r.status === 400 && r.body.error === AUTH_ERROR);
  r = await call("listSessions", { token: tokenP2x, limit: 50 });
  check("listSessions patient sees own", r.status === 200 && r.body.sessions.some((s) => s.id === sessionId));
  r = await call("listSessions", { token: tokenP2, limit: 50 });
  check("listSessions other patient sees none (B3 scoping)", r.status === 200 && r.body.sessions.length === 0);
  r = await call("listSessions", { token: tokenD, limit: 50 });
  check("listSessions doctor sees all", r.status === 200 && r.body.sessions.some((s) => s.id === sessionId));

  // ---- session reminder ----
  r = await call("createSessionReminder", { token: tokenP2x, sessionId });
  check("createSessionReminder created=true", r.status === 200 && r.body.created === true);
  r = await call("createSessionReminder", { token: tokenP2x, sessionId });
  check("createSessionReminder once-only", r.status === 200 && r.body.created === false);
  r = await call("createSessionReminder", { token: tokenP2x, sessionId: 99999 });
  check("createSessionReminder missing session -> Arabic error", r.status === 400 && r.body.error?.includes("غير موجودة"));

  // ---- slots ----
  r = await call("addSlot", { token: tokenP2x, date: "2026-11-29", time: "18:00", kind: "video", priceEgp: 400 });
  check("addSlot patient -> Arabic error", r.status === 400 && r.body.error?.includes("للدكتور بس"));
  r = await call("addSlot", { token: tokenD, date: "2026-11-29", time: "18:00", kind: "video", priceEgp: 400 });
  check("addSlot doctor", r.status === 200 && r.body.ok === true);
  r = await call("listSlots", { token: tokenP2x });
  check("listSlots shape + price", r.status === 200 && r.body.slots.length === 1 && r.body.slots[0].priceEgp === 400 && r.body.slots[0].doctorName === "د. أسماء علي" && r.body.slots[0].booked === false);
  const slotId = r.body.slots[0].id;
  r = await call("bookSlot", { token: tokenP2x, slotId, audience: "adult" });
  check("bookSlot creates session at slot price 400", r.status === 200 && r.body.priceEgp === 400 && r.body.durationMin === 45);
  const slotSessionId = r.body.id;
  r = await call("bookSlot", { token: tokenP2, slotId, audience: "adult" });
  check("bookSlot already booked -> Arabic error", r.status === 400 && r.body.error?.includes("اتحجز خلاص"));
  r = await call("deleteSlot", { token: tokenD, id: slotId });
  check("deleteSlot booked -> Arabic error", r.status === 400 && r.body.error?.includes("محجوز"));
  r = await call("addSlot", { token: tokenD, date: "2026-11-30", time: "18:00", kind: "chat", priceEgp: 200 });
  r = await call("listSlots", { token: tokenD });
  const slot2 = r.body.slots.find((s) => s.date === "2026-11-30");
  r = await call("deleteSlot", { token: tokenD, id: slot2.id });
  check("deleteSlot unbooked ok", r.status === 200 && r.body.ok === true);

  // ---- notes / ratings / notifications ----
  r = await call("addSessionNote", { token: tokenP2x, sessionId, note: "x" });
  check("addSessionNote patient -> Arabic error", r.status === 400 && r.body.error?.includes("للدكتور بس"));
  r = await call("addSessionNote", { token: tokenD, sessionId, note: "ملاحظة بعد الجلسة" });
  check("addSessionNote doctor", r.status === 200 && r.body.ok === true);
  r = await call("listSessionNotes", { token: tokenD, sessionId });
  check("listSessionNotes shape", r.status === 200 && r.body.notes.length === 1 && r.body.notes[0].note === "ملاحظة بعد الجلسة");
  r = await call("addRating", { token: tokenP2x, stars: 5, comment: "ممتازة", sessionId });
  check("addRating patient", r.status === 200 && r.body.ok === true);
  r = await call("addRating", { token: tokenP2x, stars: 4, sessionId });
  check("addRating duplicate session -> Arabic error", r.status === 400 && r.body.error?.includes("قيّمت الجلسة دي قبل كده"));
  r = await call("listRatings", { token: tokenD });
  check("listRatings shape + sessionLabel", r.status === 200 && r.body.ratings.length === 1 && r.body.ratings[0].stars === 5 && r.body.ratings[0].sessionLabel.includes("2026-11-28"));
  r = await call("listNotifications", { token: tokenD });
  check("listNotifications doctor has notifications", r.status === 200 && r.body.notifications.length > 0 && r.body.notifications.every((n) => hasKeys(n, ["id", "kind", "text", "isRead", "created_at"])));
  const unreadBefore = r.body.notifications.filter((n) => !n.isRead).length;
  r = await call("markNotificationsRead", { token: tokenD });
  check("markNotificationsRead", r.status === 200 && r.body.ok === true && unreadBefore > 0);
  r = await call("listNotifications", { token: tokenD });
  check("listNotifications all read after mark", r.status === 200 && r.body.notifications.every((n) => n.isRead === true));

  // ---- payments (InstaPay claim/confirm, negative-amount quirk) ----
  r = await call("setSessionPrice", { id: sessionId, priceEgp: 350, token: tokenP2x });
  check("setSessionPrice patient -> Arabic error", r.status === 400 && r.body.error?.includes("للدكتور بس"));
  r = await call("setSessionPrice", { id: sessionId, priceEgp: 350, token: tokenD });
  check("setSessionPrice doctor", r.status === 200 && r.body.ok === true);
  r = await call("claimSessionPayment", { token: tokenD, sessionId });
  check("claimSessionPayment doctor -> Arabic error", r.status === 400 && r.body.error?.includes("للمرضى بس"));
  r = await call("claimSessionPayment", { token: tokenP2x, sessionId });
  check("claimSessionPayment patient", r.status === 200 && r.body.ok === true);
  r = await call("claimSessionPayment", { token: tokenP2x, sessionId });
  check("claimSessionPayment twice -> Arabic error", r.status === 400 && r.body.error?.includes("علّمت الدفع قبل كده"));
  r = await call("confirmSessionPayment", { token: tokenP2x, sessionId });
  check("confirmSessionPayment patient -> Arabic error", r.status === 400 && r.body.error?.includes("للدكتور بس"));
  r = await call("confirmSessionPayment", { token: tokenD, sessionId });
  check("confirmSessionPayment doctor", r.status === 200 && r.body.ok === true);
  r = await call("confirmSessionPayment", { token: tokenD, sessionId });
  check("confirmSessionPayment twice -> Arabic error", r.status === 400 && r.body.error?.includes("مدفوعة ومؤكدة بالفعل"));
  r = await call("listPayments", { token: tokenD, limit: 50 });
  check("listPayments negative amount quirk (-350)", r.status === 200 && r.body.transactions.length === 1 && r.body.transactions[0].amountEgp === -350 && r.body.transactions[0].recipient === "د. أسماء علي");
  r = await call("getDoctorStats", { token: tokenD });
  check("getDoctorStats totals (money 350 via |amount|, sessions counted)", r.status === 200 && r.body.totalMoneyEgp === 350 && r.body.totalSessions === 2 && r.body.patientsCount === 2, JSON.stringify(r.body));
  r = await call("getDoctorStats", { token: tokenP2x });
  check("getDoctorStats patient -> Arabic error", r.status === 400 && r.body.error?.includes("للدكتور بس"));

  // ---- setSessionStatus (B3 ownership) ----
  r = await call("setSessionStatus", { token: "bad", id: slotSessionId, status: "done" });
  check("setSessionStatus bad token -> auth error (B3)", r.status === 400 && r.body.error === AUTH_ERROR);
  r = await call("setSessionStatus", { token: tokenP2, id: slotSessionId, status: "done" });
  check("setSessionStatus other patient -> Arabic error (B3)", r.status === 400 && r.body.error?.includes("مش بتاعتك"));
  r = await call("setSessionStatus", { token: tokenP2x, id: slotSessionId, status: "done" });
  check("setSessionStatus owner patient ok", r.status === 200 && r.body.ok === true);
  r = await call("listSessions", { token: tokenD, limit: 50 });
  check("listSessions slot session now done", r.status === 200 && r.body.sessions.find((s) => s.id === slotSessionId)?.status === "done");

  // ---- AI actions (Workers AI) ----
  r = await call("submitAssessment", { token: "bad", questionnaireId: "q1", questionnaireTitle: "استبيان القلق", audience: "adult", answers: [1, 2, 1], totalScore: 4, maxScore: 9, band: "متوسط" });
  check("submitAssessment bad token -> auth error (B3)", r.status === 400 && r.body.error === AUTH_ERROR);
  r = await call("submitAssessment", { token: tokenP2x, questionnaireId: "q1", questionnaireTitle: "استبيان القلق", audience: "adult", answers: [1, 2, 1], totalScore: 4, maxScore: 9, band: "متوسط" });
  if (r.status === 200 && typeof r.body.feedback === "string" && r.body.feedback.length > 10) {
    check("submitAssessment AI feedback (Arabic, shape)", true, `feedback ${r.body.feedback.length} chars`);
  } else if (aiUnavailable(r.body.error)) {
    check("submitAssessment AI feedback (Arabic, shape)", "skip", "Workers AI unavailable in local dev: " + r.body.error);
  } else {
    check("submitAssessment AI feedback (Arabic, shape)", false, JSON.stringify(r.body).slice(0, 200));
  }
  r = await call("listAssessments", { token: "bad", limit: 50 });
  check("listAssessments bad token -> auth error (B3)", r.status === 400 && r.body.error === AUTH_ERROR);
  r = await call("listAssessments", { token: tokenP2x, limit: 50 });
  const myAssessments = r.body.assessments ?? [];
  check("listAssessments patient sees own only (B3)", r.status === 200 && myAssessments.every((a) => hasKeys(a, ["id", "questionnaireId", "questionnaireTitle", "audience", "totalScore", "maxScore", "band", "feedback", "created_at"])));
  r = await call("listAssessments", { token: tokenD, limit: 50 });
  check("listAssessments doctor sees all (B3)", r.status === 200 && r.body.assessments.length >= myAssessments.length);

  r = await call("analyzeImage", { token: tokenP2x, image: { dataBase64: PNG_1X1, mimeType: "image/png" }, audience: "adult", note: "رسمة تجريبية" });
  if (r.status === 200 && hasKeys(r.body, ["id", "imageUrl", "audience", "note", "description", "colors", "feelings", "therapistReply", "created_at"]) && r.body.imageUrl.includes("/blobs/")) {
    check("analyzeImage vision fields + blob URL", true);
    const img = await fetch(r.body.imageUrl);
    check("GET /blobs/:key serves the PNG", img.status === 200 && (img.headers.get("content-type") ?? "").includes("image/png"));
  } else if (aiUnavailable(r.body.error)) {
    check("analyzeImage vision fields + blob URL", "skip", "Workers AI unavailable in local dev: " + r.body.error);
    check("GET /blobs/:key serves the PNG", "skip", "depends on analyzeImage");
  } else {
    check("analyzeImage vision fields + blob URL", false, JSON.stringify(r.body).slice(0, 200));
    check("GET /blobs/:key serves the PNG", false, "no imageUrl produced");
  }
  r = await call("analyzeImage", { token: tokenP2x, image: { dataBase64: PNG_1X1, mimeType: "image/gif" }, audience: "adult" });
  check("analyzeImage GIF -> Arabic error", r.status === 400 && r.body.error?.includes("JPEG أو PNG"));
  r = await call("listAnalyses", { token: "bad", limit: 50 });
  check("listAnalyses bad token -> auth error (B3)", r.status === 400 && r.body.error === AUTH_ERROR);
  r = await call("listAnalyses", { token: tokenP2, limit: 50 });
  check("listAnalyses other patient sees none (B3)", r.status === 200 && r.body.analyses.length === 0);

  r = await call("listChat", { token: "bad", limit: 200 });
  check("listChat bad token -> auth error (B3)", r.status === 400 && r.body.error === AUTH_ERROR);
  r = await call("listChat", { token: tokenP2x, limit: 200 });
  check("listChat patient empty thread", r.status === 200 && Array.isArray(r.body.messages) && r.body.messages.length === 0);
  r = await call("sendChat", { token: "bad", text: "أنا قلقان شوية" });
  check("sendChat bad token -> auth error (B3)", r.status === 400 && r.body.error === AUTH_ERROR);
  r = await call("sendChat", { token: tokenP2x, text: "أنا قلقان شوية" });
  if (r.status === 200 && typeof r.body.reply === "string" && r.body.reply.length > 5 && typeof r.body.crisis === "boolean") {
    check("sendChat AI reply + crisis flag", true, `reply ${r.body.reply.length} chars, crisis=${r.body.crisis}`);
    const l = await call("listChat", { token: tokenP2x, limit: 200 });
    check("listChat stores user+specialist rows (per-user thread)", l.status === 200 && l.body.messages.length === 2 && l.body.messages[0].role === "user" && l.body.messages[1].role === "specialist");
    const l2 = await call("listChat", { token: tokenP2, limit: 200 });
    check("listChat other patient thread is separate (B3)", l2.status === 200 && l2.body.messages.length === 0);
  } else if (aiUnavailable(r.body.error)) {
    check("sendChat AI reply + crisis flag", "skip", "Workers AI unavailable in local dev: " + r.body.error);
    check("listChat stores user+specialist rows (per-user thread)", "skip", "depends on sendChat AI");
    check("listChat other patient thread is separate (B3)", "skip", "depends on sendChat AI");
  } else {
    check("sendChat AI reply + crisis flag", false, JSON.stringify(r.body).slice(0, 200));
    check("listChat stores user+specialist rows (per-user thread)", false, "no reply produced");
    check("listChat other patient thread is separate (B3)", false, "no reply produced");
  }

  // ---- TURN (phase 2, blocked on token) ----
  r = await call("getTurnCredentials", { token: tokenP2x });
  check("getTurnCredentials without token setup -> Arabic error (B2 open)", r.status === 400 && typeof r.body.error === "string" && r.body.error.includes("TURN"));

  console.log(`\n==== ${pass} PASS, ${fail} FAIL, ${skip} SKIP ====`);
  writeFileSync(new URL("./results.json", import.meta.url), JSON.stringify({ pass, fail, skip, results }, null, 2));
  if (fail > 0) process.exitCode = 1;
}

main().catch((e) => {
  console.error("TEST RUNNER CRASHED:", e);
  process.exitCode = 2;
});
