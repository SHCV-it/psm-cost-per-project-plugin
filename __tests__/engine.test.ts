import { describe, expect, it } from 'vitest'
import {
  aggregateProjects,
  globalTotals,
  mergeModelUsage,
  sessionCostFromEntries,
  unpricedModelNames,
} from '../engine'
import type {
  EntryLike,
  ModelUsage,
  SessionCostSummary,
  SessionInfo,
} from '../types'

// ---- test helpers ---------------------------------------------------------

function session(path: string, cwd: string, modified = ''): SessionInfo {
  return {
    path,
    id: path,
    cwd,
    created: '',
    modified,
    message_count: 0,
    first_message: '',
    last_message: '',
    last_message_role: '',
  }
}

function summary(
  sessionPath: string,
  projectPath: string,
  cost: number,
  tokens: number,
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
    sessionPath,
    projectName: projectPath.split('/').filter(Boolean).pop() || 'Unknown',
    projectPath,
    cost,
    tokens,
    modified: '',
    byModel: fullByModel,
  }
}

// ---- sessionCostFromEntries -----------------------------------------------

describe('sessionCostFromEntries', () => {
  it('sums incremental per-message usage.cost.total across turns', () => {
    const entries: EntryLike[] = [
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          model: 'gpt-5.5',
          usage: {
            input: 100,
            output: 50,
            cacheRead: 0,
            cacheWrite: 0,
            cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
          },
        },
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          model: 'gpt-5.5',
          usage: {
            input: 200,
            output: 80,
            cacheRead: 10,
            cacheWrite: 0,
            cost: { input: 0.02, output: 0.03, cacheRead: 0, cacheWrite: 0, total: 0.05 },
          },
        },
      },
    ]

    const result = sessionCostFromEntries(entries)

    expect(result.cost).toBeCloseTo(0.08, 10)
    expect(result.tokens).toBe(440) // (100+50+0+0) + (200+80+10+0)
    expect(result.byModel['gpt-5.5']).toMatchObject({ cost: 0.08, tokens: 440 })
  })

  it('falls back to summing cost parts when total is absent', () => {
    const entries: EntryLike[] = [
      {
        message: {
          model: 'm',
          usage: {
            input: 10,
            output: 5,
            cacheRead: 1,
            cacheWrite: 2,
            cost: { input: 0.01, output: 0.02, cacheRead: 0.003, cacheWrite: 0.004 },
          },
        },
      },
    ]

    const result = sessionCostFromEntries(entries)

    expect(result.cost).toBeCloseTo(0.037, 6) // 0.01 + 0.02 + 0.003 + 0.004
    expect(result.tokens).toBe(18) // 10 + 5 + 1 + 2
  })

  it('treats zero-cost (unpriced) models as $0 but still counts tokens', () => {
    const entries: EntryLike[] = [
      {
        message: {
          model: 'glm-5.2',
          usage: {
            input: 1000,
            output: 500,
            cacheRead: 0,
            cacheWrite: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        },
      },
    ]

    const result = sessionCostFromEntries(entries)

    expect(result.cost).toBe(0)
    expect(result.tokens).toBe(1500)
    expect(result.byModel['glm-5.2']).toMatchObject({ cost: 0, tokens: 1500 })
  })

  it('skips entries without usage (user turns, session header, etc.)', () => {
    const entries: EntryLike[] = [
      { type: 'user', message: { role: 'user' } },
      { type: 'session', cwd: '/home/donkey/work' },
      { message: { model: 'm', usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0 } } },
    ]

    const result = sessionCostFromEntries(entries)

    expect(result.cost).toBe(0) // no cost block at all
    expect(result.tokens).toBe(10) // only the one usage-bearing entry
  })

  it('tracks per-category tokens (input/output/cacheRead/cacheWrite) per model', () => {
    const entries: EntryLike[] = [
      {
        message: {
          model: 'glm-5.2',
          usage: { input: 50, output: 147, cacheRead: 11328, cacheWrite: 0, cost: { total: 0 } },
        },
      },
    ]

    const result = sessionCostFromEntries(entries)

    expect(result.byModel['glm-5.2']).toMatchObject({
      input: 50,
      output: 147,
      cacheRead: 11328,
      cacheWrite: 0,
      tokens: 11525,
    })
  })

  it('returns zeroes for an empty entry list', () => {
    const result = sessionCostFromEntries([])

    expect(result.cost).toBe(0)
    expect(result.tokens).toBe(0)
    expect(result.byModel).toEqual({})
  })

  it('buckets cost/tokens per model across multiple models', () => {
    const entries: EntryLike[] = [
      {
        message: {
          model: 'claude-sonnet-4-6',
          usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: { total: 0.05 } },
        },
      },
      {
        message: {
          model: 'gpt-5.5',
          usage: { input: 300, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.1 } },
        },
      },
    ]

    const result = sessionCostFromEntries(entries)

    expect(result.cost).toBeCloseTo(0.15, 10)
    expect(result.tokens).toBe(550)
    expect(Object.keys(result.byModel).sort()).toEqual(['claude-sonnet-4-6', 'gpt-5.5'])
    expect(result.byModel['claude-sonnet-4-6']).toMatchObject({ cost: 0.05, tokens: 150 })
    expect(result.byModel['gpt-5.5']).toMatchObject({ cost: 0.1, tokens: 400 })
  })

  it('attributes entries with no model to "unknown"', () => {
    const entries: EntryLike[] = [
      { message: { usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } } } },
    ]

    const result = sessionCostFromEntries(entries)

    expect(result.byModel['unknown']).toMatchObject({ cost: 0.01, tokens: 2 })
  })
})

