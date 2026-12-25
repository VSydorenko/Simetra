/*
 * Після збереження картка запису монтується на місці форми, і фокус падає на
 * `body`: клавіатура й диктор починали б сторінку спочатку. Форма лишає тут, де
 * стояв фокус, а картка того самого запису його забирає.
 */
interface Handover {
  readonly object: string
  readonly key: string
  readonly field: string | undefined
}

let left: Handover | undefined

/** Remembers where the focus stands in `root`, for the card of `key`. */
export function leaveFocus(
  object: string,
  key: string,
  root: Element | null
): void {
  const active = document.activeElement
  left =
    root !== null && active !== null && root.contains(active)
      ? {
          object,
          key,
          field:
            active.closest<HTMLElement>("[data-field-slot]")?.dataset.fieldSlot,
        }
      : undefined
}

/** Puts the focus back into `root`, once and only when nobody else took it. */
export function takeFocus(
  object: string,
  key: string,
  root: HTMLElement | null
): void {
  const from = left
  if (from?.object !== object || from.key !== key) return
  left = undefined
  if (root === null || document.activeElement !== document.body) return
  const slot = [
    ...root.querySelectorAll<HTMLElement>("[data-field-slot]"),
  ].find((one) => one.dataset.fieldSlot === from.field)
  ;(slot?.querySelector<HTMLElement>("[data-field]") ?? root).focus()
}
