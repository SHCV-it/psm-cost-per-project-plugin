/**
 * Cache adapter — durable per-session `cost.summary` cache.
 *
 * API reality (verified against PSM v0.7.0 backend) shapes this design:
 *   - There is NO "list all records of a type" call. `records.search('')` returns
 *     `[]`, and `records.listForScope` requires a specific `scopeId`. Loading all
 *     cached summaries via records would be N IPC calls (one per session) — too
 *     slow for instant view open.
 *   - So the **config JSON blob is the primary fast-load cache**: one
 *     `config.read` returns the whole `{ sessionPath → summary }` map. Records
 *     are a durable per-session mirror (survive config resets) + a recovery
 *     source when the blob is empty.
 *   - Indexes are NOT auto-extracted from the manifest's `path` — only explicit
 *     `indexValues` populate them, and the backend validates each value's
 *     recordId/pluginId/recordType. We pass `cost` (number) + `modified` (text).
 *
 * This deviates from PLAN §6 (which assumed a one-call records load); the config
 * blob is primary, records are the durable mirror. All `ctx.psm.records` and
 * `ctx.psm.config` calls are guarded — a failure degrades to stale/empty cache,
 * never a broken view.
 */
import type {
  PluginRecordIndexValue,
  PsmPluginHostContext,
} from '@pi-session-manager/plugin-sdk'
import type { SessionCostSummary, SessionInfo } from './types'
import { PLUGIN_ID } from './manifest'
import { clampConcurrency, mapWithConcurrency } from './util'

const RECORD_TYPE = 'cost.summary'
const CONFIG_KEY = 'costCache'
const CACHE_VERSION = 2 // v2: ModelUsage gained per-category token counts
const SCHEMA_VERSION = 1

/** Envelope for the config blob (versioned for future schema changes). */
interface CostCacheBlob {
  version: number
  sessions: Record<string, SessionCostSummary>
}

export interface CacheAdapter {
  /**
   * Load all cached summaries in one `config.read` (instant). Populates the
   * adapter's in-memory map; `read()`/`upsert()` operate on it afterwards.
   */
  loadAll(): Promise<Map<string, SessionCostSummary>>
  /** One cached summary from the in-memory map (null if not loaded / absent). */
  read(sessionPath: string): SessionCostSummary | null
  /**
   * Persist a recomputed summary: updates the in-memory map + writes a durable
   * `cost.summary` record (best-effort). Does NOT write the config blob — call
   * `flush()` after a compute batch so the blob is written once, not per-upsert.
   */
  upsert(summary: SessionCostSummary): Promise<void>
  /** Write the in-memory map to the config blob if changed since last flush. */
  flush(): Promise<void>
  /** Session paths that are new or whose `modified` changed since last compute. */
  staleSessions(
    sessions: SessionInfo[],
    cached: Map<string, SessionCostSummary>,
  ): string[]
  /**
   * Rebuild summaries from durable records when the config blob is empty (first
   * run, config reset). N `listForScope` calls, concurrency-capped. Merges into
   * the live map and marks it dirty for the next `flush()`.
   */
  recoverFromRecords(sessions: SessionInfo[]): Promise<Map<string, SessionCostSummary>>
}

export function createCacheAdapter(ctx: PsmPluginHostContext): CacheAdapter {
  const { records, config } = ctx.psm
  const log = ctx.log
  let map = new Map<string, SessionCostSummary>()
  let dirty = false

  /** Best-effort durable write. The config blob is the source of truth for loads. */
  async function safeRecordsUpsert(summary: SessionCostSummary): Promise<void> {
    // recordId is auto-filled by the SDK to match the upsert's generated record
    // id (`${pluginId}:session:${sessionPath}:${RECORD_TYPE}`); pluginId +
    // recordType must match the upsert, per backend validation.
    const indexValues: PluginRecordIndexValue[] = [
      {
        recordId: '',
        pluginId: PLUGIN_ID,
        recordType: RECORD_TYPE,
        indexName: 'cost',
        valueNumber: summary.cost,
      },
      {
        recordId: '',
        pluginId: PLUGIN_ID,
        recordType: RECORD_TYPE,
        indexName: 'modified',
        valueText: summary.modified,
      },
    ]
    try {
      await records.upsert({
        pluginId: PLUGIN_ID,
        scopeType: 'session',
        scopeId: summary.sessionPath,
        recordType: RECORD_TYPE,
        schemaVersion: SCHEMA_VERSION,
        payload: summary,
        searchableText: summary.projectName,
        indexValues,
      })
    } catch (err) {
      log.warn('cost-per-project: records.upsert failed (non-fatal)', {
        sessionPath: summary.sessionPath,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  return {
    async loadAll() {
      try {
        const blob = await config.read<CostCacheBlob | null>(CONFIG_KEY, {
          defaultValue: null,
        })
        map =
          blob && blob.version === CACHE_VERSION && blob.sessions
            ? new Map(Object.entries(blob.sessions))
            : new Map()
      } catch (err) {
        log.warn('cost-per-project: config.read failed (non-fatal)', {
          error: err instanceof Error ? err.message : String(err),
        })
        map = new Map()
      }
      dirty = false
      return map
    },

    read(sessionPath) {
      return map.get(sessionPath) ?? null
    },

    async upsert(summary) {
      map.set(summary.sessionPath, summary)
      dirty = true
      await safeRecordsUpsert(summary)
    },

    async flush() {
      if (!dirty) return
      dirty = false
      const blob: CostCacheBlob = {
        version: CACHE_VERSION,
        sessions: Object.fromEntries(map),
      }
      try {
        await config.write(CONFIG_KEY, blob)
      } catch (err) {
        log.warn('cost-per-project: config.write failed (non-fatal)', {
          error: err instanceof Error ? err.message : String(err),
        })
      }
    },

    staleSessions(sessions, cached) {
      const stale: string[] = []
      for (const session of sessions) {
        const cachedSummary = cached.get(session.path)
        if (!cachedSummary || cachedSummary.modified !== session.modified) {
          stale.push(session.path)
        }
      }
      return stale
    },

    async recoverFromRecords(sessions) {
      const concurrency = clampConcurrency(
        ctx.settings.get<number>('concurrency', 4),
      )
      const recovered = new Map<string, SessionCostSummary>()

      await mapWithConcurrency(sessions, concurrency, async (session) => {
        try {
          const recs = await records.listForScope({
            scopeType: 'session',
            scopeId: session.path,
            recordType: RECORD_TYPE,
            limit: 1,
          })
          const payload = recs[0]?.payload as Partial<SessionCostSummary> | undefined
          if (payload && payload.sessionPath) {
            recovered.set(payload.sessionPath, payload as SessionCostSummary)
          }
        } catch (err) {
          log.warn(
            'cost-per-project: records.listForScope failed (non-fatal)',
            {
              sessionPath: session.path,
              error: err instanceof Error ? err.message : String(err),
            },
          )
        }
      })

      for (const [path, summary] of recovered) map.set(path, summary)
      if (recovered.size > 0) dirty = true
      return recovered
    },
  }
}
