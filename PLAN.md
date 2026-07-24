# Plan — PSM Plugin: Cost per Project

A Pi Session Manager (PSM) browser plugin that adds a first-class app view showing
**total AI spend broken down by project (working directory)**, plus session counts,
token counts, and model mix per project. This fills the gap that the built-in
Dashboard does not cover: the Dashboard shows cost only as a grand total (or
re-filtered to one project at a time), and its per-project breakdown carries
session/message/token *counts* but **no cost field**.

---

## 1. Goal & non-goals

**Goal:** a persistent, side-by-side "cost per project" view inside PSM.

- Ranked table of projects by $ cost (descending), with session count, total
  tokens, and % of total spend.
- Click a project → drill into its sessions ranked by cost (and tokens).
- Optional time-range filter (all-time / 7d / 30d / 90d).
- Manual refresh + incremental caching so re-opening the view is instant.

**Non-goals (v1):**

- Live wall-clock time tracking (PSM has no per-session duration; "spent" = tokens/$).
- Editing/renaming/deleting sessions.
- AI-assisted analysis (no `agent:invoke`) — pure aggregation.

---

## 2. Key technical findings (these shape the plan)

Verified against PSM v0.7.0 source. These constraints are the reason the plan
looks the way it does.

1. **App views receive the session list for free.** `ctx.ui.registerAppView(...)`
   renders with `props.data: AppPluginSurfaceData` where `data.sessions: SessionInfo[]`.
   This is how `psm-word-cloud` works — it never calls `scan()`. We do the same.

2. **`SessionInfo` has NO cost/token fields.** It carries `path, id, cwd, name,
   created, modified, message_count, model, models, first_message, ...` — but no
   tokens and no cost. So the session list alone can't answer "cost per project".

3. **The precomputed stats are NOT exposed to plugins.** The Dashboard gets cost
   via `getRuntimeStats(sessions)` → internal app `invoke('...')` transport. The
   SDK deliberately hides the app transport, and `ctx.psm` has **no `stats`
   namespace** (only `records, sessions, search, agent, models, agentUsage, tags,
   config, widgets, fs, windows`). Confirmed in `PSM_PLUGIN_SDK_CAPABILITY_AUDIT.md`.

4. **Cost IS recoverable from raw entries.** `ctx.psm.sessions.readEntries(path,
   {limit})` returns the parsed entries (typed as `unknown[]` — opaque). The app's
   `Message` type carries `usage?: TokenUsage` where
   `TokenUsage.cost?: { input, output, cacheRead, cacheWrite }`. The Rust parser
   (`src-tauri/src/core/parser.rs`) sums these per model into `SessionModelUsage.cost`,
   so per-message `usage.cost` is the **incremental** turn cost — summing all
   assistant entries' `usage.cost` yields the session total. (pi JSONL logs cost.)

5. **There is no cheaper per-session token summary command** exposed to plugins.
   The only path to cost is reading entries per session. That makes **caching
   mandatory** (see §6) — otherwise we re-parse every session's JSONL on each open.

6. **Events surface is thin.** `ctx.events.subscribe(name, handler)` exists, but
   the only host events emitted are things like `browser-dataset:refreshed` —
   there is no reliable `sessions-updated`/`stats-changed` event. So refresh is
   **user-triggered + session-count-change-triggered** (same pattern word-cloud
   uses), not event-driven.

7. **Plugin source = Dev Preview.** Local project dir with `package.json#psm.extensions`
   pointing at a built `.mjs`, plus an `npm run build` script. Loaded via
   Settings → PSM Plugins → Dev Preview. `psm-word-cloud` is the exact template
   (vite + `host-react.ts` + `package.json`).

8. **UI must use the host React runtime**, not its own. Read
   `globalThis.__PSM_HOST_REACT__` via a `hostReact()` helper (see
   `extensions/psm-word-cloud/host-react.ts`). Use host CSS custom properties
   (`--color-info`, `--color-foreground`, `--color-muted-foreground`, `--color-border`,
   `--color-background`, `--color-surface`) for theming — same as word-cloud.

---

## 3. Architecture & data flow

