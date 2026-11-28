// Actions for the Sakina (سكينة) mental-health support app — Cloudflare
// Worker port of the ts-space server/src/actions.ts.
//
// Fidelity: same 45 action names, same Zod request/response schemas, same
// Arabic error strings, same quirks (bookSession price forced to 0,
// confirmSessionPayment stores a negative amount, getIncomingCall marks
// stale ringing calls missed, startCall force-ends other calls).
// Differences (approved / mechanical only):
//   * ctx.db / ctx.inference / ctx.blobs -> Env bindings (D1 / Workers AI / R2)
//   * ctx.invalidateQueries() dropped (Hatch-only; client invalidates itself)
//   * B3 (approved 2026-11-26): the 9 formerly unauthenticated actions now
//     require a login token and are per-user scoped — see B3-SCOPING.md.
//     bookSlot also stores patientId so listSessions scoping works.
//   * getTurnCredentials is a new phase-2 action (TURN fallback).

import { and, asc, desc, eq, gt, isNull, or } from "drizzle-orm";
import { z } from "zod";
import { hashPassword, isOnline, randomHex, requireUserError, toUserOut, userForToken, userOut, type UserRow } from "./auth";
import { blobUrl, putBlob } from "./blobs";
import type { Db } from "./db";
import type { Env } from "./env";
import { completeText, completeVision, transcribeAudio } from "./inference";
import * as schema from "./schema";
import { getTurnCredentials } from "./turn";

export interface Ctx {
  env: Env;
  db: Db;
  /** Request origin, used to build absolute blob URLs. */
  baseUrl: string;
}

/** Notification target: what the doctor opens when she taps the row. */
export interface NotificationRef {
  patientId?: number | null;
  refType?: string;
  refId?: number | null;
}

async function addNotification(
  ctx: Ctx,
  targetRole: "doctor" | "patient",
  kind: string,
  text: string,
  ref?: NotificationRef,
) {
  // Notifications are doctor-only (Mahmoud, 2026-11-26) — with ONE
  // exception (Mahmoud, 2026-11-26): the patient gets a notification when
  // the doctor decides on their session (approve/ignore/delete,
  // kind "session_decision"). Every other patient-targeted call (price,
  // reminder) is still dropped.
  if (targetRole !== "doctor" && kind !== "session_decision") return;
  try {
    await ctx.db.insert(schema.notifications).values({
      targetRole,
      kind,
      text,
      patientId: ref?.patientId ?? null,
      refType: ref?.refType ?? null,
      refId: ref?.refId ?? null,
    });
  } catch {
    // التنبيهات إضافية — فشلها ميوقفش العملية الأساسية.
  }
}

const callOut = z.object({
  id: z.number(),
  kind: z.enum(["video", "voice"]),
  status: z.enum(["ringing", "active", "ended", "declined", "missed"]),
  peerId: z.number(),
  peerName: z.string(),
  peerLastSeenAt: z.string().nullable(),
  peerIsOnline: z.boolean(),
  isCaller: z.boolean(),
  sessionId: z.number().nullable(),
  created_at: z.string(),
});

const moodOut = z.object({
  id: z.number(),
  date: z.string(),
  mood: z.number(),
  note: z.string(),
});

async function toCallOut(
  ctx: Ctx,
  row: typeof schema.calls.$inferSelect,
  meId: number,
): Promise<z.infer<typeof callOut>> {
  const peerId = row.callerId === meId ? row.calleeId : row.callerId;
  const peers = await ctx.db.select().from(schema.users).where(eq(schema.users.id, peerId));
  const peer = peers[0];
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    peerId,
    peerName: peer?.name ?? "الطرف التاني",
    peerLastSeenAt: peer?.lastSeenAt ?? null,
    peerIsOnline: isOnline(peer?.lastSeenAt),
    isCaller: row.callerId === meId,
    sessionId: row.sessionId ?? null,
    created_at: row.createdAt.toISOString(),
  };
}

async function loadCallForUser(ctx: Ctx, callId: number, meId: number) {
  const rows = await ctx.db.select().from(schema.calls).where(eq(schema.calls.id, callId));
  const call = rows[0];
  if (!call) throw new Error("المكالمة دي مش موجودة.");
  if (call.callerId !== meId && call.calleeId !== meId) {
    throw new Error("المكالمة دي مش بتاعتك.");
  }
  return call;
}

const assessmentOut = z.object({
  id: z.number(),
  questionnaireId: z.string(),
  questionnaireTitle: z.string(),
  audience: z.enum(["adult", "child", "family"]),
  totalScore: z.number(),
  maxScore: z.number(),
  band: z.string(),
  feedback: z.string(),
  // Patient identity (mirror contract, 2026-11-26): the doctor's patient
  // file groups each questionnaire by its owner.
  patientId: z.number().nullable(),
  patientName: z.string(),
  created_at: z.string(),
});

const analysisOut = z.object({
  id: z.number(),
  imageUrl: z.string(),
  audience: z.enum(["adult", "child"]),
  note: z.string(),
  description: z.string(),
  colors: z.string(),
  feelings: z.string(),
  therapistReply: z.string(),
  // Manual doctor analysis (Mahmoud, 2026-11-26): status is "pending"
  // until the doctor writes her own reply; "inline" means the image bytes
  // are stored in D1 (no R2 yet) and must be fetched via getAnalysisImage.
  status: z.enum(["pending", "replied"]),
  patientId: z.number().nullable(),
  patientName: z.string(),
  inline: z.boolean(),
  created_at: z.string(),
});

/** The doctor's own phone number (InstaPay / Vodafone Cash number). Used
 * to verify a password reset when the doctor forgets her password. */
const DOCTOR_PHONE_DIGITS = "01097528219";

function normalizePhoneDigits(p: string): string {
  // Arabic-Indic digits (٠١٢٣٤٥٦٧٨٩) and Eastern Arabic digits (۰۱۲۳۴۵۶۷۸۹)
  // are what an Arabic keyboard types — JS \d does not match them, so
  // convert them to ASCII first or the number is stripped to nothing and
  // the reset is rejected (Mahmoud, 2026-11-26: forgot-password failed).
  const arabicIndic = "٠١٢٣٤٥٦٧٨٩";
  const easternArabic = "۰۱۲۳۴۵۶۷۸۹";
  let converted = "";
  for (const ch of p) {
    const ai = arabicIndic.indexOf(ch);
    if (ai >= 0) {
      converted += String(ai);
      continue;
    }
    const ea = easternArabic.indexOf(ch);
    if (ea >= 0) {
      converted += String(ea);
      continue;
    }
    converted += ch;
  }
  const d = converted.replace(/\D/g, "");
  // Accept 01097528219, +201097528219, 201097528219.
  return d.startsWith("20") ? `0${d.slice(2)}` : d;
}

function toAnalysisOut(
  row: typeof schema.imageAnalyses.$inferSelect,
  patientName: string,
  baseUrl: string,
): z.infer<typeof analysisOut> {
  const inline = row.imageData !== null && row.imageData !== "";
  return {
    id: row.id,
    imageUrl: inline ? "" : blobUrl(baseUrl, row.blobKey),
    audience: row.audience,
    note: row.note,
    description: row.description,
    colors: row.colors,
    feelings: row.feelings,
    therapistReply: row.therapistReply,
    status: row.status,
    patientId: row.userId ?? null,
    patientName,
    inline,
    created_at: row.createdAt.toISOString(),
  };
}

const sessionOut = z.object({
  id: z.number(),
  audience: z.enum(["adult", "child", "family"]),
  kind: z.enum(["video", "voice", "chat"]),
  date: z.string(),
  time: z.string(),
  durationMin: z.number(),
  priceEgp: z.number(),
  status: z.enum(["upcoming", "done", "cancelled", "approved", "ignored"]),
  paid: z.boolean(),
  paymentClaimed: z.boolean(),
  // Patient identity (mirror contract, 2026-11-26): the doctor's patient
  // file groups each session by its owner.
  patientId: z.number().nullable(),
  patientName: z.string(),
  created_at: z.string(),
});

const transactionOut = z.object({
  id: z.number(),
  kind: z.enum(["transfer_out", "session_payment", "topup"]),
  title: z.string(),
  recipient: z.string(),
  amountEgp: z.number(),
  created_at: z.string(),
});

function toSessionOut(row: typeof schema.sessions.$inferSelect, patientName = "") {
  return {
    id: row.id,
    audience: row.audience,
    kind: row.kind,
    date: row.date,
    time: row.time,
    durationMin: row.durationMin,
    priceEgp: row.priceEgp,
    status: row.status,
    paid: row.paid,
    paymentClaimed: row.paymentClaimed,
    patientId: row.patientId ?? null,
    patientName,
    created_at: row.createdAt.toISOString(),
  };
}

/** Helper for B3 list scoping: doctor sees all rows, patient sees only their own. */
function isDoctor(me: UserRow): boolean {
  return me.role === "doctor";
}

export interface ActionDef {
  request: z.ZodType;
  response: z.ZodType;
  handler: (ctx: Ctx, args: any) => Promise<unknown>;
}

