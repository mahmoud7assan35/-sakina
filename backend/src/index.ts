import { z } from "zod";
import { ACTIONS } from "./actions";
import { db } from "./db";
import type { Env } from "./env";

/**
 * Sakina public backend — router.
 *
 *   POST /actions        {action, args} -> result, or {error} (Arabic, as today)
 *   GET  /blobs/:key     serves an R2 image (analysis drawings; bucket not public)
 *   GET  /health         {ok:true, actions:<count>}
 *   GET  /sakina.apk     public permanent download of the latest Release APK,
 *                        served from D1 table apk_chunks (base64). NOTE: do not
 *                        drop apk_chunks — this route depends on it.
 *   OPTIONS *            CORS preflight
 *
 * CORS: origins from the ALLOWED_ORIGINS var (comma-separated). The APK
 * origin (capacitor://localhost) and localhost dev origins are allowed by
 * default in wrangler.jsonc; the web client's production origin is added at
 * deploy time. Credentials are not used (token travels in args, as today).
 */

function corsHeaders(env: Env, origin: string | null): Record<string, string> {
  const allowed = (env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const allow =
    origin && (allowed.includes("*") || allowed.includes(origin)) ? origin : allowed[0] ?? "";
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    // The Hatch SDK client sends an x-request-id header on every action call,
    // so it must be listed here or the browser preflight fails in the APK.
    "Access-Control-Allow-Headers": "Content-Type, x-request-id",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

function json(body: unknown, status: number, env: Env, origin: string | null): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(env, origin) },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(env, origin) });
    }

    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true, actions: Object.keys(ACTIONS).length }, 200, env, origin);
    }

    if (request.method === "GET" && url.pathname.startsWith("/blobs/")) {
      const key = decodeURIComponent(url.pathname.slice("/blobs/".length));
      if (!key || key.includes("..") || key.includes("/")) {
        return json({ error: "الصورة مش موجودة." }, 404, env, origin);
      }
      if (!env.BLOBS) {
        return json({ error: "تخزين الصور لسه متفعلش — فعّل R2 من لوحة تحكم Cloudflare." }, 503, env, origin);
      }
      const obj = await env.BLOBS.get(key);
      if (!obj) return json({ error: "الصورة مش موجودة." }, 404, env, origin);
      const headers = new Headers();
      headers.set("Content-Type", obj.httpMetadata?.contentType ?? "application/octet-stream");
      headers.set("Cache-Control", "private, max-age=3600");
      for (const [k, v] of Object.entries(corsHeaders(env, origin))) headers.set(k, v);
      return new Response(obj.body, { status: 200, headers });
    }

    if (request.method === "GET" && url.pathname === "/sakina.apk") {
      // Public permanent download of the latest Release APK, served from D1
      // table apk_chunks (base64, staged by scripts/pages-stage-apk-110k.mjs).
      // Do not drop apk_chunks — this route depends on it.
      const rows = await env.DB.prepare("SELECT chunk FROM apk_chunks ORDER BY id ASC").all<{
        chunk: string;
      }>();
      const chunks = (rows.results ?? []).map((r) => r.chunk);
      if (chunks.length === 0) {
        return json({ error: "ملف التطبيق مش موجود حالياً." }, 404, env, origin);
      }
      const bytes = Buffer.from(chunks.join(""), "base64");
      const headers = new Headers();
      headers.set("Content-Type", "application/vnd.android.package-archive");
      headers.set("Content-Disposition", 'attachment; filename="sakina.apk"');
      headers.set("Content-Length", String(bytes.length));
      headers.set("Cache-Control", "public, max-age=3600");
      return new Response(bytes, { status: 200, headers });
    }

    if (request.method === "POST" && url.pathname === "/actions") {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return json({ error: "بيانات غير صحيحة." }, 400, env, origin);
      }
      const parsed = z
        .object({ action: z.string(), args: z.record(z.string(), z.unknown()).default({}) })
        .safeParse(body);
      if (!parsed.success) {
        return json({ error: "بيانات غير صحيحة." }, 400, env, origin);
      }
      const { action, args } = parsed.data;
      const def = ACTIONS[action];
      if (!def) {
        return json({ error: "الإجراء غير موجود." }, 404, env, origin);
      }
      const argsParsed = def.request.safeParse(args);
      if (!argsParsed.success) {
        const first = argsParsed.error.issues[0];
        return json(
          { error: first ? `بيانات غير صحيحة: ${first.path.join(".")} — ${first.message}` : "بيانات غير صحيحة." },
          400,
          env,
          origin,
        );
      }
      try {
        const ctx = { env, db: db(env), baseUrl: url.origin };
        const result = await def.handler(ctx, argsParsed.data);
        const checked = def.response.safeParse(result);
        if (!checked.success) {
          return json({ error: "حصلت مشكلة في السيرفر — جرّب تاني." }, 500, env, origin);
        }
        return json(checked.data, 200, env, origin);
      } catch (e) {
        const message = e instanceof Error ? e.message : "حصلت مشكلة — جرّب تاني.";
        return json({ error: message }, 400, env, origin);
      }
    }

    return json({ error: "الصفحة دي مش موجودة." }, 404, env, origin);
  },
};
