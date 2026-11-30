import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { coreInternals } from "../core"
import type { ViewSpec } from "../types"
import { TASK, key, seed, settle, setup, watch } from "./core-support"

/*
 * Рядок 22 §5.14 (Р-SK3-12): ТЧ — тримачка шапки власника. Читання ТЧ несе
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
  it("ROW 22: a card started over a row that lives only by the section's hold of the header loads, as on main", async () => {
    const h = setup({ mode: "manual" })
    seed(h.fake, 1, 1)
    h.fake.setLines(TASK, key(1), "lines", lines)
    watch(h.core.view(section))
    await settle()
    h.fake.deliverAll()
    await settle()
    expect(h.inspect.owners(TASK, key(1))).toBe(1)
    const card = h.core.view({ kind: "card", object: TASK, key: key(1) })
    watch(card)
    await settle()
    // Без читання картка не стає готовою: рядок у сховищі — лише утримання
    // шапки секцією (m4-common 30.11), а не кеш для нового вигляду.
    expect(card.getSnapshot().status).not.toBe("ready")
    expect(h.fake.pending).toHaveLength(1)
    h.fake.deliverAll()
    await settle()
    expect(card.getSnapshot().status).toBe("ready")
  })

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
