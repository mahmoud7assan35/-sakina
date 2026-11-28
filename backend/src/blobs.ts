import type { Env } from "./env";

/**
 * R2 blobs — replaces ctx.blobs.put / getUrl.
 * Keys stay `analysis-<ms>-<rand>`. The bucket is NOT public: images are
 * served only through the Worker (GET /blobs/:key), which checks the
 * request's origin the same way the actions endpoint does. Content-Type is
 * preserved from upload (JPEG/PNG only, enforced by analyzeImage).
 */

export async function putBlob(
  env: Env,
  key: string,
  bytes: Uint8Array,
  contentType: string,
): Promise<void> {
  if (!env.BLOBS) {
    // R2 is not enabled on the account yet (dashboard step, B-blocker):
    // image storage is unavailable until the bucket exists.
    throw new Error("تخزين الصور لسه متفعلش — فعّل R2 من لوحة تحكم Cloudflare وبعدها هتشتغل تحليلات الصور.");
  }
  await env.BLOBS.put(key, bytes, {
    httpMetadata: { contentType },
  });
}

/** Absolute URL for a stored key, built from the request origin. */
export function blobUrl(baseUrl: string, key: string): string {
  return `${baseUrl.replace(/\/$/, "")}/blobs/${encodeURIComponent(key)}`;
}
