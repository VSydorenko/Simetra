import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { coreInternals } from "../core"
import type { ViewHandle, ViewSnapshot, ViewSpec } from "../types"
import { TASK, settle, watch } from "./core-support"
import { T, scopes } from "./rights-support"
import { K1, K2, S } from "./store-support"
import { CHANNEL, openRow, type OpenRow } from "./verdict-world"

/*
 * Вихід із `purged` (#1197, `docs/architecture/client-data.md` «Виняток
 * безпеки»): дія людини над виглядом, чий доступ зник, — нове відкриття.
 * Доступ судить сервер; без дії вигляд не читає нічого.
 */

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

const BOTH = scopes(S, T)
const TICK = 61_000
const LINES = [{ key: K2, ref: K1, line: 1, qty: 7 }]

const SPECS = {
  card: { kind: "card", object: TASK, key: K1 },
  section: { kind: "section", object: TASK, owner: K1, section: "lines" },
} as const satisfies Record<string, ViewSpec>
type Place = keyof typeof SPECS
const PLACES = Object.keys(SPECS) as Place[]

/** The cause: the rights pass, or the refused channel of the pair. */
const CAUSES = {
  "the rights snapshot": {
    async lose(w: OpenRow) {
      w.fake.setObjectScopes(TASK, [T])
      await w.rights(scopes(T))
    },
    async giveBack(w: OpenRow) {
      w.fake.setObjectScopes(TASK, undefined)
      await w.rights(BOTH)
    },
  },
  // Знімок права не забирав: відмовлено лише каналу.
  "a refused channel": {
    async lose(w: OpenRow) {
      w.fake.setObjectScopes(TASK, [T])
      w.signals.fail({ kind: "auth", channel: CHANNEL })
      await settle()
    },
    async giveBack(w: OpenRow) {
      w.fake.setObjectScopes(TASK, undefined)
      await settle()
    },
  },
}
type Cause = keyof typeof CAUSES
const cases = (Object.keys(CAUSES) as Cause[]).flatMap((cause) =>
  PLACES.map((place) => [cause, place] as const)
)

/** What the person sees: a value of the row or of its lines. */
const valuesIn = (s: ViewSnapshot) => [
  ...s.rows.flatMap((row) => ("values" in row ? [row.values.title] : [])),
  ...(s.section?.lines ?? []).map((line) => line.values),
]

/** Every frame of the view from now on. */
function frames(view: ViewHandle) {
  const seen: ViewSnapshot[] = [view.getSnapshot()]
  const stop = view.subscribe(() => void seen.push(view.getSnapshot()))
  return { seen, stop }
}

async function open(place: Place) {
  const w = await openRow(BOTH, SPECS[place])
  w.fake.setLines(TASK, K1, "lines", LINES)
  w.view.refresh()
  await settle()
  expect(valuesIn(w.view.getSnapshot())).toHaveLength(1)
  return w
}

async function lost(cause: Cause, place: Place) {
  const w = await open(place)
  await CAUSES[cause].lose(w)
  expect(w.view.getSnapshot()).toMatchObject({ status: "purged", rows: [] })
  return w
}

describe("without an action", () => {
  it.each(cases)(
    "%s, %s: stays purged, reads nothing",
    async (cause, place) => {
      const w = await lost(cause, place)
      await CAUSES[cause].giveBack(w)
      const before = w.reads()
      await vi.advanceTimersByTimeAsync(TICK)
      await w.signal(w.fake.edit(TASK, K1, { title: "30" }))
      expect(w.view.getSnapshot().status).toBe("purged")
      expect(w.reads()).toBe(before)
      w.close()
    }
  )
})

describe("an action opens the view anew", () => {
  it.each(cases)(
    "%s, %s: refresh() after the right returned",
    async (cause, place) => {
      const w = await lost(cause, place)
      await CAUSES[cause].giveBack(w)
      w.view.refresh()
      await settle()
      const { status } = w.view.getSnapshot()
      expect([status, valuesIn(w.view.getSnapshot()).length]).toEqual([
        "ready",
        1,
      ])
      w.close()
    }
  )

  it.each(
    PLACES.flatMap((place) => [
      [place, "subscribe" as const],
      [place, "preload" as const],
    ])
  )(
    "%s: a new hold (%s) at once after the last one left",
    async (place, how) => {
      // Список тримає рядок окремо: вигляд, що перевіряється, — без підписників.
      const w = await openRow(BOTH)
      w.fake.setLines(TASK, K1, "lines", LINES)
      const view = w.core.view(SPECS[place])
      const first = frames(view)
      await settle()
      await CAUSES["the rights snapshot"].lose(w)
      expect(view.getSnapshot().status).toBe("purged")
      await CAUSES["the rights snapshot"].giveBack(w)
      first.stop()
      if (how === "preload") void w.core.preload(SPECS[place])
      else watch(view)
      await settle()
      expect(view.getSnapshot().status).toBe("ready")
      expect(valuesIn(view.getSnapshot())).toHaveLength(1)
      w.close()
    }
  )

  it.each(PLACES)(
    "%s: the first subscriber of a view that only a preload held",
    async (place) => {
      const w = await openRow(BOTH)
      void w.core.preload(SPECS[place])
      await settle()
      await CAUSES["the rights snapshot"].lose(w)
      const view = w.core.view(SPECS[place])
      expect(view.getSnapshot().status).toBe("purged")
      await CAUSES["the rights snapshot"].giveBack(w)
      watch(view)
      await settle()
      expect(view.getSnapshot().status).toBe("ready")
      w.close()
    }
  )

  it("another subscriber of the same view goes with it, and the first one stays", async () => {
    const w = await lost("the rights snapshot", "card")
    const other = frames(w.core.view(SPECS.card))
    expect(other.seen).toMatchObject([{ status: "purged" }])
    await CAUSES["the rights snapshot"].giveBack(w)
    w.view.refresh()
    await settle()
    expect(other.seen.at(-1)).toMatchObject({ status: "ready" })
    expect(valuesIn(other.seen.at(-1)!)).toEqual(["10"])
    other.stop()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(valuesIn(w.view.getSnapshot())).toEqual(["10"])
    w.close()
  })

  it("the view follows changes again: its channel is held", async () => {
    const w = await lost("the rights snapshot", "card")
    const held = () => w.signals.subscribed().get(CHANNEL) ?? 0
    expect(held()).toBe(0)
    await CAUSES["the rights snapshot"].giveBack(w)
    w.view.refresh()
    await settle()
    expect(held()).toBe(1)
    await w.signal(w.fake.edit(TASK, K1, { title: "30" }))
    expect(valuesIn(w.view.getSnapshot())).toEqual(["30"])
    w.close()
  })
})