// ---- aggregateProjects ----------------------------------------------------

describe('aggregateProjects', () => {
  it('groups sessions by cwd into projects', () => {
    const sessions = [
      session('/s/a1', '/work/site-a'),
      session('/s/a2', '/work/site-a'),
      session('/s/b1', '/work/site-b'),
    ]
    const costs = new Map([
      ['/s/a1', summary('/s/a1', '/work/site-a', 10, 1000, { 'gpt-5.5': { cost: 10, tokens: 1000 } })],
      ['/s/a2', summary('/s/a2', '/work/site-a', 5, 500, { 'gpt-5.5': { cost: 5, tokens: 500 } })],
      ['/s/b1', summary('/s/b1', '/work/site-b', 20, 2000, { 'gpt-5.5': { cost: 20, tokens: 2000 } })],
    ])

    const projects = aggregateProjects(sessions, costs)

    expect(projects).toHaveLength(2)
    const a = projects.find((p) => p.projectPath === '/work/site-a')!
    const b = projects.find((p) => p.projectPath === '/work/site-b')!
    expect(a.sessionCount).toBe(2)
    expect(a.cost).toBeCloseTo(15, 10)
    expect(a.tokens).toBe(1500)
    expect(b.sessionCount).toBe(1)
    expect(b.cost).toBeCloseTo(20, 10)
  })

  it('merges per-model usage across sessions within a project', () => {
    const sessions = [
      session('/s/1', '/p'),
      session('/s/2', '/p'),
    ]
    const costs = new Map([
      ['/s/1', summary('/s/1', '/p', 3, 100, { 'gpt-5.5': { cost: 3, tokens: 100 } })],
      ['/s/2', summary('/s/2', '/p', 7, 200, { 'claude-sonnet-4-6': { cost: 7, tokens: 200 } })],
    ])

    const [project] = aggregateProjects(sessions, costs)

    expect(project.byModel['gpt-5.5']).toMatchObject({ cost: 3, tokens: 100 })
    expect(project.byModel['claude-sonnet-4-6']).toMatchObject({ cost: 7, tokens: 200 })
    expect(project.cost).toBeCloseTo(10, 10)
    expect(project.tokens).toBe(300)
  })

  it('ranks projects by cost desc, then tokens desc', () => {
    const sessions = [
      session('/s/low', '/low'),
      session('/s/mid', '/mid'),
      session('/s/high', '/high'),
    ]
    const costs = new Map([
      ['/s/low', summary('/s/low', '/low', 5, 9999, {})],
      ['/s/mid', summary('/s/mid', '/mid', 50, 10, {})],
      ['/s/high', summary('/s/high', '/high', 50, 20, {})], // ties with mid on cost, more tokens
    ])

    const [first, second, third] = aggregateProjects(sessions, costs)

    expect(first.projectPath).toBe('/high') // cost 50, tokens 20 (tiebreak)
    expect(second.projectPath).toBe('/mid') // cost 50, tokens 10
    expect(third.projectPath).toBe('/low') // cost 5
  })

  it('counts sessions with no cached cost toward sessionCount but contributes $0', () => {
    const sessions = [session('/s/cached', '/p'), session('/s/fresh', '/p')]
    const costs = new Map([
      ['/s/cached', summary('/s/cached', '/p', 12, 1200, { 'gpt-5.5': { cost: 12, tokens: 1200 } })],
    ])

    const [project] = aggregateProjects(sessions, costs)

    expect(project.sessionCount).toBe(2)
    expect(project.cost).toBeCloseTo(12, 10)
    expect(project.tokens).toBe(1200)
  })

  it('ignores stale cache entries not present in the session list', () => {
    const sessions = [session('/s/alive', '/p')]
    const costs = new Map([
      ['/s/alive', summary('/s/alive', '/p', 8, 800, {})],
      ['/s/deleted', summary('/s/deleted', '/p', 999, 9999, {})], // stale
    ])

    const [project] = aggregateProjects(sessions, costs)

    expect(project.sessionCount).toBe(1)
    expect(project.cost).toBeCloseTo(8, 10)
    expect(project.tokens).toBe(800)
  })

  it('flags hasUnpricedUsage when a project uses a $0 model with tokens', () => {
    const sessions = [session('/s/1', '/priced'), session('/s/2', '/unpriced')]
    const costs = new Map([
      ['/s/1', summary('/s/1', '/priced', 5, 100, { 'gpt-5.5': { cost: 5, tokens: 100 } })],
      ['/s/2', summary('/s/2', '/unpriced', 0, 900, { 'glm-5.2': { cost: 0, tokens: 900 } })],
    ])

    const projects = aggregateProjects(sessions, costs)
    const priced = projects.find((p) => p.projectPath === '/priced')!
    const unpriced = projects.find((p) => p.projectPath === '/unpriced')!

    expect(priced.hasUnpricedUsage).toBe(false)
    expect(unpriced.hasUnpricedUsage).toBe(true)
  })

  it('keeps an all-unpriced project (cost $0, tokens > 0), ranked by tokens', () => {
    const sessions = [session('/s/1', '/only-unpriced')]
    const costs = new Map([
      ['/s/1', summary('/s/1', '/only-unpriced', 0, 5000, { 'glm-5.2': { cost: 0, tokens: 5000 } })],
    ])

    const [project] = aggregateProjects(sessions, costs)

    expect(project).toBeDefined()
    expect(project.cost).toBe(0)
    expect(project.tokens).toBe(5000)
    expect(project.hasUnpricedUsage).toBe(true)
  })

  it('derives projectName from the path and treats empty cwd as "Unknown"', () => {
    const sessions = [session('/s/1', '/home/donkey/shcv-website'), session('/s/2', '')]
    const costs = new Map<string, SessionCostSummary>()

    const projects = aggregateProjects(sessions, costs)
    const named = projects.find((p) => p.projectPath === '/home/donkey/shcv-website')!
    const unknown = projects.find((p) => p.projectPath === '')!

    expect(named.projectName).toBe('shcv-website')
    expect(unknown.projectName).toBe('Unknown')
  })

  it('tracks the most-recent session modified as lastModified (epoch ms)', () => {
    const sessions = [
      session('/s/1', '/p', '2024-01-01T00:00:00Z'),
      session('/s/2', '/p', '2024-03-01T00:00:00Z'),
      session('/s/3', '/p', '2024-02-01T00:00:00Z'),
    ]
    const costs = new Map([
      ['/s/1', summary('/s/1', '/p', 1, 10, {})],
      ['/s/2', summary('/s/2', '/p', 2, 20, {})],
      ['/s/3', summary('/s/3', '/p', 3, 30, {})],
    ])

    const [project] = aggregateProjects(sessions, costs)

    expect(project.lastModified).toBe(Date.parse('2024-03-01T00:00:00Z'))
  })

  it('returns [] for an empty session list', () => {
    expect(aggregateProjects([], new Map())).toEqual([])
  })
})

