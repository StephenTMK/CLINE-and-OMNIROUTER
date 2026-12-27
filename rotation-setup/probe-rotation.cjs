#!/usr/bin/env node
/**
 * probe-rotation.cjs — health check for the free-model rotation.
 *
 * Sends two spaced requests through the combo, records which targets served,
 * and writes a JSON report next to this script. Designed for scheduling:
 *   schtasks //create //tn "rotation-probe" //tr "node <this dir>\probe-rotation.cjs"
 *            //sc minute //mo 30 //rl LIMITED
 *
 * Env:
 *   OMNIROUTE_CLIENT_KEY  (required) OmniRoute client API key
 *   OMNIROUTE_BASE        (optional, default http://localhost:20128)
 *
 * Exit codes: 0 = PASS, 1 = DEGRADED (answered but heavy fallbacks),
 *             2 = DEAD (no answer), 3 = server unreachable.
 */
const fs = require("node:fs");
const path = require("node:path");

const BASE = process.env.OMNIROUTE_BASE || "http://localhost:20128";
const API_KEY = process.env.OMNIROUTE_CLIENT_KEY;
if (!API_KEY) {
  console.error("FAIL: set OMNIROUTE_CLIENT_KEY (the OmniRoute client API key)");
  process.exit(3);
}
const COMBO = "or-free-quality-rotation";
const REPORT = path.join(__dirname, "last-probe.json");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function once() {
  const t0 = Date.now();
  try {
    const res = await fetch(BASE + "/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: COMBO,
        messages: [{ role: "user", content: "Reply with PONG only." }],
        max_tokens: 300,
      }),
      signal: AbortSignal.timeout(120000),
    });
    const json = await res.json().catch(() => ({}));
    return {
      ok: res.ok && !json.error,
      ms: Date.now() - t0,
      model: res.headers.get("x-omniroute-model"),
      fallbacks: Number(res.headers.get("x-omniroute-fallback-attempts") || 0),
      cost: res.headers.get("x-omniroute-response-cost"),
      error: json.error ? String(json.error.message).slice(0, 200) : undefined,
      leak: /have enough credits|not enough credits|complete a quest/i.test(json.choices?.[0]?.message?.content || ""),
    };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, error: String(e).slice(0, 200) };
  }
}

(async () => {
  let healthy = false;
  try { healthy = (await fetch(BASE + "/api/monitoring/health")).ok; } catch {}
  if (!healthy) {
    fs.writeFileSync(REPORT, JSON.stringify({ status: "SERVER_DOWN", at: new Date().toISOString() }, null, 2));
    console.log("SERVER_DOWN");
    process.exit(3);
  }

  const a = await once();
  await sleep(10000);
  const b = await once();

  const answered = [a, b].filter((r) => r.ok);
  const leaks = [a, b].filter((r) => r.leak);
  const worstFallback = Math.max(a.fallbacks || 0, b.fallbacks || 0);

  let status, code;
  if (answered.length === 0) { status = "DEAD"; code = 2; }
  else if (leaks.length > 0 || worstFallback >= 8 || answered.length === 1) { status = "DEGRADED"; code = 1; }
  else { status = "PASS"; code = 0; }

  const report = {
    status, at: new Date().toISOString(),
    probes: [a, b].map((r) => ({ ...r, model: r.model, ms: r.ms })),
    note: status === "PASS" ? "rotation healthy"
      : status === "DEGRADED" ? "answered, but with heavy cascade fallbacks or an error-text leak — panel under quota pressure"
      : "no target answered — check daily quotas (reset midnight UTC) and cooldown waves",
  };
  fs.writeFileSync(REPORT, JSON.stringify(report, null, 2));
  console.log(status + "  served=" + answered.map((r) => r.model).join(",") + "  report=" + REPORT);
  process.exit(code);
})();
