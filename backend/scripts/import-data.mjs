#!/usr/bin/env node
/**
 * import-data.mjs — import a JSON export of the legacy Sakina app database
 * into the remote Cloudflare D1 database `sakina-db`.
 *
 * Usage:
 *   CLOUDFLARE_API_TOKEN="<token with D1 edit permission>" \
 *     node scripts/import-data.mjs <export.json> [--force] [--dry-run] [--chunk N]
 *
 *   <export.json>   Path to the export file (see scripts/EXPORT_FORMAT.md).
 *                   The export is supplied by the parent agent via the
 *                   artifact-data route — NEVER run this script against the
 *                   ts-space app.db directly.
 *   --force         Import even if the target D1 tables already hold rows.
 *                   Without it the script aborts when any target table is
 *                   non-empty, so a re-run cannot silently duplicate data.
 *   --dry-run       Validate the export and print the per-table plan without
 *                   calling the Cloudflare API.
 *   --chunk N       Rows per INSERT statement (default 50).
 *
 * Environment:
 *   CLOUDFLARE_API_TOKEN       Required (unless --dry-run). An API token with
 *                              D1 edit permission on this account. Never put
 *                              it in a file, in chat, or on the command line
 *                              where shell history would keep it — pass it
 *                              through the environment only.
 *   CLOUDFLARE_ACCOUNT_ID     Default: 32e9a0043bf03f9873382719f6a62aff
 *   CLOUDFLARE_D1_DATABASE_ID Default: f6ea0a94-3d42-4f85-bbd9-33e326f94aab
 *                              (D1 database `sakina-db`).
 *
 * How it works:
 *   1. Reads and validates the export (unknown tables/columns and missing
 *      NOT NULL columns are rejected before anything is sent).
 *   2. Checks the current row count of every table in the remote D1 and
 *      aborts if any table is non-empty (unless --force).
 *   3. Inserts table by table in dependency-safe order (users first, then
 *      everything that references users, then call_signals / session_notes /
 *      session_reminders last), preserving the original `id` values so
 *      cross-table references (session_id, call_id, sender_id, …) keep
 *      working. One multi-row `INSERT OR REPLACE` per chunk, sent through
 *      the D1 query API (POST /client/v4/accounts/{id}/d1/database/{db}/query).
 *   4. Verifies with SELECT COUNT(*) per table and reports expected vs
 *      actual; exits non-zero on any mismatch.
 *
 * Notes:
 *   - The D1 schema has no FOREIGN KEY constraints, but the insert order
 *     above still matters for readability and for any future constraint.
 *   - `image_analyses.blob_key` values are copied as-is. The image bytes
 *     live in R2 (bucket `sakina-blobs`) and are NOT migrated by this
 *     script — the matching R2 objects must exist or image serving 404s.
 *   - The export contains password hashes and login tokens: treat the file
 *     as sensitive and delete it after a successful import.
 *   - B3 scoping: `assessments.user_id`, `image_analyses.user_id`,
 *     `chat_messages.user_id` and `sessions.patient_id` are nullable.
 *     Legacy rows with NULL there are visible to the doctor only (patients
 *     only ever see rows whose owner column equals their own user id).
 */

import { readFileSync } from "node:fs";

const ACCOUNT_ID =
  process.env.CLOUDFLARE_ACCOUNT_ID ?? "32e9a0043bf03f9873382719f6a62aff";
const DATABASE_ID =
  process.env.CLOUDFLARE_D1_DATABASE_ID ??
  "f6ea0a94-3d42-4f85-bbd9-33e326f94aab";
const API_BASE = "https://api.cloudflare.com/client/v4";

/**
 * Column spec per table, in dependency-safe import order.
 * type: "int" | "real" | "text" | "bool" (stored as 0/1) | "json" (text column
 *       holding JSON — an object/array value is stringified) | "ts" (epoch-ms
 *       integer; an ISO-8601 string or epoch seconds are converted).
 * required: column is NOT NULL in the D1 schema and has no SQL default, so
 *       the export must provide it (except `created_at`/`updated_at`, which
 *       the script fills with the current time and warns about — see below).
 * nullable: column may be null (B3 owner columns and optional references).
 */
