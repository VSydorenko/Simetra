import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { coreInternals } from "../core"
import type { ViewSpec } from "../types"
import {
  TASK,
  isSection,
  key,
  keysIn,
  seed,
  settle,
  setup,
  watch,
} from "./core-support"

/*
 * Рядок 22 §5.14 спеки ядра: ТЧ — тримачка шапки власника. Читання ТЧ несе
 * шапку в тій самій пачці, запис шапки йде правилами сховища рядків, а вимога
 * «шапка власника» стоїть у записі цілі, поки її не зніме доказ.
 */

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, "random").mockReturnValue(0.5)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const section: ViewSpec = {
  kind: "section",
  object: TASK,
  owner: key(1),
  section: "lines",
}
const keysView: ViewSpec = { kind: "keys", object: TASK, keys: [key(1)] }
const lines = [{ ref: key(901), qty: 1, lineNumber: 1 }]

const stateOf = (h: ReturnType<typeof setup>) =>
  h.inspect
    .sync()
    .find((s) => s.target.kind === "view" && s.target.spec.kind === "section")
const kinds = (h: ReturnType<typeof setup>) =>
  stateOf(h)?.requirements.map((r) => r.kind)
const rowOf = (h: ReturnType<typeof setup>) =>
  coreInternals(h.core).objects.get(TASK)!.rows.get(key(1))

/** Власник тримається вигляду-ключем і ТЧ; ключ отримує позначку `removed`. */
async function removedOwner() {
  const h = setup({ mode: "manual" })
  seed(h.fake, 1, 1)
  h.fake.setLines(TASK, key(1), "lines", lines)
  const sectionHandle = h.core.view(section)
  watch(sectionHandle)
  watch(h.core.view(keysView))
  await settle()
  h.fake.deliverAll()
  await settle()
  const { epochs } = coreInternals(h.core)
  h.core.commit(
    (w) => w.apply(TASK, { rows: [], absent: [key(1)] }, epochs.next(), null),
    h.core.token()
  )
  await settle()
  return { h, sectionHandle }
}

describe("ROW 22: the section holds the header of its owner", () => {
  it("ROW 22: on a hidden tab the standing requirement shows the condition the gate gives it", async () => {
    const h = setup({ mode: "manual" })
    seed(h.fake, 1, 1)
    h.fake.setLines(TASK, key(1), "lines", lines)
    watch(h.core.view(section))
    await settle()
    h.fake.deliverAll()
    await settle()
    h.core.suspend()
    const { epochs } = coreInternals(h.core)
    h.core.commit(
      (w) => w.apply(TASK, { rows: [], absent: [key(1)] }, epochs.next(), null),
      h.core.token()
    )
    await settle()
    expect(kinds(h)).toEqual(["owner-header"])
    // Умову вкладки `sync()` бере з колонки шлюзу, а не з окремого переліку.
    expect(stateOf(h)?.deferral).toBe("tab-hidden")
  })

  it("ROW 22: the release of the other holders of the key does not hide the slot while the section holds it", async () => {
    const h = setup()
    seed(h.fake, 1, 1)
    h.fake.setLines(TASK, key(1), "lines", lines)
    watch(h.core.view(section))
    const keysHandle = watch(h.core.view(keysView))
    await settle()
    expect(h.inspect.owners(TASK, key(1))).toBe(2)
    keysHandle.unsubscribe()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(h.inspect.owners(TASK, key(1))).toBe(1)
    expect(rowOf(h)?.row?.values).toBeDefined()
    expect(h.inspect.violations()).toEqual([])
  })

  it("ROW 22: a section mounted over the removed owner reads the header with its rows in one exchange", async () => {
    const { h, sectionHandle } = await removedOwner()
    expect(kinds(h)).toEqual(["owner-header"])
    expect(h.fake.pending).toHaveLength(2)
    h.fake.deliverAll()
    await settle()
    expect(kinds(h)).toEqual([])
    expect(sectionHandle.getSnapshot().section?.ownerState).toBe("synced")
  })

  it("ROW 22: the failure of the load keeps the requirement and starts no read by itself; a repeated mark after the attempt reads again", async () => {
    const { h, sectionHandle } = await removedOwner()
    const exchanges = h.fake.requests.length
    h.fake.take().fail("command.unavailable")
    h.fake.deliverAll()
    await settle()
    expect(kinds(h)).toEqual(["owner-header"])
    expect(h.fake.requests.length).toBe(exchanges)
    // Повторна позначка читанням, що почалось після спроби, — нова постановка.
    const { epochs } = coreInternals(h.core)
    h.core.commit(
      (w) => w.apply(TASK, { rows: [], absent: [key(1)] }, epochs.next(), null),
      h.core.token()
    )
    await settle()
    expect(h.fake.requests.length).toBe(exchanges + 1)
    h.fake.deliverAll()
    await settle()
    expect(kinds(h)).toEqual([])
    expect(sectionHandle.getSnapshot().section?.ownerState).toBe("synced")
  })

  it("ROW 22 safety: the header of a read older than a hide of the owner is not written, and neither are the lines", async () => {
    const h = setup({ mode: "manual" })
    seed(h.fake, 1, 1)
    h.fake.setLines(TASK, key(1), "lines", lines)
    const handle = h.core.view(section)
    watch(handle)
    await settle()
    h.core.commit((w) => w.hide(TASK, [key(1)]), h.core.token())
    await settle()
    h.fake.deliverAll()
    await settle()
    const first = handle.getSnapshot().section
    expect(first?.lines ?? []).toEqual([])
    // Читання, що почалось до `hide`, мітку «сховано» не знімає.
    expect(rowOf(h)?.stale.hidden).toBeDefined()
    expect(h.inspect.violations()).toEqual([])
  })

  it("ROW 22 safety: the header of a read older than a purge of the owner is not written", async () => {
    const h = setup({ mode: "manual" })
    seed(h.fake, 1, 1)
    h.fake.setLines(TASK, key(1), "lines", lines)
    const handle = h.core.view(section)
    watch(handle)
    await settle()
    h.core.commit((w) => w.purge(TASK, { keys: [key(1)] }), h.core.token())
    await settle()
    h.fake.deliverAll()
    await settle()
    expect(rowOf(h)).toBeUndefined()
    expect(handle.getSnapshot().section?.lines ?? []).toEqual([])
  })
})