```
 App shell (host)                Plugin (cost-per-project)
 ─────────────────               ─────────────────────────
 props.data.sessions ──────────▶  group by cwd
 (SessionInfo[], incl. cwd)      │
                                 │  for each session not in cache:
                                 ▼
                                 ctx.psm.sessions.readEntries(path)
                                 ▼
                                 parse entries → sum usage.cost
                                 ▼
                                 ctx.psm.records.upsert(scope=session,
                                   recordType='cost.summary',
                                   payload={cost, tokens, models, ...})
                                 ▼
                                 aggregate cached per-session costs
                                   → per-project totals
                                 ▼
                                 render ranked table + bars
```

Three layers:
- **Engine** (pure TS): `entries → sessionCost`, `sessions[] + costs → projects[]`.
  No PSM deps. Unit-testable.
- **Cache adapter**: reads/writes `ctx.psm.records` (per-session `cost.summary`
  records) with `config` fallback. Decides what to recompute.
- **UI**: app view (table) + sidebar (filter/sort/time-range). Host React + tokens.

---

## 4. Data acquisition strategy (the hard part)

### Primary: `readEntries` + sum `message.usage.cost`

**Spike-validated structure** (your real pi sessions): each JSONL line is
`{ type, id, parentId, timestamp, message: { role, provider, model, usage } }`.
`usage` and `model` are nested **under `message`**, and the session's real `cwd`
comes from the first `type:"session"` line's `cwd` field (NOT the dir name,
which is ambiguous due to `-` in path segments). `readEntries` returns these
parsed entries.

```ts
interface EntryLike { type?: string; message?: { role?: string; model?: string; usage?: TokenUsage } }
interface TokenUsage {
  input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens?: number
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number; total?: number }
}

function sessionCostFromEntries(entries: unknown[]): { cost: number; tokens: number; byModel: Record<string, {cost:number;tokens:number}> } {
  let cost = 0, tokens = 0
  const byModel: Record<string, {cost:number;tokens:number}> = {}
  for (const e of entries as EntryLike[]) {
    const m = e?.message; if (!m) continue
    const u = m.usage; if (!u) continue
    const toks = (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0)
    const c = u.cost
    const lineCost = c ? (c.total ?? (c.input ?? 0) + (c.output ?? 0) + (c.cacheRead ?? 0) + (c.cacheWrite ?? 0)) : 0
    const model = m.model ?? 'unknown'
    tokens += toks; cost += lineCost
    const slot = byModel[model] ?? (byModel[model] = { cost: 0, tokens: 0 })
    slot.cost += lineCost; slot.tokens += toks
  }
  return { cost, tokens, byModel }
}
```

Prefer `cost.total` (present in your data) and fall back to summing the parts.

### Spike — DONE ✅ (Phase 0 complete)

Ran against your live `~/.pi/agent/sessions/` (171 sessions, 19 projects). Results:

- **Cost is logged** as `message.usage.cost.total`, nested under `message`.
- **Summing all assistant entries matches** (model totals reconcile to project totals:
$175.19 grand total, 1.34B tokens).
- Per-message `usage` is **incremental** — summing all is correct (no cumulative fallback needed).
- Top project: **shcv-website = $118.53 (67.7%)**; total spend **$175.19**.

**Critical finding — cost is model-dependent:** only some models log real cost.

| Models with $ data | Models with $0 (no price data) |
|---|---|
| gpt-5.5-pro ($120.36), gpt-5.5 ($45.10), claude-sonnet-4-6 ($5.52), qwen3.7-plus ($3.57), gpt-5.4 ($0.64) | **glm-5.2 (894M tok!)**, deepseek-v4-pro (386M tok), deepseek-v4-flash (8.8M tok) |

Consequence: **$ alone massively undercounts** — 894M tokens on glm-5.2 shows
as $0. Tokens are the reliable universal metric; cost is partial. The plugin
MUST (a) show tokens alongside cost at every level, and (b) explicitly flag
high-usage zero-cost models as "no price data" rather than "free". See §7.

