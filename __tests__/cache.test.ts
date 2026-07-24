import { describe, expect, it, vi } from 'vitest'
import { createCacheAdapter } from '../cache'
import type {
  PluginRecord,
  PluginRecordListParams,
  PluginRecordSearchParams,
  PluginRecordUpsertParams,
  PsmJsonConfigReadOptions,
  PsmPluginHostContext,
} from '@pi-session-manager/plugin-sdk'
import type { ModelUsage, SessionCostSummary, SessionInfo } from '../types'

// ---- mock host context ----------------------------------------------------

interface MockStore {
  config: Record<string, unknown>
  /** Durable records keyed by scopeId (session path). */
  records: Map<string, SessionCostSummary>
  upsertCalls: PluginRecordUpsertParams[]
  upsertShouldFail?: boolean
  listForScopeShouldFail?: boolean
  configReadShouldFail?: boolean
  configWriteShouldFail?: boolean
}

function mockCtx(store: MockStore): PsmPluginHostContext {
  const records = {
    async upsert(params: PluginRecordUpsertParams): Promise<void> {
      store.upsertCalls.push(params)
      if (store.upsertShouldFail) throw new Error('records upsert boom')
      store.records.set(params.scopeId, params.payload as SessionCostSummary)
    },
    async listForScope(params: PluginRecordListParams): Promise<PluginRecord[]> {
      if (store.listForScopeShouldFail) throw new Error('listForScope boom')
      const r = store.records.get(params.scopeId)
      return r ? ([{ payload: r }] as unknown as PluginRecord[]) : []
    },
    async search(_params: PluginRecordSearchParams): Promise<PluginRecord[]> {
      return []
    },
  }
  const config = {
    async read<T>(key: string, options?: PsmJsonConfigReadOptions<T>): Promise<T> {
      if (store.configReadShouldFail) throw new Error('config read boom')
      return (key in store.config ? store.config[key] : options?.defaultValue) as T
    },
    async write<T>(key: string, value: T): Promise<void> {
      if (store.configWriteShouldFail) throw new Error('config write boom')
      store.config[key] = value
    },
  }
  const settings = {
    get<T>(_key: string, fallback: T): T {
      return fallback
    },
    all(): Record<string, string | number | boolean> {
      return {}
    },
  }
  const log = { debug() {}, info() {}, warn: vi.fn(), error() {} }
  return { psm: { records, config }, settings, log } as unknown as PsmPluginHostContext
}

function freshStore(): MockStore {
  return { config: {}, records: new Map(), upsertCalls: [] }
}

// ---- fixtures -------------------------------------------------------------

function summary(
  path: string,
  cost: number,
  tokens: number,
  modified = '2024-01-01T00:00:00Z',
  byModel: Record<string, Partial<ModelUsage>> = {},
): SessionCostSummary {
  const fullByModel: Record<string, ModelUsage> = {}
  for (const [m, u] of Object.entries(byModel)) {
    fullByModel[m] = {
      cost: u.cost ?? 0,
      tokens: u.tokens ?? 0,
      input: u.input ?? 0,
      output: u.output ?? 0,
      cacheRead: u.cacheRead ?? 0,
      cacheWrite: u.cacheWrite ?? 0,
    }
  }
  return {
    sessionPath: path,
    projectPath: '/work/p',
    projectName: 'p',
    cost,
    tokens,
    modified,
    byModel: fullByModel,
  }
}

function session(path: string, modified = '2024-01-01T00:00:00Z'): SessionInfo {
  return {
    path,
    id: path,
    cwd: '/work/p',
    created: '',
    modified,
    message_count: 0,
    first_message: '',
    last_message: '',
    last_message_role: '',
  }
}

// ---- tests ----------------------------------------------------------------