/*
 * Рядок 20 §5.14 спеки ядра: вимогу «ціль відстала від шапки» знімає й читання
 * іншого польоту, але лише те, що покриває ключ шапки (§5.2). Вікно ключ
 * тримає, а його наступна сторінка шапки не несе.
 */
describe("the header requirement of a section and a read of the window holding its owner", () => {
  /** Вікно показує власника; ТЧ без підписника чекає читання після `hide`. */
  async function behindHeader() {
    const h = setup({ limits: { windowPage: 2 } })
    seed(h.fake, 1, 4)
    h.fake.setLines(TASK, key(1), "lines", lines)
    const list = h.core.view({
      kind: "window",
      object: TASK,
      orderBy: [{ attribute: "title", direction: "asc" }],
    })
    watch(list)
    await h.core.preload(section, { ttlMs: 600_000 })
    await settle()
    h.core.commit((w) => w.hide(TASK, [key(1)]), h.core.token())
    await settle()
    expect(keysIn(list.getSnapshot())).toEqual([key(1), key(2)])
    expect(kinds(h)).toEqual(["target-behind-header"])
    return { h, list }
  }

  it("ROW 20: a page without the header keeps the requirement; a subscription reads the section once and lifts it", async () => {
    const { h, list } = await behindHeader()
    list.loadAfter()
    await settle()
    expect(keysIn(list.getSnapshot())).toEqual([1, 2, 3, 4].map(key))
    expect(kinds(h)).toEqual(["target-behind-header"])

    const before = h.fake.log.filter(isSection).length
    watch(h.core.view(section))
    await settle()
    expect(kinds(h)).toEqual([])
    // Далі до інтервалу перечитування читань ТЧ немає: вимога не ходить колом.
    await vi.advanceTimersByTimeAsync(5_000)
    await settle()
    expect(h.fake.log.filter(isSection)).toHaveLength(before + 1)
    expect(h.core.view(section).getSnapshot().section?.lines).toHaveLength(1)
  })

  it("ROW 20: a re-read of the whole window carries the header and lifts it", async () => {
    const { h, list } = await behindHeader()
    list.refresh()
    await settle()
    expect(kinds(h)).toEqual([])
  })
})