**Optional v1 feature — estimated cost:** a configurable price table
(`{ "glm-5.2": { input: 0.0, output: 0.0, cacheRead: 0.0 }, ... }` per 1M tok)
in settings lets the plugin compute an *estimated* $ for zero-cost models,
surfacing a toggle "Show estimated cost for unpriced models". Recommended —
without it, 80%+ of your token usage is invisible in the cost column.

### Performance envelope

- `readEntries` re-parses JSONL per session. For N sessions the first load is O(N).
  PSM's own Dashboard avoids this via a host-internal SQLite token cache we can't
  touch — so the plugin carries its own cache (§6).
- Concurrency: run `readEntries` with a small parallel cap (e.g. 4–6) to avoid
  flooding the host. Show a progress indicator ("Computing 12 / 340 sessions…").
- `{limit}` on `readEntries` would speed large sessions but risks missing usage —
  **do not limit** for cost; rely on caching instead.

---

## 5. Plugin structure

```
psm-cost-per-project/
├── package.json            # psm.extensions → ./dist/index.mjs, build: vite build
├── tsconfig.json
├── vite.config.ts          # lib mode, .mjs, external: react, @pi-session-manager/plugin-sdk
├── host-react.ts           # globalThis.__PSM_HOST_REACT__ helper (copy from word-cloud)
├── manifest.ts             # PsmPluginManifest
├── index.tsx               # activate(ctx) — registers view, sidebar, commands
├── engine.ts               # PURE: entries→cost, sessions+costs→projects[]  (unit tests)
├── cache.ts                # records.upsert/listForScope + config fallback
├── CostPerProjectView.tsx  # main app view (table + bars + totals)
├── ProjectSidebar.tsx      # scope/sort/time-range + project quick-list
├── format.ts               # $ formatting, compact numbers, relative time
└── __tests__/
    └── engine.test.ts      # sums, grouping, incremental-vs-cumulative, missing usage
```

### Manifest

```ts
export const manifest: PsmPluginManifest = {
  manifestVersion: 1,
  id: 'builtin.cost-per-project',          // 'builtin.' prefix is convention for app-view plugins
  name: 'Cost per Project',
  version: '0.1.0',
  runtime: { sdk: '^0.1.0', host: '>=0.6.3' },
  permissions: ['sessions:read', 'records:read', 'records:write', 'config:read', 'config:write'],
  configuration: {
    title: 'Cost per Project',
    properties: [
      { key: 'currencySymbol', type: 'string', title: 'Currency symbol', default: '$' },
      { key: 'concurrency',    type: 'number', title: 'Compute concurrency', default: 4, min: 1, max: 12 },
      { key: 'autoRefresh',    type: 'boolean', title: 'Recompute new sessions on open', default: true },
      { key: 'showEstimated',  type: 'boolean', title: 'Show estimated $ for unpriced models', default: true },
      // priceTable: per-1M-token rates for models pi logs as $0 (glm-5.2, deepseek…).
      // Stored as a JSON string in settings; UI offers a simple editor. Lets the
      // plugin estimate spend for subscription/unpriced providers.
      { key: 'priceTable',     type: 'string', title: 'Price table (JSON, $/1M tok)', default: '{}' },
    ],
  },
  records: [
    { type: 'cost.summary', scope: 'session', schemaVersion: 1,
      searchable: ['$.projectName'],
      indexes: [ { name: 'cost', path: '$.cost', type: 'number' },
                 { name: 'modified', path: '$.modified', type: 'text' } ] },
  ],
  i18n: { 'en-US': {…}, 'de-DE': {…} },   // PSM ships de-DE; match its locale set
}
```

### `package.json`

```jsonc
{
  "name": "@local/psm-cost-per-project",
  "version": "0.1.0",
  "type": "module",
  "private": true,
  "scripts": { "build": "vite build", "test": "vitest run" },
  "devDependencies": { "typescript": "^5.6.3", "vite": "^8.0.14", "vitest": "^3.0.0",
                       "@pi-session-manager/plugin-sdk": "workspace:*" }
}
```
(`@pi-session-manager/plugin-sdk` resolves from PSM's workspace during dev; for a
fully external plugin you'd `npm install` it into the managed workspace per
`extensions/README.md`. Dev Preview handles this automatically.)

