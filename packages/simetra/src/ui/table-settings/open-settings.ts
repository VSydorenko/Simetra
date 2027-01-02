import { useCallback, useSyncExternalStore } from "react"

/**
 * One table on the page: the element that holds its widths. The same object as
 * long as the table stands, and its own in every table of one record type.
 */
export type SettingsTable = object

/** The sections of the window. */
export type SettingsSectionId = "columns" | "filter" | "look"

/** Where the window opens; another request for it is another object. */
export interface SettingsRequest {
  /** Without it the open section stays, and a closed window opens on the first. */
  readonly section?: SettingsSectionId | undefined
  /** The name of the column whose condition takes the focus. */
  readonly condition?: string | undefined
  /**
   * What gets the focus back, or the first control in it; without it — the
   * button of the table.
   */
  readonly from?: HTMLElement | undefined
}

/** The open settings of a table. */
export interface OpenedSettings {
  readonly section: SettingsSectionId | undefined
  readonly request: SettingsRequest
}

/*
 * Вікно налаштувань одне на сторінку, а таблиць на ній кілька й спільного
 * предка в них може не бути: хто відкритий, каже сховище модуля. Вміст малює
 * сама таблиця.
 */
let opened: (OpenedSettings & { readonly table: SettingsTable }) | undefined
const listeners = new Set<() => void>()
const leaving = new Set<() => void>()

function set(next: typeof opened): void {
  // До закриття, а не після: натиск рядка закриває вікно й тим самим ходом веде
  // на іншу адресу, а недослане належить ще цій.
  if (opened !== undefined && opened.table !== next?.table)
    for (const finish of [...leaving]) finish()
  opened = next
  for (const tell of listeners) tell()
}

/**
 * Opens the settings of the table in the place of those of another one. Settings
 * of this table that are open already change their section and the focus.
 */
export const openTableSettings = (
  table: SettingsTable,
  request: SettingsRequest = {}
): void =>
  set({
    table,
    request,
    section:
      request.section ?? (opened?.table === table ? opened.section : undefined),
  })

/** The person goes to another section of the open settings. */
export const chooseSettingsSection = (section: SettingsSectionId): void => {
  if (opened !== undefined) set({ ...opened, section })
}

/** Closes the settings of this table; of another one — does nothing. */
export const closeTableSettings = (table: SettingsTable): void => {
  if (opened?.table === table) set(undefined)
}

/** Runs `finish` right before the open settings give way; returns the way out. */
export const beforeSettingsClose = (finish: () => void): (() => void) => {
  leaving.add(finish)
  return () => void leaving.delete(finish)
}

const subscribe = (tell: () => void) => {
  listeners.add(tell)
  return () => void listeners.delete(tell)
}

/** The open settings of this table; `undefined` — they are closed. */
export const useOpenSettings = (
  table: SettingsTable
): OpenedSettings | undefined =>
  useSyncExternalStore(
    subscribe,
    useCallback(() => (opened?.table === table ? opened : undefined), [table]),
    () => undefined
  )