const TABLES = [
  {
    name: "users",
    columns: [
      { name: "id", type: "int" },
      { name: "name", type: "text", required: true },
      { name: "email", type: "text", required: true },
      { name: "password_hash", type: "text", required: true },
      { name: "role", type: "text", required: true },
      { name: "created_at", type: "ts" },
    ],
  },
  {
    name: "wallet",
    columns: [
      // wallet.id is INTEGER PRIMARY KEY without AUTOINCREMENT: the export
      // must supply it (normally a single row with id 1).
      { name: "id", type: "int", required: true },
      { name: "balance_egp", type: "real", required: true },
    ],
  },
  {
    name: "auth_tokens",
    columns: [
      { name: "id", type: "int" },
      { name: "token", type: "text", required: true },
      { name: "user_id", type: "int", required: true },
      { name: "created_at", type: "ts" },
    ],
  },
  {
    name: "assessments",
    columns: [
      { name: "id", type: "int" },
      { name: "questionnaire_id", type: "text", required: true },
      { name: "questionnaire_title", type: "text", required: true },
      { name: "audience", type: "text", required: true },
      { name: "answers_json", type: "json", required: true },
      { name: "total_score", type: "int", required: true },
      { name: "max_score", type: "int", required: true },
      { name: "band", type: "text", required: true },
      { name: "feedback", type: "text", required: true },
      { name: "user_id", type: "int", nullable: true },
      { name: "created_at", type: "ts" },
    ],
  },
  {
    name: "image_analyses",
    columns: [
      { name: "id", type: "int" },
      { name: "blob_key", type: "text", required: true },
      { name: "audience", type: "text", required: true },
      { name: "note", type: "text" },
      { name: "description", type: "text", required: true },
      { name: "colors", type: "json", required: true },
      { name: "feelings", type: "json", required: true },
      { name: "therapist_reply", type: "text", required: true },
      { name: "user_id", type: "int", nullable: true },
      { name: "created_at", type: "ts" },
    ],
  },
  {
    name: "chat_messages",
    columns: [
      { name: "id", type: "int" },
      { name: "role", type: "text", required: true },
      { name: "text", type: "text", required: true },
      { name: "user_id", type: "int", nullable: true },
      { name: "created_at", type: "ts" },
    ],
  },
  {
    name: "sessions",
    columns: [
      { name: "id", type: "int" },
      { name: "audience", type: "text", required: true },
      { name: "kind", type: "text", required: true },
      { name: "date", type: "text", required: true },
      { name: "time", type: "text", required: true },
      { name: "duration_min", type: "int", required: true },
      { name: "price_egp", type: "real", required: true },
      { name: "status", type: "text" },
      { name: "paid", type: "bool" },
      { name: "payment_claimed", type: "bool" },
      { name: "patient_id", type: "int", nullable: true },
      { name: "created_at", type: "ts" },
    ],
  },
  {
    name: "transactions",
    columns: [
      { name: "id", type: "int" },
      { name: "kind", type: "text", required: true },
      { name: "title", type: "text", required: true },
      { name: "recipient", type: "text" },
      { name: "amount_egp", type: "real", required: true },
      { name: "created_at", type: "ts" },
    ],
  },
  {
    name: "direct_messages",
    columns: [
      { name: "id", type: "int" },
      { name: "sender_id", type: "int", required: true },
      { name: "receiver_id", type: "int", required: true },
      { name: "text", type: "text", required: true },
      { name: "created_at", type: "ts" },
    ],
  },
  {
    name: "doctor_slots",
    columns: [
      { name: "id", type: "int" },
      { name: "doctor_id", type: "int", required: true },
      { name: "date", type: "text", required: true },
      { name: "time", type: "text", required: true },
      { name: "kind", type: "text" },
      { name: "price_egp", type: "real", required: true },
      { name: "booked", type: "bool" },
      { name: "created_at", type: "ts" },
    ],
  },
  {
    name: "session_notes",
    columns: [
      { name: "id", type: "int" },
      { name: "session_id", type: "int", required: true },
      { name: "doctor_id", type: "int", required: true },
      { name: "note", type: "text", required: true },
      { name: "created_at", type: "ts" },
    ],
  },
  {
    name: "notifications",
    columns: [
      { name: "id", type: "int" },
      { name: "target_role", type: "text", required: true },
      { name: "kind", type: "text" },
      { name: "text", type: "text", required: true },
      { name: "is_read", type: "bool" },
      { name: "created_at", type: "ts" },
    ],
  },
  {
    name: "calls",
    columns: [
      { name: "id", type: "int" },
      { name: "caller_id", type: "int", required: true },
      { name: "callee_id", type: "int", required: true },
      { name: "kind", type: "text", required: true },
      { name: "session_id", type: "int", nullable: true },
      { name: "status", type: "text" },
      { name: "created_at", type: "ts" },
      { name: "updated_at", type: "ts" },
    ],
  },
  {
    name: "call_signals",
    columns: [
      { name: "id", type: "int" },
      { name: "call_id", type: "int", required: true },
      { name: "sender_id", type: "int", required: true },
      { name: "kind", type: "text", required: true },
      { name: "payload", type: "json", required: true },
      { name: "created_at", type: "ts" },
    ],
  },
  {
    name: "ratings",
    columns: [
      { name: "id", type: "int" },
      { name: "patient_id", type: "int", required: true },
      { name: "patient_name", type: "text", required: true },
      { name: "stars", type: "int", required: true },
      { name: "comment", type: "text" },
      { name: "session_id", type: "int", nullable: true },
      { name: "created_at", type: "ts" },
    ],
  },
  {
    name: "mood_logs",
    columns: [
      { name: "id", type: "int" },
      { name: "user_id", type: "int", required: true },
      { name: "date", type: "text", required: true },
      { name: "mood", type: "int", required: true },
      { name: "note", type: "text" },
      { name: "created_at", type: "ts" },
    ],
  },
  {
    name: "journal_entries",
    columns: [
      { name: "id", type: "int" },
      { name: "user_id", type: "int", required: true },
      { name: "text", type: "text", required: true },
      { name: "created_at", type: "ts" },
    ],
  },
  {
    name: "session_reminders",
    columns: [
      { name: "id", type: "int" },
      { name: "session_id", type: "int", required: true },
      { name: "created_at", type: "ts" },
    ],
  },
];

