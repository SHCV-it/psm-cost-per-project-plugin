/**
 * Engine — PURE cost math and grouping. No `ctx`, no React, no I/O.
 *
 * All cost/token derivation and per-project aggregation lives here and is fully
 * unit-tested. UI and cache adapt around it.
 *
 *   sessionCostFromEntries  entries → {cost, tokens, byModel}        (per session)
 *   aggregateProjects       sessions + cached costs → ProjectTotal[] (per project)
 *   mergeModelUsage         projects → global per-model totals
 *   globalTotals            projects → banner aggregate (incl. unpriced share)
 *
 * "Unpriced" = a model that logs $0.00 despite non-zero tokens (pi has no price
 * data for it — e.g. glm-5.2, deepseek-v4-*). Cost alone massively undercounts
 * such models, so the engine flags them everywhere tokens must accompany $.
 */
import type {
  EntryLike,
  ModelUsage,
  ProjectTotal,
  SessionCost,
  SessionCostSummary,
  SessionInfo,
} from './types'
import { projectNameFromPath } from './format'

// ---------------------------------------------------------------------------
// Session-level: sum incremental per-message usage.cost across one session.
// ---------------------------------------------------------------------------

/**
 * Sum incremental per-message `usage.cost` across a session's parsed entries.
 *
 * pi JSONL structure (spike-confirmed): each line is
 * `{ type, id, parentId, timestamp, message: { role, provider, model, usage } }`.
 * `usage` and `model` are nested under `message`. Per-message `usage.cost` is
 * incremental (summing all assistant turns yields the session total — no
 * cumulative fallback needed). Prefer `cost.total`; fall back to the sum of the
 * four parts (each may be absent → treated as 0).
 */
