import {
  CommandFailure,
  HIDDEN_VALUE,
  frozenValues,
  sameValue,
  type ReadCells,
} from "simetra/model"
import type { Defects } from "./defects"
import { heldEpoch } from "./epoch"
import type { Form } from "./forms"
import { visibleRow, type PutResult, type RowEntry } from "./object-store"
import type { ReaderTarget } from "./readers"
import type { Key, ServerRow, Values } from "./types"

/*
 * Клітинки вигляду: значення полів порядку через посилання
 * (`docs/architecture/client-data.md` «Публічний API читання», «Порядок за полем
 * через посилання»).
 * Рядок сховища — спільний для всіх виглядів, тож чужих значень не несе
 * (ADR-0221); вигляд тримає їх за ключем рядка. Тут — чи клітинка чинна для
 * показаного рядка і єдине місце, де значення порядку рядка збирається докупи.
 */

/** The cells of one row as the view took them from an answer. */
export interface ViewCell {
  readonly cells: ReadCells
  /** The version and its epoch of the row the cells came beside. */
  readonly version: number
  readonly versionEpoch: string | null
  /** See {@link AnsweredCells.request}; 0 — a core snapshot, older than any. */
  readonly request: number
}

/** The cells beside a row of an answer. */
export interface AnsweredCells {
  readonly cells: ReadCells
  /**
   * The number of the request that brought them (`requestOf`), given when it
   * left. Not the start epoch: that moves only with a mark, so neighbouring reads
   * share it. And not a number of the whole read: it sends its statements one
   * after another, another read may come between them, and an older name would
   * then replace a newer one.
   */
  readonly request: number
}

/**
 * The cells of an answer by its row objects, not by key: an answer may carry a
 * key twice, and its first row decides the place.
 */
export type RowCells = ReadonlyMap<ServerRow, AnsweredCells>

/** Adds the cells of the answer of `request`, parallel to its `rows`. */
export function pairCells(
  into: Map<ServerRow, AnsweredCells>,
  rows: readonly ServerRow[],
  cells: readonly ReadCells[] | undefined,
  request: number
): void {
  for (const [i, one] of (cells ?? []).entries())
    into.set(rows[i]!, { cells: one, request })
}

/**
 * The values that place a row in the list: the fields of the row itself and, for
 * the fields through references, the value of `cells` — NULL and
 * `HIDDEN_VALUE` («no access») are values of their own. `undefined` — not read:
 * the place of the row is not known now, which is none of these.
 */
export function placeOf(
  { foreign, placeFields }: Pick<Form, "foreign" | "placeFields">,
  values: Values,
  cells: ReadCells | undefined
): Values | undefined {
  if (foreign.size === 0) return values
  if (cells === undefined) return undefined
  return Object.fromEntries(
    placeFields.map((name) => [
      name,
      !foreign.has(name)
        ? values[name]
        : cells.hidden?.includes(name) === true
          ? HIDDEN_VALUE
          : cells.values[name],
    ])
  )
}

/** The place of a row of an answer, by the cells of that answer. */
export function answeredPlace(
  form: Form,
  row: ServerRow,
  cells: RowCells
): Values {
  const place = placeOf(form, row.values, cells.get(row)?.cells)
  // Межа джерела тримає клітинку на кожен рядок: без неї курсор обірвав би список.
  if (place === undefined)
    throw new CommandFailure({ code: "command.internal" })
  return place
}

/**
 * The cells the view holds for the row it shows: of the same version and version
 * epoch. Whether an own mutation still changes the row, the registry judges
 * (`SubsetRegistry.cellsOf`).
 */
export function heldCells(
  s: Pick<ReaderTarget, "form" | "cells">,
  key: Key
): ReadCells | undefined {
  const held = s.cells.get(key)
  const e = s.form.object.rows.get(key)
  return held !== undefined &&
    e !== undefined &&
    visibleRow(e) !== undefined &&
    e.version === held.version &&
    e.versionEpoch === held.versionEpoch
    ? held.cells
    : undefined
}

const sameCells = (a: ReadCells, b: ReadCells): boolean => {
  const names = Object.keys(b.values)
  return (
    Object.keys(a.values).length === names.length &&
    names.every((name) => sameValue(a.values[name], b.values[name])) &&
    (a.hidden ?? []).join() === (b.hidden ?? []).join()
  )
}

/**
 * Holds `cells` for the row the store shows now, of its version and epoch.
 * `request` — see {@link ViewCell}. The revision
 * of the view moves with the settle of the read that brought them.
 */
export function holdCells(
  s: ReaderTarget,
  key: Key,
  cells: ReadCells,
  request = 0
): void {
  const e = s.form.object.rows.get(key)
  if (e === undefined || visibleRow(e) === undefined) return
  const held = s.cells.get(key)
  const isSame = held !== undefined && sameCells(held.cells, cells)
  s.cells.set(key, {
    // Той самий об'єкт — знімок вигляду без змін.
    cells: isSame
      ? held.cells
      : Object.freeze({ ...cells, values: frozenValues({ ...cells.values }) }),
    version: e.version,
    versionEpoch: heldEpoch(e.versionEpoch),
    request,
  })
}

/**
 * Takes the cells that came with `row`, in the same `commit` as its `put`: only
 * of a row the store took and holds in this version, and never over the cells of
 * a later request.
 */
export function takeCells(
  s: ReaderTarget,
  row: ServerRow,
  put: PutResult,
  answered: AnsweredCells | undefined,
  defects: Defects
): void {
  if (answered === undefined) return
  // `lower-version` рядок пише, `null-epoch-mark` — ні.
  const isWritten =
    put.result === "written" ||
    (put.result === "stale" && put.reason === "lower-version")
  if (!isWritten || s.form.object.rows.get(row.key)?.version !== row.version)
    return
  // За запитом, не за версією: нова назва цілі версії рядка не міняє.
  if (
    (s.cells.get(row.key)?.request ?? 0) > answered.request &&
    !defects.has("older-read-wins")
  )
    return
  holdCells(s, row.key, answered.cells, answered.request)
}

/** The row an answer without its cells was asked for, for `ReaderTarget.cellsAsked`. */
export const askedRow = (e: RowEntry): string =>
  JSON.stringify([e.versionEpoch ?? null, e.version])

/** What the view keeps of the values of a row besides the store; a key that leaves takes it along. */
export function forgetRow(
  s: Pick<ReaderTarget, "placement" | "cells" | "cellsAsked">,
  key: Key
): void {
  s.placement.delete(key)
  s.cells.delete(key)
  s.cellsAsked.delete(key)
}

/** {@link forgetRow} of every key. */
export function forgetRows(
  s: Pick<ReaderTarget, "placement" | "cells" | "cellsAsked">
): void {
  s.placement.clear()
  s.cells.clear()
  s.cellsAsked.clear()
}
