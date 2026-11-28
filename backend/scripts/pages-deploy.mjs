// Pages Direct Upload for the Sakina APK (correct 4-step flow).
// Kept under ~/workspace (survives VM restarts) — /tmp is wiped on restart.
// Flow: GET upload-token (JWT) -> POST /pages/assets/upload?base64=true (JWT)
// -> POST /pages/assets/upsert-hashes (JWT) -> POST deployments (OAuth, manifest).
// The APK base64 lives staged in D1 table apk_chunks (see pages-stage-apk.mjs:
// 73 x 60KB chunks, 4,344,472 chars total). Run: node ~/workspace/sakina-backend/scripts/pages-deploy.mjs
import { execFileSync } from "node:child_process";

const DB_ID = "f6ea0a94-3d42-4f85-bbd9-33e326f94aab";
const HASH = "5854d1550bfbfad1437bb409d6f6ba07"; // blake3(b64 + "apk")[:32]
const SIZE = 3258353;

function execCode(code, timeout = 300000) {
  const out = execFileSync(
    "/opt/hatch/bin/cloudflare",
    ["execute", "--arguments-json", JSON.stringify({ code })],
    { encoding: "utf8", maxBuffer: 20 * 1024 * 1024, timeout },
  );
  return JSON.parse(out);
}
function unwrap(out) {
  const text = out?.content?.[0]?.text ?? "";
  try {
    return JSON.parse(text);
  } catch {
    return { parseFailed: true, rawStart: text.slice(0, 120) };
  }
}

const cnt = unwrap(execCode(
  "async () => { const r = await cloudflare.request({method:\"POST\",path:`/accounts/${accountId}/d1/database/" +
    DB_ID +
    "/query`,body:{sql:\"SELECT COUNT(*) AS n, SUM(LENGTH(chunk)) AS chars FROM apk_chunks\"}}); return JSON.stringify(r.result[0].results[0]); }",
  90000,
));
console.log("chunks in D1:", JSON.stringify(cnt));
if (!cnt || cnt.chars !== 4344472) { console.error("NOT ALL CHUNKS STAGED, ABORT"); process.exit(1); }

// NOTE: upload-token is a GET, not POST (POST returns 405 method_not_allowed).
const tokFull = unwrap(execCode(
  "async () => { const r = await cloudflare.request({method:\"GET\", path: `/accounts/${accountId}/pages/projects/sakina-app/upload-token`}); return JSON.stringify({hasJwt: !!(r && r.result && r.result.jwt), jwt: r && r.result && r.result.jwt, success: r && r.success, errors: r && r.errors}); }",
  90000,
));
console.log("token:", JSON.stringify({ hasJwt: tokFull.hasJwt, success: tokFull.success, errors: tokFull.errors }));
const jwt = tokFull?.jwt;
if (!jwt) { console.error("NO JWT, ABORT"); process.exit(1); }

const deployCode =
  "async () => { try { " +
  "const res = await cloudflare.request({method:\"POST\",path:`/accounts/${accountId}/d1/database/" +
  DB_ID +
  "/query`,body:{sql:\"SELECT chunk FROM apk_chunks ORDER BY id ASC\"}}); " +
  "const b64 = res.result[0].results.map(r => r.chunk).join(\"\"); " +
  'const up = await fetch("https://api.cloudflare.com/client/v4/pages/assets/upload?base64=true", {method:"POST", headers:{Authorization:"Bearer ' +
  jwt +
  '", "Content-Type":"application/json"}, body: JSON.stringify([{key:"' + HASH + '", value: b64, base64: true, metadata:{contentType:"application/vnd.android.package-archive"}}])}); ' +
  "const upJson = await up.json().catch(e => ({parseErr: String(e)})); " +
  'const hs = await fetch("https://api.cloudflare.com/client/v4/pages/assets/upsert-hashes", {method:"POST", headers:{Authorization:"Bearer ' +
  jwt +
  '", "Content-Type":"application/json"}, body: JSON.stringify({hashes:["' + HASH + '"]})}); ' +
  "const hsJson = await hs.json().catch(e => ({parseErr: String(e)})); " +
  "const form = new FormData(); " +
  'form.append("manifest", JSON.stringify({"/sakina.apk": {hash:"' + HASH + '", size:' + SIZE + '}})); ' +
  'form.append("branch", "main"); ' +
  "const dep = await cloudflare.request({method:\"POST\",path:`/accounts/${accountId}/pages/projects/sakina-app/deployments`,body:form}); " +
  "await cloudflare.request({method:\"POST\",path:`/accounts/${accountId}/d1/database/" +
  DB_ID +
  "/query`,body:{sql:\"DROP TABLE apk_chunks\"}}); " +
  'return JSON.stringify({b64len: b64.length, uploadStatus: up.status, uploadOk: upJson && upJson.success, uploadErrCodes: (upJson && upJson.errors || []).map(e => e.code), upsertStatus: hs.status, upsertOk: hsJson && hsJson.success, upsertErrCodes: (hsJson && hsJson.errors || []).map(e => e.code), depUrl: dep && dep.result && dep.result.url, depFileCount: dep && dep.result && dep.result.file_count, depSuccess: dep && dep.success, depErrCodes: (dep && dep.errors || []).map(e => e.code)}); ' +
  '} catch (e) { return JSON.stringify({thrown: String(e && e.message || e).slice(0, 200)}); } }';
console.log("deploy:", JSON.stringify(unwrap(execCode(deployCode))).slice(0, 700));
console.log("DONE");