// ---- unpricedModelNames ---------------------------------------------------

describe('unpricedModelNames', () => {
  it('returns models with tokens > 0 and cost <= 0, sorted', () => {
    const byModel: Record<string, ModelUsage> = {
      'gpt-5.5': { cost: 10, tokens: 1000, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      'glm-5.2': { cost: 0, tokens: 894_000_000, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      'deepseek-v4-pro': { cost: 0, tokens: 386_000_000, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }

    expect(unpricedModelNames(byModel)).toEqual(['deepseek-v4-pro', 'glm-5.2'])
  })

  it('excludes models with zero tokens (nothing to undercount)', () => {
    const byModel: Record<string, ModelUsage> = {
      'gpt-5.5': { cost: 0, tokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      'glm-5.2': { cost: 0, tokens: 100, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }

    expect(unpricedModelNames(byModel)).toEqual(['glm-5.2'])
  })

  it('returns [] when every model is priced', () => {
    const byModel: Record<string, ModelUsage> = {
      'gpt-5.5': { cost: 5, tokens: 100, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      'claude-sonnet-4-6': { cost: 0.5, tokens: 50, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }

    expect(unpricedModelNames(byModel)).toEqual([])
  })

  it('returns [] for an empty map', () => {
    expect(unpricedModelNames({})).toEqual([])
  })
})

// ---- mergeModelUsage ------------------------------------------------------

describe('mergeModelUsage', () => {
  it('merges per-model totals across projects', () => {
    const projects = [
      { byModel: { 'gpt-5.5': { cost: 10, tokens: 1000 }, 'glm-5.2': { cost: 0, tokens: 500 } } },
      { byModel: { 'gpt-5.5': { cost: 5, tokens: 800 }, 'claude-sonnet-4-6': { cost: 2, tokens: 300 } } },
    ] as never[] as Parameters<typeof mergeModelUsage>[0]

    const merged = mergeModelUsage(projects)

    expect(merged['gpt-5.5']).toMatchObject({ cost: 15, tokens: 1800 })
    expect(merged['glm-5.2']).toMatchObject({ cost: 0, tokens: 500 })
    expect(merged['claude-sonnet-4-6']).toMatchObject({ cost: 2, tokens: 300 })
  })

  it('returns {} for no projects', () => {
    expect(mergeModelUsage([])).toEqual({})
  })
})

// ---- globalTotals ---------------------------------------------------------

describe('globalTotals', () => {
  it('sums cost, tokens, sessions, and projects', () => {
    const projects = [
      { cost: 10, tokens: 1000, sessionCount: 3, byModel: { 'gpt-5.5': { cost: 10, tokens: 1000 } } },
      { cost: 0, tokens: 900, sessionCount: 1, byModel: { 'glm-5.2': { cost: 0, tokens: 900 } } },
    ] as never[] as Parameters<typeof globalTotals>[0]

    const totals = globalTotals(projects)

    expect(totals.cost).toBeCloseTo(10, 10)
    expect(totals.tokens).toBe(1900)
    expect(totals.sessionCount).toBe(4)
    expect(totals.projectCount).toBe(2)
  })

  it('reports unpriced models, their tokens, and the token share', () => {
    const projects = [
      { cost: 10, tokens: 1000, sessionCount: 1, byModel: { 'gpt-5.5': { cost: 10, tokens: 1000 } } },
      {
        cost: 0,
        tokens: 900,
        sessionCount: 1,
        byModel: { 'glm-5.2': { cost: 0, tokens: 500 }, 'deepseek-v4-pro': { cost: 0, tokens: 400 } },
      },
    ] as never[] as Parameters<typeof globalTotals>[0]

    const totals = globalTotals(projects)

    expect(totals.unpricedModels).toEqual(['deepseek-v4-pro', 'glm-5.2'])
    expect(totals.unpricedTokens).toBe(900)
    expect(totals.unpricedTokenShare).toBeCloseTo(900 / 1900, 6)
  })

  it('returns share 0 when there are no tokens at all', () => {
    const projects = [
      { cost: 0, tokens: 0, sessionCount: 0, byModel: {} },
    ] as never[] as Parameters<typeof globalTotals>[0]

    const totals = globalTotals(projects)

    expect(totals.unpricedTokenShare).toBe(0)
    expect(totals.unpricedModels).toEqual([])
  })

  it('reconciles to the spike envelope (priced + heavy unpriced tokens)', () => {
    // Mirrors the Phase 0 spike shape: $175.19 priced across 1.34B tokens, with
    // glm-5.2 (894M) + deepseek (386M) unpriced. $ undercounts badly; tokens rule.
    const projects = [
      {
        cost: 175.19,
        tokens: 60_000_000, // priced-model tokens
        sessionCount: 171,
        byModel: { 'gpt-5.5-pro': { cost: 120.36, tokens: 30_000_000 } },
      },
      {
        cost: 0,
        tokens: 1_280_000_000, // unpriced-model tokens
        sessionCount: 0,
        byModel: {
          'glm-5.2': { cost: 0, tokens: 894_000_000 },
          'deepseek-v4-pro': { cost: 0, tokens: 386_000_000 },
        },
      },
    ] as never[] as Parameters<typeof globalTotals>[0]

    const totals = globalTotals(projects)

    expect(totals.cost).toBeCloseTo(175.19, 2)
    expect(totals.tokens).toBe(1_340_000_000)
    expect(totals.unpricedModels).toEqual(['deepseek-v4-pro', 'glm-5.2'])
    expect(totals.unpricedTokens).toBe(1_280_000_000)
    expect(totals.unpricedTokenShare).toBeCloseTo(1_280_000_000 / 1_340_000_000, 4)
  })
})
