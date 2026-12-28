import { useCallback, useLayoutEffect, useRef, type FocusEvent } from "react"

type Target = HTMLElement | null | undefined

/**
 * Whether the user works in another place than the pressed action: a refusal
 * that comes then does not take the focus from them. The host region itself is
 * no such place: the focus returns there when the action is gone.
 */
export function isFocusElsewhere(
  root: HTMLElement | null,
  /** What holds the actions of the host. */
  actions: HTMLElement | null
): boolean {
  const active = document.activeElement
  return (
    active !== null &&
    active !== document.body &&
    active !== root &&
    actions?.contains(active) !== true
  )
}

/**
 * Puts the focus back when a commit of the host takes the focused element out
 * of the page: on the first of the targets that is still there. Returns the
 * `onFocus` of the host region; an element of the region in a portal counts too.
 *
 * `targetsOf` gets the focused element while it is still in its place and
 * remembers the neighbours; what it returns runs after the commit and finds
 * them in the page as it is then.
 */
/*
 * Одне правило для списку й картки (спека візуальної мови §5.10): переліку
 * кнопок, що можуть зникнути, немає. Фокус читається в рендері, до зміни DOM, а
 * не з події `blur`: коли елемент вилучають, WebKit не дає її зовсім, а Chromium
 * дає ще до вилучення, тож її не відрізнити від звичайного відходу фокусу. Так
 * само тому немає чого забувати: хто пішов раніше, того цей рендер не бачить.
 */
export function useReturnFocus(
  targetsOf: (focused: Element) => () => readonly Target[]
): (event: FocusEvent) => void {
  // Останній елемент, що дістав фокус у межах хоста. Подія React іде деревом
  // компонентів, тож бачить і список вибору в порталі.
  const own = useRef<Element | null>(null)
  const held = useRef<{
    focused: Element
    targets: () => readonly Target[]
  } | null>(null)
  const focused = own.current
  held.current =
    focused !== null && focused === document.activeElement
      ? { focused, targets: targetsOf(focused) }
      : null
  useLayoutEffect(() => {
    const last = held.current
    if (last === null || last.focused.isConnected) return
    held.current = null
    // Фокус уже хтось забрав: місце того, хто працює деінде, не чіпаємо.
    const active = document.activeElement
    if (active !== null && active !== document.body) return
    last
      .targets()
      .find((target) => target?.isConnected === true)
      ?.focus({
        // Видиме не рухається: сусідній рядок стоїть там, де був зниклий.
        preventScroll: true,
      })
  })
  return useCallback((event) => {
    own.current = event.target
  }, [])
}
