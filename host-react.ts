import type * as ReactRuntime from 'react'

type HostReact = typeof ReactRuntime

/**
 * Resolve the host-injected React runtime.
 *
 * PSM injects its own React onto `globalThis.__PSM_HOST_REACT__` before plugin
 * code runs. We must NEVER bundle our own React (would duplicate the host's) or
 * import `react` as a runtime dependency — only its types (via the `import type`
 * above, erased at build). This mirrors the psm-word-cloud reference plugin.
 */
export function hostReact(): HostReact {
  const value = (globalThis as Record<string, unknown>).__PSM_HOST_REACT__ as
    | HostReact
    | undefined
  if (!value) {
    throw new Error('PSM host React runtime is not available')
  }
  return value
}
