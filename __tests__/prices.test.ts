import { describe, expect, it } from 'vitest'
import {
  DEFAULT_PRICE_TABLE,
  effectivePriceTable,
  estimateModelCost,
  estimateProjectCosts,
} from '../prices'
import type { ModelUsage, ProjectTotal } from '../types'

function mu(cost: number, tokens: number, granular?: Partial<ModelUsage>): ModelUsage {
  return { cost, tokens, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...granular }
}

describe('estimateModelCost', () => {
  it('computes $ from per-category tokens at $/1M rates', () => {
    // glm-5.2 defaults: input 1.4, output 4.4, cacheRead 0.26, cacheWrite 0
    const usage = mu(0, 11525, { input: 50, output: 147, cacheRead: 11328, cacheWrite: 0 })
    const cost = estimateModelCost(usage, DEFAULT_PRICE_TABLE['glm-5.2'])
    const expected = (50 * 1.4 + 147 * 4.4 + 11328 * 0.26) / 1_000_000
    expect(cost).toBeCloseTo(expected, 8)
  })

  it('returns 0 when all rates and tokens are 0', () => {
    expect(estimateModelCost(mu(0, 0), { input: 5, output: 10, cacheRead: 0.5, cacheWrite: 0 })).toBe(0)
  })
})

describe('effectivePriceTable', () => {
  it('user overrides win over built-in defaults', () => {
    const table = effectivePriceTable({
      'glm-5.2': { input: 9, output: 9, cacheRead: 9, cacheWrite: 9 },
    })
    expect(table['glm-5.2'].input).toBe(9)
    expect(table['deepseek-v4-pro'].input).toBe(0.435) // default retained
    expect(table['deepseek-v4-flash'].cacheRead).toBe(0.0028)
  })

  it('defaults cover the known unpriced models', () => {
    expect(Object.keys(DEFAULT_PRICE_TABLE).sort()).toEqual([
      'deepseek-v4-flash',
      'deepseek-v4-pro',
      'glm-5.2',
    ])
  })
})

describe('estimateProjectCosts', () => {
  it('estimates unpriced models, skips priced and unknown models', () => {
    const projects: ProjectTotal[] = [
      {
        projectPath: '/p',
        projectName: 'p',
        sessionCount: 1,
        tokens: 3000,
        cost: 5,
        estimatedCost: 0,
        byModel: {
          'gpt-5.5': mu(5, 1000, { input: 500, output: 500 }), // priced → skip
          'glm-5.2': mu(0, 1000, { input: 100, output: 200, cacheRead: 700 }), // unpriced → estimate
          'mystery-model': mu(0, 1000), // unpriced, no price → skip
        },
        hasUnpricedUsage: true,
        lastModified: 0,
      },
    ]

    estimateProjectCosts(projects, effectivePriceTable({}))

    const glmEst = (100 * 1.4 + 200 * 4.4 + 700 * 0.26) / 1_000_000
    expect(projects[0].estimatedCost).toBeCloseTo(glmEst, 8)
  })

  it('leaves estimatedCost at 0 when every model is already priced', () => {
    const projects: ProjectTotal[] = [
      {
        projectPath: '/p',
        projectName: 'p',
        sessionCount: 1,
        tokens: 1000,
        cost: 5,
        estimatedCost: 0,
        byModel: { 'gpt-5.5': mu(5, 1000, { input: 500, output: 500 }) },
        hasUnpricedUsage: false,
        lastModified: 0,
      },
    ]

    estimateProjectCosts(projects, effectivePriceTable({}))
    expect(projects[0].estimatedCost).toBe(0)
  })
})
