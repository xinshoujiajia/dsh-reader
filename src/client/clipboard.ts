/** Clipboard helper: async Clipboard API first, hidden textarea + execCommand as fallback. */
export async function copyTextToClipboard(text: string, fallbackHost: HTMLElement | null): Promise<boolean> {
  if (!text) return false
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Permission denied or an insecure context: fall through to the legacy path.
    }
  }
  if (typeof document === 'undefined' || !fallbackHost) return false
  // Only ever mount the temporary textarea inside the reader's own root, never <body>.
  const host = fallbackHost
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.setAttribute('aria-hidden', 'true')
  area.tabIndex = -1
  area.style.position = 'fixed'
  area.style.top = '0'
  area.style.left = '0'
  area.style.width = '1px'
  area.style.height = '1px'
  area.style.opacity = '0'
  area.style.pointerEvents = 'none'
  host.appendChild(area)
  try {
    area.focus({ preventScroll: true })
    area.select()
    area.setSelectionRange(0, text.length)
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    area.remove()
  }
}
