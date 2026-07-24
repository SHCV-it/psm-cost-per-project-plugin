import { hostReact } from './host-react'
import type { PsmAppViewRenderProps, PsmPluginLogger } from '@pi-session-manager/plugin-sdk'
import type {
  AppPluginSurfaceData,
  ModelUsage,
  ProjectTotal,
  SessionCostSummary,
  SessionInfo,
} from './types'
import type { CacheAdapter } from './cache'
import {
  aggregateProjects,
  globalTotals,
  sessionCostFromEntries,
} from './engine'
import {
  formatCost,
  formatTokens,
  projectNameFromPath,
  relativeTime,
} from './format'
import { clampConcurrency, mapWithConcurrency } from './util'
import {
  getFilterState,
  setFilterState,
  subscribeFilters,
  inTimeRange,
  type SortKey,
} from './scope'
import { estimateModelCost, estimateProjectCosts, type PriceTable } from './prices'
import { t } from './i18n'

const React = hostReact()

interface ViewProps extends PsmAppViewRenderProps<AppPluginSurfaceData> {
  currencySymbol: string
  concurrency: number
  autoRefresh: boolean
  cache: CacheAdapter
  /** Bound `ctx.psm.sessions.readEntries(path)` — no `limit` (cost needs all entries). */
  readEntries: (sessionPath: string) => Promise<unknown[]>
  /** Effective price table ($/1M tok) for estimating unpriced-model cost. */
  priceTable: PriceTable
  /** Host logger (optional) — surfaces per-session readEntries failures. */
  log?: PsmPluginLogger
}

interface ViewState {
  phase: 'idle' | 'computing'
  progress: { done: number; total: number } | null
  lastUpdated: number | null
  failed: number
  lastError: string | null
  crash: string | null
  /** Drill-down target project path (null = project list). */
  selectedProject: string | null
  drillTab: 'sessions' | 'models'
}

function getSessions(data: AppPluginSurfaceData | undefined): SessionInfo[] {
  return data && Array.isArray(data.sessions) ? data.sessions : []
}

function sortProjects(projects: ProjectTotal[], sort: SortKey): ProjectTotal[] {
  const arr = [...projects]
  switch (sort) {
    case 'tokens':
      arr.sort((a, b) => b.tokens - a.tokens)
      break
    case 'sessions':
      arr.sort((a, b) => b.sessionCount - a.sessionCount)
      break
    case 'recent':
      arr.sort((a, b) => b.lastModified - a.lastModified)
      break
    case 'name':
      arr.sort((a, b) => a.projectName.localeCompare(b.projectName))
      break
    default:
      arr.sort((a, b) => b.cost - a.cost || b.tokens - a.tokens)
  }
  return arr
}

/**
 * Main app view. Subscribes to the shared filter store (`scope.ts`) so the
 * sidebar's scope/sort/time-range/search drive the table live. Click a project
 * row → drill-down with Sessions + Models tabs (Esc / Back returns). Compute is
 * the Phase 4 flow: loadAll → aggregate → render instantly; recompute stale
 * sessions (concurrency-capped readEntries → sessionCostFromEntries → upsert →
 * flush).
 */
export class CostPerProjectView extends React.Component<ViewProps, ViewState> {
  /** Live cache map (the reference returned by `loadAll`; upserts mutate it). */
  private cached: Map<string, SessionCostSummary> = new Map()
  private mounted = false
  private unsubscribe?: () => void
  private keyHandler?: (e: KeyboardEvent) => void

  state: ViewState = {
    phase: 'idle',
    progress: null,
    lastUpdated: null,
    failed: 0,
    lastError: null,
    crash: null,
    selectedProject: null,
    drillTab: 'sessions',
  }

