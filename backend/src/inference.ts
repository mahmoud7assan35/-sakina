import { z } from "zod";
import type { Env } from "./env";

/**
 * Workers AI wrapper — replaces ctx.inference.complete.
 *
 * SPECIALIST_SYSTEM is copied VERBATIM from the ts-space actions.ts.
 * Models (per design §3):
 *   text   — @cf/meta/llama-3.3-70b-instruct-fp8-fast
 *   vision — @cf/meta/llama-3.2-11b-vision-instruct
 * Both are on Workers AI's JSON-mode supported list. JSON output is requested
 * with response_format json_schema (built from the caller's Zod schema via
 * z.toJSONSchema), parsed with Zod, and retried on parse failure (max 2
 * retries, i.e. 3 attempts total). On final failure an Arabic error is
 * thrown — the client displays it, same as a failed inference call today.
 *
 * No API key is needed for Workers AI; the account holder must accept the
 * Workers AI + Llama model terms in the Cloudflare dashboard (B1).
 */

export const SPECIALIST_SYSTEM = [
  "أنت أخصائي دعم نفسي وإرشاد أسري يرد بالعربية الفصحى المبسطة القريبة من اللهجة المصرية، بأسلوب دافئ وهادئ وغير حُكمي.",
  "أنت مساحة دعم واستماع، ولست بديلاً عن تشخيص أو علاج طبي: لا تذكر أي تشخيص طبي أو اسم اضطراب كحقيقة، ولا تصف أدوية أبداً.",
  "إذا لمحت أي إشارة لإيذاء النفس أو خطر فوري، شجّع بلطف وبوضوح على طلب مساعدة بشرية فورية والاتصال بالخط الساخن للأمانة العامة للصحة النفسية في مصر 16328 أو الذهاب لأقرب مستشفى.",
  "ردودك عملية ومختصرة نسبياً: اعترف بالمشاعر أولاً، ثم قدّم خطوة صغيرة قابلة للتنفيذ، واختم بسؤال مفتوح لطيف عند المناسبة.",
].join(" ");

const TEXT_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const VISION_MODEL = "@cf/meta/llama-3.2-11b-vision-instruct";
const WHISPER_MODEL = "@cf/openai/whisper";

/** Transcribe Arabic speech to text with Workers AI Whisper. Returns null on failure/empty. */
export async function transcribeAudio(env: Env, audio: Uint8Array): Promise<string | null> {
  try {
    const result = (await withTimeout(
      // Force Arabic: auto-detection misreads short Egyptian clips as Slavic.
      env.AI.run(WHISPER_MODEL as never, { audio: Array.from(audio), language: "ar" } as never),
      60000,
    )) as unknown;
    const text = typeof result === "string" ? result : ((result as { text?: string })?.text ?? "");
    return text.trim() || null;
  } catch {
    return null;
  }
}

const AI_ERROR = "الذكاء الاصطناعي مش قادر يرد دلوقتي — جرّب تاني بعد شوية.";

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error(AI_ERROR)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function parseJson<T extends z.ZodType>(raw: unknown, schema: T): z.infer<T> {
  let text: string;
  if (typeof raw === "string") {
    text = raw;
  } else if (raw && typeof raw === "object" && "response" in raw) {
    const r = (raw as { response?: unknown }).response;
    if (typeof r === "string") text = r;
    else if (r && typeof r === "object") return schema.parse(r);
    else throw new Error(AI_ERROR);
  } else {
    throw new Error(AI_ERROR);
  }
  // Strip markdown fences if the model wrapped the JSON.
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "");
  return schema.parse(JSON.parse(cleaned));
}

async function runJson<T extends z.ZodType>(
  env: Env,
  model: string,
  messages: unknown[],
  schema: T,
  timeoutSecs: number,
): Promise<z.infer<T>> {
  const jsonSchema = z.toJSONSchema(schema, { target: "draft-7" });
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const result = (await withTimeout(
        env.AI.run(model as never, {
          messages,
          response_format: {
            type: "json_schema",
            json_schema: jsonSchema,
          },
        } as never),
        timeoutSecs * 1000,
      )) as unknown;
      return parseJson(result, schema);
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(AI_ERROR);
}

export async function completeText<T extends z.ZodType>(
  env: Env,
  prompt: string,
  schema: T,
  timeoutSecs: number,
): Promise<z.infer<T>> {
  return runJson(
    env,
    TEXT_MODEL,
    [
      { role: "system", content: SPECIALIST_SYSTEM },
      { role: "user", content: prompt },
    ],
    schema,
    timeoutSecs,
  );
}

export async function completeVision<T extends z.ZodType>(
  env: Env,
  prompt: string,
  image: { dataBase64: string; mimeType: string },
  schema: T,
  timeoutSecs: number,
): Promise<z.infer<T>> {
  return runJson(
    env,
    VISION_MODEL,
    [
      { role: "system", content: SPECIALIST_SYSTEM },
      {
        role: "user",
        content: [
          { type: "text", text: prompt },
          {
            type: "image_url",
            image_url: { url: `data:${image.mimeType};base64,${image.dataBase64}` },
          },
        ],
      },
    ],
    schema,
    timeoutSecs,
  );
}
