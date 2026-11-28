#!/usr/bin/env node
// Staged deploy of the sakina-api Worker via `cloudflare execute`.
//
// Why staged: the `execute` code argument has a size limit (~64KB), while the
// gzipped+base64 worker bundle is ~129KB. So the bundle is staged in a temp
// D1 table in <=60KB chunks, then one execute call reassembles it, gunzips
// it and PUTs the worker script with its bindings.
//
// Usage: node deploy-staged.mjs setup | put0 | put1 | ... | deploy
//   setup  — (re)create the temp deploy_chunks table in D1
//   putN   — upload chunk N of /tmp/bundle.b64 into the table
//   deploy — reassemble + gunzip + PUT worker + drop the temp table
//
// Bindings on the live script (must match wrangler.jsonc minus R2, which is
// not enabled yet): D1 "DB", Workers AI "AI", plain_text ALLOWED_ORIGINS.
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const B64_PATH = "/tmp/bundle.b64";
const CHUNK = 60000;
const DB_ID = "f6ea0a94-3d42-4f85-bbd9-33e326f94aab";
const ORIGINS =
  "capacitor://localhost,https://localhost,http://localhost:8787,http://127.0.0.1:8787";

const step = process.argv[2];
if (!step) {
  console.error("usage: deploy-staged.mjs setup|putN|deploy");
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

// D1 query as a JS statement fragment (accountId is a sandbox global).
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

if (step === "setup") {
  execCode(
    "async () => { " +
      d1("DROP TABLE IF EXISTS deploy_chunks") +
      "; " +
      d1("CREATE TABLE deploy_chunks (id INTEGER PRIMARY KEY, chunk TEXT NOT NULL)") +
      '; return "setup ok"; }',
  );
} else if (step.startsWith("put")) {
  const n = Number(step.slice(3));
  const b64 = readFileSync(B64_PATH, "utf8").trim();
  const chunks = [];
  for (let i = 0; i < b64.length; i += CHUNK) chunks.push(b64.slice(i, i + CHUNK));
  if (Number.isNaN(n) || n < 0 || n >= chunks.length) {
    console.error(`bad chunk ${n}; bundle has ${chunks.length} chunks`);
    process.exit(1);
  }
  execCode(
    "async () => { " +
      d1("INSERT INTO deploy_chunks (id, chunk) VALUES (?, ?)", [n, chunks[n]]) +
      `; return "put${n} ok (${chunks[n].length} chars)"; }`,
  );
} else if (step === "deploy") {
  const code =
    "async () => { " +
    "const res = " +
    d1("SELECT chunk FROM deploy_chunks ORDER BY id ASC") +
    "; " +
    "const b64 = res.result[0].results.map(r => r.chunk).join(\"\"); " +
    "const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0)); " +
    'const js = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).text(); ' +
    "const metadata = {main_module:\"worker.js\",compatibility_date:\"2026-11-26\",compatibility_flags:[\"nodejs_compat\"],bindings:[{type:\"d1\",name:\"DB\",database_id:\"" +
    DB_ID +
    '"},{type:"ai",name:"AI"},{type:"plain_text",name:"ALLOWED_ORIGINS",text:"' +
    ORIGINS +
    '"}]}; ' +
    "const form = new FormData(); " +
    'form.append("metadata", new Blob([JSON.stringify(metadata)], {type:"application/json"})); ' +
    'form.append("worker.js", new Blob([js], {type:"application/javascript+module"}), "worker.js"); ' +
    "const put = " +
    'await cloudflare.request({method:"PUT",path:`/accounts/${accountId}/workers/scripts/sakina-api`,body:form}); ' +
    d1("DROP TABLE deploy_chunks") +
    "; " +
    "return {etag: put.result && put.result.etag, id: put.result && put.result.id, jsLen: js.length}; }";
  execCode(code);
} else {
  console.error("unknown step: " + step);
  process.exit(1);
}