---

## 6. Caching strategy

> **Implementation note (Phase 3):** the records API has **no "list all
> records of a type" call** — `records.search('')` returns `[]` and
> `listForScope` requires a specific `scopeId`. So the config JSON blob is the
> **primary** fast-load cache (one `config.read` returns the whole map), and
> `records` are a durable per-session mirror + `recoverFromRecords` recovery
> source (used only when the blob is empty). All `records`/`config` calls are
> guarded so a failure degrades to stale/empty, never a broken view.

Two tiers:

1. **Plugin records (durable, per-session):** `records.upsert` with
   `scopeType:'session'`, `scopeId: session.path`, `recordType:'cost.summary'`,
   `payload:{ cost, tokens, sessionCount, models, projectName, modified }`, plus
   `indexValues` for `cost` (number) and `modified` (text) so we can rank/filter.
   On view open: `records.search`/`listForScope` to load all cached summaries in
   one call, aggregate by project, render **instantly** from cache.

2. **Staleness → recompute only what changed:** compare the cached `modified`
   (per session) against `SessionInfo.modified` from `props.data.sessions`.
   - New session (no record) → recompute.
   - `modified` changed → recompute that one.
   - Unchanged → reuse cached cost.
   This keeps refresh O(changed), not O(all). Show "X sessions need recompute".

3. **Manual "Recompute all"** button bypasses staleness (for trust/first run).

4. **Mutual fallback:** the config blob is the fallback when `records` is
   unavailable on a host build; `recoverFromRecords` covers the case where the
   config blob is empty/unavailable. Either surface failing leaves the view
   functional (stale or empty).

### Refresh triggers
- View mount (if `autoRefresh` on) → recompute stale only.
- Manual Refresh / Recompute-all buttons.
- `props.data.sessions` length change (new/deleted sessions) → recompute deltas.
- (Best-effort) `ctx.events.subscribe('browser-dataset:refreshed', …)` — no-op in
  desktop mode, harmless.

---

## 7. UI design

Main view (`CostPerProjectView`) + sidebar (`ProjectSidebar`), bound via
`appViewId`. Reuse host tokens (no hardcoded colors).

### Main view
- **Header:** title, total spend (big), total sessions/tokens, "Updated Xm ago",
  Refresh + Recompute-all buttons, progress chip while computing.
- **Cost-vs-tokens honesty banner:** when any zero-cost-but-high-usage model is
  present, a muted line under the total: "N% of token usage has no price data
  (glm-5.2, deepseek-…) — cost reflects only priced models. Toggle estimated
  cost in the sidebar." This prevents the $ column from misleading.
