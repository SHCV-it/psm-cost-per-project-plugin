/**
 * Small pure async/concurrency helpers (no PSM deps). Shared by the cache
 * adapter (`recoverFromRecords`) and the UI (`compute`).
 */

/** Clamp a concurrency setting to a sane [1, max] range with a fallback. */
export function clampConcurrency(n: number, fallback = 4, max = 12): number {
  if (!Number.isFinite(n) || n < 1) return fallback
  return Math.min(Math.floor(n), max)
}

/**
 * Run `fn` over `items` with at most `concurrency` calls in flight at once.
 * Items are consumed in order; `fn` is awaited before the next item is taken by
 * that worker. Rejects on the first `fn` rejection (callers wrap per-item work
 * in try/catch to keep going).
 */
export async function mapWithConcurrency<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (cursor < items.length) {
        const index = cursor++
        await fn(items[index])
      }
    },
  )
  await Promise.all(workers)
}
