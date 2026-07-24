import { hostReact } from './host-react'
import type {
  PsmAppSidebarViewRenderProps,
  PsmAppViewRenderProps,
  PsmPluginCommandContext,
  PsmPluginHostContext,
} from '@pi-session-manager/plugin-sdk'
import type { AppPluginSurfaceData } from './types'
import { manifest, SIDEBAR_ID, VIEW_ID } from './manifest'
import { createCacheAdapter } from './cache'
import { effectivePriceTable, type ModelPrice, type PriceTable } from './prices'
import { setFilterState } from './scope'
import { setTranslator } from './i18n'
import { CostPerProjectView } from './CostPerProjectView'
import { ProjectSidebar } from './ProjectSidebar'

const React = hostReact()
const { createElement } = React

function openView(context?: PsmPluginCommandContext): void {
  context?.navigate?.openAppView?.(VIEW_ID)
}

function getProjectFromContext(context?: PsmPluginCommandContext): string | null {
  return context?.selectedProject ?? context?.selectedSession?.cwd ?? null
}

/** Parse the user `priceTable` setting (JSON string) into a PriceTable. */
function parsePriceTable(raw: string): PriceTable {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const table: PriceTable = {}
    for (const [model, value] of Object.entries(parsed)) {
      if (!value || typeof value !== 'object') continue
      const v = value as Partial<ModelPrice>
      table[model] = {
        input: Number(v.input ?? 0) || 0,
        output: Number(v.output ?? 0) || 0,
        cacheRead: Number(v.cacheRead ?? 0) || 0,
        cacheWrite: Number(v.cacheWrite ?? 0) || 0,
      }
    }
    return table
  } catch {
    return {}
  }
}

export { manifest }

/**
 * Plugin entry point. Registers the app view, its bound sidebar, and two Cmd+K
 * commands (open = all projects; openProject = scoped to the current project).
 */
export default function activate(ctx: PsmPluginHostContext): void {
  // i18n: seed the translator from the host; components call t(key, fallback).
  setTranslator((key, fallback, options) => ctx.i18n.t(key, fallback, options))

  const currencySymbol = ctx.settings.get<string>('currencySymbol', '$')
  const concurrency = ctx.settings.get<number>('concurrency', 4)
  const autoRefresh = ctx.settings.get<boolean>('autoRefresh', true)
  const showEstimated = ctx.settings.get<boolean>('showEstimated', true)
  const priceTable = effectivePriceTable(
    parsePriceTable(ctx.settings.get<string>('priceTable', '{}')),
  )

  // Seed the shared filter store with the persisted estimated-cost toggle.
  setFilterState({ showEstimated })

  const cache = createCacheAdapter(ctx)
  // No `limit` for cost — we need every entry's usage; rely on caching instead.
  const readEntries = (sessionPath: string) => ctx.psm.sessions.readEntries(sessionPath)

  ctx.ui.registerAppView({
    id: VIEW_ID,
    title: 'Cost per Project',
    route: '/cost-per-project',
    icon: 'dollar-sign',
    render: (props) =>
      createElement(CostPerProjectView, {
        ...(props as PsmAppViewRenderProps<AppPluginSurfaceData>),
        currencySymbol,
        concurrency,
        autoRefresh,
        cache,
        readEntries,
        priceTable,
        log: ctx.log,
      }),
  })

  ctx.ui.registerAppSidebarView({
    id: SIDEBAR_ID,
    title: 'Cost Filters',
    appViewId: VIEW_ID,
    render: (props) =>
      createElement(
        ProjectSidebar,
        props as PsmAppSidebarViewRenderProps<AppPluginSurfaceData>,
      ),
  })

  ctx.registerCommand({
    id: 'cost-per-project.open',
    title: 'Cost per Project: Open',
    description: 'Open the Cost per Project view (all projects).',
    category: 'Analytics',
    icon: 'dollar-sign',
    keywords: ['cost', 'spend', 'tokens', 'project', 'analytics'],
    scope: 'global',
    run: (_args, commandContext) => {
      setFilterState({ scope: { type: 'global' } })
      openView(commandContext)
    },
  })

  ctx.registerCommand({
    id: 'cost-per-project.openProject',
    title: 'Cost per Project: Current Project',
    description: 'Open Cost per Project scoped to the current project.',
    category: 'Analytics',
    icon: 'dollar-sign',
    keywords: ['cost', 'spend', 'tokens', 'project', 'analytics'],
    scope: 'project',
    when: (commandContext) => Boolean(getProjectFromContext(commandContext)),
    run: (_args, commandContext) => {
      const projectPath = getProjectFromContext(commandContext)
      if (projectPath === null) return
      setFilterState({ scope: { type: 'project', projectPath } })
      openView(commandContext)
    },
  })
}
