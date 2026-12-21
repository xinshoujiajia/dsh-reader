/** Small DOM predicates shared by the keyboard/selection code (browser-only). */

/** True when keyboard input is aimed at a text field, select, or editable region. */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false
  const tag = target.tagName
  if (tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT' || tag === 'OPTION') return true
  if (target.isContentEditable) return true
  return target.closest('textarea, input, select, [contenteditable="true"], [contenteditable=""], [role="textbox"], [role="combobox"]') !== null
}

/** True when Space/Enter would activate this element natively (button, link, summary…). */
export function isActivatableTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false
  return target.closest('button, a[href], summary, [role="button"], [role="radio"], [role="tab"], [role="link"], [role="menuitem"]') !== null
}

/** True when a drag payload carries files (as opposed to text or a URL). */
export function dragHasFiles(event: { dataTransfer: DataTransfer | null }): boolean {
  const types = event.dataTransfer?.types
  if (!types) return false
  for (let i = 0; i < types.length; i += 1) {
    if (types[i] === 'Files') return true
  }
  return false
}
