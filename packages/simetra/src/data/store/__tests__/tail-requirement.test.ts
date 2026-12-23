import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Key, ObjectName, ViewHandle, ViewSpec } from "../types"
import { ORG, S, TASK, isKeys, key, seed, settle, watch } from "./core-support"
import { EPOCH, K, OTHER_EPOCH, harness, type Harness } from "./overlay-harness"

/*
 * Хвіст ключа (K3), який не застосувався (#1253): черга ключа збою не
 * пам'ятає, тож борг переходить вимогою виглядам, що тримають ключ
 * (`docs/architecture/client-data.md` «Осідання»). Без неї схований рядок
 * чекав би інтервалу.
 */

const INTERVAL = 60_000
/** Перша пауза збоїв — десята частина інтервалу. */
const PAUSE = INTERVAL / 10

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, "random").mockReturnValue(0.5)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

type Place = readonly [spec: ViewSpec, object: ObjectName, key: Key]
const PLACES: Record<string, Place> = {
  full: [{ kind: "full", object: TASK }, TASK, K],
  keys: [{ kind: "keys", object: TASK, keys: [K] }, TASK, K],
  card: [{ kind: "card", object: TASK, key: K }, TASK, K],
  "an `include` target": [
    { kind: "full", object: TASK, include: ["org"] },
    ORG,
    S,
  ],
}

const requirements = (h: Harness) =>
  h.inspect
    .sync()
    .filter((s) => s.target.kind === "view")
    .flatMap((s) => s.requirements.map((r) => r.kind))

const hiddenIn = (h: Harness, object: ObjectName, id: Key) =>
  h.inspect
    .sync()
    .some(
      (s) =>
        s.target.kind === "row" &&
        s.target.object === object &&
        s.target.key === id &&
        s.requirements.some((r) => r.kind === "value-hidden")
    )

/**
 * Вигляд прочитано; далі відповіді тримає тест. `switched` — після перемикання
 * епохи: стара відповідь відкидається, а в межах інтервалу є строк R1.
 */
async function open(spec: ViewSpec, switched = false) {
  const h = harness()
  seed(h.fake, 1, 1)
  h.fake.insert(ORG, { ref: S, name: "S" })
  const view: ViewHandle = h.core.view(spec)
  watch(view)
  await settle()
  for (let i = 0; switched && i < 2; i++) {
    h.fake.epoch = OTHER_EPOCH
    view.refresh()
    await settle()
  }
  expect(requirements(h)).toEqual([])
  h.fake.mode = "manual"
  return { h, view }
}

/** Горизонт ховає рядок: єдине читання — хвіст. */
async function hide(h: Harness, object: ObjectName, id: Key) {
  h.core.commit((w) => w.hideByHorizon(object, [id]), h.core.token())
  await settle()
  expect(h.fake.pending.map((r) => [r.object, isKeys(r)])).toEqual([
    [object, true],
  ])
  expect(hiddenIn(h, object, id)).toBe(true)
}

const ENDS: Record<string, (h: Harness) => void> = {
  failed: (h) => h.fake.take(0).fail("command.unavailable"),
  "discarded by the epoch": (h) => {
    h.fake.take(0).answer()
  },
}

describe("a tail that was not applied", () => {
  const cases = Object.keys(PLACES).flatMap((place) =>
    Object.keys(ENDS).map((end) => [place, end] as const)
  )
  it.each(cases)("%s, %s: the view reads the row at once", async (p, end) => {
    const [spec, object, id] = PLACES[p]!
    const discarded = end !== "failed"
    const { h } = await open(spec, discarded)
    if (discarded) h.fake.epoch = EPOCH
    await hide(h, object, id)
    const before = h.fake.log.length
    ENDS[end]!(h)
    if (discarded) h.fake.epoch = OTHER_EPOCH
    h.fake.mode = "auto"
    await settle()
    await vi.advanceTimersByTimeAsync(0)
    await settle()
    expect(hiddenIn(h, object, id)).toBe(false)
    expect(requirements(h)).toEqual([])
    const reads = h.fake.log.length - before
    await vi.advanceTimersByTimeAsync(PAUSE)
    await settle()
    // Одне перечитування вигляду: список, а з `include` — і його цілі. Картку
    // системне перечитування читає списковою формою, яка знімає сховання без
    // лінивих полів, тож їх дочитує друге читання.
    const more = spec.kind === "full" ? spec.include : spec.kind === "card"
    const parts = more ? 2 : 1
    expect([reads, h.fake.log.length - before]).toEqual([parts, parts])
  })

  it.each(["failed", "discarded by the epoch"])(
    "%s: a view without the key is not asked",
    async (end) => {
      const { h } = await open(PLACES.keys![0], end !== "failed")
      const other = h.core.view({ kind: "keys", object: TASK, keys: [key(9)] })
      watch(other)
      await settle()
      h.fake.take(0).answer()
      await settle()
      if (end !== "failed") h.fake.epoch = EPOCH
      await hide(h, TASK, K)
      ENDS[end]!(h)
      await settle()
      const asked = h.inspect
        .sync()
        .filter((s) => s.target.kind === "view")
        .map((s) => s.requirements.map((r) => r.kind))
      expect(asked).toEqual([["composition-unconfirmed"], []])
    }
  )

  it("a read of the view that started before the tail does not prove the row", async () => {
    const { h } = await open(PLACES.full![0])
    void h.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    const older = h.fake.take(0)
    await hide(h, TASK, K)
    ENDS.failed!(h)
    await settle()
    older.answer()
    await settle()
    expect(hiddenIn(h, TASK, K)).toBe(true)
    h.fake.mode = "auto"
    h.fake.deliverAll()
    await vi.advanceTimersByTimeAsync(PAUSE)
    await settle()
    expect(hiddenIn(h, TASK, K)).toBe(false)
  })

  it("a read of the view that started after the tail proves the row: no other read", async () => {
    const { h } = await open(PLACES.full![0])
    await hide(h, TASK, K)
    const tail = h.fake.take(0)
    void h.core.revalidate(TASK, { visibleOnly: true })
    await settle()
    expect(h.fake.pending).toHaveLength(1)
    const before = h.fake.log.length
    tail.fail("command.unavailable")
    await settle()
    h.fake.take(0).answer()
    await vi.advanceTimersByTimeAsync(PAUSE)
    await settle()
    expect(hiddenIn(h, TASK, K)).toBe(false)
    expect(requirements(h)).toEqual([])
    expect(h.fake.log.length - before).toBe(0)
  })

  it("every read fails: one read of the view per failure pause, no more tails", async () => {
    const { h } = await open(PLACES.full![0])
    await hide(h, TASK, K)
    const at: number[] = []
    for (let ms = 0; ms < INTERVAL; ms += 1_000) {
      // Межа, щоб коло без паузи було червоним твердженням, а не зависанням.
      while (h.fake.pending.length > 0 && at.length < 10) {
        at.push(ms)
        ENDS.failed!(h)
        await settle()
      }
      await vi.advanceTimersByTimeAsync(1_000)
      await settle()
    }
    // Хвіст і вигляд за вимогою — одразу; далі паузи 6, 12, 24 с.
    expect(at).toEqual([0, 0, 6_000, 18_000, 42_000])
    expect(requirements(h)).toEqual(["composition-unconfirmed"])
  })

  it("`command.stale-client` is a refusal, not a failure: no requirement", async () => {
    const { h } = await open(PLACES.full![0])
    await hide(h, TASK, K)
    h.fake.take(0).fail("command.stale-client")
    await settle()
    expect(requirements(h)).toEqual([])
  })
})
