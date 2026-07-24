# AGENTS.md

> Context for AI coding agents working on this repo.
> This is a **Pi Session Manager (PSM) browser plugin**, not the PSM app itself.
> Full design: [`PLAN.md`](./PLAN.md). Read it before non-trivial changes.

## Project

**psm-cost-per-project** — a PSM browser plugin that adds a first-class app view
showing **total AI spend broken down by project (working directory)**, plus
session counts, token counts, and per-model cost splits. Fills a gap in the PSM
Dashboard, which shows cost only as a grand total (or re-filtered to one project
at a time) and carries no cost field in its per-project breakdown.

- **"Spent" = tokens + $** (no wall-clock time — PSM has no per-session duration data).
- Per-model breakdown is in scope for v1 (each project's drill-down shows cost by model).
- Distribution: Dev Preview while building, then npm package into PSM's managed workspace.

## Stack

- **TypeScript + Vite** (library mode, ESM `.mjs` output) — browser-compatible bundle.
- **PSM Plugin SDK** (`@pi-session-manager/plugin-sdk`) — manifest + host-context types only.
- **Host React runtime** — read from `globalThis.__PSM_HOST_REACT__` via `host-react.ts`; **never** import `react` as a runtime dependency (host injects it). Class components preferred (safest across host versions — matches `psm-word-cloud`).
- **vitest** for unit tests.
- Package manager: **pnpm** (to match PSM's workspace).

## Commands

```bash
pnpm install      # first time
pnpm build        # vite build → dist/index.mjs  (load this in PSM Dev Preview)
pnpm test         # vitest run  (engine + format unit tests)
pnpm dev          # vite watch during iteration (then Rebuild in PSM Dev Preview)
```

## Load into PSM (Dev Preview)

1. Build: `pnpm build` → `dist/index.mjs`.
2. In PSM: **Settings → PSM Plugins → Dev Preview → add this project directory**.
3. The directory must have `package.json#psm.extensions` pointing at `./dist/index.mjs` and an `npm run build` script.
4. **Rebuild** on the dev-plugin row after each source change.

## Architecture

Three layers (keep them separated):

| Layer | File(s) | Role |
|-------|---------|------|
| **Engine** | `engine.ts` | Pure TS. `entries → {cost, tokens, byModel}`, `sessions + costs → projects[]`. No PSM deps. Fully unit-tested. |
| **Cache adapter** | `cache.ts` | Reads/writes `ctx.psm.records` (per-session `cost.summary` records) with a `ctx.psm.config` JSON-blob fallback. Staleness diff on `modified`. Decides what to recompute. |
| **UI** | `index.tsx`, `CostPerProjectView.tsx`, `ProjectSidebar.tsx` | App view + bound sidebar. Host React + host CSS tokens. |

```
props.data.sessions (SessionInfo[]; has cwd, NO cost)
  → for each session not in cache:
      ctx.psm.sessions.readEntries(path)
        → sum message.usage.cost  (engine.ts, pure)
        → ctx.psm.records.upsert(scope=session, type='cost.summary', …)
  → aggregate cached per-session costs → per-project totals
  → render ranked table + bars
```

## Critical technical facts (validated by Phase 0 spike)

These are **not** assumptions — they were confirmed against 171 real pi sessions
(`~/.pi/agent/sessions/`), grand total **$175.19 / 1.34B tokens**.

1. **pi JSONL structure:** each line is `{ type, id, parentId, timestamp, message: { role, provider, model, usage } }`. **`usage` and `model` are nested under `message`**, not top-level.
2. **Cost field:** `message.usage.cost.total` (incremental per assistant turn — **summing all is correct**; no cumulative-fallback needed). Prefer `.total`, fall back to summing `input + output + cacheRead + cacheWrite`.
3. **Project (`cwd`):** comes from each file's **first `type:"session"` line's `cwd` field**. Do NOT parse it from the directory name — the `--home-donkey-Documents-shcv-website--` encoding is ambiguous (`-` appears inside path segments).
4. **Cost is model-dependent — the big caveat.** Only some models log real cost; others log `$0.00` despite heavy usage (pi has no price data for them):

   | Priced models (real $) | Unpriced models ($0.00, tokens only) |
   |---|---|
   | gpt-5.5-pro, gpt-5.5, claude-sonnet-4-6, qwen3.7-plus, gpt-5.4 | **glm-5.2 (894M tok)**, deepseek-v4-pro (386M tok), deepseek-v4-flash |

   Consequence: **$ alone massively undercounts**. Tokens are the reliable universal metric. The UI MUST: (a) show tokens alongside cost at every level, (b) render "no $ data" pills on zero-cost rows (not `$0.00` — that reads as "free"), and (c) offer an **estimated-cost** toggle backed by a user price table (settings `priceTable`, `$`/1M tokens) to approximate spend for unpriced models.

5. **The precomputed stats are NOT exposed to plugins.** The Dashboard gets cost via the host-internal `getRuntimeStats()` / app `invoke` transport. The SDK has **no `stats` namespace** in `ctx.psm`. The session list plugins receive (`SessionInfo`) has `cwd`, `model`, `message_count`, text previews — **no cost/token fields**. So the plugin derives cost from `readEntries()` and **caches it** (re-parsing every session's JSONL on each open would be far too slow).
6. **Events surface is thin** — no reliable `sessions-updated` event. Refresh is user-triggered + session-count-change-triggered (mirror `psm-word-cloud`'s pattern), not event-driven.

## Plugin SDK contract (what's available to us)

Permissions declared in `manifest.ts`: `sessions:read`, `records:read`, `records:write`, `config:read`, `config:write`. **No `agent:invoke`** — this is pure aggregation, no AI.

- `ctx.ui.registerAppView({ id, title, route, icon, render })` — main view, receives `props.data: AppPluginSurfaceData` with `data.sessions: SessionInfo[]`.
- `ctx.ui.registerAppSidebarView({ id, appViewId, … })` — sidebar bound to the view.
- `ctx.psm.sessions.readEntries(path, { limit })` — returns parsed entries (typed `unknown[]`; cast to our `EntryLike`). **Do not pass `limit` for cost** — it risks missing usage; rely on caching instead.
- `ctx.psm.records.upsert({ scopeType:'session', scopeId: path, recordType:'cost.summary', payload, indexValues })` + `search`/`listForScope` — durable per-session cache.
- `ctx.psm.config.read`/`write` — fallback cache blob + settings.
- `ctx.settings.get(key, default)` — reads manifest `configuration` defaults.
- `ctx.registerCommand({ id, title, scope, when, run })` — Cmd+K entries.

`psm-word-cloud` is the canonical reference plugin (app view + sidebar + scope pattern + host React + class components). `psm-agent-usage` is the reference for manifest/configuration/i18n shape. PSM SDK docs: `docs/PSM_PLUGIN_SDK.md` + `docs/PSM_PLUGIN_SDK_CAPABILITY_AUDIT.md` in the PSM repo.

## Conventions for agents

- **Keep `engine.ts` pure** — no `ctx`, no React, no I/O. All cost math and grouping lives there and is unit-tested. UI and cache adapt around it.
- **Host React only** — `host-react.ts` reads `globalThis.__PSM_HOST_REACT__`; never add `react` to `dependencies`. Use class components (word-cloud pattern).
- **Host CSS tokens, not hex** — use `--color-info`, `--color-foreground`, `--color-muted-foreground`, `--color-border`, `--color-background`, `--color-surface`. No hardcoded colors.
- **Vite config** — `build.lib { entry:'index.tsx', formats:['es'], fileName:'index' }`, `rollupOptions.external: ['react', '@pi-session-manager/plugin-sdk']`, output `.mjs`.
- **TypeScript** — `module: esnext`, `jsx: react-jsx`, `strict`. `readEntries` returns `unknown[]`; define a local `EntryLike` and cast.
- **Caching is mandatory, not optional** — first load parses N JSONL files (171 sessions here ≈ ~1.3GB). Cache per-session `cost.summary` records; on view open, load cache → render instantly → recompute only stale sessions (diff cached `modified` vs `SessionInfo.modified`) with a concurrency cap (default 4). Provide a manual "Recompute all" for trust.
- **Tokens always visible** — because cost undercounts unpriced models, never show a $-only view. Every row/table shows tokens too.
- **Records API guard** — wrap all `ctx.psm.records` calls; fall back to a single `config` JSON blob if the host build lacks the records surface.
- **No Node built-ins** in plugin code — the bundle must be browser-compatible ESM.
- **Don't depend on PSM app internals** — no `@/components`, `@/types`, `@/transport`, `@/runtime-data` aliases (those are host-private; the SDK hides the app transport deliberately).

## Locked decisions

1. **Currency** — `$` default, configurable via `currencySymbol` setting.
2. **No wall-clock time** in v1 (tokens + $ only).
3. **Per-model breakdown** in scope for v1 (drill-down "Models" tab).
4. **Distribution** — Dev Preview while building, then npm package (Phase 8).

## Phased plan (from PLAN.md)

| Phase | Status |
|-------|--------|
| 0 — Spike | ✅ Done ($175.19 / 1.34B tok reconciled) |
| 1 — Scaffold | ✅ Done (Dev-Preview loads; stub view + sidebar + commands; vite 6 for Node 18) |
| 2 — Engine + tests | ✅ Done (grouping, per-model split, unpriced detection, global totals; 26 tests) |
| 3 — Cache | ✅ Done (config-blob primary + records durable mirror + staleness + recovery; 15 tests) |
| 4 — Main UI (table + bars + honesty banner) | ✅ Done (ranked table, cost bars, tokens, honesty banner, no-$ pills, compute-on-open, Refresh/Recompute-all, sort) |
| 5 — Sidebar + drill-down | ✅ Done (scope/sort/time-range/search sidebar + Sessions/Models drill-down, Esc/back) |
| 6 — Estimated cost + commands + i18n | ✅ Done (estimated $ from price table + show-estimated toggle + scope commands + en/de i18n) |
| 7 — Validate & polish | ✅ Done (debug cleanup, numbers reconcile vs spike, a11y) |
| 8 — npm publish | ✅ Done (npm package, MIT, verified pack+install) |

## See also

- [`PLAN.md`](./PLAN.md) — full design, data flow, UI spec, risks, phase exit criteria. **Read before large changes.**
