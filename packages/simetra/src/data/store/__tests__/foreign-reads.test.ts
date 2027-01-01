import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ViewHandle, ViewSpec } from "../types"
import { isPage, key, keysIn, settle, watch } from "./core-support"
import {
  DEAL,
  addClient,
  addDeal,
  byClient,
  dealSetup,
} from "./foreign-support"

/*
 * Запити списку в порядку за полем через посилання (спека динамічних списків
 * §5.1 «Перечитування», «Межа часу», «Межі запиту»): кожен коштує базі повного
 * сортування, тож скільки їх і в якій черзі — частина поведінки. Фейк тримає
 * межу сервера: третє таке читання одного запиту він відмовляє.
 */

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

type Stand = ReturnType<typeof dealSetup>

const spec = (pageSize: number): ViewSpec => ({
  kind: "window",
  object: DEAL,
  orderBy: byClient(),
  pageSize,
})
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => key(from + i))
const padded = (n: number) => String(n).padStart(4, "0")

/** Deals 1…n, each of its own client, in the order of the client names. */
const seed = ({ fake }: Stand, n: number) => {
  for (let i = 1; i <= n; i++) {
    addClient(fake, i, { name: `c${padded(i * 10)}` })
    addDeal(fake, i, i)
  }
}

/** The list with `count` pages of `size` rows on the screen. */
const shown = async (h: Stand, size: number, count: number) => {
  const handle = h.core.view(spec(size))
  const { unsubscribe } = watch(handle)
  await settle()
  for (let i = 1; i < count; i++) {
    handle.loadAfter()
    await settle()
  }
  expect(keysIn(handle.getSnapshot())).toEqual(range(1, size * count))
  return { handle, unsubscribe }
}
const reread = async ({ core }: Stand) => {
  await core.revalidate(DEAL, { visibleOnly: true })
  await settle()
}
const state = (handle: ViewHandle) => {
  const { status, hasNewRows, needsRefresh } = handle.getSnapshot()
  return { status, hasNewRows, needsRefresh }
}
const CALM = { status: "ready", hasNewRows: false, needsRefresh: false }

describe("the re-read of a list ordered through references", () => {
  it("of many pages is not refused by the server", async () => {
    const h = dealSetup()
    seed(h, 20)
    const { handle } = await shown(h, 2, 5)
    const before = h.fake.log.length
    await reread(h)
    expect(h.fake.log.slice(before).every(isPage)).toBe(true)
    expect(Math.max(...h.fake.requests)).toBeLessThanOrEqual(2)
    expect(state(handle)).toEqual(CALM)
  })
})
