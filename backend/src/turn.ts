import type { Env } from "./env";

/**
 * Cloudflare Realtime TURN (phase 2, live 2026-11-26).
 *
 * How it works: ONE long-lived TURN key exists on the Cloudflare account
 * ("sakina-call"). The Worker mints short-lived credentials by calling
 * Cloudflare's RTC API (docs: "Generate Credentials"):
 *   POST https://rtc.live.cloudflare.com/v1/turn/keys/{TURN_KEY_ID}/credentials/generate-ice-servers
 *   Authorization: Bearer {TURN_KEY_SECRET}   (the key secret IS the token)
 *   body: {"ttl": 3600}
 * and returns the TURN entry (urls + username + credential) to the client
 * via the `getTurnCredentials` action. The key itself never leaves the
 * server; credentials live 1 hour, which covers any call, and the client
 * fetches fresh ones before each call.
 *
 * NOTE: Cloudflare TURN keys are NOT HMAC shared secrets — local
 * TURN-REST/HMAC minting does not authenticate against
 * turn.cloudflare.com. Credentials must come from the RTC API above.
 *
 * TURN_KEY_ID and TURN_KEY_SECRET are Worker secrets (set 2026-11-26).
 * If they are missing, getTurnCredentials throws an Arabic error and the
 * client keeps working on STUN-only calls with its WhatsApp fallback —
 * TURN is a fallback only and can never break a call (Mahmoud, 2026-11-26).
 *
 * Realtime TURN pricing: $0.05/GB egress, first 1,000 GB/month free —
 * expected $0 extra at Sakina's scale.
 */

export interface TurnCredentials {
  urls: string[];
  username: string;
  credential: string;
}

const FALLBACK_URLS = [
  "turn:turn.cloudflare.com:3478?transport=udp",
  "turn:turn.cloudflare.com:3478?transport=tcp",
  "turns:turn.cloudflare.com:5349?transport=tcp",
];

export async function getTurnCredentials(env: Env): Promise<TurnCredentials> {
  if (!env.TURN_KEY_ID || !env.TURN_KEY_SECRET) {
    throw new Error(
      "خدمة المكالمات الاحتياطية (TURN) لسه متظبطتش — جرّب المكالمة على واي فاي أو بيانات تانية، أو كلّم الدكتور على واتساب.",
    );
  }
  const res = await fetch(
    `https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.TURN_KEY_SECRET}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ttl: 3600 }),
    },
  );
  if (!res.ok) {
    throw new Error("مقدرناش نجهّز المكالمة الاحتياطية دلوقتي — جرّب تاني.");
  }
  const data = (await res.json()) as {
    iceServers?: Array<{ urls?: string[]; username?: string; credential?: string }>;
  };
  const turn = (data.iceServers ?? []).find((s) => s.username && s.credential);
  if (!turn?.username || !turn?.credential) {
    throw new Error("مقدرناش نجهّز المكالمة الاحتياطية دلوقتي — جرّب تاني.");
  }
  return {
    urls: turn.urls && turn.urls.length > 0 ? turn.urls : FALLBACK_URLS,
    username: turn.username,
    credential: turn.credential,
  };
}
