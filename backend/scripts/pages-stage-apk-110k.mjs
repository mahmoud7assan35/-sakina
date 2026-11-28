#!/usr/bin/env node
// Stage the Sakina APK base64 into D1 table apk_chunks for pages-deploy.mjs.
//
// Why this exists: the original staging (40 x 110KB chunks) was dropped from
// D1 after the failed 2026-11-26 deploy attempt, and no staging script was
// saved. This rebuilds it with 60KB chunks (the `cloudflare execute` code
// argument caps at ~64KB, so 110KB chunks cannot be passed inline).
// Expected: base64 of sakina.apk is 4,344,472 chars -> 73 chunks of 60,000.
//
// Usage:
//   node pages-stage-apk.mjs setup     # (re)create apk_chunks
//   node pages-stage-apk-110k.mjs put0 ... put39   # upload each chunk
//   node pages-stage-apk.mjs verify    # expect n=73, chars=4344472
// Then run: node pages-deploy.mjs
// (pages-deploy.mjs verifies total chars, not chunk count.)
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const APK_PATH = "/home/hatch/workspace/your_files/sakina.apk";
const CHUNK = 110000;
const EXPECTED_B64_LEN = 4547620;
const DB_ID = "f6ea0a94-3d42-4f85-bbd9-33e326f94aab";

const step = process.argv[2];
if (!step) {
  console.error("usage: pages-stage-apk.mjs setup|putN|verify");
  process.exit(1);
}

function execCode(code) {
  const out = execFileSync(
    "/opt/hatch/bin/cloudflare",
    ["execute", "--arguments-json", JSON.stringify({ code })],
    { encoding: "utf8", maxBuffer: 20 * 1024 * 1024 },
  );
  process.stdout.write(out);
}

function d1(sql, params = []) {
  return (
    'await cloudflare.request({method:"POST",path:`/accounts/${accountId}/d1/database/' +
    DB_ID +
    '/query`,body:{sql:' +
    JSON.stringify(sql) +
    ",params:" +
    JSON.stringify(params) +
    "}})"
  );
}

function chunks() {
  const b64 = readFileSync(APK_PATH).toString("base64");
  if (b64.length !== EXPECTED_B64_LEN) {
    console.error(`APK base64 length ${b64.length} != expected ${EXPECTED_B64_LEN}; abort (wrong APK?)`);
    process.exit(1);
  }
  const out = [];
  for (let i = 0; i < b64.length; i += CHUNK) out.push(b64.slice(i, i + CHUNK));
  return out;
}

if (step === "setup") {
  execCode(
    "async () => { " +
      d1("DROP TABLE IF EXISTS apk_chunks") +
      "; " +
      d1("CREATE TABLE apk_chunks (id INTEGER PRIMARY KEY, chunk TEXT NOT NULL)") +
      '; return "setup ok"; }',
  );
} else if (step.startsWith("put")) {
  const n = Number(step.slice(3));
  const all = chunks();
  if (Number.isNaN(n) || n < 0 || n >= all.length) {
    console.error(`bad chunk ${n}; APK has ${all.length} chunks`);
    process.exit(1);
  }
  execCode(
    "async () => { " +
      d1("INSERT INTO apk_chunks (id, chunk) VALUES (?, ?)", [n, all[n]]) +
      `; return "put${n} ok (${all[n].length} chars)"; }`,
  );
} else if (step === "verify") {
  execCode(
    "async () => { const r = " +
      d1("SELECT COUNT(*) AS n, SUM(LENGTH(chunk)) AS chars FROM apk_chunks") +
      '; const row = r.result[0].results[0]; return JSON.stringify({n: row.n, chars: row.chars, ok: row.n === ' +
      chunks().length +
      " && row.chars === " +
      EXPECTED_B64_LEN +
      "}); }",
  );
} else {
  console.error("unknown step: " + step);
  process.exit(1);
}
