# CLINE-and-OMNIROUTER

Free, self-healing LLM routing for **Cline**: OmniRoute (`localhost:20128`) fronts a pool of
zero-cost model providers and rotates every request across them, failing over inside the
request whenever a target is rate-limited, credit-dead, or returns an error.

**Model ID used in Cline:** `or-free-quality-rotation`

---

## Architecture

```
Cline (OpenAI-compatible)
  │  http://localhost:20128/v1   model: or-free-quality-rotation
  ▼
OmniRoute  ── combo "or-free-quality-rotation" ── round-robin, 14 targets, in-request cascade
  │
  ├── OpenRouter :free models ── 3 accounts (multi-account failover)
  │      ├── openrouter-key1        (shared/contended key — opportunistic)
  │      ├── openrouter-personal    (own account #1, 50 req/day)
  │      └── openrouter-personal-2  (own account #2, 50 req/day)
  │
  ├── [dormant] Pollinations frontier models  (gpt-6.1-sol tier — needs Quest Pollen credit)
  ├── [dormant] Codex app-server (cxa/*)      (needs ChatGPT Plus)
  └── [side pool] Cloudflare Playground (cfp/*) — free forever, chat-only (prompt-emulated tools)
```

## The combo

`rotation-setup/combo.json` is the source of truth. Strategy `round-robin`,
`stickyRoundRobinLimit: 1`, session stickiness off, global `promptCacheAffinityEnabled: false`
— strict per-request rotation.

| Target | Role |
|---|---|
| nemotron-3-ultra-550b-a55b:free | Frontier free, 1M ctx, reasoning |
| nemotron-3-super-120b-a12b:free | Reasoning |
| nemotron-3.5-lightning:free | Fast |
| nemotron-3-nano-omni-30b-a3b-reasoning:free | Reasoning |
| nemotron-3.5-super-vl:free | Vision-capable |
| gemma-4-31b-it:free / gemma-4-26b-a4b-it:free | General / fast MoE |
| north-mini-code:free | Code-tuned |
| flint-v1.0:free | General fallback |
| laguna-s-2.1 / laguna-xs-2.1 / dots-3-note / lfm-2.5-2.6b | Panel depth (more landing spots) |
| xingchen-agi/xing4.0-29b-a4b:free | **Anchor** — most reliably warm, verified structured tool-calling |

Resilience mechanisms in the combo config:

- **In-request cascade** (`failoverBeforeRetry`, `fallbackDelayMs: 1000`) — walks past
  cooling targets; the caller still gets one answer whenever any target is warm.
- **`responseValidation.forbiddenSubstrings`** — upstream "not enough credits / top up or
  complete a quest / insufficient quota" answers arrive as **HTTP 200 with the error as
  message text**; these patterns fail the target over automatically so error text never
  reaches Cline as the assistant's reply.

## Operations

### Apply / recover (idempotent)

```bash
node rotation-setup/apply-rotation.cjs
```

Waits for server health, enforces settings, upserts the combo (create-or-update), smoke-probes.
Safe to run any number of times.

### Health probe

```bash
node rotation-setup/probe-rotation.cjs      # PASS / DEGRADED / DEAD + last-probe.json
```

Scheduled on this machine every 30 min via Windows Task Scheduler (`rotation-probe`).

### Environment variables (scripts)

| Var | Required | Meaning |
|---|---|---|
| `OMNIROUTE_CLIENT_KEY` | yes | OmniRoute client API key (the key Cline uses) |
| `OMNIROUTE_BASE` | no (default `http://localhost:20128`) | OmniRoute base URL |

Management API auth is derived locally from the machine ID + `~/.omniroute/cli-token-salt.json`
— no management credential is stored anywhere.

### Adding another OpenRouter account

1. Create account at https://openrouter.ai (Google/GitHub login, no card)
2. Keys → Create Key
3. OmniRoute dashboard → Providers → OpenRouter → add connection with the key

The combo needs **no edit** — provider-level targets automatically draw from every active
connection; dispatch picks whichever account is warm. Free quota is **per account**
(50 `:free` requests/day, plus RPM): multiple keys on one account share the pool and add nothing.

### Reviving dormant pools

| Pool | Gate | Revival |
|---|---|---|
| Pollinations (gpt-6.1-sol, gpt-5.3-codex, kimi-k3, nemotron-3-ultra, glm-5.3, deepseek-v4.1-flash) | Quest Pollen credit | https://enter.pollinations.ai → Quests tab (free) or top up (~$1/1 Pollen). Then re-add the 6 models to the top of `combo.json` and run apply. |
| Codex app-server (cxa/*, 52 GPT models) | ChatGPT Plus | Pipeline already wired (WS daemon + env vars); free ChatGPT accounts get **zero** models (verified). |
| Auggie (aug/*) | Augment account quota | CLI installed; account `topliquoragency@gmail.com` exhausted free usage. |
| ZCode (zc/*, GLM) | Z.ai account | Skipped by choice — 5-day trial only. |
| Devin (dva/*), UncloseAI (unc/*) | — | Paid account / beta closed. |

## Quota rules (learned live)

- OpenRouter `:free`: **50 requests/day per account**, resets midnight UTC; RPM caps per model.
  A shared key's limits are pooled across all its users — OpenRouter's own error says
  "add your own key to accumulate your rate limits". Own accounts are the fix; >3 accounts
  risks abuse flags.
- >50/day legitimately? **$10 of OpenRouter credits** lifts an account to ~1000 free-model
  req/day — cheaper and safer than key farming.
- Pollen: Quest Pollen spent first; expires after 12 months inactivity.
- Cloudflare Playground: anonymous, rate-limited per IP (6/hr class), tools prompt-emulated.

## Troubleshooting

| Symptom | Meaning | Action |
|---|---|---|
| `rate limit — cooling down (HTTP 429)` on Retry | 429 wave / daily caps | Retry in minutes; check `last-probe.json`; after 3 AM local (midnight UTC) quotas reset |
| `ALL_TARGETS_SKIPPED` | Whole panel cold simultaneously | Same as above — structural, self-heals |
| Credit/quota text shown in Cline | Should be impossible | Combo lost `responseValidation` — run `apply-rotation.cjs` |
| `Invalid management token` from scripts | Server restarted / salt rotated | Scripts re-derive the token automatically; ensure `~/.omniroute/cli-token-salt.json` exists |

## Security

- **No secrets in this repo.** API keys live in OmniRoute's encrypted store and in the
  Windows user environment (`OMNIROUTE_CLIENT_KEY`). `.gitignore` blocks env files, key
  material, logs, and probe output.
- The OmniRoute client key and all provider keys were redacted from every committed file.
- `cfp/*` and `auto/*` were evaluated and deliberately excluded from the Cline rotation:
  prompt-emulated tools return text pseudo-calls that break agentic tool loops.

## Files

```
rotation-setup/
  combo.json            # combo source of truth
  apply-rotation.cjs    # idempotent applier (health → settings → upsert → smoke probe)
  probe-rotation.cjs    # health probe (exit 0/1/2/3 + last-probe.json)
```
