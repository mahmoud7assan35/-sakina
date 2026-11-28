// One-off probe: is Cloudflare Pages direct-upload (error 8000013) fixed?
// GET upload-token, then POST /pages/assets/check-missing with the real APK
// hash using the JWT. No staging, no upload, no deployment — read-only probe.
// Run: node ~/workspace/sakina-backend/scripts/pages-probe.mjs
// "fixed" (HTTP 200) -> run pages-stage-apk.mjs, then pages-deploy.mjs.
// "still-403" -> Cloudflare is still broken; stop and try another day.
import { execFileSync } from "node:child_process";

const HASH = "5854d1550bfbfad1437bb409d6f6ba07";

function execCode(code, timeout = 90000) {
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
    return { parseFailed: true, rawStart: text.slice(0, 200) };
  }
}

const tokFull = unwrap(
  execCode(
    "async () => { const r = await cloudflare.request({method:\"GET\", path: `/accounts/${accountId}/pages/projects/sakina-app/upload-token`}); return JSON.stringify({hasJwt: !!(r && r.result && r.result.jwt), jwt: r && r.result && r.result.jwt, success: r && r.success, errors: r && r.errors}); }",
  ),
);
console.log("token:", JSON.stringify({ hasJwt: tokFull.hasJwt, success: tokFull.success, errors: tokFull.errors }));
const jwt = tokFull?.jwt;
if (!jwt) {
  console.log("PROBE RESULT: no-jwt");
  process.exit(0);
}

const probe = unwrap(
  execCode(
    "async () => { try { " +
      'const cm = await fetch("https://api.cloudflare.com/client/v4/pages/assets/check-missing", {method:"POST", headers:{Authorization:"Bearer ' +
      jwt +
      '", "Content-Type":"application/json"}, body: JSON.stringify({hashes:["' +
      HASH +
      '"]})}); ' +
      "const cmJson = await cm.json().catch(e => ({parseErr: String(e)})); " +
      'return JSON.stringify({status: cm.status, success: cmJson && cmJson.success, errors: cmJson && cmJson.errors, result: cmJson && cmJson.result}); ' +
      '} catch (e) { return JSON.stringify({thrown: String(e && e.message || e).slice(0, 200)}); } }',
  ),
);
console.log("check-missing:", JSON.stringify(probe));
console.log(
  "PROBE RESULT:",
  probe && probe.status === 200 ? "fixed" : probe && probe.status === 403 ? "still-403" : "other-" + (probe && probe.status),
);
