/**
 * Tiny i18n shim. `activate` seeds a translator from `ctx.i18n.t`; components
 * call `t(key, fallback)`. If no translator is set (or it throws), the English
 * fallback is returned — so the UI always works. Manifest `i18n` holds the
 * de-DE (and en-US) resources the host looks up.
 */

type Translator = (
  key: string,
  fallback: string,
  options?: Record<string, unknown>,
) => string

const fallbackTranslator: Translator = (_key, fallback) => fallback
let translator: Translator = fallbackTranslator

export function setTranslator(t: Translator): void {
  translator = t
}

export function t(
  key: string,
  fallback: string,
  options?: Record<string, unknown>,
): string {
  try {
    return translator(key, fallback, options)
  } catch {
    return fallback
  }
}
