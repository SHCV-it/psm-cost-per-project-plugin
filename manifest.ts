import type { PsmPluginManifest } from '@pi-session-manager/plugin-sdk'

/** App view + sidebar ids (the `builtin.` prefix is the app-view convention). */
export const VIEW_ID = 'builtin.cost-per-project.view'
export const SIDEBAR_ID = 'builtin.cost-per-project.sidebar'

/** Plugin id — reused for record `pluginId` and command ids. */
export const PLUGIN_ID = 'builtin.cost-per-project'

/** i18n resources (en-US + de-DE). Keys map to `t(key, fallback)` calls. */
const I18N_RESOURCES = {
  'en-US': {
    'view.title': 'Cost per Project',
    'view.refresh': 'Refresh',
    'view.recomputeAll': 'Recompute all',
    'view.compute': 'Compute',
    'view.back': '← Back',
    'col.project': 'Project',
    'col.sessions': 'Sessions',
    'col.tokens': 'Tokens',
    'col.cost': 'Cost',
    'col.model': 'Model',
    'col.messages': 'Messages',
    'col.modified': 'Modified',
    'pill.noData': 'no $ data',
    'sidebar.scope': 'Scope',
    'sidebar.sort': 'Sort',
    'sidebar.range': 'Range',
    'sidebar.search': 'Search projects',
    'sidebar.allProjects': 'All projects',
    'sidebar.noProjects': 'No projects',
    'sidebar.estimated': 'Include estimated cost for unpriced models',
    'sort.cost': 'Cost',
    'sort.tokens': 'Tokens',
    'sort.sessions': 'Sessions',
    'sort.recent': 'Recent',
    'sort.name': 'A–Z',
    'range.all': 'All time',
    'range.7d': '7 days',
    'range.30d': '30 days',
    'range.90d': '90 days',
    'tab.sessions': 'Sessions',
    'tab.models': 'Models',
    'empty.noSessions': 'No sessions available yet.',
    'empty.noRange': 'No sessions in the selected time range.',
    'empty.noCost': 'No cost data yet.',
    'empty.noModels': 'No model usage recorded for this project.',
    'empty.computing': 'Computing…',
  },
  'de-DE': {
    'view.title': 'Kosten pro Projekt',
    'view.refresh': 'Aktualisieren',
    'view.recomputeAll': 'Alles neu berechnen',
    'view.compute': 'Berechnen',
    'view.back': '← Zurück',
    'col.project': 'Projekt',
    'col.sessions': 'Sitzungen',
    'col.tokens': 'Token',
    'col.cost': 'Kosten',
    'col.model': 'Modell',
    'col.messages': 'Nachrichten',
    'col.modified': 'Geändert',
    'pill.noData': 'keine $-Daten',
    'sidebar.scope': 'Bereich',
    'sidebar.sort': 'Sortierung',
    'sidebar.range': 'Zeitraum',
    'sidebar.search': 'Projekte suchen',
    'sidebar.allProjects': 'Alle Projekte',
    'sidebar.noProjects': 'Keine Projekte',
    'sidebar.estimated': 'Geschätzte Kosten für unpreisierte Modelle einbeziehen',
    'sort.cost': 'Kosten',
    'sort.tokens': 'Token',
    'sort.sessions': 'Sitzungen',
    'sort.recent': 'Aktuellste',
    'sort.name': 'A–Z',
    'range.all': 'Gesamter Zeitraum',
    'range.7d': '7 Tage',
    'range.30d': '30 Tage',
    'range.90d': '90 Tage',
    'tab.sessions': 'Sitzungen',
    'tab.models': 'Modelle',
    'empty.noSessions': 'Noch keine Sitzungen verfügbar.',
    'empty.noRange': 'Keine Sitzungen im gewählten Zeitraum.',
    'empty.noCost': 'Noch keine Kostendaten.',
    'empty.noModels': 'Für dieses Projekt sind keine Modellnutzungen erfasst.',
    'empty.computing': 'Berechnung läuft',
  },
}

export const manifest: PsmPluginManifest = {
  manifestVersion: 1,
  id: PLUGIN_ID,
  name: 'Cost per Project',
  version: '0.1.0',
  defaultEnabled: true,
  runtime: { sdk: '^0.1.0', host: '>=0.6.3' },
  package: { name: 'psm-cost-per-project', export: './dist/index.mjs' },
  // Pure aggregation — no agent:invoke. Records give us a durable per-session
  // cache; config is the fallback cache blob + settings.
  permissions: [
    'sessions:read',
    'records:read',
    'records:write',
    'config:read',
    'config:write',
  ],
  configuration: {
    title: 'Cost per Project',
    properties: [
      {
        key: 'currencySymbol',
        type: 'string',
        title: 'Currency symbol',
        default: '$',
      },
      {
        key: 'concurrency',
        type: 'number',
        title: 'Compute concurrency',
        default: 4,
        min: 1,
        max: 12,
      },
      {
        key: 'autoRefresh',
        type: 'boolean',
        title: 'Recompute new sessions on open',
        default: true,
      },
      {
        key: 'showEstimated',
        type: 'boolean',
        title: 'Show estimated $ for unpriced models',
        default: true,
      },
      // Per-1M-token rates for models pi logs as $0 (glm-5.2, deepseek…). Stored
      // as a JSON string; UI offers a simple editor (Phase 6). Lets the plugin
      // estimate spend for subscription/unpriced providers.
      {
        key: 'priceTable',
        type: 'string',
        title: 'Price table (JSON, $/1M tok)',
        default: '{}',
      },
    ],
  },
  records: [
    {
      type: 'cost.summary',
      scope: 'session',
      schemaVersion: 1,
      searchable: ['$.projectName'],
      indexes: [
        { name: 'cost', path: '$.cost', type: 'number' },
        { name: 'modified', path: '$.modified', type: 'text' },
      ],
    },
  ],
  i18n: I18N_RESOURCES,
}
