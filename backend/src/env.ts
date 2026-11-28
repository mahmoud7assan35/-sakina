/**
 * Worker environment bindings. No secrets are stored in code; TURN_API_TOKEN
 * (phase 2) is set only via `wrangler secret put` by the account holder.
 */
export interface Env {
  DB: D1Database;
  /** R2 bucket. Optional until R2 is enabled on the account (dashboard step);
   *  when absent, image storage returns an Arabic "not enabled yet" error. */
  BLOBS?: R2Bucket;
  AI: Ai;
  /** Comma-separated list of allowed CORS origins. */
  ALLOWED_ORIGINS?: string;
  /** Cloudflare Realtime TURN key id (phase 2). Set as a Worker secret. */
  TURN_KEY_ID?: string;
  /** Cloudflare Realtime TURN key secret (phase 2). Set as a Worker secret. */
  TURN_KEY_SECRET?: string;
}
