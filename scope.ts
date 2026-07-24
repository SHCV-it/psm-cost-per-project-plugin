/**
 * Shared filter state between the sidebar (writes) and the main view (reads).
 *
 * Mirrors psm-word-cloud's module-level `activeScope` + `scopeListeners` pattern:
 * the sidebar mutates via `setFilterState`; the view subscribes and re-renders.
 * No PSM deps — pure module state + a tiny pub/sub.
 */

export type SortKey = 'cost' | 'tokens' | 'sessions' | 'recent' | 'name'
export type TimeRange = 'all' | '7d' | '30d' | '90d'
export type Scope = { type: 'global' } | { type: 'project'; projectPath: string }

export interface FilterState {
  scope: Scope
  sort: SortKey
  timeRange: TimeRange
  search: string
  /** Show estimated $ for unpriced models (session-local; seeded from setting). */
  showEstimated: boolean
}

const INITIAL: FilterState = {
  scope: { type: 'global' },
  sort: 'cost',
  timeRange: 'all',
  search: '',
  showEstimated: true,
}

let state: FilterState = INITIAL
const listeners = new Set<() => void>()

export function getFilterState(): FilterState {
  return state
}

export function setFilterState(patch: Partial<FilterState>): void {
  state = { ...state, ...patch }
  for (const listener of listeners) listener()
}

export function resetFilters(): void {
  setFilterState(INITIAL)
}

export function subscribeFilters(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** True if `modified` (ISO) falls within `range` relative to now. */
export function inTimeRange(modified: string, range: TimeRange): boolean {
  if (range === 'all') return true
  const then = Date.parse(modified)
  if (!Number.isFinite(then)) return false
  const days = range === '7d' ? 7 : range === '30d' ? 30 : 90
  return Date.now() - then <= days * 86_400_000
}
