import { describe, expect, it, vi } from 'vitest'
import { clampConcurrency, mapWithConcurrency } from '../util'

describe('clampConcurrency', () => {
  it('clamps to [1, 12] with a fallback for invalid input', () => {
    expect(clampConcurrency(4)).toBe(4)
    expect(clampConcurrency(8)).toBe(8)
    expect(clampConcurrency(100)).toBe(12)
    expect(clampConcurrency(0)).toBe(4)
    expect(clampConcurrency(-1)).toBe(4)
    expect(clampConcurrency(NaN)).toBe(4)
    expect(clampConcurrency(3.7)).toBe(3) // floored
  })

  it('respects custom fallback and max', () => {
    expect(clampConcurrency(0, 2, 6)).toBe(2)
    expect(clampConcurrency(99, 2, 6)).toBe(6)
    expect(clampConcurrency(4, 2, 6)).toBe(4)
  })
})

describe('mapWithConcurrency', () => {
  it('processes every item without exceeding the concurrency cap', async () => {
    const items = [1, 2, 3, 4, 5, 6]
    let inFlight = 0
    let maxInFlight = 0
    const seen: number[] = []

    await mapWithConcurrency(items, 2, async (n) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      seen.push(n)
      await new Promise((r) => setTimeout(r, 5))
      inFlight -= 1
    })

    expect(seen.slice().sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6])
    expect(maxInFlight).toBeLessThanOrEqual(2)
  })

  it('is a no-op for empty input', async () => {
    const fn = vi.fn()
    await mapWithConcurrency([], 4, fn)
    expect(fn).not.toHaveBeenCalled()
  })

  it('handles concurrency larger than the item count', async () => {
    const seen: number[] = []
    await mapWithConcurrency([1, 2], 10, async (n) => {
      seen.push(n)
    })
    expect(seen.slice().sort((a, b) => a - b)).toEqual([1, 2])
  })
})
