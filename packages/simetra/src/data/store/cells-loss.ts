import { placeOf, heldCells } from "./cells"
import { visibleRow } from "./object-store"
import type { ReaderTarget } from "./readers"
import type { Key, Values, ViewSpec } from "./types"
import {
  cursorOf,
  unknownCursor,
  withoutCursors,
  type KnownLower,
  type WindowCursor,
  type WindowPage,
} from "./window"

/*
 * Втрата права на об'єкт шляху (`docs/architecture/client-data.md` «Кеш прав
 * клієнта», «Об'єкти на шляхах порядку»). Значення такого об'єкта вигляд тримає
 * сам, у клітинках, місцях рядків і курсорах, тож прибирає їх тут, а не зі
 * сховищем: його рядків там може не бути зовсім.
 */

type Window = Extract<ViewSpec, { kind: "window" }>

/**
 * Drops every value of the fields through references the view holds. The rows,
 * their order and the values of their own fields stay: a place keeps its own
 * part, which {@link restorePlaces} completes.
 */
export function dropForeignValues(s: ReaderTarget): void {
  const { foreign, placeFields } = s.form
  const own = placeFields.filter((name) => !foreign.has(name))
  s.cells.clear()
  s.cellsAsked.clear()
  for (const [key, place] of s.placement)
    s.placement.set(
      key,
      Object.fromEntries(own.map((name) => [name, place[name]]))
    )
  if (s.window !== undefined) s.window = withoutCursors(s.window)
}

/** Whether the place has all its fields: a right taken away leaves the own ones. */
export const isWholePlace = (s: ReaderTarget, place: Values): boolean =>
  [...s.form.foreign.keys()].every((name) => Object.hasOwn(place, name))

/**
 * Restores from the cells read again what {@link dropForeignValues} took: the places of
 * the rows and the bounds of the pages. Nobody knows any more what the lost
 * values were, so a row is in its place when the new ones keep it between its
 * neighbours; otherwise its place is not proved, and the list asks for
 * «update». A row without cells waits.
 */
export function restorePlaces(s: ReaderTarget): void {
  const { form, window } = s
  if (form.foreign.size === 0 || window === undefined) return
  const now = (key: Key): Values | undefined => {
    const e = form.object.rows.get(key)
    const shown = e === undefined ? undefined : visibleRow(e)
    return shown === undefined
      ? undefined
      : placeOf(form, shown, heldCells(s, key))
  }
  restoreOrder(s, now)
  if (window.pages.every(({ lower }) => lower.kind !== "unread")) return
  const orderBy = (form.spec as Window).orderBy ?? []
  const { keyName } = form.object.entry
  // Значення, якого ця збірка не знає, межею не буде: сторінку за ним відхилено б.
  const firstCursor = (keys: readonly Key[]): WindowCursor | undefined => {
    for (const key of keys) {
      const place = now(key)
      if (place === undefined) continue
      const cursor = cursorOf(orderBy, keyName, place)
      if (!unknownCursor(orderBy, keyName, cursor)) return cursor
    }
    return undefined
  }
  const boundOf = (
    page: WindowPage,
    before?: WindowPage
  ): KnownLower | undefined => {
    const cursor = firstCursor(
      before === undefined ? page.keys : [...before.keys].reverse()
    )
    return cursor === undefined
      ? undefined
      : { kind: before === undefined ? "from" : "after", cursor }
  }
  s.window = {
    ...window,
    pages: window.pages.map((page, i) =>
      page.lower.kind === "unread"
        ? { ...page, lower: boundOf(page, window.pages[i - 1]) ?? page.lower }
        : page
    ),
  }
}

/** The places of the rows, for {@link restorePlaces}. */
function restoreOrder(
  s: ReaderTarget,
  now: (key: Key) => Values | undefined
): void {
  const { compare, foreign } = s.form
  const proved = (key: Key) => {
    const place = s.placement.get(key)
    return place !== undefined && isWholePlace(s, place) ? place : undefined
  }
  const waiting = s.layout.filter((key) => {
    const place = s.placement.get(key)
    return place !== undefined && !isWholePlace(s, place)
  })
  if (waiting.length === 0 || compare === undefined) return
  // Найближче доведене місце після кожного рядка — до відновлення: сусіди, що
  // чекали разом, звіряються вже один з одним, згори вниз.
  const after = new Map<Key, Values | undefined>()
  let next: Values | undefined
  for (const key of [...s.layout].reverse()) {
    after.set(key, next)
    next = proved(key) ?? next
  }
  const wait = new Set(waiting)
  let last: Values | undefined
  for (const key of s.layout) {
    const current = wait.has(key) ? now(key) : undefined
    if (current !== undefined) {
      // Власні поля — ті, за якими рядок став: їхню зміну судить `placeLeft`.
      const place: Values = {
        ...s.placement.get(key),
        ...Object.fromEntries(
          [...foreign.keys()].map((name) => [name, current[name]])
        ),
      }
      const below = after.get(key)
      const isInPlace =
        (last === undefined || compare(last, place) <= 0) &&
        (below === undefined || compare(place, below) <= 0)
      if (isInPlace) s.placement.set(key, place)
      else s.placement.delete(key)
    }
    last = proved(key) ?? last
  }
}
