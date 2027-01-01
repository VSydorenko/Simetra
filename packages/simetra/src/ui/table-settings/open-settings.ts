import { useCallback, useSyncExternalStore } from "react"

/**
 * One table on the page: the element that holds its widths. The same object as
 * long as the table stands, and its own in every table of one record type.
 */
export type SettingsTable = object

/*
 * Вікно налаштувань одне на сторінку, а таблиць на ній кілька й спільного
 * предка в них може не бути: хто відкритий, каже сховище модуля. Вміст малює
 * сама таблиця.
 */
let opened: SettingsTable | undefined
const listeners = new Set<() => void>()

function set(next: SettingsTable | undefined): void {
  if (next === opened) return
  opened = next
  for (const tell of listeners) tell()
}

/** Opens the settings of the table in the place of those of another one. */
export const openTableSettings = (table: SettingsTable): void => set(table)

/** Closes the settings of this table; of another one — does nothing. */
export const closeTableSettings = (table: SettingsTable): void => {
  if (opened === table) set(undefined)
}

/** Whether the settings of any table are open now. */
export const hasOpenSettings = (): boolean => opened !== undefined

const subscribe = (tell: () => void) => {
  listeners.add(tell)
  return () => void listeners.delete(tell)
}

/** Whether the settings of this table are open. */
export const useIsSettingsOpen = (table: SettingsTable): boolean =>
  useSyncExternalStore(
    subscribe,
    useCallback(() => opened === table, [table]),
    () => false
  )
