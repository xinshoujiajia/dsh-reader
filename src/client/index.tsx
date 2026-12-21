/**
 * DSH Reader client entry — default-exports the DSH client plugin object.
 * The lead's build script wraps this bundle in `window.__ModuleLoader__.load(...)`;
 * `react` is the only external runtime module.
 */
import * as React from 'react'
import { ReaderApp, type ReaderInjected } from './ReaderApp'
import { ReaderPanelIcon } from './icons'
import { dictionaries, type Translate } from './locales'

const h = React.createElement
const Fragment = React.Fragment

/** Locale namespace and the shared main-panel / sidebar id. */
const NS = 'reader'
const PANEL_ID = 'reader'

interface LocaleSnapshotLike {
  active: string
}

interface WorkspaceLike {
  openSession?: (sessionId: string) => void
}

/**
 * The slice of the DSH client context this plugin uses. Declared structurally so the
 * client bundle never imports `@deepseek-ai/*` runtime modules.
 */
export interface ReaderClientContext {
  effect: (callback: () => (() => void) | void, label?: string) => unknown
  locale: {
    register: (ns: string, dicts: typeof dictionaries) => () => void
    bind: (ns: string) => (key: string, params?: Record<string, unknown>) => string
    subscribe: (listener: () => void) => () => void
    getLocale: () => LocaleSnapshotLike
  }
  slots: {
    inject: (name: string, callback: () => (() => void) | void) => unknown
    register: (options: Record<string, unknown>, component: unknown) => () => void
  }
  get?: (name: string) => unknown
}

/**
 * Resolve the optional uiWorkspace service lazily at click time. Returns false when the
 * service (or openSession) is unavailable so the UI can show a readable notice.
 */
function resolveOpenInDsh(ctx: ReaderClientContext): (sessionId: string) => boolean {
  return (sessionId: string): boolean => {
    if (!sessionId) return false
    if (typeof ctx.get !== 'function') return false
    const workspace = ctx.get('uiWorkspace') as WorkspaceLike | undefined | null
    if (!workspace || typeof workspace.openSession !== 'function') return false
    workspace.openSession(sessionId)
    return true
  }
}

const plugin = {
  inject: ['slots', 'locale'] as const,

  apply(ctx: ReaderClientContext): void {
    ctx.effect(() => ctx.locale.register(NS, dictionaries), 'dsh-reader: locale dictionaries')
    const t = ctx.locale.bind(NS) as Translate
    const openInDsh = resolveOpenInDsh(ctx)

    // A fresh face per injection; the functions inside stay stable for the plugin lifetime.
    const face = (): ReaderInjected => ({
      t,
      localeSubscribe: (listener: () => void) => ctx.locale.subscribe(listener),
      getLocaleId: () => String(ctx.locale.getLocale().active),
      openInDsh,
    })

    // Main panel: key `reader` matches the sidebar entry id so selecting the sidebar
    // entry automatically switches the main panel to the reader.
    ctx.slots.inject('main', () => ctx.slots.register({
      name: 'main',
      key: PANEL_ID,
      locale: NS,
      inject: face,
    }, ReaderApp))

    // Global sidebar entry with the original book + spark glyph.
    ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
      name: 'sidebar.panellist',
      id: PANEL_ID,
      order: -10,
      label: () => t('panel'),
      locale: NS,
    }, ReaderPanelIcon))
  },
}

export default plugin