- **Table (ranked by cost desc; sortable by tokens):**

  | # | Project | Sessions | Tokens | Cost | % of total |
  |---|---------|---------:|-------:|-----:|-----------:|
  | 1 | shcv-website | 26 | 384M | $118.53 | 67.7% |
  | 2 | prototyping | 10 | 229M | $42.88 | 24.5% |
  | … | | | | | |

  Each row: inline bar (width = % of top project's cost) behind the cost cell.
  A faint secondary bar (teal) can show token share for at-a-glance usage vs spend.
  Rows with cost=$0 but tokens>0 show a muted "no $ data" pill instead of $0.00,
  so they're not mistaken for free. Click row → drill into that project.
- **Empty/zero state:** "No cost data yet. Click Compute." (matches word-cloud's
  empty-state pattern).
- **Loading:** skeleton rows; progress "Computing 12 / 340 sessions…".

### Sidebar
- Scope toggle: **All projects** / **Single project** (list, click to filter main
  view — mirrors word-cloud's `activeScope` + `scopeListeners` module pattern).
- Sort: Cost / Sessions / Tokens / Recent / A–Z.
- Time range: All / 7d / 30d / 90d (filters by `SessionInfo.modified`).
- **Estimated-cost toggle:** "Show estimated $ for unpriced models" (on by default
  if a price table is configured). When on, zero-cost models get an estimated $
  from the user's price table (§5 config `priceTable`), shown in a distinct
  style (e.g. italic / different bar color) and excluded from the "priced" total
  unless toggled into it.
- Search projects by name/path.

### Drill-down (per project)
Two tabs in the drill-down:

- **Sessions tab** — rows = sessions: `name | messages | tokens | cost | model(s) | modified`.
- **Models tab** — cost split by model within this project:
  `model | sessions | tokens | cost | % of project`. (Aggregated from each
  assistant entry's `usage.cost` tagged with that entry's `model`.)

Back button / Esc to return to project list (Esc handling mirrors word-cloud).

### Commands (Cmd+K palette)
- `cost-per-project.open` (global) — open view, scope = all.
- `cost-per-project.openProject` (scope: project, `when` = active project) — open
  view scoped to current project.

---

## 8. Build / dev / install workflow

```bash
# 1. Scaffold (Phase 1)
mkdir -p ~/Documents/psm-cost-per-project && cd $_
# create package.json, vite.config.ts, tsconfig.json, host-react.ts, manifest.ts, index.tsx

# 2. Dev build (vite watch is handy during iteration)
pnpm install
pnpm build          # → dist/index.mjs

# 3. Load in PSM
#    Settings → PSM Plugins → Dev Preview → add this directory
#    → Rebuild after each source change

# 4. Validate
#    Open the view → Compute → compare top project's cost vs Dashboard (filtered)
```

Notes:
- `vite.config.ts`: `build.lib { entry: 'index.tsx', formats: ['es'], fileName: 'index' }`,
  `rollupOptions.external: ['react', '@pi-session-manager/plugin-sdk']`. Output `.mjs`.
- `host-react.ts` must NOT import `react` as a runtime dep — host injects it.
- TypeScript: `module: esnext`, `jsx: react-jsx`, `strict`. The SDK package
  provides manifest/host-context types only.

---

## 9. Phased implementation

| Phase | Outcome | Exit criteria |
|--------|---------|---------------|
| **0 — Spike** ✅ | Confirm cost is reachable via `readEntries` | **DONE** — summed $175.19 across 171 sessions; model totals reconcile; structure = `message.usage.cost.total` (incremental) |
| **1 — Scaffold** ✅ | Dev-Preview plugin loads, shows stub app view | **DONE** — "Cost per Project" in cmd-K + sidebar; opens stub view; `npm run build` green on Node 18.19.1 (vite 6) |
| **2 — Engine** ✅ | `engine.ts` pure functions + unit tests | **DONE** — `sessionCostFromEntries` + `aggregateProjects` + `unpricedModelNames` + `mergeModelUsage` + `globalTotals`; 26 tests pass (grouping by cwd, incremental sum, missing-usage safe, per-model split, zero-cost detection, ranking, spike reconciliation) |
| **3 — Cache** ✅ | records upsert + load + staleness diff | **DONE** — config-blob primary (`loadAll`/`upsert`/`flush`) + `records` durable mirror (explicit `indexValues`) + `recoverFromRecords` recovery + `staleSessions` modified-diff; 15 tests (incl. failure-isolation + round-trip) |
| **4 — Main UI** ✅ | Ranked project table + totals + bars + progress + honesty banner | **DONE** — view wires cache (`loadAll`→`aggregateProjects`→`globalTotals`) + compute-on-open (concurrency-capped `readEntries`→`sessionCostFromEntries`→`upsert`→`flush`); ranked table with cost bars + tokens + % of total; honesty banner (unpriced token share); "no $ data" pills on zero-cost rows; Refresh (stale) / Recompute all; sortable headers; empty/loading states. 46 tests total. |
| **5 — Sidebar + drill-down** ✅ | Scope/sort/time-range + per-session + per-model drill-down | **DONE** — `scope.ts` shared filter store (scope/sort/time-range/search) drives the table live; sidebar writes, view subscribes (word-cloud pattern); click project row → drill-down with Sessions tab (per-session cost/tokens/model/modified) + Models tab (per-model split, no-$ pills); Esc / Back returns. `lastModified` added to `ProjectTotal` for 'recent' sort. 47 tests. |
| **6 — Estimated cost + commands + i18n** ✅ | Price table editor, estimated-$ toggle, Cmd-K entries, de-DE strings | **DONE** — `ModelUsage` enriched w/ per-category tokens (input/output/cacheRead/cacheWrite); `prices.ts` w/ `DEFAULT_PRICE_TABLE` (pi.dev/models: glm-5.2 $1.4/$4.4/$0.26, deepseek-v4-pro/flash) + `estimateModelCost`/`estimateProjectCosts`; header/table/drill-down show `~$` estimates; show-estimated toggle (sidebar, seeded from setting); `open` command resets scope, `openProject` sets scope; manifest `i18n` (en-US + de-DE) + `i18n.ts` translator shim. Cache bumped to v2. 54 tests. |
| **7 — Validate & polish** ✅ | Numbers match spike; perf acceptable | **DONE** — removed debug `console.*` + diagnostic footer; independent run on 176 real sessions reconciles to $178.05 / 1.40B tok (spike $175.19 / 1.34B; drift = 5 new sessions); project rows keyboard-accessible (Enter opens drill-down, Esc exits); empty/range/error states covered; failure banner + render error boundary retained. Full recompute is concurrency-capped; cached re-open is one `config.read` (instant). 54 tests. |
| **8 — Publish** ✅ | npm package | **DONE** — package `psm-cost-per-project` (MIT, `files`-scoped: dist/README/LICENSE/package.json, no runtime deps); `prepublishOnly` runs test+build; verified `npm install` of the tarball into a managed-workspace-style dir → `psm.extensions` entry resolves. `npm publish` itself needs the author's npm auth (not run here). |

---

## 10. Risks & mitigations

| Risk | Likelihood | Mitigation |
|------|-----------|------------|
| ~~`readEntries` entries don't expose `usage.cost`~~ | ~~Medium~~ | **Resolved by spike** — `message.usage.cost.total` is present |
| ~~Per-message usage cumulative (double-count)~~ | ~~Medium~~ | **Resolved by spike** — incremental; summing is correct (totals reconcile) |
| **Some models log $0 despite heavy usage** (glm-5.2, deepseek) | **Certain** | Show tokens everywhere; "no $ data" pills; estimated-cost feature (§6/§7) with user price table |
| First-load slow on large libraries (171 sessions = ~1.3GB JSONL here) | High | Mandatory cache (§6); concurrency cap; progress UI; cached re-open is instant |
| `records` API shape differs on installed v0.7.0 vs repo HEAD | Low | `config` JSON-blob fallback; guard all `ctx.psm.records` calls |
| No reliable "sessions changed" event → stale cache | Medium | Staleness via `modified` diff on each open + manual Recompute-all |
| Cost currency/precision differs from Dashboard | Low | Spike cross-check ($175.19); format to 2 dp |
| Host React version mismatch (class vs hooks) | Low | Use class components (word-cloud does) — safest across host versions |

---

## 11. Testing

- **Unit (`vitest`):** `engine.ts` — grouping, incremental-sum, cumulative-fallback,
  missing/partial usage, zero-cost sessions, empty session list. `format.ts` —
  currency + compact-number edges.
- **Integration (manual):**
  - Phase 0 cross-check vs Dashboard (single project).
  - Full-library compute vs Dashboard grand total (should match ±rounding).
  - Cache: open → close → open is instant and numbers stable.
  - Staleness: touch a session file → re-open → only that session recomputes.
  - Drill-down, sort, time-range, search.
  - Reduced-motion / keyboard nav (Tab/Esc) for a11y.
- **Compat:** test on both desktop app and `--cli` headless (browser UI), since
  the runtime provider differs and `readEntries` behavior may vary.

---

## 12. Locked decisions

1. **Currency** — `$` default, configurable via settings (`currencySymbol`).
2. **"Spent" = tokens + $** — accepted. No wall-clock time tracking in v1
   (PSM has no per-session duration data; that's a separate, harder problem).
3. **Per-model breakdown** — IN scope for v1. Each project's drill-down shows
   cost split by model (see §7). Engine aggregates by `(project, model)`.
4. **Distribution** — Dev Preview while building, then publish as an npm package
   (Phase 8 confirmed) into PSM's managed workspace.
