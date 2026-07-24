# psm-cost-per-project

A **Pi Session Manager (PSM)** browser plugin that adds a first-class app view
showing **total AI spend broken down by project (working directory)**, plus
session counts, token counts, and per-model cost splits.

Fills a gap in the PSM Dashboard, which shows cost only as a grand total (or
re-filtered to one project at a time) and carries **no cost field** in its
per-project breakdown.

- **"Spent" = tokens + $** (no wall-clock time — PSM has no per-session duration).
- Per-model breakdown is in scope for v1 (each project's drill-down shows cost by model).
- Distribution: Dev Preview while building, then npm package into PSM's managed workspace.

See [`PLAN.md`](./PLAN.md) for the full design and [`AGENTS.md`](./AGENTS.md) for
agent conventions.

## Stack

- TypeScript + **Vite 6** (library mode, ESM `.mjs` output) — browser-compatible bundle.
  Pinned to Vite 6 (not 8) because PSM Dev Preview builds plugins with **Node 18.19.1**,
  and Vite 8's `rolldown` bundler requires `util.styleText` (Node 18.20+/20.12+).
  Vite 6 is rollup-based, supports Node 18+, and stays forward-compatible.
- PSM Plugin SDK (`@pi-session-manager/plugin-sdk`) — manifest + host-context
  types only. **Not yet on npm**, so its type declarations are vendored in
  [`sdk-types.d.ts`](./sdk-types.d.ts) (swap for a real devDependency once
  published). All SDK imports are type-only and erased at build time.
- Host React runtime — read from `globalThis.__PSM_HOST_REACT__` via
  [`host-react.ts`](./host-react.ts); class components (safest across host
  versions, matches `psm-word-cloud`).
- vitest for unit tests. Package manager: **pnpm**.

## Commands

```bash
pnpm install      # first time
pnpm build        # vite build → dist/index.mjs   (load this in PSM Dev Preview)
# Note: PSM Dev Preview runs `npm run build` under Node 18.19.1. Vite 6 (not 8)
# is required for that — see Stack above.
pnpm test         # vitest run  (engine + format unit tests)
pnpm typecheck    # tsc --noEmit
pnpm dev          # vite watch during iteration (then Rebuild in PSM Dev Preview)
```

## Install

### From npm (published)

Once published, install into PSM's managed plugin workspace:

```bash
npm install --prefix ~/.pi/pi-session-manager/extensions/npm psm-cost-per-project
```

Then restart PSM (or reload plugins) — “Cost per Project” appears under
**Settings → PSM Plugins** (source: npm) and in the app-views dropdown. No build
step needed; the package ships the prebuilt `dist/index.mjs`.

### From source (Dev Preview)

1. Build: `pnpm build` → `dist/index.mjs`.
2. In PSM: **Settings → PSM Plugins → Dev Preview → add this project directory**.
3. The directory has `package.json#psm.extensions` pointing at `./dist/index.mjs`
   and an `npm run build` script.
4. **Rebuild** on the dev-plugin row after each source change.
5. Open the view via Cmd+K → “Cost per Project: Open”, or the app sidebar.

### Publishing

```bash
pnpm test && pnpm build   # prepublishOnly runs these automatically
npm publish               # or: npm publish --access public
```

The published tarball contains only `dist/`, `README.md`, `LICENSE`, and
`package.json` (no source or devDeps) — `files` in `package.json` enforces this.
The plugin has **no runtime dependencies**: the bundle is self-contained ESM
and React is injected by the PSM host via `globalThis.__PSM_HOST_REACT__`.

## Status

| Phase | Status |
|-------|--------|
| 0 — Spike | ✅ Done ($175.19 / 1.34B tok reconciled across 171 sessions) |
| **1 — Scaffold** | ✅ **Done** — Dev-Preview plugin loads; stub app view + sidebar + 2 commands; `npm run build` green on Node 18.19.1 (vite 6) |
| **2 — Engine + tests** | ✅ **Done** — `aggregateProjects` (group by cwd, per-model merge, rank), `unpricedModelNames`, `mergeModelUsage`, `globalTotals`; 26 tests |
| **3 — Cache** | ✅ **Done** — config-blob primary load/upsert/flush + staleness diff + records durable mirror + `recoverFromRecords`; 15 tests |
| **4 — Main UI** | ✅ **Done** — ranked table + cost bars + tokens, honesty banner, no-$ pills, compute-on-open, Refresh/Recompute-all, sort, empty/loading states |
| **5 — Sidebar + drill-down** | ✅ **Done** — scope/sort/time-range/search sidebar (shared filter store) + click-project drill-down (Sessions + Models tabs, Esc/back) |
| **6 — Estimated cost + commands + i18n** | ✅ **Done** — per-category price table (pi.dev/models defaults for glm-5.2/deepseek-v4-*) → estimated $ for unpriced models; show-estimated toggle; commands set scope (open=all, openProject=current); en-US + de-DE i18n |
| **7 — Validate & polish** | ✅ **Done** — debug logging/footer removed; numbers reconcile ($178.05 / 1.40B tok vs spike, drift = 5 new sessions); keyboard a11y (Enter on row, Esc to exit); edge states |
| **8 — npm publish** | ✅ **Done** — npm package `psm-cost-per-project` (MIT); `files`-scoped tarball = dist + README + LICENSE + package.json (no source/devDeps); verified `npm install` into a managed-workspace dir (entry resolves); no runtime deps |

## Architecture

Three layers (kept separated):

| Layer | File(s) | Role |
|-------|---------|------|
| **Engine** | `engine.ts`, `prices.ts` | Pure TS. `sessionCostFromEntries` (per-category tokens), `aggregateProjects`, `unpricedModelNames`, `mergeModelUsage`, `globalTotals`; `estimateModelCost`/`estimateProjectCosts` + `DEFAULT_PRICE_TABLE`. No PSM deps. Unit-tested. |
| **Cache adapter** | `cache.ts` | Config JSON blob is the **primary** fast-load cache (one `config.read` → whole map); `records` (`cost.summary`) is the durable per-session mirror + `recoverFromRecords` recovery. Staleness diff on `modified`. All calls guarded. 15 tests. |
| **UI** | `index.tsx`, `CostPerProjectView.tsx`, `ProjectSidebar.tsx` | App view + bound sidebar. Host React + host CSS tokens. View wires cache+engine (Phase 4); sidebar still a stub (Phase 5). |