export const ACTIONS: Record<string, ActionDef> = {
  // ---------- Accounts (doctor / patient) ----------
  register: {
    request: z.object({
      name: z.string().trim().min(2).max(80),
      email: z.string().trim().min(3).max(120),
      password: z.string().min(6).max(100),
      role: z.enum(["doctor", "patient"]),
    }),
    response: z.object({ token: z.string(), user: userOut }),
    async handler(ctx, args) {
      const email = args.email.toLowerCase();
      if (!email.includes("@") || !email.includes(".")) {
        throw new Error("اكتب بريد إلكتروني صحيح.");
      }
      // Doctor lock (Mahmoud, 2026-11-26): only allowlisted emails may
      // register as doctor, so no random person can sign up as a doctor
      // and see patients' data. Anyone else registers as a patient only.
      if (args.role === "doctor") {
        const allowed = await ctx.db
          .select()
          .from(schema.allowedDoctors)
          .where(eq(schema.allowedDoctors.email, email));
        if (allowed.length === 0) {
          throw new Error("التسجيل كدكتور للمختصين المعتمدين بس — لو أنت الدكتورة تواصلي مع صاحب التطبيق، أو سجّلي كمريضة.");
        }
      }
      const existing = await ctx.db.select().from(schema.users).where(eq(schema.users.email, email));
      if (existing.length > 0) throw new Error("البريد ده مسجل قبل كده — جرّب تسجيل الدخول.");
      const salt = randomHex(16);
      const hash = await hashPassword(args.password, salt);
      const inserted = await ctx.db
        .insert(schema.users)
        .values({ name: args.name, email, passwordHash: `${salt}:${hash}`, role: args.role })
        .returning();
      const user = inserted[0];
      if (!user) throw new Error("register: insert returned no rows");
      const token = randomHex(32);
      await ctx.db.insert(schema.authTokens).values({ token, userId: user.id });
      // Everything the patient does goes to the doctor automatically
      // (Mahmoud, 2026-11-26): a new patient registration notifies her.
      if (user.role === "patient") {
        await addNotification(ctx, "doctor", "patient", `مريض جديد سجّل: ${user.name}.`, {
          patientId: user.id,
          refType: "patient",
          refId: user.id,
        });
      }
      return { token, user: toUserOut(user) };
    },
  },

  login: {
    request: z.object({
      email: z.string().trim().min(3).max(120),
      password: z.string().min(1).max(100),
    }),
    response: z.object({ token: z.string(), user: userOut }),
    async handler(ctx, args) {
      const email = args.email.toLowerCase();
      const rows = await ctx.db.select().from(schema.users).where(eq(schema.users.email, email));
      const user = rows[0];
      if (!user) throw new Error("مفيش حساب بالبريد ده — سجّل الأول.");
      const [salt = "", stored = ""] = user.passwordHash.split(":");
      const hash = await hashPassword(args.password, salt);
      if (hash !== stored) throw new Error("كلمة السر غلط — جرّب تاني.");
      const token = randomHex(32);
      await ctx.db.insert(schema.authTokens).values({ token, userId: user.id });
      return { token, user: toUserOut(user) };
    },
  },

  getMe: {
    request: z.object({ token: z.string().max(200).default("") }),
    response: z.object({ user: userOut.nullable() }),
    async handler(ctx, args) {
      const user = await userForToken(ctx.db, args.token);
      return { user: user ? toUserOut(user) : null };
    },
  },

  // ---------- Online presence (Mahmoud, 2026-11-28) ----------
  // The app calls this every ~30s while open. The other side sees a
  // green dot (Messenger-style, no text) when last_seen_at is within
  // the last 90 seconds — doctor sees it for patients, patients for her.
  heartbeat: {
    request: z.object({ token: z.string().min(1).max(200) }),
    response: z.object({ ok: z.literal(true), last_seen_at: z.string() }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const now = new Date().toISOString();
      await ctx.db
        .update(schema.users)
        .set({ lastSeenAt: now })
        .where(eq(schema.users.id, me.id));
      return { ok: true, last_seen_at: now };
    },
  },

  logout: {
    request: z.object({ token: z.string().max(200).default("") }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      if (args.token) {
        await ctx.db.delete(schema.authTokens).where(eq(schema.authTokens.token, args.token));
      }
      return { ok: true };
    },
  },

  // ---------- Password change / reset (in-app settings, Mahmoud 2026-11-26) ----------
  changePassword: {
    request: z.object({
      token: z.string().min(1).max(200),
      currentPassword: z.string().min(1).max(100),
      newPassword: z.string().min(6).max(100),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const [salt = "", stored = ""] = me.passwordHash.split(":");
      const hash = await hashPassword(args.currentPassword, salt);
      if (hash !== stored) throw new Error("كلمة السر الحالية غلط.");
      const newSalt = randomHex(16);
      const newHash = await hashPassword(args.newPassword, newSalt);
      await ctx.db
        .update(schema.users)
        .set({ passwordHash: `${newSalt}:${newHash}` })
        .where(eq(schema.users.id, me.id));
      return { ok: true };
    },
  },

  resetPassword: {
    request: z.object({
      email: z.string().trim().min(3).max(120),
      phone: z.string().trim().min(9).max(20),
      newPassword: z.string().min(6).max(100),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const email = args.email.toLowerCase();
      const rows = await ctx.db.select().from(schema.users).where(eq(schema.users.email, email));
      const user = rows[0];
      // Doctor-only reset, verified by the doctor's own phone number
      // (Mahmoud, 2026-11-26): no SMS service, the number itself is the
      // proof — only someone who knows the doctor's number can reset it.
      if (!user || user.role !== "doctor") {
        throw new Error("إعادة تعيين كلمة السر بالرقم متاحة لحساب الدكتورة بس.");
      }
      if (normalizePhoneDigits(args.phone) !== DOCTOR_PHONE_DIGITS) {
        throw new Error("رقم الدكتورة مش صحيح.");
      }
      const newSalt = randomHex(16);
      const newHash = await hashPassword(args.newPassword, newSalt);
      await ctx.db
        .update(schema.users)
        .set({ passwordHash: `${newSalt}:${newHash}` })
        .where(eq(schema.users.id, user.id));
      // Log the doctor out everywhere so the old password stops working.
      await ctx.db.delete(schema.authTokens).where(eq(schema.authTokens.userId, user.id));
      return { ok: true };
    },
  },

  // ---------- Profile (Mahmoud, 2026-11-26): name + photo, edit/delete.
  // Photo is stored inline as a data URI (downscaled by the client),
  // same as manual image analyses — no R2 yet.
  setProfilePhoto: {
    request: z.object({
      token: z.string().min(1).max(200),
      image: z.object({ dataBase64: z.string().min(1).max(3000000), mimeType: z.string() }),
    }),
    response: z.object({ user: userOut }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const photo = `data:${args.image.mimeType};base64,${args.image.dataBase64}`;
      const updated = await ctx.db
        .update(schema.users)
        .set({ photo })
        .where(eq(schema.users.id, me.id))
        .returning();
      const fresh = updated[0];
      if (!fresh) throw new Error("تعذّر حفظ الصورة.");
      if (me.role === "patient") {
        await addNotification(ctx, "doctor", "profile", `${me.name} غيّر صورة البروفايل بتاعته.`, {
          patientId: me.id,
          refType: "patient",
          refId: me.id,
        });
      }
      return { user: toUserOut(fresh) };
    },
  },

  deleteProfilePhoto: {
    request: z.object({ token: z.string().min(1).max(200) }),
    response: z.object({ user: userOut }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const updated = await ctx.db
        .update(schema.users)
        .set({ photo: "" })
        .where(eq(schema.users.id, me.id))
        .returning();
      const fresh = updated[0];
      if (!fresh) throw new Error("تعذّر حذف الصورة.");
      if (me.role === "patient") {
        await addNotification(ctx, "doctor", "profile", `${me.name} حذف صورة البروفايل بتاعته.`, {
          patientId: me.id,
          refType: "patient",
          refId: me.id,
        });
      }
      return { user: toUserOut(fresh) };
    },
  },

  updateProfile: {
    request: z.object({
      token: z.string().min(1).max(200),
      name: z.string().trim().min(2).max(80),
    }),
    response: z.object({ user: userOut }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const updated = await ctx.db
        .update(schema.users)
        .set({ name: args.name })
        .where(eq(schema.users.id, me.id))
        .returning();
      const fresh = updated[0];
      if (!fresh) throw new Error("تعذّر حفظ الاسم.");
      if (me.role === "patient") {
        await addNotification(ctx, "doctor", "profile", `${me.name} غيّر اسمه إلى «${args.name}».`, {
          patientId: me.id,
          refType: "patient",
          refId: me.id,
        });
      }
      return { user: toUserOut(fresh) };
    },
  },

  listDirectory: {
    request: z.object({ token: z.string().min(1).max(200) }),
    response: z.object({ users: z.array(userOut) }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const rows = await ctx.db.select().from(schema.users).orderBy(asc(schema.users.id));
      return { users: rows.filter((u) => u.id !== me.id).map(toUserOut) };
    },
  },

  listDirectMessages: {
    request: z.object({
      token: z.string().min(1).max(200),
      otherUserId: z.number().int().positive(),
    }),
    response: z.object({
      messages: z.array(
        z.object({
          id: z.number(),
          mine: z.boolean(),
          text: z.string(),
          created_at: z.string(),
          // Read receipts (Mahmoud, 2026-11-28): seen = the receiver saw
          // it (double ✓✓); false = unseen (single ✓).
          seen: z.boolean(),
          seen_at: z.string().nullable(),
          // Voice notes (Mahmoud, 2026-11-28): kind "text" or "voice";
          // audio is a data URI (or null), duration in seconds (or null).
          kind: z.enum(["text", "voice"]),
          audio: z.string().nullable(),
          duration: z.number().nullable(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const rows = await ctx.db
        .select()
        .from(schema.directMessages)
        .where(
          or(
            and(
              eq(schema.directMessages.senderId, me.id),
              eq(schema.directMessages.receiverId, args.otherUserId),
            ),
            and(
              eq(schema.directMessages.senderId, args.otherUserId),
              eq(schema.directMessages.receiverId, me.id),
            ),
          ),
        )
        .orderBy(asc(schema.directMessages.id))
        .limit(200);
      return {
        messages: rows.map((r) => ({
          id: r.id,
          mine: r.senderId === me.id,
          text: r.text,
          created_at: r.createdAt.toISOString(),
          seen: r.seenAt !== null,
          seen_at: r.seenAt ?? null,
          kind: r.kind === "voice" ? ("voice" as const) : ("text" as const),
          audio:
            r.kind === "voice" && r.audioData
              ? `data:${r.audioMime ?? "audio/webm"};base64,${r.audioData}`
              : null,
          duration: r.audioDurationSec ?? null,
        })),
      };
    },
  },

  // ---------- Read receipts (Mahmoud, 2026-11-28) ----------
  // WhatsApp-style: a sent message shows a single ✓ until the other side
  // opens the chat, then double ✓✓. The client calls this when the chat
  // with the peer is open (and on opening it).
  markRead: {
    request: z.object({
      token: z.string().min(1).max(200),
      otherUserId: z.number().int().positive(),
    }),
    response: z.object({ ok: z.literal(true), marked: z.number().int().min(0) }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const now = new Date().toISOString();
      const res = (await ctx.db
        .update(schema.directMessages)
        .set({ seenAt: now })
        .where(
          and(
            eq(schema.directMessages.senderId, args.otherUserId),
            eq(schema.directMessages.receiverId, me.id),
            isNull(schema.directMessages.seenAt),
          ),
        )) as unknown as { meta?: { changes?: number } };
      return { ok: true, marked: res.meta?.changes ?? 0 };
    },
  },

  sendDirectMessage: {
    request: z.object({
      token: z.string().min(1).max(200),
      receiverId: z.number().int().positive(),
      text: z.string().trim().min(1).max(2000),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const recv = await ctx.db.select().from(schema.users).where(eq(schema.users.id, args.receiverId));
      if (!recv[0]) throw new Error("المستخدم ده مش موجود.");
      if (recv[0].role === me.role) throw new Error("المحادثة المباشرة بتكون بين دكتور ومريض.");
      await ctx.db.insert(schema.directMessages).values({
        senderId: me.id,
        receiverId: args.receiverId,
        text: args.text,
      });
      await addNotification(ctx, recv[0].role, "message", `رسالة جديدة من ${me.name}: ${args.text.slice(0, 80)}`, {
        patientId: me.role === "patient" ? me.id : args.receiverId,
        refType: "chat",
        refId: me.role === "patient" ? me.id : args.receiverId,
      });
      return { ok: true };
    },
  },

  // ---------- Voice notes in direct chat (Mahmoud, 2026-11-28) ----------
  // Recorded audio message, both directions (patient <-> doctor). Audio is
  // stored inline as raw base64 in D1 (like manual images — no R2 yet).
  // Limits: 120 seconds max, 1,000,000 base64 chars (~750KB of audio).
  sendVoiceMessage: {
    request: z.object({
      token: z.string().min(1).max(200),
      receiverId: z.number().int().positive(),
      audio: z.object({
        dataBase64: z.string().min(1).max(1000000),
        mimeType: z.string().min(1).max(100),
        durationSec: z.number().int().min(1).max(120),
      }),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const recv = await ctx.db.select().from(schema.users).where(eq(schema.users.id, args.receiverId));
      if (!recv[0]) throw new Error("المستخدم ده مش موجود.");
      if (recv[0].role === me.role) throw new Error("المحادثة المباشرة بتكون بين دكتور ومريض.");
      if (!args.audio.mimeType.startsWith("audio/")) throw new Error("نوع الصوت غير مدعوم.");
      await ctx.db.insert(schema.directMessages).values({
        senderId: me.id,
        receiverId: args.receiverId,
        text: "",
        kind: "voice",
        audioData: args.audio.dataBase64,
        audioMime: args.audio.mimeType,
        audioDurationSec: args.audio.durationSec,
      });
      await addNotification(ctx, recv[0].role, "message", `رسالة صوتية جديدة من ${me.name} (${args.audio.durationSec} ثانية).`, {
        patientId: me.role === "patient" ? me.id : args.receiverId,
        refType: "chat",
        refId: me.role === "patient" ? me.id : args.receiverId,
      });
      return { ok: true };
    },
  },

  // ---------- Real internet calls (WebRTC signaling) ----------
  startCall: {
    request: z.object({
      token: z.string().min(1).max(200),
      calleeId: z.number().int().positive(),
      kind: z.enum(["video", "voice"]),
      sessionId: z.number().int().positive().optional(),
    }),
    response: z.object({ call: callOut }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const recv = await ctx.db.select().from(schema.users).where(eq(schema.users.id, args.calleeId));
      const callee = recv[0];
      if (!callee) throw new Error("المستخدم ده مش موجود.");
      if (callee.role === me.role) throw new Error("المكالمات بتكون بين دكتور ومريض.");
      const now = new Date();
      await ctx.db
        .update(schema.calls)
        .set({ status: "ended", updatedAt: now })
        .where(
          and(
            or(eq(schema.calls.callerId, me.id), eq(schema.calls.calleeId, me.id)),
            or(eq(schema.calls.status, "ringing"), eq(schema.calls.status, "active")),
          ),
        );
      const inserted = await ctx.db
        .insert(schema.calls)
        .values({
          callerId: me.id,
          calleeId: callee.id,
          kind: args.kind,
          sessionId: args.sessionId ?? null,
          status: "ringing",
        })
        .returning();
      const row = inserted[0];
      if (!row) throw new Error("startCall: insert returned no rows");
      await addNotification(
        ctx,
        callee.role,
        "call",
        `${me.name} بيتصل بيك دلوقتي (${args.kind === "video" ? "مكالمة فيديو" : "مكالمة صوتية"}) — افتح التطبيق للرد.`,
        {
          patientId: me.role === "patient" ? me.id : callee.id,
          refType: "call",
          refId: row.id,
        },
      );
      return { call: await toCallOut(ctx, row, me.id) };
    },
  },

  getIncomingCall: {
    request: z.object({ token: z.string().min(1).max(200) }),
    response: z.object({ call: callOut.nullable() }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const rows = await ctx.db
        .select()
        .from(schema.calls)
        .where(and(eq(schema.calls.calleeId, me.id), eq(schema.calls.status, "ringing")))
        .orderBy(desc(schema.calls.id))
        .limit(5);
      let fresh: (typeof rows)[number] | undefined;
      for (const r of rows) {
        if (Date.now() - r.createdAt.getTime() < 120_000) {
          if (!fresh) fresh = r;
        } else {
          await ctx.db
            .update(schema.calls)
            .set({ status: "missed", updatedAt: new Date() })
            .where(eq(schema.calls.id, r.id));
        }
      }
      return { call: fresh ? await toCallOut(ctx, fresh, me.id) : null };
    },
  },

  getCallState: {
    request: z.object({ token: z.string().min(1).max(200), callId: z.number().int().positive() }),
    response: z.object({ call: callOut }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const call = await loadCallForUser(ctx, args.callId, me.id);
      return { call: await toCallOut(ctx, call, me.id) };
    },
  },

  answerCall: {
    request: z.object({ token: z.string().min(1).max(200), callId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const call = await loadCallForUser(ctx, args.callId, me.id);
      if (call.calleeId !== me.id) throw new Error("الرد على المكالمة للي جاياله المكالمة بس.");
      if (call.status !== "ringing") throw new Error("المكالمة دي مبقتش بترن.");
      await ctx.db
        .update(schema.calls)
        .set({ status: "active", updatedAt: new Date() })
        .where(eq(schema.calls.id, call.id));
      return { ok: true };
    },
  },

  endCall: {
    request: z.object({ token: z.string().min(1).max(200), callId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const call = await loadCallForUser(ctx, args.callId, me.id);
      const next =
        call.status === "ringing" && call.calleeId === me.id ? "declined" : "ended";
      if (call.status === "ringing" || call.status === "active") {
        await ctx.db
          .update(schema.calls)
          .set({ status: next, updatedAt: new Date() })
          .where(eq(schema.calls.id, call.id));
        // Everything the patient does notifies the doctor (Mahmoud,
        // 2026-11-26): a declined or ended call from the patient.
        if (me.role === "patient") {
          const other = await ctx.db.select().from(schema.users).where(eq(schema.users.id, call.callerId === me.id ? call.calleeId : call.callerId));
          if (other[0]?.role === "doctor") {
            await addNotification(
              ctx,
              "doctor",
              "call",
              next === "declined"
                ? `${me.name} رفض المكالمة (${call.kind === "video" ? "فيديو" : "صوتية"}).`
                : `${me.name} أنهى المكالمة (${call.kind === "video" ? "فيديو" : "صوتية"}).`,
              { patientId: me.id, refType: "call", refId: call.id },
            );
          }
        }
      }
      return { ok: true };
    },
  },

  sendSignal: {
    request: z.object({
      token: z.string().min(1).max(200),
      callId: z.number().int().positive(),
      kind: z.enum(["offer", "answer", "ice"]),
      payload: z.string().min(1).max(30000),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const call = await loadCallForUser(ctx, args.callId, me.id);
      if (call.status !== "ringing" && call.status !== "active") {
        throw new Error("المكالمة دي انتهت.");
      }
      await ctx.db.insert(schema.callSignals).values({
        callId: call.id,
        senderId: me.id,
        kind: args.kind,
        payload: args.payload,
      });
      return { ok: true };
    },
  },

  pollSignals: {
    request: z.object({
      token: z.string().min(1).max(200),
      callId: z.number().int().positive(),
      afterId: z.number().int().min(0).default(0),
    }),
    response: z.object({
      signals: z.array(
        z.object({ id: z.number(), kind: z.enum(["offer", "answer", "ice"]), payload: z.string() }),
      ),
      status: z.enum(["ringing", "active", "ended", "declined", "missed"]),
    }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const call = await loadCallForUser(ctx, args.callId, me.id);
      const rows = await ctx.db
        .select()
        .from(schema.callSignals)
        .where(
          and(
            eq(schema.callSignals.callId, call.id),
            gt(schema.callSignals.id, args.afterId),
          ),
        )
        .orderBy(asc(schema.callSignals.id))
        .limit(100);
      return {
        signals: rows
          .filter((r) => r.senderId !== me.id)
          .map((r) => ({ id: r.id, kind: r.kind, payload: r.payload })),
        status: call.status,
      };
    },
  },

  // ---------- Daily mood tracking ----------
  logMood: {
    request: z.object({
      token: z.string().min(1).max(200),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      mood: z.number().int().min(1).max(5),
      note: z.string().trim().max(300).default(""),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      if (me.role !== "patient") throw new Error("تسجيل المزاج للمرضى بس.");
      const existing = await ctx.db
        .select()
        .from(schema.moodLogs)
        .where(and(eq(schema.moodLogs.userId, me.id), eq(schema.moodLogs.date, args.date)));
      if (existing[0]) {
        await ctx.db
          .update(schema.moodLogs)
          .set({ mood: args.mood, note: args.note })
          .where(eq(schema.moodLogs.id, existing[0].id));
      } else {
        await ctx.db.insert(schema.moodLogs).values({
          userId: me.id,
          date: args.date,
          mood: args.mood,
          note: args.note,
        });
      }
      // Auto to the doctor (Mahmoud, 2026-11-26).
      await addNotification(ctx, "doctor", "mood", `مزاج جديد من ${me.name}: ${args.mood} من 5${args.note.trim() ? ` — «${args.note.trim().slice(0, 80)}»` : ""}.`, {
        patientId: me.id,
        refType: "mood",
      });
      return { ok: true };
    },
  },

  listMyMood: {
    request: z.object({ token: z.string().min(1).max(200), limit: z.number().int().positive().max(90).default(30) }),
    response: z.object({ entries: z.array(moodOut) }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const rows = await ctx.db
        .select()
        .from(schema.moodLogs)
        .where(eq(schema.moodLogs.userId, me.id))
        .orderBy(desc(schema.moodLogs.date))
        .limit(args.limit);
      return {
        entries: rows.map((r) => ({ id: r.id, date: r.date, mood: r.mood, note: r.note })),
      };
    },
  },

  listPatientMoods: {
    request: z.object({ token: z.string().min(1).max(200), limit: z.number().int().positive().max(200).default(60) }),
    response: z.object({
      entries: z.array(
        z.object({
          id: z.number(),
          patientId: z.number(),
          patientName: z.string(),
          date: z.string(),
          mood: z.number(),
          note: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      if (me.role !== "doctor") throw new Error("مزاج المرضى بيظهر للدكتور بس.");
      const rows = await ctx.db
        .select()
        .from(schema.moodLogs)
        .orderBy(desc(schema.moodLogs.id))
        .limit(args.limit);
      const pats = await ctx.db.select().from(schema.users).where(eq(schema.users.role, "patient"));
      const names = new Map(pats.map((p) => [p.id, p.name]));
      return {
        entries: rows.map((r) => ({
          id: r.id,
          patientId: r.userId,
          patientName: names.get(r.userId) ?? "مريض",
          date: r.date,
          mood: r.mood,
          note: r.note,
        })),
      };
    },
  },

  // ---------- Patient journal ----------
  addJournalEntry: {
    request: z.object({
      token: z.string().min(1).max(200),
      text: z.string().trim().min(1).max(3000),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const inserted = await ctx.db
        .insert(schema.journalEntries)
        .values({ userId: me.id, text: args.text })
        .returning();
      const entry = inserted[0];
      // Auto to the doctor (Mahmoud, 2026-11-26): the journal is shared
      // with the doctor, not private from her.
      await addNotification(ctx, "doctor", "journal", `مذكرة جديدة من ${me.name}: «${args.text.slice(0, 80)}».`, {
        patientId: me.id,
        refType: "journal",
        refId: entry?.id ?? null,
      });
      return { ok: true };
    },
  },

  // Doctor view of all patients' journal entries (Mahmoud, 2026-11-26).
  listPatientJournals: {
    request: z.object({ token: z.string().min(1).max(200), limit: z.number().int().positive().max(100).default(50) }),
    response: z.object({
      entries: z.array(
        z.object({
          id: z.number(),
          patientId: z.number(),
          patientName: z.string(),
          text: z.string(),
          created_at: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      if (me.role !== "doctor") throw new Error("مذكرات المرضى بتظهر للدكتور بس.");
      const rows = await ctx.db
        .select()
        .from(schema.journalEntries)
        .orderBy(desc(schema.journalEntries.id))
        .limit(args.limit);
      const pats = await ctx.db.select().from(schema.users).where(eq(schema.users.role, "patient"));
      const names = new Map(pats.map((p) => [p.id, p.name]));
      return {
        entries: rows.map((r) => ({
          id: r.id,
          patientId: r.userId,
          patientName: names.get(r.userId) ?? "مريض",
          text: r.text,
          created_at: r.createdAt.toISOString(),
        })),
      };
    },
  },

  listJournal: {
    request: z.object({ token: z.string().min(1).max(200), limit: z.number().int().positive().max(100).default(50) }),
    response: z.object({
      entries: z.array(z.object({ id: z.number(), text: z.string(), created_at: z.string() })),
    }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const rows = await ctx.db
        .select()
        .from(schema.journalEntries)
        .where(eq(schema.journalEntries.userId, me.id))
        .orderBy(desc(schema.journalEntries.id))
        .limit(args.limit);
      return {
        entries: rows.map((r) => ({ id: r.id, text: r.text, created_at: r.createdAt.toISOString() })),
      };
    },
  },

  deleteJournalEntry: {
    request: z.object({ token: z.string().min(1).max(200), id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const rows = await ctx.db
        .select()
        .from(schema.journalEntries)
        .where(eq(schema.journalEntries.id, args.id));
      if (!rows[0] || rows[0].userId !== me.id) throw new Error("المذكرة دي مش موجودة.");
      await ctx.db.delete(schema.journalEntries).where(eq(schema.journalEntries.id, args.id));
      // Everything the patient does notifies the doctor (Mahmoud, 2026-11-26).
      if (me.role === "patient") {
        await addNotification(ctx, "doctor", "journal", `${me.name} حذف مذكرة من مذكراته.`, {
          patientId: me.id,
          refType: "journal",
        });
      }
      return { ok: true };
    },
  },

  // ---------- Session reminder (one hour before) ----------
  createSessionReminder: {
    request: z.object({
      token: z.string().min(1).max(200),
      sessionId: z.number().int().positive(),
    }),
    response: z.object({ ok: z.literal(true), created: z.boolean() }),
    async handler(ctx, args): Promise<{ ok: true; created: boolean }> {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const rows = await ctx.db.select().from(schema.sessions).where(eq(schema.sessions.id, args.sessionId));
      const session = rows[0];
      if (!session) throw new Error("الجلسة غير موجودة.");
      // Approved sessions still get reminders (they are the confirmed ones).
      if (session.status !== "upcoming" && session.status !== "approved") return { ok: true, created: false };
      const existing = await ctx.db
        .select()
        .from(schema.sessionReminders)
        .where(eq(schema.sessionReminders.sessionId, session.id));
      if (existing[0]) return { ok: true, created: false };
      await ctx.db.insert(schema.sessionReminders).values({ sessionId: session.id });
      const kindLabel =
        session.kind === "video" ? "فيديو" : session.kind === "voice" ? "صوتية" : "محادثة";
      await addNotification(
        ctx,
        "patient",
        "reminder",
        `تذكير: جلستك (${kindLabel}) يوم ${session.date} الساعة ${session.time} فاضل عليها أقل من ساعة — جهّز نفسك ومكان هادي.`,
        { patientId: session.patientId ?? null, refType: "session", refId: session.id },
      );
      await addNotification(
        ctx,
        "doctor",
        "reminder",
        `تذكير: عندك جلسة (${kindLabel}) يوم ${session.date} الساعة ${session.time} فاضل عليها أقل من ساعة.`,
        { patientId: session.patientId ?? null, refType: "session", refId: session.id },
      );
      return { ok: true, created: true };
    },
  },

  getDoctorStats: {
    request: z.object({ token: z.string().min(1).max(200) }),
    response: z.object({
      totalMoneyEgp: z.number(),
      totalSessions: z.number(),
      doneSessions: z.number(),
      cancelledSessions: z.number(),
      upcomingSessions: z.number(),
      approvedSessions: z.number(),
      ignoredSessions: z.number(),
      patientsCount: z.number(),
    }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      if (me.role !== "doctor") throw new Error("الإحصائيات دي للدكتور بس.");
      const sess = await ctx.db.select().from(schema.sessions);
      const txs = await ctx.db
        .select()
        .from(schema.transactions)
        .where(eq(schema.transactions.kind, "session_payment"));
      const pats = await ctx.db
        .select()
        .from(schema.users)
        .where(eq(schema.users.role, "patient"));
      return {
        totalMoneyEgp: Math.round(txs.reduce((sum, t) => sum + Math.abs(t.amountEgp), 0) * 100) / 100,
        totalSessions: sess.length,
        doneSessions: sess.filter((s) => s.status === "done").length,
        cancelledSessions: sess.filter((s) => s.status === "cancelled").length,
        upcomingSessions: sess.filter((s) => s.status === "upcoming").length,
        approvedSessions: sess.filter((s) => s.status === "approved").length,
        ignoredSessions: sess.filter((s) => s.status === "ignored").length,
        patientsCount: pats.length,
      };
    },
  },

  // ---------- Doctor slots, notes, ratings, notifications ----------
  addSlot: {
    request: z.object({
      token: z.string().min(1).max(200),
      date: z.string().min(4).max(20),
      time: z.string().min(4).max(10),
      kind: z.enum(["video", "voice", "chat"]),
      priceEgp: z.number().positive().max(50000),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      if (me.role !== "doctor") throw new Error("إضافة المواعيد للدكتور بس.");
      await ctx.db.insert(schema.doctorSlots).values({
        doctorId: me.id,
        date: args.date,
        time: args.time,
        kind: args.kind,
        priceEgp: args.priceEgp,
        booked: false,
      });
      return { ok: true };
    },
  },

  listSlots: {
    request: z.object({ token: z.string().min(1).max(200) }),
    response: z.object({
      slots: z.array(
        z.object({
          id: z.number(),
          doctorId: z.number(),
          doctorName: z.string(),
          date: z.string(),
          time: z.string(),
          kind: z.enum(["video", "voice", "chat"]),
          priceEgp: z.number(),
          booked: z.boolean(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const rows = await ctx.db.select().from(schema.doctorSlots).orderBy(desc(schema.doctorSlots.id)).limit(100);
      const docs = await ctx.db.select().from(schema.users).where(eq(schema.users.role, "doctor"));
      const names = new Map(docs.map((d) => [d.id, d.name]));
      return {
        slots: rows.map((s) => ({
          id: s.id,
          doctorId: s.doctorId,
          doctorName: names.get(s.doctorId) ?? "الدكتور",
          date: s.date,
          time: s.time,
          kind: s.kind,
          priceEgp: s.priceEgp,
          booked: s.booked,
        })),
      };
    },
  },

  deleteSlot: {
    request: z.object({ token: z.string().min(1).max(200), id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      if (me.role !== "doctor") throw new Error("حذف المواعيد للدكتور بس.");
      const rows = await ctx.db.select().from(schema.doctorSlots).where(eq(schema.doctorSlots.id, args.id));
      const slot = rows[0];
      if (!slot) throw new Error("المعاد ده مش موجود.");
      if (slot.booked) throw new Error("المعاد ده محجوز، مينفعش يتحذف.");
      await ctx.db.delete(schema.doctorSlots).where(eq(schema.doctorSlots.id, args.id));
      return { ok: true };
    },
  },

  updateSlot: {
    request: z.object({
      token: z.string().min(1).max(200),
      id: z.number().int().positive(),
      date: z.string().min(4).max(20),
      time: z.string().min(4).max(10),
      kind: z.enum(["video", "voice", "chat"]),
      priceEgp: z.number().positive().max(50000),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      if (me.role !== "doctor") throw new Error("تعديل المواعيد للدكتور بس.");
      const rows = await ctx.db.select().from(schema.doctorSlots).where(eq(schema.doctorSlots.id, args.id));
      const slot = rows[0];
      if (!slot) throw new Error("المعاد ده مش موجود.");
      if (slot.doctorId !== me.id) throw new Error("المعاد ده مش بتاعك.");
      if (slot.booked) throw new Error("المعاد ده محجوز، مينفعش يتعدّل.");
      await ctx.db
        .update(schema.doctorSlots)
        .set({ date: args.date, time: args.time, kind: args.kind, priceEgp: args.priceEgp })
        .where(eq(schema.doctorSlots.id, args.id));
      return { ok: true };
    },
  },

  bookSlot: {
    request: z.object({
      token: z.string().min(1).max(200),
      slotId: z.number().int().positive(),
      audience: z.enum(["adult", "child", "family"]),
    }),
    response: sessionOut,
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      if (me.role !== "patient") throw new Error("حجز المواعيد للمرضى بس.");
      const rows = await ctx.db.select().from(schema.doctorSlots).where(eq(schema.doctorSlots.id, args.slotId));
      const slot = rows[0];
      if (!slot) throw new Error("المعاد ده مش موجود.");
      if (slot.booked) throw new Error("المعاد ده اتحجز خلاص — اختار معاد تاني.");
      await ctx.db.update(schema.doctorSlots).set({ booked: true }).where(eq(schema.doctorSlots.id, slot.id));
      const inserted = await ctx.db
        .insert(schema.sessions)
        .values({
          audience: args.audience,
          kind: slot.kind,
          date: slot.date,
          time: slot.time,
          durationMin: 45,
          priceEgp: slot.priceEgp,
          status: "upcoming",
          paid: false,
          // B3: record who booked, so listSessions can scope to the patient.
          patientId: me.id,
        })
        .returning();
      const row = inserted[0];
      if (!row) throw new Error("bookSlot: insert returned no rows");
      await addNotification(ctx, "doctor", "booking", `حجز جديد: ${me.name} حجز جلسة يوم ${slot.date} الساعة ${slot.time} بسعر ${slot.priceEgp} ج.م.`, {
        patientId: me.id,
        refType: "session",
        refId: row.id,
      });
      return toSessionOut(row, me.name);
    },
  },

  addSessionNote: {
    request: z.object({
      token: z.string().min(1).max(200),
      sessionId: z.number().int().positive(),
      note: z.string().trim().min(1).max(1000),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      if (me.role !== "doctor") throw new Error("ملاحظات الجلسات للدكتور بس.");
      await ctx.db.insert(schema.sessionNotes).values({
        sessionId: args.sessionId,
        doctorId: me.id,
        note: args.note,
      });
      return { ok: true };
    },
  },

  listSessionNotes: {
    request: z.object({
      token: z.string().min(1).max(200),
      sessionId: z.number().int().positive(),
    }),
    response: z.object({
      notes: z.array(z.object({ id: z.number(), note: z.string(), created_at: z.string() })),
    }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const rows = await ctx.db
        .select()
        .from(schema.sessionNotes)
        .where(eq(schema.sessionNotes.sessionId, args.sessionId))
        .orderBy(desc(schema.sessionNotes.id))
        .limit(50);
      return {
        notes: rows.map((r) => ({ id: r.id, note: r.note, created_at: r.createdAt.toISOString() })),
      };
    },
  },

  updateSessionNote: {
    request: z.object({
      token: z.string().min(1).max(200),
      id: z.number().int().positive(),
      note: z.string().trim().min(1).max(1000),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      if (me.role !== "doctor") throw new Error("ملاحظات الجلسات للدكتور بس.");
      const rows = await ctx.db.select().from(schema.sessionNotes).where(eq(schema.sessionNotes.id, args.id));
      const row = rows[0];
      if (!row) throw new Error("الملاحظة دي مش موجودة.");
      if (row.doctorId !== me.id) throw new Error("الملاحظة دي مش بتاعتك.");
      await ctx.db
        .update(schema.sessionNotes)
        .set({ note: args.note })
        .where(eq(schema.sessionNotes.id, args.id));
      return { ok: true };
    },
  },

  deleteSessionNote: {
    request: z.object({ token: z.string().min(1).max(200), id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      if (me.role !== "doctor") throw new Error("ملاحظات الجلسات للدكتور بس.");
      const rows = await ctx.db.select().from(schema.sessionNotes).where(eq(schema.sessionNotes.id, args.id));
      const row = rows[0];
      if (!row) throw new Error("الملاحظة دي مش موجودة.");
      if (row.doctorId !== me.id) throw new Error("الملاحظة دي مش بتاعتك.");
      await ctx.db.delete(schema.sessionNotes).where(eq(schema.sessionNotes.id, args.id));
      return { ok: true };
    },
  },

  addRating: {
    request: z.object({
      token: z.string().min(1).max(200),
      stars: z.number().int().min(1).max(5),
      comment: z.string().trim().max(500).default(""),
      sessionId: z.number().int().positive().optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      if (me.role !== "patient") throw new Error("التقييم للمرضى بس.");
      let sessionLabel = "";
      if (args.sessionId) {
        const srows = await ctx.db
          .select()
          .from(schema.sessions)
          .where(eq(schema.sessions.id, args.sessionId));
        const session = srows[0];
        if (!session) throw new Error("الجلسة غير موجودة.");
        const already = await ctx.db
          .select()
          .from(schema.ratings)
          .where(
            and(
              eq(schema.ratings.patientId, me.id),
              eq(schema.ratings.sessionId, args.sessionId),
            ),
          );
        if (already[0]) throw new Error("قيّمت الجلسة دي قبل كده.");
        sessionLabel = ` عن جلسة ${session.date} الساعة ${session.time}`;
      }
      await ctx.db.insert(schema.ratings).values({
        patientId: me.id,
        patientName: me.name,
        stars: args.stars,
        comment: args.comment,
        sessionId: args.sessionId ?? null,
      });
      await addNotification(ctx, "doctor", "rating", `تقييم جديد: ${me.name} قيّمك ${args.stars} من 5 نجوم${sessionLabel}.`, {
        patientId: me.id,
        refType: "rating",
      });
      return { ok: true };
    },
  },

  listRatings: {
    request: z.object({ token: z.string().min(1).max(200) }),
    response: z.object({
      ratings: z.array(
        z.object({
          id: z.number(),
          patientName: z.string(),
          stars: z.number(),
          comment: z.string(),
          sessionId: z.number().nullable(),
          sessionLabel: z.string(),
          created_at: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const rows = await ctx.db.select().from(schema.ratings).orderBy(desc(schema.ratings.id)).limit(50);
      const sess = await ctx.db.select().from(schema.sessions);
      const labels = new Map(
        sess.map((s) => [s.id, `جلسة ${s.date} الساعة ${s.time}`]),
      );
      return {
        ratings: rows.map((r) => ({
          id: r.id,
          patientName: r.patientName,
          stars: r.stars,
          comment: r.comment,
          sessionId: r.sessionId ?? null,
          sessionLabel: r.sessionId ? (labels.get(r.sessionId) ?? "") : "",
          created_at: r.createdAt.toISOString(),
        })),
      };
    },
  },

  listNotifications: {
    request: z.object({ token: z.string().min(1).max(200) }),
    response: z.object({
      notifications: z.array(
        z.object({
          id: z.number(),
          kind: z.string(),
          text: z.string(),
          isRead: z.boolean(),
          // Tappable notifications (Mahmoud, 2026-11-26): who did it and
          // what record to open when the doctor taps the row.
          patientId: z.number().nullable(),
          refType: z.string().nullable(),
          refId: z.number().nullable(),
          created_at: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      // Notifications are doctor-only (Mahmoud, 2026-11-26) — with ONE
      // exception: a patient sees ONLY their own session-decision
      // notifications (doctor approve/ignore/delete). Every other
      // notification stays doctor-only.
      if (me.role === "patient") {
        const rows = await ctx.db
          .select()
          .from(schema.notifications)
          .where(
            and(
              eq(schema.notifications.targetRole, "patient"),
              eq(schema.notifications.patientId, me.id),
            ),
          )
          .orderBy(desc(schema.notifications.id))
          .limit(50);
        return {
          notifications: rows.map((r) => ({
            id: r.id,
            kind: r.kind,
            text: r.text,
            isRead: r.isRead,
            patientId: r.patientId ?? null,
            refType: r.refType ?? null,
            refId: r.refId ?? null,
            created_at: r.createdAt.toISOString(),
          })),
        };
      }
      const rows = await ctx.db
        .select()
        .from(schema.notifications)
        .where(eq(schema.notifications.targetRole, me.role))
        .orderBy(desc(schema.notifications.id))
        .limit(50);
      return {
        notifications: rows.map((r) => ({
          id: r.id,
          kind: r.kind,
          text: r.text,
          isRead: r.isRead,
          patientId: r.patientId ?? null,
          refType: r.refType ?? null,
          refId: r.refId ?? null,
          created_at: r.createdAt.toISOString(),
        })),
      };
    },
  },

  markNotificationsRead: {
    request: z.object({ token: z.string().min(1).max(200) }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      // A patient marks only their own session-decision notifications read.
      if (me.role === "patient") {
        await ctx.db
          .update(schema.notifications)
          .set({ isRead: true })
          .where(
            and(
              eq(schema.notifications.targetRole, "patient"),
              eq(schema.notifications.patientId, me.id),
            ),
          );
        return { ok: true };
      }
      await ctx.db
        .update(schema.notifications)
        .set({ isRead: true })
        .where(eq(schema.notifications.targetRole, me.role));
      return { ok: true };
    },
  },

  // ---------- Assessments (B3: token required, per-user scoped) ----------
  submitAssessment: {
    request: z.object({
      token: z.string().min(1).max(200),
      questionnaireId: z.string().min(1).max(60),
      questionnaireTitle: z.string().min(1).max(120),
      audience: z.enum(["adult", "child", "family"]),
      answers: z.array(z.number().int().min(0).max(3)).min(1).max(30),
      totalScore: z.number().int().min(0).max(200),
      maxScore: z.number().int().min(1).max(200),
      band: z.string().min(1).max(60),
    }),
    response: assessmentOut,
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const pct = Math.round((args.totalScore / args.maxScore) * 100);
      const ai = await completeText(
        ctx.env,
        `شخص أكمل استبياناً استرشادياً بعنوان «${args.questionnaireTitle}» (الفئة: ${args.audience === "adult" ? "بالغ" : args.audience === "child" ? "طفل — يجيب عنه ولي الأمر" : "إرشاد أسري"}). نتيجته ${args.totalScore} من ${args.maxScore} (نحو ${pct}٪) ومستواه الاسترشادي: ${args.band}. اكتب رد أخصائي داعم: فسّر النتيجة بلغة بسيطة مطمئنة دون أي تشخيص، واقترح خطوتين عمليتين صغيرتين، وبيّن متى يستحق الأمر حجز جلسة مع أخصائي بشري.`,
        z.object({ feedback: z.string() }),
        60,
      );
      const inserted = await ctx.db
        .insert(schema.assessments)
        .values({
          questionnaireId: args.questionnaireId,
          questionnaireTitle: args.questionnaireTitle,
          audience: args.audience,
          answersJson: JSON.stringify(args.answers),
          totalScore: args.totalScore,
          maxScore: args.maxScore,
          band: args.band,
          feedback: ai.feedback,
          userId: me.id,
        })
        .returning();
      const row = inserted[0];
      if (!row) throw new Error("submitAssessment: insert returned no rows");
      // Auto to the doctor (Mahmoud, 2026-11-26).
      await addNotification(ctx, "doctor", "assessment", `استبيان جديد من ${me.name}: «${args.questionnaireTitle}» — ${args.totalScore} من ${args.maxScore} (${args.band}).`, {
        patientId: me.id,
        refType: "assessment",
        refId: row.id,
      });
      return {
        id: row.id,
        questionnaireId: row.questionnaireId,
        questionnaireTitle: row.questionnaireTitle,
        audience: row.audience,
        totalScore: row.totalScore,
        maxScore: row.maxScore,
        band: row.band,
        feedback: row.feedback,
        patientId: row.userId ?? null,
        patientName: me.name,
        created_at: row.createdAt.toISOString(),
      };
    },
  },

  listAssessments: {
    request: z.object({ token: z.string().min(1).max(200), limit: z.number().int().positive().max(50).default(50) }),
    response: z.object({ assessments: z.array(assessmentOut) }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      // B3: doctor sees all patients' assessments; patient sees only their own.
      const rows = isDoctor(me)
        ? await ctx.db.select().from(schema.assessments).orderBy(desc(schema.assessments.id)).limit(args.limit)
        : await ctx.db
            .select()
            .from(schema.assessments)
            .where(eq(schema.assessments.userId, me.id))
            .orderBy(desc(schema.assessments.id))
            .limit(args.limit);
      const pats = await ctx.db.select().from(schema.users).where(eq(schema.users.role, "patient"));
      const names = new Map(pats.map((p) => [p.id, p.name]));
      return {
        assessments: rows.map((row) => ({
          id: row.id,
          questionnaireId: row.questionnaireId,
          questionnaireTitle: row.questionnaireTitle,
          audience: row.audience,
          totalScore: row.totalScore,
          maxScore: row.maxScore,
          band: row.band,
          feedback: row.feedback,
          patientId: row.userId ?? null,
          patientName: names.get(row.userId ?? -1) ?? "",
          created_at: row.createdAt.toISOString(),
        })),
      };
    },
  },

  // ---------- Image analysis (B3: token required, per-user scoped) ----------
  analyzeImage: {
    request: z.object({
      token: z.string().min(1).max(200),
      image: z.object({ dataBase64: z.string().min(1), mimeType: z.string() }),
      audience: z.enum(["adult", "child"]),
      note: z.string().max(500).default(""),
    }),
    response: analysisOut,
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      if (args.image.mimeType !== "image/jpeg" && args.image.mimeType !== "image/png") {
        throw new Error("نوع الصورة غير مدعوم — ارفع صورة JPEG أو PNG.");
      }
      const bytes = Buffer.from(args.image.dataBase64, "base64");
      const blobKey = `analysis-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      await putBlob(ctx.env, blobKey, bytes, args.image.mimeType);

      const who =
        args.audience === "child"
          ? "رسمة لطفل رفعها ولي أمره (ولي الأمر حاضر وموافق على المشاركة)"
          : "رسمة أو صورة رفعها شخص بالغ عن نفسه";
      const ai = await completeVision(
        ctx.env,
        `هذه ${who}.${args.note.trim() ? ` كتب صاحبها معها: «${args.note.trim()}»` : ""} حلّل الصورة من منظور دعم نفسي: صِف ما تراه بموضوعية، وتحدّث عن الألوان والخطوط المستخدمة، واذكر المشاعر التي قد توحي بها الصورة كاحتمالات فقط (المعنى الحقيقي عند صاحبها)، ثم اكتب رد الأخصائي: شكر دافئ على المشاركة، وملاحظة لطيفة واحدة، وسؤال مفتوح يدعوه يحكي أكثر عما شعر به وهو يرسم أو يصوّر.`,
        { dataBase64: args.image.dataBase64, mimeType: args.image.mimeType },
        z.object({
          description: z.string(),
          colors: z.string(),
          feelings: z.string(),
          therapistReply: z.string(),
        }),
        120,
      );

      const inserted = await ctx.db
        .insert(schema.imageAnalyses)
        .values({
          blobKey,
          audience: args.audience,
          note: args.note,
          description: ai.description,
          colors: ai.colors,
          feelings: ai.feelings,
          therapistReply: ai.therapistReply,
          status: "replied",
          userId: me.id,
        })
        .returning();
      const row = inserted[0];
      if (!row) throw new Error("analyzeImage: insert returned no rows");
      return toAnalysisOut(row, me.name, ctx.baseUrl);
    },
  },

  // ---------- Manual image analysis (Mahmoud, 2026-11-26) ----------
  // The patient sends the image/drawing to the doctor; the doctor herself
  // analyzes it and writes her reply. No automatic AI analysis. Images are
  // stored inline in D1 (base64) because R2 is not enabled yet; the client
  // already downscales uploads to max 1024px JPEG.
  sendImageToDoctor: {
    request: z.object({
      token: z.string().min(1).max(200),
      image: z.object({ dataBase64: z.string().min(1).max(2000000), mimeType: z.string() }),
      audience: z.enum(["adult", "child"]),
      note: z.string().max(500).default(""),
    }),
    response: analysisOut,
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      if (me.role !== "patient") throw new Error("إرسال الصور للدكتورة للمرضى بس.");
      if (args.image.mimeType !== "image/jpeg" && args.image.mimeType !== "image/png") {
        throw new Error("نوع الصورة غير مدعوم — ارفع صورة JPEG أو PNG.");
      }
      const inserted = await ctx.db
        .insert(schema.imageAnalyses)
        .values({
          blobKey: "inline",
          audience: args.audience,
          note: args.note,
          description: "",
          colors: "",
          feelings: "",
          therapistReply: "",
          imageData: args.image.dataBase64,
          mimeType: args.image.mimeType,
          status: "pending",
          userId: me.id,
        })
        .returning();
      const row = inserted[0];
      if (!row) throw new Error("sendImageToDoctor: insert returned no rows");
      await addNotification(
        ctx,
        "doctor",
        "image",
        `صورة جديدة من ${me.name} للتحليل${args.note.trim() ? `: «${args.note.trim().slice(0, 80)}»` : ""}.`,
        { patientId: me.id, refType: "image", refId: row.id },
      );
      return toAnalysisOut(row, me.name, ctx.baseUrl);
    },
  },

  replyToAnalysis: {
    request: z
      .object({
        token: z.string().min(1).max(200),
        // The client (mirror contract) sends `id`; older clients sent
        // `analysisId` — accept both so neither breaks.
        id: z.number().int().positive().optional(),
        analysisId: z.number().int().positive().optional(),
        reply: z.string().trim().min(1).max(3000),
      })
      .refine((a) => a.id !== undefined || a.analysisId !== undefined, {
        message: "بيانات غير صحيحة: id — Required",
      }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      if (me.role !== "doctor") throw new Error("الرد على الصور للدكتورة بس.");
      const analysisId = args.id ?? args.analysisId!;
      const rows = await ctx.db
        .select()
        .from(schema.imageAnalyses)
        .where(eq(schema.imageAnalyses.id, analysisId));
      const row = rows[0];
      if (!row) throw new Error("الصورة دي مش موجودة.");
      const updated = await ctx.db
        .update(schema.imageAnalyses)
        .set({ therapistReply: args.reply, status: "replied" })
        .where(eq(schema.imageAnalyses.id, analysisId))
        .returning();
      const fresh = updated[0];
      if (!fresh) throw new Error("replyToAnalysis: update returned no rows");
      return { ok: true };
    },
  },

  deleteAnalysisReply: {
    request: z.object({
      token: z.string().min(1).max(200),
      id: z.number().int().positive(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      if (me.role !== "doctor") throw new Error("حذف الرد على الصور للدكتورة بس.");
      const rows = await ctx.db
        .select()
        .from(schema.imageAnalyses)
        .where(eq(schema.imageAnalyses.id, args.id));
      const row = rows[0];
      if (!row) throw new Error("الصورة دي مش موجودة.");
      await ctx.db
        .update(schema.imageAnalyses)
        .set({ therapistReply: "", status: "pending" })
        .where(eq(schema.imageAnalyses.id, args.id));
      return { ok: true };
    },
  },

  getAnalysisImage: {
    request: z
      .object({
        token: z.string().min(1).max(200),
        // The client (mirror contract) sends `id`; older clients sent
        // `analysisId` — accept both so neither breaks.
        id: z.number().int().positive().optional(),
        analysisId: z.number().int().positive().optional(),
      })
      .refine((a) => a.id !== undefined || a.analysisId !== undefined, {
        message: "بيانات غير صحيحة: id — Required",
      }),
    response: z.object({
      dataBase64: z.string(),
      mimeType: z.string(),
      imageUrl: z.string(),
    }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const analysisId = args.id ?? args.analysisId!;
      const rows = await ctx.db
        .select()
        .from(schema.imageAnalyses)
        .where(eq(schema.imageAnalyses.id, analysisId));
      const row = rows[0];
      if (!row) throw new Error("الصورة دي مش موجودة.");
      // B3: doctor sees all; patient sees only their own.
      if (me.role !== "doctor" && row.userId !== me.id) {
        throw new Error("الصورة دي مش بتاعتك.");
      }
      if (row.imageData) {
        return { dataBase64: row.imageData, mimeType: row.mimeType ?? "image/jpeg", imageUrl: "" };
      }
      return { dataBase64: "", mimeType: "", imageUrl: blobUrl(ctx.baseUrl, row.blobKey) };
    },
  },

  listAnalyses: {
    request: z.object({ token: z.string().min(1).max(200), limit: z.number().int().positive().max(50).default(50) }),
    response: z.object({ analyses: z.array(analysisOut) }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      // B3: doctor sees all patients' analyses; patient sees only their own.
      const rows = isDoctor(me)
        ? await ctx.db.select().from(schema.imageAnalyses).orderBy(desc(schema.imageAnalyses.id)).limit(args.limit)
        : await ctx.db
            .select()
            .from(schema.imageAnalyses)
            .where(eq(schema.imageAnalyses.userId, me.id))
            .orderBy(desc(schema.imageAnalyses.id))
            .limit(args.limit);
      const pats = await ctx.db.select().from(schema.users).where(eq(schema.users.role, "patient"));
      const names = new Map(pats.map((p) => [p.id, p.name]));
      const doctors = await ctx.db.select().from(schema.users).where(eq(schema.users.role, "doctor"));
      for (const d of doctors) names.set(d.id, d.name);
      return { analyses: rows.map((row) => toAnalysisOut(row, names.get(row.userId ?? -1) ?? "مريض", ctx.baseUrl)) };
    },
  },

  // ---------- Supportive chat (B3: token required, one private thread per user) ----------
  listChat: {
    request: z.object({
      token: z.string().min(1).max(200),
      limit: z.number().int().positive().max(200).default(200),
      // Doctor only: read one patient's support-chat thread, so everything
      // the patient writes reaches the doctor automatically (Mahmoud, 2026-11-26).
      patientId: z.number().int().positive().optional(),
    }),
    response: z.object({
      messages: z.array(
        z.object({
          id: z.number(),
          role: z.enum(["user", "specialist"]),
          text: z.string(),
          created_at: z.string(),
        }),
      ),
    }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const targetId = args.patientId && me.role === "doctor" ? args.patientId : me.id;
      const rows = await ctx.db
        .select()
        .from(schema.chatMessages)
        .where(eq(schema.chatMessages.userId, targetId))
        .orderBy(asc(schema.chatMessages.id))
        .limit(args.limit);
      return {
        messages: rows.map((row) => ({
          id: row.id,
          role: row.role,
          text: row.text,
          created_at: row.createdAt.toISOString(),
        })),
      };
    },
  },

  // Support-chat voice input: the Android WebView has no Web Speech API,
  // so the client records with MediaRecorder and transcribes here (Whisper).
  // The client then sends the returned text through the existing sendChat.
  transcribeVoice: {
    request: z.object({
      token: z.string().min(1).max(200),
      audio: z.object({
        dataBase64: z.string().min(1).max(1000000),
        mimeType: z.string().min(1).max(100),
      }),
    }),
    response: z.object({ ok: z.literal(true), text: z.string().min(1) }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      if (!args.audio.mimeType.startsWith("audio/")) throw new Error("نوع الصوت غير مدعوم.");
      const bin = atob(args.audio.dataBase64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const text = await transcribeAudio(ctx.env, bytes);
      if (!text) throw new Error("مش قادر أفهم الصوت ده — جرّب تاني أو اكتب رسالتك.");
      return { ok: true, text };
    },
  },

  sendChat: {
    request: z.object({ token: z.string().min(1).max(200), text: z.string().trim().min(1).max(2000) }),
    response: z.object({
      reply: z.string(),
      crisis: z.boolean(),
    }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const recent = await ctx.db
        .select()
        .from(schema.chatMessages)
        .where(eq(schema.chatMessages.userId, me.id))
        .orderBy(desc(schema.chatMessages.id))
        .limit(10);
      const history = recent
        .reverse()
        .map((m) => `${m.role === "user" ? "المستخدم" : "الأخصائي"}: ${m.text}`)
        .join("\n");
      const ai = await completeText(
        ctx.env,
        `${history ? `سياق المحادثة حتى الآن:\n${history}\n\n` : ""}رسالة المستخدم الجديدة: «${args.text}»\n\nردّ عليه كأخصائي دعم نفسي. وحدّد crisis=true فقط إذا كانت الرسالة الجديدة فيها إشارة واضحة لإيذاء النفس أو خطر فوري.`,
        z.object({ reply: z.string(), crisis: z.boolean() }),
        60,
      );
      await ctx.db.insert(schema.chatMessages).values({ role: "user", text: args.text, userId: me.id });
      await ctx.db
        .insert(schema.chatMessages)
        .values({ role: "specialist", text: ai.reply, userId: me.id });
      // Auto to the doctor (Mahmoud, 2026-11-26).
      await addNotification(ctx, "doctor", "chat", `رسالة دعم جديدة من ${me.name}: «${args.text.slice(0, 80)}».`, {
        patientId: me.id,
        refType: "chat",
        refId: me.id,
      });
      return { reply: ai.reply, crisis: ai.crisis };
    },
  },

  // ---------- Sessions (B3: token required, per-user scoped) ----------
  bookSession: {
    request: z.object({
      token: z.string().min(1).max(200),
      audience: z.enum(["adult", "child", "family"]),
      kind: z.enum(["video", "voice", "chat"]),
      date: z.string().min(4).max(20),
      time: z.string().min(4).max(10),
      durationMin: z.number().int().min(15).max(120),
      priceEgp: z.number().min(0).max(10000).default(0),
    }),
    response: sessionOut,
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const inserted = await ctx.db
        .insert(schema.sessions)
        .values({
          audience: args.audience,
          kind: args.kind,
          date: args.date,
          time: args.time,
          durationMin: args.durationMin,
          priceEgp: 0,
          status: "upcoming",
          paid: false,
          // B3: record who booked (patient only; doctor-booked stays null).
          patientId: me.role === "patient" ? me.id : null,
        })
        .returning();
      const row = inserted[0];
      if (!row) throw new Error("bookSession: insert returned no rows");
      await addNotification(ctx, "doctor", "booking", `حجز جديد: جلسة ${args.kind === "video" ? "فيديو" : args.kind === "voice" ? "صوتية" : "محادثة"} يوم ${args.date} الساعة ${args.time} — السعر لسه متحددش، حدّده من لوحة الدكتور.`, {
        patientId: me.role === "patient" ? me.id : null,
        refType: "session",
        refId: row.id,
      });
      return toSessionOut(row, me.role === "patient" ? me.name : "");
    },
  },

  listSessions: {
    request: z.object({ token: z.string().min(1).max(200), limit: z.number().int().positive().max(50).default(50) }),
    response: z.object({ sessions: z.array(sessionOut) }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      // B3: doctor sees all sessions; patient sees only their own bookings.
      const rows = isDoctor(me)
        ? await ctx.db.select().from(schema.sessions).orderBy(desc(schema.sessions.id)).limit(args.limit)
        : await ctx.db
            .select()
            .from(schema.sessions)
            .where(eq(schema.sessions.patientId, me.id))
            .orderBy(desc(schema.sessions.id))
            .limit(args.limit);
      const pats = await ctx.db.select().from(schema.users).where(eq(schema.users.role, "patient"));
      const names = new Map(pats.map((p) => [p.id, p.name]));
      return {
        sessions: rows.map((row) => toSessionOut(row, names.get(row.patientId ?? -1) ?? "")),
      };
    },
  },

  setSessionPrice: {
    request: z.object({
      id: z.number().int().positive(),
      priceEgp: z.number().positive().max(50000),
      token: z.string().min(1).max(200),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      if (me.role !== "doctor") throw new Error("تحديد سعر الجلسة للدكتور بس.");
      const rows = await ctx.db.select().from(schema.sessions).where(eq(schema.sessions.id, args.id));
      const session = rows[0];
      if (!session) throw new Error("الجلسة غير موجودة.");
      if (session.paid) throw new Error("الجلسة دي مدفوعة بالفعل، مينفعش يتغير سعرها.");
      await ctx.db
        .update(schema.sessions)
        .set({ priceEgp: args.priceEgp })
        .where(eq(schema.sessions.id, args.id));
      await addNotification(ctx, "patient", "price", `الدكتور حدد سعر جلستك يوم ${session.date} الساعة ${session.time}: ${args.priceEgp} ج.م — تقدر تدفعها دلوقتي بـ InstaPay من تبويب الدفع.`);
      return { ok: true };
    },
  },

  setSessionStatus: {
    request: z.object({
      token: z.string().min(1).max(200),
      id: z.number().int().positive(),
      status: z.enum(["done", "cancelled"]),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      // B3: a patient may only change their own session; the doctor may
      // change any. Legacy sessions (patientId null) keep the old behaviour:
      // any signed-in user may change them. Missing session: ok, as before.
      const rows = await ctx.db.select().from(schema.sessions).where(eq(schema.sessions.id, args.id));
      const session = rows[0];
      if (
        session &&
        session.patientId !== null &&
        !isDoctor(me) &&
        session.patientId !== me.id
      ) {
        throw new Error("الجلسة دي مش بتاعتك.");
      }
      await ctx.db
        .update(schema.sessions)
        .set({ status: args.status })
        .where(eq(schema.sessions.id, args.id));
      // Everything the patient does notifies the doctor (Mahmoud,
      // 2026-11-26) — including when the patient cancels or finishes a
      // session themselves. The doctor's own status changes need no
      // notification to herself.
      if (!isDoctor(me) && session) {
        await addNotification(
          ctx,
          "doctor",
          "session",
          args.status === "cancelled"
            ? `${me.name} لغى جلسته يوم ${session.date} الساعة ${session.time}.`
            : `${me.name} علّم جلسته يوم ${session.date} الساعة ${session.time} إنها خلصت.`,
          { patientId: me.id, refType: "session", refId: session.id },
        );
      }
      return { ok: true };
    },
  },

  // Doctor decides on an incoming booked session (Mahmoud, 2026-11-26):
  // approve (confirmed), ignore (stays visible as ignored), or delete
  // (removed). Any of the three automatically notifies the patient — the
  // ONLY case where a patient receives a notification.
  decideSession: {
    request: z.object({
      token: z.string().min(1).max(200),
      sessionId: z.number().int().positive(),
      decision: z.enum(["approve", "ignore", "delete"]),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      if (me.role !== "doctor") throw new Error("قرار الجلسة للدكتور بس.");
      const rows = await ctx.db.select().from(schema.sessions).where(eq(schema.sessions.id, args.sessionId));
      const session = rows[0];
      if (!session) throw new Error("الجلسة غير موجودة.");
      const kindLabel =
        session.kind === "video" ? "فيديو" : session.kind === "voice" ? "صوتية" : "محادثة";
      if (args.decision === "delete") {
        if (session.paid) throw new Error("الجلسة دي مدفوعة، مينفعش تتمسح.");
        await ctx.db.delete(schema.sessions).where(eq(schema.sessions.id, args.sessionId));
        if (session.patientId !== null) {
          await addNotification(
            ctx,
            "patient",
            "session_decision",
            `${me.name} حذفت جلستك (${kindLabel}) يوم ${session.date} الساعة ${session.time}.`,
            { patientId: session.patientId, refType: "session", refId: session.id },
          );
        }
      } else {
        const status = args.decision === "approve" ? "approved" : "ignored";
        await ctx.db
          .update(schema.sessions)
          .set({ status })
          .where(eq(schema.sessions.id, args.sessionId));
        if (session.patientId !== null) {
          await addNotification(
            ctx,
            "patient",
            "session_decision",
            args.decision === "approve"
              ? `${me.name} وافقت على جلستك (${kindLabel}) يوم ${session.date} الساعة ${session.time}.`
              : `${me.name} تجاهلت طلب جلستك (${kindLabel}) يوم ${session.date} الساعة ${session.time}.`,
            { patientId: session.patientId, refType: "session", refId: session.id },
          );
        }
      }
      return { ok: true };
    },
  },

  // ---------- Real payments (InstaPay transfer + doctor confirmation) ----------
  claimSessionPayment: {
    request: z.object({
      token: z.string().min(1).max(200),
      sessionId: z.number().int().positive(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      if (me.role !== "patient") throw new Error("تعليم الدفع للمرضى بس.");
      const rows = await ctx.db
        .select()
        .from(schema.sessions)
        .where(eq(schema.sessions.id, args.sessionId));
      const session = rows[0];
      if (!session) throw new Error("الجلسة غير موجودة.");
      if (session.paid) throw new Error("الجلسة دي مدفوعة ومؤكدة بالفعل.");
      if (session.paymentClaimed) throw new Error("علّمت الدفع قبل كده — مستنيين تأكيد الدكتور.");
      if (!session.priceEgp || session.priceEgp <= 0) {
        throw new Error("د. أسماء لسه محددتش سعر الجلسة دي — استنى تحديد السعر الأول.");
      }
      await ctx.db
        .update(schema.sessions)
        .set({ paymentClaimed: true })
        .where(eq(schema.sessions.id, args.sessionId));
      await addNotification(
        ctx,
        "doctor",
        "payment",
        `${me.name} بيأكد إنه حوّل ${session.priceEgp} ج.م بـ InstaPay عن جلسة يوم ${session.date} الساعة ${session.time} — راجع حسابك وأكّد الاستلام من لوحتك.`,
        { patientId: me.id, refType: "payment", refId: session.id },
      );
      return { ok: true };
    },
  },

  confirmSessionPayment: {
    request: z.object({
      token: z.string().min(1).max(200),
      sessionId: z.number().int().positive(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      if (me.role !== "doctor") throw new Error("تأكيد استلام الدفع للدكتور بس.");
      const rows = await ctx.db
        .select()
        .from(schema.sessions)
        .where(eq(schema.sessions.id, args.sessionId));
      const session = rows[0];
      if (!session) throw new Error("الجلسة غير موجودة.");
      if (session.paid) throw new Error("الجلسة دي مدفوعة ومؤكدة بالفعل.");
      if (!session.priceEgp || session.priceEgp <= 0) {
        throw new Error("حدد سعر الجلسة الأول قبل تأكيد الدفع.");
      }
      await ctx.db
        .update(schema.sessions)
        .set({ paid: true, paymentClaimed: true })
        .where(eq(schema.sessions.id, args.sessionId));
      await ctx.db.insert(schema.transactions).values({
        kind: "session_payment",
        title: `دفع جلسة ${session.kind === "video" ? "فيديو" : session.kind === "voice" ? "صوتية" : "محادثة"} — ${session.date} ${session.time}`,
        recipient: "د. أسماء علي",
        amountEgp: -session.priceEgp,
      });
      await addNotification(
        ctx,
        "patient",
        "payment",
        `الدكتور أكّد استلام دفع جلستك يوم ${session.date} الساعة ${session.time} (${session.priceEgp} ج.م) — الجلسة بقت مدفوعة.`,
      );
      return { ok: true };
    },
  },

  listPayments: {
    request: z.object({ token: z.string().min(1).max(200), limit: z.number().int().positive().max(50).default(50) }),
    response: z.object({ transactions: z.array(transactionOut) }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      const rows = await ctx.db
        .select()
        .from(schema.transactions)
        .where(eq(schema.transactions.kind, "session_payment"))
        .orderBy(desc(schema.transactions.id))
        .limit(args.limit);
      return {
        transactions: rows.map((row) => ({
          id: row.id,
          kind: row.kind,
          title: row.title,
          recipient: row.recipient,
          amountEgp: row.amountEgp,
          created_at: row.createdAt.toISOString(),
        })),
      };
    },
  },

  // ---------- Phase 2: Cloudflare Realtime TURN credentials ----------
  getTurnCredentials: {
    request: z.object({ token: z.string().min(1).max(200) }),
    response: z.object({
      urls: z.array(z.string()),
      username: z.string(),
      credential: z.string(),
    }),
    async handler(ctx, args) {
      const me = await userForToken(ctx.db, args.token);
      if (!me) throw requireUserError();
      return getTurnCredentials(ctx.env);
    },
  },
};

export const ACTION_NAMES = Object.keys(ACTIONS);