export function sessionCostFromEntries(entries: unknown[]): SessionCost {
  let cost = 0
  let tokens = 0
  const byModel: Record<string, ModelUsage> = {}

  for (const raw of entries) {
    const entry = raw as EntryLike
    const message = entry?.message
    const usage = message?.usage
    if (!usage) continue

    const toks =
      (usage.input ?? 0) +
      (usage.output ?? 0) +
      (usage.cacheRead ?? 0) +
      (usage.cacheWrite ?? 0)

    const c = usage.cost
    const lineCost = c
      ? (c.total ??
        ((c.input ?? 0) + (c.output ?? 0) + (c.cacheRead ?? 0) + (c.cacheWrite ?? 0)))
      : 0

    const model = message?.model ?? 'unknown'
    tokens += toks
    cost += lineCost

    const slot = byModel[model] ?? (byModel[model] = { cost: 0, tokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
    slot.cost += lineCost
    slot.tokens += toks
    slot.input += usage.input ?? 0
    slot.output += usage.output ?? 0
    slot.cacheRead += usage.cacheRead ?? 0
    slot.cacheWrite += usage.cacheWrite ?? 0
  }

  return { cost, tokens, byModel }
}

// ---------------------------------------------------------------------------
// Project-level: group cached per-session summaries by working directory.
// ---------------------------------------------------------------------------

/**
 * Aggregate cached per-session summaries into ranked per-project totals.
 *
 * Groups by `SessionInfo.cwd` (the host-resolved project path — reliable; never
 * derive cwd from the session directory name, which is ambiguous). Sessions
 * present in `sessions` but missing from `costs` (not yet computed) still count
 * toward `sessionCount` but contribute $0/0 tokens. Stale cache entries (in
 * `costs` but not in `sessions`) are ignored. Ranked by cost desc, then tokens.
 */
export function aggregateProjects(
  sessions: SessionInfo[],
  costs: Map<string, SessionCostSummary>,
): ProjectTotal[] {
  const byProject = new Map<string, ProjectTotal>()

  for (const session of sessions) {
    const projectPath = session.cwd || ''
    let project = byProject.get(projectPath)
    if (!project) {
      project = {
        projectPath,
        projectName: projectNameFromPath(projectPath),
        sessionCount: 0,
        tokens: 0,
        cost: 0,
        estimatedCost: 0, // Phase 6: estimated $ for unpriced models from price table
        byModel: {},
        hasUnpricedUsage: false,
        lastModified: 0,
      }
      byProject.set(projectPath, project)
    }
    project.sessionCount += 1
    const modifiedMs = Date.parse(session.modified) || 0
    if (modifiedMs > project.lastModified) project.lastModified = modifiedMs

    const summary = costs.get(session.path)
    if (!summary) continue
    project.cost += summary.cost
    project.tokens += summary.tokens
    mergeModelUsageInto(project.byModel, summary.byModel)
  }

  const projects = [...byProject.values()]
  for (const project of projects) {
    project.hasUnpricedUsage = unpricedModelNames(project.byModel).length > 0
  }
  projects.sort((a, b) => b.cost - a.cost || b.tokens - a.tokens)
  return projects
}

// ---------------------------------------------------------------------------
// Model helpers.
// ---------------------------------------------------------------------------

/**
 * Models that logged $0 despite non-zero tokens — i.e. pi has no price data for
 * them. Sorted alphabetically. A model with tokens 0 is excluded (no usage to
 * undercount); a model with any cost > 0 is "priced".
 */
export function unpricedModelNames(byModel: Record<string, ModelUsage>): string[] {
  return Object.entries(byModel)
    .filter(([, u]) => u.tokens > 0 && u.cost <= 0)
    .map(([model]) => model)
    .sort()
}

/** Merge per-model usage from `source` into `target` (mutates `target`). */
function mergeModelUsageInto(
  target: Record<string, ModelUsage>,
  source: Record<string, ModelUsage>,
): void {
  for (const [model, usage] of Object.entries(source)) {
    const slot = target[model] ?? (target[model] = { cost: 0, tokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
    slot.cost += usage.cost
    slot.tokens += usage.tokens
    slot.input += usage.input ?? 0
    slot.output += usage.output ?? 0
    slot.cacheRead += usage.cacheRead ?? 0
    slot.cacheWrite += usage.cacheWrite ?? 0
  }
}

/** Global per-model totals across all projects (honesty banner + global drill-down). */
export function mergeModelUsage(
  projects: ProjectTotal[],
): Record<string, ModelUsage> {
  const merged: Record<string, ModelUsage> = {}
  for (const project of projects) {
    mergeModelUsageInto(merged, project.byModel)
  }
  return merged
}

// ---------------------------------------------------------------------------
// Global totals — drives the cost-vs-tokens honesty banner.
// ---------------------------------------------------------------------------

export interface GlobalTotals {
  cost: number
  tokens: number
  sessionCount: number
  projectCount: number
  /** Model names that are unpriced ($0) globally. */
  unpricedModels: string[]
  /** Total tokens attributed to unpriced models. */
  unpricedTokens: number
  /** 0..1 share of total tokens that came from unpriced ($0) models. */
  unpricedTokenShare: number
  /** Estimated $ for unpriced models (from a price table); 0 if none priced. */
  estimatedCost: number
}

/**
 * Roll up projects into the numbers the honesty banner needs: grand totals plus
 * the share of token usage that has no price data (so the $ column isn't read as
 * "free" when 80%+ of tokens are on unpriced models).
 */
export function globalTotals(projects: ProjectTotal[]): GlobalTotals {
  const byModel = mergeModelUsage(projects)
  const unpricedModels = unpricedModelNames(byModel)
  const unpricedTokens = unpricedModels.reduce(
    (sum, model) => sum + byModel[model].tokens,
    0,
  )

  let cost = 0
  let tokens = 0
  let sessionCount = 0
  let estimatedCost = 0
  for (const project of projects) {
    cost += project.cost
    tokens += project.tokens
    sessionCount += project.sessionCount
    estimatedCost += project.estimatedCost ?? 0
  }

  return {
    cost,
    tokens,
    sessionCount,
    projectCount: projects.length,
    unpricedModels,
    unpricedTokens,
    unpricedTokenShare: tokens > 0 ? unpricedTokens / tokens : 0,
    estimatedCost,
  }
}
