import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ViewSnapshot, ViewSpec } from "../types"
import { ORG, TASK, settle, taskValues, watch } from "./core-support"
import { KEYS, PAUSE, passes, readsIn, release } from "./read-path-support"
import { T, scopes } from "./rights-support"
import { K1, K2, S } from "./store-support"
import { openRow } from "./verdict-world"

/*
 * Підказка про рядок поза складом (спека вердикту, А.2 «Підказки й рішення
 * вигляду»): рядок, який сервер віддає, а чинний знімок забороняє (репліка чи
 * сервер, новіший за знімок), не лишає у вигляді жодного сліду. Самих
 * `hasNewRows` мало: про рядок сказало б будь-яке поле знімка, тож знімок
 * порівнюється цілим з тим самим сценарієм, де рядка немає.
 * Виняток — відповідь рівно на межі `fullLimit` чи сторінки вікна: межу рахує
 * сервер, тож `truncated` і `atEnd` такий рядок міняє (спека, §8).
 */

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, "random").mockReturnValue(0.5)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const FULL: ViewSpec = { kind: "full", object: TASK }
const VIEWS: Record<string, ViewSpec> = {
  full: FULL,
  "full, ordered": {
    ...FULL,
    orderBy: [{ attribute: "title", direction: "asc" }],
  } as ViewSpec,
  "full with `include`": { ...FULL, include: ["org"] },
  window: { kind: "window", object: TASK },
  keys: { ...KEYS, keys: [K1, K2] } as ViewSpec,
}
const CIRCLES = 3

type Row = "none" | "denied" | "allowed"
/** The snapshots of the view after every step, and all it was notified of. */
async function circles(spec: ViewSpec, row: Row, signal: boolean) {
  const rights = scopes(S)
  const w = await openRow(rights, spec, {}, (fake) => {
    fake.insert(ORG, { ref: S })
    fake.insert(TASK, taskValues(1, { ref: K1, title: "10" }))
  })
  release(w)
  const { seen } = watch(w.view)
  const at: ViewSnapshot[] = [w.view.getSnapshot()]
  const step = async (run: () => unknown) => {
    await run()
    await settle()
    at.push(w.view.getSnapshot())
  }
  const org = row === "denied" ? T : S
  let version = 5
  if (row !== "none")
    version = w.fake.insert(TASK, taskValues(2, { ref: K2, title: "20", org }))
  for (let n = 0; n < CIRCLES; n++) {
    // Сигнал приходить каналом S: рядок переїхав у T вже після нього.
    if (signal) await step(() => w.signal(version + n, K2))
    else await step(() => w.reread())
    await step(passes(1_000))
    await step(() => w.view.refresh())
    await step(passes(1_000))
  }
  const later = await readsIn(w, passes(PAUSE))
  w.close()
  return { at, seen, later }
}

const paths = Object.keys(VIEWS).flatMap((view) =>
  [false, true]
    // Приймач підказує лише `full` і вікну; решті сигнал — лише перечитування.
    .filter((signal) => !signal || view !== "keys")
    .map((signal) => [view, signal ? "a signal" : "a re-read"] as const)
)

describe("circles of a read and `refresh()`, a row outside the composition", () => {
  it.each(paths)(
    "%s, %s, the pair is denied: no field of any snapshot tells of it",
    async (view, by) => {
      const signal = by === "a signal"
      const denied = await circles(VIEWS[view]!, "denied", signal)
      const control = await circles(VIEWS[view]!, "none", signal)
      expect(denied.at).toEqual(control.at)
      expect(denied.seen).toEqual(control.seen)
      // До і після першого читання: воно не змінило нічого.
      expect(denied.at[1]).toEqual(denied.at[0])
      expect(denied.later).toBe(0)
    }
  )

  // Без цього кейси вище були б зелені й тоді, коли підказки немає ні для кого.
  it.each(paths)(
    "%s, %s, the pair is allowed: the banner, then the row",
    async (view, by) => {
      const { at } = await circles(VIEWS[view]!, "allowed", by === "a signal")
      const [before, hinted, , shown] = at
      expect([before!.hasNewRows, before!.rows.length]).toEqual([false, 1])
      expect(hinted).toEqual({ ...before, hasNewRows: true })
      expect([shown!.hasNewRows, shown!.rows.length]).toEqual([false, 2])
    }
  )
})
