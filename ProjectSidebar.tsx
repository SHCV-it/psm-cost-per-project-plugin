import { hostReact } from './host-react'
import type { PsmAppSidebarViewRenderProps } from '@pi-session-manager/plugin-sdk'
import type { AppPluginSurfaceData, SessionInfo } from './types'
import {
  getFilterState,
  setFilterState,
  subscribeFilters,
  type SortKey,
  type TimeRange,
} from './scope'
import { projectNameFromPath, relativeTime } from './format'
import { t } from './i18n'

const React = hostReact()

interface SidebarProps extends PsmAppSidebarViewRenderProps<AppPluginSurfaceData> {}

interface SidebarProject {
  projectPath: string
  projectName: string
  sessionCount: number
  lastModified: number
}

function getSessions(data: AppPluginSurfaceData | undefined): SessionInfo[] {
  return data && Array.isArray(data.sessions) ? data.sessions : []
}

/** Group sessions into project entries for the scope list (recent first). */
function projectList(sessions: SessionInfo[]): SidebarProject[] {
  const map = new Map<string, SidebarProject>()
  for (const s of sessions) {
    const entry =
      map.get(s.cwd) ??
      (map.set(s.cwd, {
        projectPath: s.cwd,
        projectName: projectNameFromPath(s.cwd),
        sessionCount: 0,
        lastModified: 0,
      }).get(s.cwd) as SidebarProject)
    entry.sessionCount += 1
    const ms = Date.parse(s.modified) || 0
    if (ms > entry.lastModified) entry.lastModified = ms
  }
  return [...map.values()].sort((a, b) => b.lastModified - a.lastModified)
}

const SORT_OPTIONS: { value: SortKey; label: string }[] = [
  { value: 'cost', label: 'Cost' },
  { value: 'tokens', label: 'Tokens' },
  { value: 'sessions', label: 'Sessions' },
  { value: 'recent', label: 'Recent' },
  { value: 'name', label: 'A–Z' },
]

const RANGE_OPTIONS: { value: TimeRange; label: string }[] = [
  { value: 'all', label: 'All time' },
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
  { value: '90d', label: '90 days' },
]

/**
 * Bound sidebar: scope (All projects / single project), sort, time range, and
 * project search. Writes to the shared filter store (`scope.ts`); the main view
 * subscribes and re-renders. No cache dependency — uses only the session list.
 */
export class ProjectSidebar extends React.Component<SidebarProps> {
  private unsubscribe?: () => void

  componentDidMount(): void {
    this.unsubscribe = subscribeFilters(() => this.forceUpdate())
  }

  componentWillUnmount(): void {
    this.unsubscribe?.()
  }

  override render(): React.ReactNode {
    const sessions = getSessions(this.props.data)
    const filters = getFilterState()
    const all = projectList(sessions)
    const search = filters.search.trim().toLowerCase()
    const projects = search
      ? all.filter(
          (p) =>
            p.projectName.toLowerCase().includes(search) ||
            p.projectPath.toLowerCase().includes(search),
        )
      : all

    const labelStyle: React.CSSProperties = {
      fontWeight: 600,
      color: 'var(--color-muted-foreground)',
      fontSize: '11px',
      textTransform: 'uppercase',
      letterSpacing: '0.04em',
    }
    const selectStyle: React.CSSProperties = {
      height: '30px',
      borderRadius: '8px',
      border: '1px solid var(--color-border)',
      background: 'var(--color-background)',
      color: 'var(--color-foreground)',
      fontSize: '12px',
      padding: '0 6px',
      outline: 'none',
    }
    const inputStyle: React.CSSProperties = {
      height: '30px',
      borderRadius: '8px',
      border: '1px solid var(--color-border)',
      background: 'var(--color-background)',
      color: 'var(--color-foreground)',
      fontSize: '12px',
      padding: '0 8px',
      outline: 'none',
    }

    return (
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: '14px',
          padding: '12px',
          color: 'var(--color-foreground)',
          fontSize: '13px',
          height: '100%',
          boxSizing: 'border-box',
          overflow: 'auto',
        }}
      >
        <div style={labelStyle}>{t('sidebar.scope', 'Scope')}</div>