const TABLE_BY_NAME = new Map(TABLES.map((t) => [t.name, t]));

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

/** Coerce one export value to the D1 column type; throws on bad input. */
function coerce(table, column, value, rowIndex) {
  const where = `${table}[${rowIndex}].${column.name}`;
  if (value === null || value === undefined) {
    if (column.required) fail(`${where} is required but missing/null`);
    if (column.type === "ts") return Date.now(); // fill + warn (counted by caller)
    return null;
  }
  switch (column.type) {
    case "int": {
      if (typeof value === "boolean") fail(`${where} must be an integer`);
      const n = Number(value);
      if (!Number.isInteger(n)) fail(`${where} must be an integer, got ${JSON.stringify(value)}`);
      return n;
    }
    case "real": {
      const n = Number(value);
      if (!Number.isFinite(n)) fail(`${where} must be a number, got ${JSON.stringify(value)}`);
      return n;
    }
    case "text": {
      if (typeof value !== "string") fail(`${where} must be a string`);
      return value;
    }
    case "bool": {
      if (value === true || value === 1 || value === "true") return 1;
      if (value === false || value === 0 || value === "false") return 0;
      fail(`${where} must be a boolean (or 0/1)`);
      return 0;
    }
    case "json":
      return typeof value === "string" ? value : JSON.stringify(value);
    case "ts": {
      if (typeof value === "number") {
        // Epoch seconds (10 digits) vs epoch milliseconds (13 digits).
        return value < 10_000_000_000 ? value * 1000 : value;
      }
      if (typeof value === "string") {
        const ms = Date.parse(value);
        if (Number.isNaN(ms)) fail(`${where} is not a valid ISO-8601 date: ${value}`);
        return ms;
      }
      fail(`${where} must be an epoch-ms number or ISO-8601 string`);
      return 0;
    }
    default:
      fail(`unknown column type ${column.type}`);
      return null;
  }
}

/** Validate the export and return { tableName: [normalized row, …] }. */
function prepareRows(data) {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    fail("export must be a JSON object of { tableName: [ rows ] }");
  }
  for (const key of Object.keys(data)) {
    if (!TABLE_BY_NAME.has(key)) fail(`unknown table in export: ${key}`);
    if (!Array.isArray(data[key])) fail(`export.${key} must be an array of rows`);
  }
  const prepared = {};
  let filledTimestamps = 0;
  let missingIds = 0;
  for (const table of TABLES) {
    const rows = data[table.name] ?? [];
    prepared[table.name] = rows.map((row, i) => {
      if (typeof row !== "object" || row === null || Array.isArray(row)) {
        fail(`${table.name}[${i}] must be an object`);
      }
      for (const key of Object.keys(row)) {
        if (!table.columns.some((c) => c.name === key)) {
          fail(`${table.name}[${i}] has unknown column: ${key}`);
        }
      }
      const out = {};
      for (const column of table.columns) {
        const raw = row[column.name];
        if ((raw === null || raw === undefined) && column.type === "ts") {
          filledTimestamps++;
        }
        if (column.name === "id" && (raw === null || raw === undefined)) {
          missingIds++;
        }
        const value = coerce(table.name, column, raw, i);
        // Omit a missing id so SQLite auto-assigns one; keep every other
        // column (including explicit nulls) in the INSERT.
        if (column.name === "id" && (raw === null || raw === undefined)) continue;
        out[column.name] = value;
      }
      return out;
    });
  }
  if (filledTimestamps > 0) {
    console.warn(
      `warning: ${filledTimestamps} row(s) had no created_at/updated_at — filled with the current time`,
    );
  }
  if (missingIds > 0) {
    console.warn(
      `warning: ${missingIds} row(s) had no id — SQLite will auto-assign one, ` +
        `which breaks cross-table references (session_id, call_id, …) for those rows`,
    );
  }
  return prepared;
}