  componentDidMount(): void {
    this.mounted = true
    this.unsubscribe = subscribeFilters(() => {
      if (this.mounted) this.forceUpdate()
    })
    this.keyHandler = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && this.state.selectedProject !== null) {
        this.set({ selectedProject: null })
      }
    }
    window.addEventListener('keydown', this.keyHandler)
    void this.init()
  }

  componentWillUnmount(): void {
    this.mounted = false
    this.unsubscribe?.()
    if (this.keyHandler) window.removeEventListener('keydown', this.keyHandler)
  }

  componentDidUpdate(prevProps: ViewProps): void {
    const prevCount = getSessions(prevProps.data).length
    const nextCount = getSessions(this.props.data).length
    if (prevCount !== nextCount) {
      if (this.props.autoRefresh) void this.recomputeStale()
      else this.forceUpdate()
    }
  }

  componentDidCatch(error: Error): void {
    this.set({ crash: error.message || String(error), phase: 'idle', progress: null })
  }

  private async init(): Promise<void> {
    await this.refreshFromCache()
    if (this.props.autoRefresh || this.cached.size === 0) {
      await this.recomputeStale()
    }
  }

  private async refreshFromCache(): Promise<void> {
    try {
      this.cached = await this.props.cache.loadAll()
    } catch {
      this.cached = new Map()
    }
    if (this.mounted) this.forceUpdate()
  }

  private async recomputeStale(): Promise<void> {
    const sessions = getSessions(this.props.data)
    const stale = this.props.cache.staleSessions(sessions, this.cached)
    if (stale.length === 0) {
      this.set({ lastUpdated: Date.now() })
      return
    }
    await this.compute(stale)
  }

  private async recomputeAll(): Promise<void> {
    const sessions = getSessions(this.props.data)
    await this.compute(sessions.map((s) => s.path))
  }

  private async compute(paths: string[]): Promise<void> {
    if (paths.length === 0) return
    const { cache, readEntries, concurrency } = this.props
    const sessions = getSessions(this.props.data)
    const byPath = new Map(sessions.map((s) => [s.path, s]))
    const cap = clampConcurrency(concurrency)

    this.set({ phase: 'computing', progress: { done: 0, total: paths.length }, failed: 0, lastError: null })

    let done = 0
    let failed = 0
    let lastError: string | null = null
    await mapWithConcurrency(paths, cap, async (path) => {
      const session = byPath.get(path)
      try {
        const entries = await readEntries(path)
        const { cost, tokens, byModel } = sessionCostFromEntries(entries)
        const projectPath = session?.cwd ?? ''
        await cache.upsert({
          sessionPath: path,
          projectPath,
          projectName: projectNameFromPath(projectPath),
          cost,
          tokens,
          modified: session?.modified ?? '',
          byModel,
        })
      } catch (err) {
        failed += 1
        const msg = err instanceof Error ? err.message : String(err)
        if (lastError === null) lastError = msg
        this.props.log?.warn?.('cost-per-project: readEntries failed', { path, error: msg })
      }
      done += 1
      this.set({ progress: { done, total: paths.length } })
    })

    try {
      await cache.flush()
    } catch {
      // flush already warned via the adapter; ignore here.
    }
    this.set({ phase: 'idle', progress: null, lastUpdated: Date.now(), failed, lastError })
  }

  private set<K extends keyof ViewState>(patch: Pick<ViewState, K>): void {
    if (this.mounted) this.setState(patch as ViewState)
  }

  override render(): React.ReactNode {
    try {
      return this.renderInner()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return (
        <div style={{ padding: '24px', color: 'var(--color-foreground)', fontFamily: 'inherit' }}>
          <h2 style={{ margin: 0, fontSize: '20px' }}>Cost per Project — render error</h2>
          <pre style={{ marginTop: '12px', padding: '12px', background: 'var(--color-surface)', border: '1px solid var(--color-border)', borderRadius: '8px', fontSize: '12px', overflow: 'auto', whiteSpace: 'pre-wrap' }}>
            {msg}
          </pre>
        </div>
      )
    }
  }

  private renderInner(): React.ReactNode {
    const { currencySymbol } = this.props
    const { phase, progress, lastUpdated, selectedProject } = this.state
    const filters = getFilterState()

    const allSessions = getSessions(this.props.data)
    const rangedSessions = allSessions.filter((s) => inTimeRange(s.modified, filters.timeRange))
    const allProjects = aggregateProjects(rangedSessions, this.cached)
    estimateProjectCosts(allProjects, this.props.priceTable)

    if (selectedProject !== null) {
      const project =
        allProjects.find((p) => p.projectPath === selectedProject) ?? null
      return (
        <DrillDown
          project={project}
          projectPath={selectedProject}
          rangedSessions={rangedSessions}
          cached={this.cached}
          tab={this.state.drillTab}
          currencySymbol={currencySymbol}
          priceTable={this.props.priceTable}
          showEstimated={filters.showEstimated}
          onTab={(drillTab) => this.set({ drillTab })}
          onBack={() => this.set({ selectedProject: null })}
        />
      )
    }

    // Apply scope + search filters, then sort.
    let tableProjects = allProjects
    if (filters.scope.type === 'project') {
      const scopePath = filters.scope.projectPath
      tableProjects = tableProjects.filter((p) => p.projectPath === scopePath)
    }
    const search = filters.search.trim().toLowerCase()
    if (search) {
      tableProjects = tableProjects.filter(
        (p) =>
          p.projectName.toLowerCase().includes(search) ||
          p.projectPath.toLowerCase().includes(search),
      )
    }
    tableProjects = sortProjects(tableProjects, filters.sort)

    const totals = globalTotals(tableProjects)
    const showEst = filters.showEstimated
    const effectiveCostOf = (p: ProjectTotal) => p.cost + (showEst ? p.estimatedCost : 0)
    const maxCost = tableProjects.reduce((m, p) => Math.max(m, effectiveCostOf(p)), 0)
    const effectiveTotal = totals.cost + (showEst ? totals.estimatedCost : 0)
    const computing = phase === 'computing'
    const hasData = totals.tokens > 0 || totals.cost > 0

    const headerBtn: React.CSSProperties = {
      padding: '6px 12px',
      borderRadius: '8px',
      border: '1px solid var(--color-border)',
      background: 'var(--color-surface)',
      color: 'var(--color-foreground)',
      fontSize: '13px',
      cursor: computing ? 'wait' : 'pointer',
      opacity: computing ? 0.6 : 1,
    }

    return (
      <div
        style={{
          padding: '24px',
          color: 'var(--color-foreground)',
          fontFamily: 'inherit',
          height: '100%',
          boxSizing: 'border-box',
          overflow: 'auto',
        }}
      >
        {/* Header */}
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '16px', flexWrap: 'wrap' }}>
          <div>
            <h2 style={{ margin: 0, fontSize: '20px', fontWeight: 600 }}>{t('view.title', 'Cost per Project')}</h2>
            <div style={{ marginTop: '6px', display: 'flex', gap: '10px', alignItems: 'baseline', flexWrap: 'wrap' }}>
              <span style={{ fontSize: '28px', fontWeight: 700 }}>{formatCost(effectiveTotal, currencySymbol)}</span>
              <span style={{ color: 'var(--color-muted-foreground)', fontSize: '13px' }}>total spend</span>
            </div>
            <div style={{ marginTop: '4px', display: 'flex', gap: '16px', alignItems: 'baseline', flexWrap: 'wrap', color: 'var(--color-muted-foreground)', fontSize: '13px' }}>
              <span>
                {formatCost(totals.cost, currencySymbol)} priced{filters.showEstimated && totals.estimatedCost > 0 ? ` · ~${formatCost(totals.estimatedCost, currencySymbol)} est` : ''} · {totals.sessionCount} sessions · {totals.projectCount} projects · {formatTokens(totals.tokens)} tokens
              </span>
              {lastUpdated && <span style={{ fontSize: '12px' }}>updated {relativeTime(new Date(lastUpdated).toISOString())}</span>}
            </div>
          </div>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            {computing && progress && (
              <span style={{ fontSize: '12px', color: 'var(--color-info)', padding: '4px 10px', borderRadius: '999px', background: 'var(--color-info)', opacity: 0.9 }}>
                Computing {progress.done}/{progress.total}…
              </span>
            )}
            <button type="button" style={headerBtn} disabled={computing} onClick={() => void this.recomputeStale()}>{t('view.refresh', 'Refresh')}</button>
            <button type="button" style={headerBtn} disabled={computing} onClick={() => void this.recomputeAll()}>{t('view.recomputeAll', 'Recompute all')}</button>
          </div>
        </div>

        {/* Honesty banner */}
        {totals.unpricedModels.length > 0 && (
          <div style={{ marginTop: '16px', padding: '10px 14px', borderRadius: '8px', border: '1px solid var(--color-border)', background: 'var(--color-surface)', color: 'var(--color-muted-foreground)', fontSize: '12px', lineHeight: 1.5 }}>
            <strong style={{ color: 'var(--color-foreground)' }}>{Math.round(totals.unpricedTokenShare * 100)}%</strong> of token usage has no price data ({totals.unpricedModels.join(', ')}).{' '}
            {filters.showEstimated && totals.estimatedCost > 0
              ? <>Cost includes <strong style={{ color: 'var(--color-foreground)' }}>~{formatCost(totals.estimatedCost, currencySymbol)}</strong> estimated for those models (pi.dev/models rates; edit the price table in Settings).</>
              : <>Cost reflects only priced models only — enable “Include estimated cost” in the sidebar to estimate the rest.</>}
          </div>
        )}

        {/* Compute-failure banner */}
        {this.state.failed > 0 && (
          <div style={{ marginTop: '12px', padding: '10px 14px', borderRadius: '8px', border: '1px solid var(--color-border)', background: 'var(--color-surface)', color: 'var(--color-muted-foreground)', fontSize: '12px', lineHeight: 1.5 }}>
            <strong style={{ color: 'var(--color-foreground)' }}>{this.state.failed}</strong> session{this.state.failed === 1 ? '' : 's'} failed to compute.{' '}
            {this.state.lastError && <code style={{ color: 'var(--color-foreground)' }}>{this.state.lastError}</code>}
          </div>
        )}

        {/* Body */}
        {allSessions.length === 0 ? (
          <EmptyState text="No sessions available yet." />
        ) : rangedSessions.length === 0 ? (
          <EmptyState text="No sessions in the selected time range." />
        ) : !hasData && !computing ? (
          <EmptyState text={t('empty.noCost', 'No cost data yet.')} actionLabel={t('view.compute', 'Compute')} onAction={() => void this.recomputeAll()} />
        ) : computing && !hasData ? (
          <EmptyState text={progress ? `Computing ${progress.done}/${progress.total} sessions…` : 'Computing…'} />
        ) : (
          <ProjectTable
            projects={tableProjects}
            maxCost={maxCost}
            currencySymbol={currencySymbol}
            sort={filters.sort}
            showEstimated={filters.showEstimated}
            onSort={(sort) => setFilterState({ sort })}
            onSelect={(projectPath) => this.set({ selectedProject: projectPath, drillTab: 'sessions' })}
          />
        )}
      </div>
    )
  }
}