it("refresh() after the close: nothing is opened", async () => {
  const w = await lost("the rights snapshot", "card")
  w.core.close("signed-out")
  const before = w.reads()
  w.view.refresh()
  await settle()
  expect(w.view.getSnapshot()).toMatchObject({
    ...{ status: "purged", reason: "signed-out" },
  })
  expect(w.reads()).toBe(before)
  w.close()
})

describe("security", () => {
  it.each(PLACES)(
    "%s: until the answer the view is the one of a first opening",
    async (place) => {
      const w = await open(place)
      // Помилка й стан власника з часу до втрати доступу — не нового вигляду.
      w.hold()
      w.view.refresh()
      await settle()
      await w.drain((read) => read.fail("command.unavailable"))
      expect(w.view.getSnapshot().status).toBe("error")
      const { registry } = coreInternals(w.core)
      registry.find(SPECS[place])!.headerState = "synced"
      await CAUSES["the rights snapshot"].lose(w)
      w.view.refresh()
      await settle()
      const other = { kind: "keys", object: TASK, keys: [K2] } as const
      const fresh = await openRow(scopes(T), other)
      fresh.hold()
      const first = fresh.core.view(SPECS[place])
      watch(first)
      await settle()
      expect(first.getSnapshot().status).toBe("loading")
      expect(w.view.getSnapshot()).toEqual(first.getSnapshot())
      fresh.close()
      w.close()
    }
  )

  it.each(cases)(
    "%s, %s: no value between the action and the answer",
    async (cause, place) => {
      const w = await lost(cause, place)
      const { seen } = frames(w.view)
      w.hold()
      w.view.refresh()
      await settle()
      expect(w.view.getSnapshot().status).toBe("loading")
      await vi.advanceTimersByTimeAsync(5_000)
      expect(seen.flatMap(valuesIn)).toEqual([])
      w.close()
    }
  )

  it.each(PLACES)(
    "%s without the right: the state of a first opening",
    async (place) => {
      const w = await lost("the rights snapshot", place)
      const { seen } = frames(w.view)
      w.view.refresh()
      await settle()
      const again = w.view.getSnapshot()
      expect(again.status).toBe("ready")
      expect(seen.flatMap(valuesIn)).toEqual([])
      // Картку відкрито вперше: ключа ця сесія ще не читала.
      const other = { kind: "keys", object: TASK, keys: [K2] } as const
      const fresh = await openRow(scopes(T), other)
      fresh.fake.setObjectScopes(TASK, [T])
      const first = fresh.core.view(SPECS[place])
      watch(first)
      await settle()
      expect(again).toEqual(first.getSnapshot())
      fresh.close()
      w.close()
    }
  )

  it.each([
    ["card", "a load"],
    ["card", "a system re-read"],
    ["section", "a load"],
    ["section", "a system re-read"],
  ] as const)(
    "%s: %s older than the mark brings nothing after the action",
    async (place, kind) => {
      const w = await open(place)
      w.hold()
      if (kind === "a load") w.view.refresh()
      else await w.reread()
      await settle()
      const old = [...w.pending()]
      expect(old.length).toBeGreaterThan(0)
      await CAUSES["the rights snapshot"].lose(w)
      const { seen } = frames(w.view)
      w.view.refresh()
      await settle()
      // Стара відповідь несе рядок: сервер прочитав його ще з правом.
      w.fake.setObjectScopes(TASK, undefined)
      for (const one of old) {
        w.fake.take((r) => r === one).answer()
        await settle()
      }
      w.fake.setObjectScopes(TASK, [T])
      expect(seen.flatMap(valuesIn)).toEqual([])
      await w.drain()
      expect(w.view.getSnapshot().status).toBe("ready")
      expect(seen.flatMap(valuesIn)).toEqual([])
      w.close()
    }
  )
})