describe('cache.loadAll', () => {
  it('returns an empty map when the config blob is absent', async () => {
    const ctx = mockCtx(freshStore())
    const cache = createCacheAdapter(ctx)

    expect(await cache.loadAll()).toEqual(new Map())
  })

  it('hydrates from a version-matched config blob', async () => {
    const store = freshStore()
    const s = summary('/s/1', 5, 100)
    store.config.costCache = { version: 2, sessions: { '/s/1': s } }
    const cache = createCacheAdapter(mockCtx(store))

    const map = await cache.loadAll()

    expect(map.get('/s/1')).toEqual(s)
  })

  it('treats a wrong-version blob as empty (migration guard)', async () => {
    const store = freshStore()
    store.config.costCache = { version: 99, sessions: { '/s/1': summary('/s/1', 5, 100) } }
    const cache = createCacheAdapter(mockCtx(store))

    expect(await cache.loadAll()).toEqual(new Map())
  })

  it('returns an empty map (non-fatal) when config.read throws', async () => {
    const store = freshStore()
    store.configReadShouldFail = true
    const ctx = mockCtx(store)
    const cache = createCacheAdapter(ctx)

    expect(await cache.loadAll()).toEqual(new Map())
    expect(ctx.log.warn).toHaveBeenCalled()
  })
})

describe('cache.upsert + read + flush', () => {
  it('upsert makes a summary readable via read', async () => {
    const cache = createCacheAdapter(mockCtx(freshStore()))
    await cache.loadAll()

    await cache.upsert(summary('/s/1', 5, 100))

    expect(cache.read('/s/1')).toEqual(summary('/s/1', 5, 100))
  })

  it('writes a durable record with correct params + cost/modified indexValues', async () => {
    const store = freshStore()
    const cache = createCacheAdapter(mockCtx(store))
    await cache.loadAll()

    const s = summary('/s/1', 12.5, 1200, '2024-02-02T00:00:00Z', { 'gpt-5.5': { cost: 12.5, tokens: 1200 } })
    await cache.upsert(s)

    expect(store.upsertCalls).toHaveLength(1)
    const call = store.upsertCalls[0]
    expect(call.pluginId).toBe('builtin.cost-per-project')
    expect(call.scopeType).toBe('session')
    expect(call.scopeId).toBe('/s/1')
    expect(call.recordType).toBe('cost.summary')
    expect(call.schemaVersion).toBe(1)
    expect(call.payload).toEqual(s)
    expect(call.searchableText).toBe('p')

    const byName = Object.fromEntries((call.indexValues ?? []).map((v) => [v.indexName, v]))
    expect(byName.cost.valueNumber).toBe(12.5)
    expect(byName.modified.valueText).toBe('2024-02-02T00:00:00Z')
    expect(byName.cost.pluginId).toBe('builtin.cost-per-project')
    expect(byName.cost.recordType).toBe('cost.summary')
  })

  it('flush persists the map to the config blob, then a fresh adapter reloads it', async () => {
    const store = freshStore()
    const a = createCacheAdapter(mockCtx(store))
    await a.loadAll()
    await a.upsert(summary('/s/1', 5, 100))
    await a.upsert(summary('/s/2', 7, 200))

    await a.flush()

    expect(store.config.costCache).toBeDefined()
    // Simulate a view re-open: new adapter, same store (durable config).
    const b = createCacheAdapter(mockCtx(store))
    const reloaded = await b.loadAll()

    expect(reloaded.get('/s/1')).toEqual(summary('/s/1', 5, 100))
    expect(reloaded.get('/s/2')).toEqual(summary('/s/2', 7, 200))
  })

  it('flush is a no-op when nothing changed since the last flush/loadAll', async () => {
    const store = freshStore()
    const cache = createCacheAdapter(mockCtx(store))
    await cache.loadAll()

    await cache.flush() // no upserts → nothing to write

    expect(store.config.costCache).toBeUndefined()
  })

  it('flush does not throw when config.write fails (non-fatal)', async () => {
    const store = freshStore()
    store.configWriteShouldFail = true
    const ctx = mockCtx(store)
    const cache = createCacheAdapter(ctx)
    await cache.loadAll()
    await cache.upsert(summary('/s/1', 5, 100))

    await expect(cache.flush()).resolves.toBeUndefined()
    expect(ctx.log.warn).toHaveBeenCalled()
  })
})