// ---- subcomponents --------------------------------------------------------

function EmptyState({
  text,
  actionLabel,
  onAction,
}: {
  text: string
  actionLabel?: string
  onAction?: () => void
}): React.ReactNode {
  return (
    <div style={{ marginTop: '32px', padding: '32px', textAlign: 'center', color: 'var(--color-muted-foreground)', border: '1px dashed var(--color-border)', borderRadius: '12px' }}>
      <div>{text}</div>
      {actionLabel && onAction && (
        <button type="button" onClick={onAction} style={{ marginTop: '14px', padding: '8px 16px', borderRadius: '8px', border: '1px solid var(--color-info)', background: 'var(--color-info)', color: 'var(--color-foreground)', fontSize: '13px', cursor: 'pointer' }}>
          {actionLabel}
        </button>
      )}
    </div>
  )
}

function ProjectTable({
  projects,
  maxCost,
  currencySymbol,
  sort,
  showEstimated,
  onSort,
  onSelect,
}: {
  projects: ProjectTotal[]
  maxCost: number
  currencySymbol: string
  sort: SortKey
  showEstimated: boolean
  onSort: (sort: SortKey) => void
  onSelect: (projectPath: string) => void
}): React.ReactNode {
  const th: React.CSSProperties = { padding: '8px 10px', fontSize: '12px', fontWeight: 600, color: 'var(--color-muted-foreground)', borderBottom: '1px solid var(--color-border)', whiteSpace: 'nowrap', cursor: 'pointer', userSelect: 'none' }
  const thRight: React.CSSProperties = { ...th, textAlign: 'right' }
  const td: React.CSSProperties = { padding: '10px', fontSize: '13px', borderBottom: '1px solid var(--color-border)', verticalAlign: 'middle' }
  const tdRight: React.CSSProperties = { ...td, textAlign: 'right', fontFamily: 'monospace' }
  const arrow = (key: SortKey): string => (sort === key ? ' ▾' : '')

  return (
    <table style={{ marginTop: '20px', width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed' }}>
      <thead>
        <tr>
          <th style={{ ...th, width: '32px', cursor: 'default' }}>#</th>
          <th style={th} onClick={() => onSort('name')}>Project{arrow('name')}</th>
          <th style={{ ...thRight, width: '80px' }} onClick={() => onSort('sessions')}>Sessions{arrow('sessions')}</th>
          <th style={{ ...thRight, width: '90px' }} onClick={() => onSort('tokens')}>Tokens{arrow('tokens')}</th>
          <th style={{ ...thRight, width: '130px' }} onClick={() => onSort('cost')}>Cost{arrow('cost')}</th>
        </tr>
      </thead>
      <tbody>
        {projects.map((project, i) => (
          <ProjectRow
            key={project.projectPath || `__${i}`}
            rank={i + 1}
            project={project}
            maxCost={maxCost}
            currencySymbol={currencySymbol}
            td={td}
            tdRight={tdRight}
            showEstimated={showEstimated}
            onSelect={onSelect}
          />
        ))}
      </tbody>
    </table>
  )
}

function ProjectRow({
  rank,
  project,
  maxCost,
  currencySymbol,
  td,
  tdRight,
  showEstimated,
  onSelect,
}: {
  rank: number
  project: ProjectTotal
  maxCost: number
  currencySymbol: string
  td: React.CSSProperties
  tdRight: React.CSSProperties
  showEstimated: boolean
  onSelect: (projectPath: string) => void
}): React.ReactNode {
  const costCell: React.CSSProperties = { ...tdRight, position: 'relative' }
  const effectiveCost = project.cost + (showEstimated ? project.estimatedCost : 0)
  const unpriced = effectiveCost <= 0 && project.tokens > 0

  return (
    <tr style={{ cursor: 'pointer' }} tabIndex={0} onClick={() => onSelect(project.projectPath)} onKeyDown={(e) => { if (e.key === 'Enter') onSelect(project.projectPath) }}>
      <td style={{ ...tdRight, color: 'var(--color-muted-foreground)' }}>{rank}</td>
      <td style={td}>
        <div style={{ fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{project.projectName}</div>
        <div style={{ marginTop: '2px', fontFamily: 'monospace', fontSize: '11px', color: 'var(--color-muted-foreground)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={project.projectPath}>
          {project.projectPath || '(no cwd)'}
        </div>
      </td>
      <td style={tdRight}>{project.sessionCount}</td>
      <td style={tdRight}>{formatTokens(project.tokens)}</td>
      <td style={costCell}>
        {effectiveCost > 0 ? (
          <>
            <div style={{ position: 'absolute', top: '4px', bottom: '4px', left: '4px', width: `${maxCost > 0 ? (effectiveCost / maxCost) * 100 : 0}%`, background: 'var(--color-info)', opacity: 0.14, borderRadius: '4px', pointerEvents: 'none' }} />
            <span style={{ position: 'relative' }}>{formatCost(effectiveCost, currencySymbol)}</span>
          </>
        ) : unpriced ? (
          <span style={{ padding: '2px 8px', borderRadius: '999px', background: 'var(--color-surface)', border: '1px solid var(--color-border)', color: 'var(--color-muted-foreground)', fontSize: '11px' }}>{t('pill.noData', 'no $ data')}</span>
        ) : (
          <span style={{ color: 'var(--color-muted-foreground)' }}>{currencySymbol}0.00</span>
        )}
      </td>
    </tr>
  )
}

// ---- drill-down -----------------------------------------------------------

function DrillDown({
  project,
  projectPath,
  rangedSessions,
  cached,
  tab,
  currencySymbol,
  priceTable,
  showEstimated,
  onTab,
  onBack,
}: {
  project: ProjectTotal | null
  projectPath: string
  rangedSessions: SessionInfo[]
  cached: Map<string, SessionCostSummary>
  tab: 'sessions' | 'models'
  currencySymbol: string
  priceTable: PriceTable
  showEstimated: boolean
  onTab: (tab: 'sessions' | 'models') => void
  onBack: () => void
}): React.ReactNode {
  const projectName = project?.projectName ?? projectNameFromPath(projectPath)

  const projectSessions = rangedSessions
    .filter((s) => s.cwd === projectPath)
    .map((info) => ({ info, summary: cached.get(info.path) ?? null }))
    .sort((a, b) => (b.summary?.cost ?? 0) - (a.summary?.cost ?? 0))

  const modelRows = project
    ? Object.entries(project.byModel)
        .map(([model, u]: [string, ModelUsage]) => {
            const unpriced = u.tokens > 0 && u.cost <= 0
            const price = unpriced ? priceTable[model] : undefined
            return {
              model,
              cost: u.cost,
              tokens: u.tokens,
              unpriced,
              estimate: price ? estimateModelCost(u, price) : 0,
            }
          })
        .sort((a, b) => b.cost - a.cost || b.tokens - a.tokens)
    : []

  const tabBtn = (active: boolean): React.CSSProperties => ({
    padding: '6px 14px',
    borderRadius: '8px',
    border: active ? '1px solid var(--color-info)' : '1px solid var(--color-border)',
    background: active ? 'var(--color-info)' : 'var(--color-surface)',
    color: 'var(--color-foreground)',
    cursor: 'pointer',
    fontSize: '13px',
  })

  const td: React.CSSProperties = { padding: '9px 10px', fontSize: '13px', borderBottom: '1px solid var(--color-border)', verticalAlign: 'middle' }
  const tdRight: React.CSSProperties = { ...td, textAlign: 'right', fontFamily: 'monospace' }
  const th: React.CSSProperties = { padding: '8px 10px', fontSize: '12px', fontWeight: 600, color: 'var(--color-muted-foreground)', borderBottom: '1px solid var(--color-border)', textAlign: 'left' }
  const thRight: React.CSSProperties = { ...th, textAlign: 'right' }

  return (
    <div style={{ padding: '24px', color: 'var(--color-foreground)', fontFamily: 'inherit', height: '100%', boxSizing: 'border-box', overflow: 'auto' }}>
      <button type="button" onClick={onBack} style={{ padding: '5px 10px', borderRadius: '8px', border: '1px solid var(--color-border)', background: 'var(--color-surface)', color: 'var(--color-foreground)', cursor: 'pointer', fontSize: '13px' }}>
        {t('view.back', '← Back')}
      </button>

      <div style={{ marginTop: '14px', display: 'flex', gap: '16px', alignItems: 'baseline', flexWrap: 'wrap' }}>
        <h2 style={{ margin: 0, fontSize: '20px', fontWeight: 600 }}>{projectName}</h2>
        {project && (
          <span style={{ color: 'var(--color-muted-foreground)', fontSize: '13px' }}>
            {project.sessionCount} sessions · {formatTokens(project.tokens)} tokens · {formatCost(project.cost, currencySymbol)}
          </span>
        )}
      </div>
      <div style={{ marginTop: '4px', fontFamily: 'monospace', fontSize: '11px', color: 'var(--color-muted-foreground)' }}>{projectPath || '(no cwd)'}</div>

      <div style={{ marginTop: '18px', display: 'flex', gap: '8px' }}>
        <button type="button" style={tabBtn(tab === 'sessions')} onClick={() => onTab('sessions')}>{t('tab.sessions', 'Sessions')}</button>
        <button type="button" style={tabBtn(tab === 'models')} onClick={() => onTab('models')}>{t('tab.models', 'Models')}</button>
      </div>

      {tab === 'sessions' ? (
        projectSessions.length === 0 ? (
          <EmptyState text="No sessions in the selected time range." />
        ) : (
          <table style={{ marginTop: '16px', width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed' }}>
            <thead>
              <tr>
                <th style={th}>Session</th>
                <th style={{ ...thRight, width: '80px' }}>Messages</th>
                <th style={{ ...thRight, width: '90px' }}>Tokens</th>
                <th style={{ ...thRight, width: '110px' }}>Cost</th>
                <th style={{ ...thRight, width: '110px' }}>Modified</th>
              </tr>
            </thead>
            <tbody>
              {projectSessions.map(({ info, summary }) => {
                const models = info.models?.join(', ') || info.model || Object.keys(summary?.byModel ?? {}).join(', ') || '—'
                const unpriced = summary && summary.cost <= 0 && summary.tokens > 0
                return (
                  <tr key={info.path}>
                    <td style={td}>
                      <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{info.name || info.first_message || info.id}</div>
                      <div style={{ marginTop: '2px', fontFamily: 'monospace', fontSize: '11px', color: 'var(--color-muted-foreground)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{models}</div>
                    </td>
                    <td style={tdRight}>{info.message_count}</td>
                    <td style={tdRight}>{summary ? formatTokens(summary.tokens) : '—'}</td>
                    <td style={tdRight}>
                      {summary && summary.cost > 0 ? (
                        formatCost(summary.cost, currencySymbol)
                      ) : unpriced ? (
                        <span style={{ padding: '2px 8px', borderRadius: '999px', background: 'var(--color-surface)', border: '1px solid var(--color-border)', color: 'var(--color-muted-foreground)', fontSize: '11px' }}>no $ data</span>
                      ) : summary ? (
                        <span style={{ color: 'var(--color-muted-foreground)' }}>{currencySymbol}0.00</span>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td style={{ ...tdRight, color: 'var(--color-muted-foreground)' }}>{info.modified ? relativeTime(info.modified) : '—'}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )
      ) : modelRows.length === 0 ? (
        <EmptyState text="No model usage recorded for this project." />
      ) : (
        <table style={{ marginTop: '16px', width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed' }}>
          <thead>
            <tr>
              <th style={th}>Model</th>
              <th style={{ ...thRight, width: '100px' }}>Tokens</th>
              <th style={{ ...thRight, width: '110px' }}>Cost</th>
            </tr>
          </thead>
          <tbody>
            {modelRows.map((m) => (
              <tr key={m.model}>
                <td style={td}>
                  <span style={{ fontFamily: 'monospace', fontSize: '12px' }}>{m.model}</span>
                  {m.unpriced && (
                    <span style={{ marginLeft: '8px', padding: '2px 8px', borderRadius: '999px', background: 'var(--color-surface)', border: '1px solid var(--color-border)', color: 'var(--color-muted-foreground)', fontSize: '11px' }}>{showEstimated && m.estimate > 0 ? 'est' : t('pill.noData', 'no $ data')}</span>
                  )}
                </td>
                <td style={tdRight}>{formatTokens(m.tokens)}</td>
                <td style={tdRight}>
                  {m.cost > 0
                    ? formatCost(m.cost, currencySymbol)
                    : showEstimated && m.estimate > 0
                      ? formatCost(m.estimate, currencySymbol)
                      : <span style={{ color: 'var(--color-muted-foreground)' }}>{currencySymbol}0.00</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}
