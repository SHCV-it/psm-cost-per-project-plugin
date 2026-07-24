/**
 * Local type mirrors for host-private shapes we cannot import.
 *
 * AGENTS.md forbids depending on host internals (`@/components/...`, `@/types`,
 * `@/transport`, ...). The SDK deliberately hides the app transport, so the
 * session list plugins receive (`SessionInfo`) and the app-view surface data
 * (`AppPluginSurfaceData`) are not exported from `@pi-session-manager/plugin-sdk`.
 * We redeclare the minimal subsets we consume here.
 *
 * `ctx.psm.sessions.readEntries()` returns `unknown[]`; we cast to `EntryLike`.
 */

/** Token usage block nested under `message.usage` in pi JSONL (spike-validated). */
export interface TokenUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  totalTokens?: number
  cost?: {
    input?: number
    output?: number
    cacheRead?: number
    cacheWrite?: number
    /**
     * Incremental per-turn total cost. Present in real pi JSONL even though the
     * host's `TokenUsage` TS type omits it — prefer `.total`, fall back to the
     * sum of the four parts (each may be absent → treated as 0).
     */
    total?: number
  }
}

/** A single parsed JSONL entry from `readEntries` (only the fields we read). */
export interface EntryLike {
  type?: string
  id?: string
  parentId?: string
  timestamp?: string
  /** Real project path — only present on the first `type:"session"` line. */
  cwd?: string
  message?: {
    role?: string
    provider?: string
    model?: string
    usage?: TokenUsage
  }
}

/** Per-model cost+token accumulator. */
export interface ModelUsage {
  cost: number
  tokens: number
  /** Per-category token counts — drive estimated cost from a price table. */
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/** Result of summing one session's entries (engine output, pre-cache). */
export interface SessionCost {
  cost: number
  tokens: number
  byModel: Record<string, ModelUsage>
}

/**
 * Minimal `SessionInfo` mirror (host `src/types.ts`). We only use a subset;
 * extra host fields are tolerated via the index signature-free struct.
 */
export interface SessionInfo {
  path: string
  id: string
  cwd: string
  name?: string
  created: string
  modified: string
  message_count: number
  first_message: string
  last_message: string
  last_message_role: string
  model?: string
  models?: string[]
  isLive?: boolean
}

/**
 * Minimal `AppPluginSurfaceData` mirror (host
 * `src/components/app/AppPluginSurfaceData.tsx`). We only consume `sessions`.
 */
export interface AppPluginSurfaceData {
  sessions: SessionInfo[]
  selectedSession?: SessionInfo | null
  loading?: boolean
}

/** Per-session cached cost summary (the `cost.summary` record payload). */
export interface SessionCostSummary {
  sessionPath: string
  projectName: string
  projectPath: string
  cost: number
  tokens: number
  /** `SessionInfo.modified` at compute time — drives staleness diffing. */
  modified: string
  byModel: Record<string, ModelUsage>
}

/** Aggregated per-project row for the ranked table. */
export interface ProjectTotal {
  projectPath: string
  projectName: string
  sessionCount: number
  tokens: number
  cost: number
  /** Estimated $ for unpriced models, from the user price table. */
  estimatedCost: number
  byModel: Record<string, ModelUsage>
  /** True when any model logged $0 despite non-zero tokens. */
  hasUnpricedUsage: boolean
  /** Most-recent session `modified` (epoch ms) — drives the 'recent' sort. */
  lastModified: number
}
