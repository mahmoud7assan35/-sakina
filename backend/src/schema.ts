// Drizzle schema for the mental-health support app.
//
// Tables:
//   assessments     — one row per completed questionnaire (answers + score + AI feedback)
//   image_analyses  — one row per uploaded drawing/photo analysis (image in blobs)
//   chat_messages   — the supportive chat thread with the specialist
//   sessions        — booked voice/video/chat sessions (paymentClaimed = the
//                     patient marked a real InstaPay transfer; paid = the
//                     doctor confirmed receipt)
//   transactions    — confirmed session payments (money the doctor received)
//   calls           — real internet calls between doctor and patient
//                     (WebRTC; call_signals relays the SDP/ICE setup)
//   mood_logs       — one row per patient per day with their mood (1-5)
//   journal_entries — the patient's private diary entries
//   session_reminders — one row per session once its 1-hour reminder fired

import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const assessments = sqliteTable("assessments", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  questionnaireId: text("questionnaire_id").notNull(),
  questionnaireTitle: text("questionnaire_title").notNull(),
  audience: text("audience", { enum: ["adult", "child", "family"] }).notNull(),
  answersJson: text("answers_json").notNull(),
  totalScore: integer("total_score").notNull(),
  maxScore: integer("max_score").notNull(),
  band: text("band").notNull(),
  feedback: text("feedback").notNull(),
  userId: integer("user_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const imageAnalyses = sqliteTable("image_analyses", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  blobKey: text("blob_key").notNull(),
  audience: text("audience", { enum: ["adult", "child"] }).notNull(),
  note: text("note").notNull().default(""),
  description: text("description").notNull(),
  colors: text("colors").notNull(),
  feelings: text("feelings").notNull(),
  therapistReply: text("therapist_reply").notNull(),
  // Manual doctor analysis (Mahmoud, 2026-11-26): the patient sends the
  // image to the doctor and she replies herself — no automatic AI analysis.
  // Images are stored inline (base64) because R2 is not enabled yet.
  imageData: text("image_data"),
  mimeType: text("mime_type"),
  status: text("status", { enum: ["pending", "replied"] }).notNull().default("pending"),
  userId: integer("user_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Allowlist for doctor registration (Mahmoud, 2026-11-26): only the emails
// in this table may register as doctor, so no random person can sign up as
// a doctor and see patients' data.
export const allowedDoctors = sqliteTable("allowed_doctors", {
  email: text("email").primaryKey(),
});

export const chatMessages = sqliteTable("chat_messages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  role: text("role", { enum: ["user", "specialist"] }).notNull(),
  text: text("text").notNull(),
  userId: integer("user_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const sessions = sqliteTable("sessions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  audience: text("audience", { enum: ["adult", "child", "family"] }).notNull(),
  kind: text("kind", { enum: ["video", "voice", "chat"] }).notNull(),
  date: text("date").notNull(),
  time: text("time").notNull(),
  durationMin: integer("duration_min").notNull(),
  priceEgp: real("price_egp").notNull(),
  status: text("status", {
    enum: ["upcoming", "done", "cancelled", "approved", "ignored"],
  })
    .notNull()
    .default("upcoming"),
  paid: integer("paid", { mode: "boolean" }).notNull().default(false),
  paymentClaimed: integer("payment_claimed", { mode: "boolean" }).notNull().default(false),
  patientId: integer("patient_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const transactions = sqliteTable("transactions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", { enum: ["transfer_out", "session_payment", "topup"] }).notNull(),
  title: text("title").notNull(),
  recipient: text("recipient").notNull().default(""),
  amountEgp: real("amount_egp").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const wallet = sqliteTable("wallet", {
  id: integer("id").primaryKey(),
  balanceEgp: real("balance_egp").notNull().default(0),
});

export const users = sqliteTable("users", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  role: text("role", { enum: ["doctor", "patient"] }).notNull(),
  // Profile photo (Mahmoud, 2026-11-26): stored inline as a data URI
  // (downscaled by the client), like manual image analyses — no R2 yet.
  photo: text("photo"),
  // Online presence (Mahmoud, 2026-11-28): last heartbeat from the app
  // (ISO UTC timestamp). The client sends a heartbeat every ~30s; the
  // other side shows a green dot when this is within the last 90s.
  lastSeenAt: text("last_seen_at"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const authTokens = sqliteTable("auth_tokens", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  token: text("token").notNull().unique(),
  userId: integer("user_id").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const directMessages = sqliteTable("direct_messages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  senderId: integer("sender_id").notNull(),
  receiverId: integer("receiver_id").notNull(),
  text: text("text").notNull(),
  // Read receipts (Mahmoud, 2026-11-28): ISO UTC timestamp when the
  // receiver saw the message; null = unseen (single ✓, else double ✓✓).
  seenAt: text("seen_at"),
  // Voice notes (Mahmoud, 2026-11-28): kind "text" (default) or "voice".
  // Voice audio is stored inline as raw base64 (like manual images — no
  // R2 yet), with its mime type and duration in seconds.
  kind: text("kind").notNull().default("text"),
  audioData: text("audio_data"),
  audioMime: text("audio_mime"),
  audioDurationSec: integer("audio_duration_sec"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const doctorSlots = sqliteTable("doctor_slots", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  doctorId: integer("doctor_id").notNull(),
  date: text("date").notNull(),
  time: text("time").notNull(),
  kind: text("kind", { enum: ["video", "voice", "chat"] }).notNull().default("video"),
  priceEgp: real("price_egp").notNull(),
  booked: integer("booked", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const sessionNotes = sqliteTable("session_notes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sessionId: integer("session_id").notNull(),
  doctorId: integer("doctor_id").notNull(),
  note: text("note").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const notifications = sqliteTable("notifications", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  targetRole: text("target_role", { enum: ["doctor", "patient"] }).notNull(),
  kind: text("kind").notNull().default("info"),
  text: text("text").notNull(),
  isRead: integer("is_read", { mode: "boolean" }).notNull().default(false),
  // Tappable notifications (Mahmoud, 2026-11-26): who did it and what to
  // open when the doctor taps the row — patientId is the patient behind
  // the event, refType/refId point at the record (session, image, ...).
  patientId: integer("patient_id"),
  refType: text("ref_type"),
  refId: integer("ref_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const calls = sqliteTable("calls", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  callerId: integer("caller_id").notNull(),
  calleeId: integer("callee_id").notNull(),
  kind: text("kind", { enum: ["video", "voice"] }).notNull(),
  sessionId: integer("session_id"),
  status: text("status", {
    enum: ["ringing", "active", "ended", "declined", "missed"],
  })
    .notNull()
    .default("ringing"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const callSignals = sqliteTable("call_signals", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  callId: integer("call_id").notNull(),
  senderId: integer("sender_id").notNull(),
  kind: text("kind", { enum: ["offer", "answer", "ice"] }).notNull(),
  payload: text("payload").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const ratings = sqliteTable("ratings", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  patientId: integer("patient_id").notNull(),
  patientName: text("patient_name").notNull(),
  stars: integer("stars").notNull(),
  comment: text("comment").notNull().default(""),
  sessionId: integer("session_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const moodLogs = sqliteTable("mood_logs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull(),
  date: text("date").notNull(),
  mood: integer("mood").notNull(),
  note: text("note").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const journalEntries = sqliteTable("journal_entries", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull(),
  text: text("text").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const sessionReminders = sqliteTable("session_reminders", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sessionId: integer("session_id").notNull().unique(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