describe('cache records-failure isolation', () => {
  it('upsert still updates the map + flush still writes config when records.upsert throws', async () => {
    const store = freshStore()
    store.upsertShouldFail = true
    const ctx = mockCtx(store)
    const cache = createCacheAdapter(ctx)
    await cache.loadAll()

    await cache.upsert(summary('/s/1', 5, 100)) // records throws, swallowed

    expect(cache.read('/s/1')).toEqual(summary('/s/1', 5, 100))
    expect(ctx.log.warn).toHaveBeenCalled()

    await cache.flush()
    expect(store.config.costCache).toBeDefined() // config blob still persisted
  })
})

describe('cache.staleSessions', () => {
  it('marks new and modified sessions stale; leaves unchanged ones alone', () => {
    const cache = createCacheAdapter(mockCtx(freshStore()))
    const cached = new Map<string, SessionCostSummary>([
      ['/s/same', summary('/s/same', 5, 100, '2024-01-01T00:00:00Z')],
      ['/s/changed', summary('/s/changed', 5, 100, '2024-01-01T00:00:00Z')],
    ])
    const sessions = [
      session('/s/same', '2024-01-01T00:00:00Z'), // unchanged
      session('/s/changed', '2024-02-02T00:00:00Z'), // modified differs
      session('/s/new', '2024-03-03T00:00:00Z'), // not cached
    ]

    expect(cache.staleSessions(sessions, cached).sort()).toEqual(['/s/changed', '/s/new'])
  })

  it('marks everything stale when the cache is empty', () => {
    const cache = createCacheAdapter(mockCtx(freshStore()))
    const sessions = [session('/s/1'), session('/s/2')]

    expect(cache.staleSessions(sessions, new Map()).sort()).toEqual(['/s/1', '/s/2'])
  })

  it('marks nothing stale when all sessions match cached modified', () => {
    const cache = createCacheAdapter(mockCtx(freshStore()))
    const cached = new Map<string, SessionCostSummary>([
      ['/s/1', summary('/s/1', 5, 100, '2024-01-01T00:00:00Z')],
    ])
    const sessions = [session('/s/1', '2024-01-01T00:00:00Z')]

    expect(cache.staleSessions(sessions, cached)).toEqual([])
  })
})

describe('cache.recoverFromRecords', () => {
  it('rebuilds summaries from durable records when the config blob is empty', async () => {
    const store = freshStore()
    // Durable records exist (e.g. from a prior install), but config blob is empty.
    store.records.set('/s/1', summary('/s/1', 5, 100))
    store.records.set('/s/2', summary('/s/2', 7, 200))
    const cache = createCacheAdapter(mockCtx(store))
    await cache.loadAll() // empty config → empty map

    const recovered = await cache.recoverFromRecords([session('/s/1'), session('/s/2')])

    expect(recovered.size).toBe(2)
    expect(cache.read('/s/1')).toEqual(summary('/s/1', 5, 100))
    expect(cache.read('/s/2')).toEqual(summary('/s/2', 7, 200))

    // Recovery marks the map dirty so the next flush repopulates the config blob.
    await cache.flush()
    expect(store.config.costCache).toBeDefined()
  })

  it('isolates per-session listForScope failures', async () => {
    const store = freshStore()
    store.records.set('/s/ok', summary('/s/ok', 5, 100))
    store.listForScopeShouldFail = true
    const ctx = mockCtx(store)
    const cache = createCacheAdapter(ctx)
    await cache.loadAll()

    const recovered = await cache.recoverFromRecords([session('/s/ok')])

    expect(recovered.size).toBe(0) // all calls threw → nothing recovered
    expect(ctx.log.warn).toHaveBeenCalled()
  })
})