        <button
          type="button"
          onClick={() => setFilterState({ scope: { type: 'global' } })}
          style={scopeButtonStyle(filters.scope.type === 'global')}
        >
          <span>{t('sidebar.allProjects', 'All projects')}</span>
          <span style={{ fontFamily: 'monospace', opacity: 0.8 }}>{sessions.length}</span>
        </button>

        <input
          value={filters.search}
          onChange={(e) => setFilterState({ search: e.currentTarget.value })}
          placeholder={t('sidebar.search', 'Search projects')}
          style={inputStyle}
        />

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
            <span style={labelStyle}>{t('sidebar.sort', 'Sort')}</span>
            <select
              value={filters.sort}
              onChange={(e) => setFilterState({ sort: e.currentTarget.value as SortKey })}
              style={selectStyle}
            >
              {SORT_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </select>
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
            <span style={labelStyle}>{t('sidebar.range', 'Range')}</span>
            <select
              value={filters.timeRange}
              onChange={(e) => setFilterState({ timeRange: e.currentTarget.value as TimeRange })}
              style={selectStyle}
            >
              {RANGE_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </select>
          </label>
        </div>

        <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px', color: 'var(--color-muted-foreground)', cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={filters.showEstimated}
            onChange={(e) => setFilterState({ showEstimated: e.currentTarget.checked })}
            style={{ cursor: 'pointer' }}
          />
          {t('sidebar.estimated', 'Include estimated cost for unpriced models')}
        </label>

        <div
          style={{
            minHeight: 0,
            flex: 1,
            overflow: 'auto',
            borderRadius: '8px',
            border: '1px solid var(--color-border)',
            background: 'var(--color-surface)',
          }}
        >
          {projects.length === 0 ? (
            <div style={{ padding: '16px', textAlign: 'center', color: 'var(--color-muted-foreground)', fontSize: '12px' }}>
              No projects
            </div>
          ) : (
            projects.map((p) => {
              const selected =
                filters.scope.type === 'project' && filters.scope.projectPath === p.projectPath
              return (
                <button
                  key={p.projectPath || '__none'}
                  type="button"
                  onClick={() => setFilterState({ scope: { type: 'project', projectPath: p.projectPath } })}
                  style={scopeRowStyle(selected)}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {p.projectName}
                      </div>
                      <div style={{ marginTop: '2px', fontFamily: 'monospace', fontSize: '11px', color: 'var(--color-muted-foreground)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={p.projectPath}>
                        {p.projectPath || '(no cwd)'}
                      </div>
                    </div>
                    <div style={{ flexShrink: 0, textAlign: 'right', fontFamily: 'monospace', fontSize: '11px', color: 'var(--color-muted-foreground)' }}>
                      {p.lastModified ? relativeTime(new Date(p.lastModified).toISOString()) : ''}
                    </div>
                  </div>
                  <div style={{ marginTop: '6px', fontSize: '11px', color: 'var(--color-muted-foreground)' }}>
                    {p.sessionCount} {p.sessionCount === 1 ? 'session' : 'sessions'}
                  </div>
                </button>
              )
            })
          )}
        </div>
      </div>
    )
  }
}

function scopeButtonStyle(active: boolean): React.CSSProperties {
  return {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '8px',
    padding: '8px 10px',
    borderRadius: '8px',
    border: active ? '1px solid var(--color-info)' : '1px solid var(--color-border)',
    background: active ? 'var(--color-info)' : 'var(--color-surface)',
    color: 'var(--color-foreground)',
    textAlign: 'left',
    cursor: 'pointer',
    fontSize: '13px',
  }
}

function scopeRowStyle(selected: boolean): React.CSSProperties {
  return {
    display: 'block',
    width: '100%',
    padding: '10px 12px',
    border: 'none',
    borderBottom: '1px solid var(--color-border)',
    background: selected ? 'var(--color-info)' : 'transparent',
    color: 'var(--color-foreground)',
    textAlign: 'left',
    cursor: 'pointer',
  }
}
