import { expect, vi } from "vitest"
import type { ViewHandle, ViewSpec } from "../types"
import { TASK, isSection, isValued, settle, watch } from "./core-support"
import { T, scopes } from "./rights-support"
import { K1, S } from "./store-support"
import { type OpenRow } from "./verdict-world"

/*
 * Стани рядка й лічба запитів для тестів читання після вердикту
 * (`verdict-read-path.test.ts`, `verdict-read-answer.test.ts`).
 */

export const BOTH = scopes(S, T)
export const AT = { object: TASK, key: K1 }
export const INTERVAL = 60_000
/** Longer than a pause of a tail, shorter than the interval. */
export const PAUSE = 5_000
export const LINES = [{ ref: K1, qty: 1, lineNumber: 1 }]
export const KEYS: ViewSpec = { kind: "keys", object: TASK, keys: [K1] }
export const SECTION: ViewSpec = {
  ...{ kind: "section", object: TASK, owner: K1, section: "lines" },
}

/** What the view shows of the row: a title or the state without values. */
export const titleOf = (snapshot: ReturnType<ViewHandle["getSnapshot"]>) => {
  const row = snapshot.rows[0]
  return isValued(row) ? row.values.title : row?.state
}

/** The titles the view shows from this moment on, every notification of it. */
export function shownFrom(view: ViewHandle) {
  const { seen } = watch(view)
  return () => seen.map(titleOf)
}

/** The task reads the server gets while `run` goes. */
export async function readsIn(w: OpenRow, run: () => unknown) {
  const before = w.reads()
  await run()
  await settle()
  return w.reads() - before
}
/**
 * The server answers by itself. A circle of reads would run inside one turn of
 * the event loop and hang the run, so past the limit the reads wait: the count
 * of the case is wrong then, and the case fails.
 */
export function release(w: OpenRow) {
  const most = w.reads() + 50
  w.fake.hold = (read) => read.object === TASK && w.reads() > most
}
/** Another view of the row, loaded. */
export async function second(w: OpenRow, spec: ViewSpec = KEYS) {
  const view = w.core.view(spec)
  watch(view)
  await settle()
  return view
}
export const passes = (ms: number) => () => vi.advanceTimersByTimeAsync(ms)

/** The row is hidden and nothing waits: the tail got a lower version. */
async function hide(w: OpenRow) {
  const lagging = w.fake.clock
  w.fake.edit(TASK, K1, { title: "15" })
  await w.reread()
  w.hold()
  w.commit((c) => c.hide(TASK, [K1]))
  await settle()
  await w.drain((read) => read.answer(lagging))
  expect([w.entry().hidden, w.pending()]).toEqual([true, []])
}
/** The slot is `removed` and nothing waits: a read did not find the row. */
async function remove(w: OpenRow) {
  w.fake.setObjectScopes(TASK, [])
  await w.reread()
  w.fake.setObjectScopes(TASK, undefined)
  expect([w.entry().removed, w.pending()]).toEqual([true, []])
}
export const STATES = { hidden: hide, removed: remove }
export type State = keyof typeof STATES
export const stateOf = (w: OpenRow) => {
  const { hidden, removed, shown } = w.entry()
  return removed ? "removed" : hidden ? "hidden" : shown
}
/** The section reads the server got. */
export const sectionReads = (w: OpenRow) => w.fake.log.filter(isSection).length
