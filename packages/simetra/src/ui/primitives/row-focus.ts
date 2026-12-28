import { useLayoutEffect, useRef, type RefObject } from "react"

/** The list with the item one place earlier or later. */
export function moved<T>(list: readonly T[], at: number, by: number): T[] {
  const next = [...list]
  const [item] = next.splice(at, 1)
  next.splice(at + by, 0, item!)
  return next
}

/**
 * Keeps the focus of a list a person arranges. A row moves together with the
 * button pressed in it, and the browser takes the focus away: it comes back to
 * the same part of the same row, and of a row that is gone — of the row now in
 * its place, the last one or `rest`. `name` — the `data-` name that tells the
 * rows apart.
 */
export function useRowFocus(
  list: RefObject<HTMLElement | null>,
  name: string,
  rest?: string
): (row: string, part: string) => void {
  const pressed = useRef<{ row: string; part: string; at: number }>(undefined)
  const rows = () => [
    ...(list.current?.querySelectorAll<HTMLElement>(`[data-${name}]`) ?? []),
  ]
  const nameOf = (one: HTMLElement) => one.getAttribute(`data-${name}`)
  useLayoutEffect(() => {
    const last = pressed.current
    if (last === undefined) return
    pressed.current = undefined
    const now = rows()
    const row =
      now.find((one) => nameOf(one) === last.row) ?? now[last.at] ?? now.at(-1)
    const target =
      row?.querySelector<HTMLElement>(last.part) ??
      (rest === undefined
        ? undefined
        : list.current?.querySelector<HTMLElement>(rest))
    target?.focus()
  })
  return (row, part) => {
    const at = rows().findIndex((one) => nameOf(one) === row)
    pressed.current = { row, part, at }
  }
}
