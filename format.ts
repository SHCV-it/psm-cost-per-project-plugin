/**
 * Pure formatting helpers — currency, compact token counts, relative time,
 * project name derivation. No PSM deps; unit-testable.
 */

/** Format a dollar cost. Zero/near-zero reads as the currency zero, never "free". */
export function formatCost(cost: number, currencySymbol = '$'): string {
  if (!Number.isFinite(cost) || cost <= 0) return `${currencySymbol}0.00`
  if (cost < 0.01) return `${currencySymbol}<0.01`
  return `${currencySymbol}${cost.toFixed(2)}`
}

/** Compact token count: 1.34B / 894M / 2.3K / 42. */
export function formatTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0'
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2)}B`
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`
  return String(Math.round(tokens))
}

/** "just now" / "5m ago" / "3h ago" / "2d ago" / "4mo ago" / "1y ago". */
export function relativeTime(iso: string): string {
  const then = new Date(iso).getTime()
  if (!Number.isFinite(then)) return ''
  const mins = Math.round((Date.now() - then) / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hours = Math.round(mins / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.round(hours / 24)
  if (days < 30) return `${days}d ago`
  const months = Math.round(days / 30)
  if (months < 12) return `${months}mo ago`
  return `${Math.round(months / 12)}y ago`
}

/** Derive a short project name from its working-directory path. */
export function projectNameFromPath(projectPath: string): string {
  if (!projectPath) return 'Unknown'
  const trimmed = projectPath.replace(/\/+$/, '')
  const parts = trimmed.split('/')
  return parts[parts.length - 1] || projectPath
}