/** One D1 query-API call. Returns the first result set's rows. */
async function d1Query(token, sql, params = []) {
  const res = await fetch(
    `${API_BASE}/accounts/${ACCOUNT_ID}/d1/database/${DATABASE_ID}/query`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ sql, params }),
    },
  );
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.success === false) {
    const detail = (body.errors ?? []).map((e) => e.message).join("; ") || res.statusText;
    throw new Error(`D1 query failed (${res.status}): ${detail} — SQL: ${sql.slice(0, 120)}`);
  }
  return body.result?.[0]?.results ?? [];
}

async function getCounts(token) {
  const counts = {};
  for (const table of TABLES) {
    const rows = await d1Query(token, `SELECT COUNT(*) AS c FROM ${table.name}`);
    counts[table.name] = rows[0]?.c ?? 0;
  }
  return counts;
}

function chunk(array, size) {
  const out = [];
  for (let i = 0; i < array.length; i += size) out.push(array.slice(i, i + size));
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith("--"));
  const force = args.includes("--force");
  const dryRun = args.includes("--dry-run");
  const chunkArg = args.find((a) => a.startsWith("--chunk"));
  const chunkSize = chunkArg ? Number(chunkArg.split("=")[1] ?? args[args.indexOf(chunkArg) + 1]) : 50;
  if (!file) {
    fail("usage: node scripts/import-data.mjs <export.json> [--force] [--dry-run] [--chunk N]");
  }
  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > 100) {
    fail("--chunk must be an integer between 1 and 100");
  }
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token && !dryRun) {
    fail("CLOUDFLARE_API_TOKEN is not set (required; pass it via the environment, never in a file or chat)");
  }

  let data;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    fail(`cannot read/parse ${file}: ${e.message}`);
  }
  const prepared = prepareRows(data);
  const total = Object.values(prepared).reduce((n, rows) => n + rows.length, 0);
  console.log(`export validated: ${total} row(s) across ${TABLES.length} tables`);
  for (const table of TABLES) {
    if (prepared[table.name].length > 0) {
      console.log(`  ${table.name}: ${prepared[table.name].length}`);
    }
  }
  if (total === 0) fail("export contains no rows — nothing to import");
  if (dryRun) {
    console.log("dry run: no API calls made");
    return;
  }

  // Pre-check: refuse to import into non-empty tables unless --force.
  const before = await getCounts(token);
  const nonEmpty = TABLES.filter((t) => before[t.name] > 0).map((t) => t.name);
  if (nonEmpty.length > 0 && !force) {
    fail(
      `target D1 already has rows in: ${nonEmpty.join(", ")} ` +
        `(counts: ${nonEmpty.map((n) => `${n}=${before[n]}`).join(", ")}). ` +
        `Re-run with --force to import anyway (INSERT OR REPLACE overwrites matching ids).`,
    );
  }
  if (nonEmpty.length > 0) {
    console.warn(`warning: --force given; importing into non-empty tables: ${nonEmpty.join(", ")}`);
  }

  // Insert table by table in dependency-safe order.
  for (const table of TABLES) {
    const rows = prepared[table.name];
    if (rows.length === 0) continue;
    for (const batch of chunk(rows, chunkSize)) {
      // One multi-row INSERT per request (the D1 query API takes a single
      // statement object per call; an array batch is rejected, code 7400).
      const columns = Object.keys(batch[0]);
      const placeholders = batch
        .map(() => `(${columns.map(() => "?").join(", ")})`)
        .join(", ");
      const sql =
        `INSERT OR REPLACE INTO ${table.name} (${columns.join(", ")}) VALUES ${placeholders}`;
      const params = batch.flatMap((row) => columns.map((c) => row[c] ?? null));
      await d1Query(token, sql, params);
    }
    console.log(`imported ${table.name}: ${rows.length} row(s)`);
  }

  // Verify: counts afterwards must equal (before + imported) per table.
  const after = await getCounts(token);
  console.log("verification (expected -> actual):");
  let ok = true;
  for (const table of TABLES) {
    const expected = (before[table.name] ?? 0) + prepared[table.name].length;
    const actual = after[table.name];
    const mark = expected === actual ? "ok" : "MISMATCH";
    if (expected !== actual) ok = false;
    console.log(`  ${table.name}: ${expected} -> ${actual} ${mark}`);
  }
  if (!ok) fail("verification failed: some table counts do not match the import");
  console.log("import complete and verified.");
}

main().catch((e) => fail(e.message));
