import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "./db";
import * as schema from "./schema";

/**
 * Auth — ported verbatim from the ts-space (salted SHA-256 + auth_tokens).
 * Tokens are 64 hex chars, stored in D1, no expiry (today's behaviour).
 */

export const userOut = z.object({
  id: z.number(),
  name: z.string(),
  email: z.string(),
  role: z.enum(["doctor", "patient"]),
  photo: z.string(),
  // Online presence (Mahmoud, 2026-11-28): last heartbeat from the app
  // (ISO UTC) + whether the user is online right now (last_seen_at
  // within the last 90 seconds). The client shows a green dot for this.
  last_seen_at: z.string().nullable(),
  is_online: z.boolean(),
});

export type UserRow = typeof schema.users.$inferSelect;

/** Online = heartbeat within the last 90 seconds. */
export function isOnline(lastSeenAt: string | null | undefined): boolean {
  if (!lastSeenAt) return false;
  const t = Date.parse(lastSeenAt);
  if (Number.isNaN(t)) return false;
  return Date.now() - t <= 90_000;
}

export function toUserOut(u: UserRow) {
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    role: u.role,
    photo: u.photo ?? "",
    last_seen_at: u.lastSeenAt ?? null,
    is_online: isOnline(u.lastSeenAt),
  };
}

export function randomHex(bytes: number): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function hashPassword(password: string, salt: string): Promise<string> {
  const buf = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${salt}:${password}`),
  );
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function userForToken(db: Db, token: string): Promise<UserRow | null> {
  if (!token) return null;
  const t = await db.select().from(schema.authTokens).where(eq(schema.authTokens.token, token));
  const trow = t[0];
  if (!trow) return null;
  const u = await db.select().from(schema.users).where(eq(schema.users.id, trow.userId));
  return u[0] ?? null;
}

/** Arabic error used everywhere a token is missing/invalid. Byte-identical to the original. */
export function requireUserError(): Error {
  return new Error("لازم تسجل الدخول الأول.");
}
