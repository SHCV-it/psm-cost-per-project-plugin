/**
 * Estimated-cost engine for models pi logs as $0 (no price data).
 *
 * pi.dev/models publishes per-category rates ($/1M tokens: input / output /
 * cache-read / cache-write). We ship sensible defaults for the known unpriced
 * models and let users override via the `priceTable` setting. `cacheRead` is
 * priced far below `input` (and is ~98% of tokens on e.g. glm-5.2), so we apply
 * rates per category — a blended rate would badly misestimate cache-heavy usage.
 *
 * Pure: no PSM deps. Unit-tested.
 */
import type { ModelUsage, ProjectTotal } from './types'

export interface ModelPrice {
  /** $ per 1M input tokens */
  input: number
  /** $ per 1M output tokens */
  output: number
  /** $ per 1M cache-read tokens */
  cacheRead: number
  /** $ per 1M cache-write tokens */
  cacheWrite: number
}

export type PriceTable = Record<string, ModelPrice>

/**
 * Built-in fallback rates ($/1M tokens) for models pi logs as $0, sourced from
 * https://pi.dev/models (direct provider where available). ESTIMATES only;
 * users override per-model via the `priceTable` setting. cacheWrite is $0 for
 * these (pi doesn't bill cache writes for them on the listed providers).
 */
export const DEFAULT_PRICE_TABLE: PriceTable = {
  'deepseek-v4-flash': { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 },
  'deepseek-v4-pro': { input: 0.435, output: 0.87, cacheRead: 0.003625, cacheWrite: 0 },
  'glm-5.2': { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
}

/** User overrides win over the built-in defaults. */
export function effectivePriceTable(userTable: PriceTable): PriceTable {
  return { ...DEFAULT_PRICE_TABLE, ...userTable }
}

/** Estimated $ for one model's usage at the given per-1M-token rates. */
export function estimateModelCost(usage: ModelUsage, price: ModelPrice): number {
  return (
    ((usage.input ?? 0) * price.input) / 1_000_000 +
    ((usage.output ?? 0) * price.output) / 1_000_000 +
    ((usage.cacheRead ?? 0) * price.cacheRead) / 1_000_000 +
    ((usage.cacheWrite ?? 0) * price.cacheWrite) / 1_000_000
  )
}

/**
 * Fill each project's `estimatedCost` = sum of estimated $ for its UNPRICED
 * models (cost <= 0 with tokens) that have a price in the table. Priced models
 * are skipped (their real $ already lives in `cost`). Mutates `projects` in
 * place — call after `aggregateProjects` and before `globalTotals`.
 */
export function estimateProjectCosts(
  projects: ProjectTotal[],
  priceTable: PriceTable,
): void {
  for (const project of projects) {
    let estimated = 0
    for (const [model, usage] of Object.entries(project.byModel)) {
      if ((usage.cost ?? 0) > 0) continue
      const price = priceTable[model]
      if (!price) continue
      estimated += estimateModelCost(usage, price)
    }
    project.estimatedCost = estimated
  }
}
