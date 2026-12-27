#!/usr/bin/env node
/**
 * apply-rotation.cjs — idempotent setup applier for the free-model rotation.
 *
 * Safe to run any number of times: creates the combo if absent, updates it if
 * it drifted, enforces the required global settings, then smoke-probes.
 *
 * Env:
 *   OMNIROUTE_CLIENT_KEY  (required) OmniRoute client API key (the key Cline uses)
 *   OMNIROUTE_BASE        (optional, default http://localhost:20128)
 *
 * Usage:  node apply-rotation.cjs
 * Exit 0 = applied (probe result reported, WARN does not fail the apply).
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const BASE = process.env.OMNIROUTE_BASE || "http://localhost:20128";
const API_KEY = process.env.OMNIROUTE_CLIENT_KEY;
if (!API_KEY) {
  console.error("FAIL: set OMNIROUTE_CLIENT_KEY (the OmniRoute client API key)");
  process.exit(2);
}
const COMBO_FILE = path.join(__dirname, "combo.json");
const SETTINGS = { promptCacheAffinityEnabled: false };

function cliToken() {
  const machineId = require(path.join(
    process.env.APPDATA,
    "npm/node_modules/omniroute/node_modules/node-machine-id"
  ));
  const saltFile = path.join(os.homedir(), ".omniroute", "cli-token-salt.json");
  const salt = JSON.parse(fs.readFileSync(saltFile, "utf8")).salt;
  const rawId = machineId.machineIdSync(true);
  return crypto.createHmac("sha256", rawId).update(salt).digest("hex");
}

async function mgmt(pathname, method, body) {
  const res = await fetch(BASE + pathname, {
    method,
    headers: { "x-omniroute-cli-token": cliToken(), "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

async function chat(model, messages, extra = {}) {
  const res = await fetch(BASE + "/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model, messages, max_tokens: 200, ...extra }),
  });
  const modelUsed = res.headers.get("x-omniroute-model");
  const fallbacks = res.headers.get("x-omniroute-fallback-attempts");
  const json = await res.json().catch(() => ({}));
  return { status: res.status, modelUsed, fallbacks, json };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // 1. Server must be healthy (wait up to 60s — covers boot/restart races)
  let healthy = false;
  for (let i = 0; i < 12; i++) {
    try {
      const r = await fetch(BASE + "/api/monitoring/health");
      if (r.ok) { healthy = true; break; }
    } catch {}
    await sleep(5000);
  }
  if (!healthy) { console.error("FAIL: server not healthy at " + BASE); process.exit(2); }
  console.log("OK  server healthy");

  // 2. Enforce settings (idempotent PUT)
  const s = await mgmt("/api/settings", "PUT", SETTINGS);
  console.log(s.status < 300 ? "OK  settings enforced" : "WARN settings: HTTP " + s.status);

  // 3. Upsert combo by name
  const desired = JSON.parse(fs.readFileSync(COMBO_FILE, "utf8"));
  const list = await mgmt("/api/combos?limit=100", "GET");
  const existing = (list.json.combos || []).find((c) => c.name === desired.name);
  let result;
  if (existing) {
    result = await mgmt("/api/combos/" + existing.id, "PUT", desired);
    console.log(result.status < 300 ? "OK  combo updated (" + existing.id + ")" : "FAIL combo update: " + JSON.stringify(result.json).slice(0, 200));
  } else {
    result = await mgmt("/api/combos", "POST", desired);
    console.log(result.status < 300 ? "OK  combo created" : "FAIL combo create: " + JSON.stringify(result.json).slice(0, 200));
  }
  if (result.status >= 300) process.exit(1);

  // 4. Smoke probe (WARN only — a cold panel must not fail the apply)
  const probe = await chat(desired.name, [{ role: "user", content: "Reply with PONG only." }]);
  const content = probe.json.choices?.[0]?.message?.content || "";
  if (probe.json.error) {
    console.log("WARN smoke probe failed (panel likely cold): " + String(probe.json.error.message).slice(0, 100));
  } else if (/credits|quota/i.test(content)) {
    console.log("WARN smoke probe returned error-text (validation should catch in rotation)");
  } else {
    console.log("OK  smoke probe served by " + probe.modelUsed + " (fallbacks=" + probe.fallbacks + ")");
  }
  console.log("APPLIED");
})();
