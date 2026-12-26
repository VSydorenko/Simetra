import {
  CommandFailure,
  FILTER_DEPTH_MAX,
  FILTER_NODES_MAX,
  keysetNodesMax,
  type Filter,
  type OrderBy,
} from "simetra/model"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { DataError } from "../../errors"
import { catalogEntryRegister } from "../../../model/runtime/__tests__/entries"
import { coreInternals, type CoreSession } from "../core"
import type { ResultSpec } from "../result-view"
import { createRowViews } from "../snapshot"
import { DEFAULT_CORE_LIMITS, type ViewSpec } from "../types"
import {
  bigTask,
  ORG,
  TASK,
  S,
  isCard,
  isKeys,
  isSection,
  key,
  keysIn,
  keysOf,
  readsOf,
  seed,
  settle,
  setup,
  taskValues,
  watch,
  type CoreHarness,
} from "./core-support"

const RELEASE = DEFAULT_CORE_LIMITS.releaseDelayMs
/** Без відомої епохи версій ядро не підтверджує жодного рядка (`rowConfirmed`). */
const EPOCH = "e".repeat(64)

const keys = (...ns: number[]): ViewSpec => ({
  kind: "keys",
  object: TASK,
  keys: ns.map(key),
})
const card = (n: number): ViewSpec => ({
  kind: "card",
  object: TASK,
  key: key(n),
})
const section = (n: number): ViewSpec => ({
  kind: "section",
  object: TASK,
  owner: key(n),
  section: "lines",
})

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn()
  } catch (error) {
    return error instanceof DataError ? error.code : String(error)
  }
  return undefined
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe("view registry and holds", () => {
  it("gives a bigint operand the form of its integer text", () => {
    const { core } = setup({ objects: [bigTask] })
    const form = (one: unknown, two: unknown) =>
      core.view({
        kind: "full",
        object: TASK,
        where: {
          and: [
            { attribute: "big", op: "eq", value: one },
            {
              or: [{ not: { attribute: "big", op: "in", value: [two] } }],
            },
          ],
        },
      })
    expect(form(9007199254740993n, 7n)).toBe(form("9007199254740993", "7"))
  })

  const cyclic: Record<string, unknown> = {}
  cyclic.self = cyclic
  const throwing = {
    get x(): never {
      throw new Error("getter of an operand")
    },
  }
  it.each([
    ["a cyclic operand", "eq", cyclic, "where.value"],
    ["a throwing getter", "eq", throwing, "where.value"],
    ["a cyclic item of in", "in", [cyclic], "where.value.0"],
  ] as const)("refuses %s at its path", (_, op, value, path) => {
    const { core } = setup()
    expect(() =>
      core.view({
        kind: "full",
        object: TASK,
        where: { attribute: "title", op, value },
      })
    ).toThrow(
      expect.objectContaining({
        error: { code: "command.invalid", path, pathKind: "structural" },
      }) as unknown as Error
    )
  })

  it("returns the same handle for equal forms", () => {
    const { core } = setup()
    const a = core.view(keys(1, 2))
    expect(core.view(keys(1, 2))).toBe(a)
    expect(
      core.view({ kind: "keys", object: TASK, keys: [key(1), key(2)] })
    ).toBe(a)
    expect(core.view(keys(2, 1))).not.toBe(a)
    const where = { attribute: "title", op: "eq", value: "x" } as const
    const full = core.view({ kind: "full", object: TASK, where })
    expect(
      core.view({
        kind: "full",
        object: TASK,
        where: { value: "x", op: "eq", attribute: "title" },
      })
    ).toBe(full)
  })

  it("loads on the first subscription and not on the second", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 2)
    const handle = core.view(keys(1, 2))
    expect(fake.log).toHaveLength(0)
    const first = watch(handle)
    await settle()
    expect(fake.log).toHaveLength(1)
    const second = watch(handle)
    await settle()
    expect(fake.log).toHaveLength(1)
    expect(keysIn(handle.getSnapshot())).toEqual([key(1), key(2)])
    first.unsubscribe()
    second.unsubscribe()
  })

  it("keeps the subset without a request when resubscribed within releaseDelayMs", async () => {
    const { core, fake, inspect } = setup()
    seed(fake, 1, 1)
    const handle = core.view(keys(1))
    watch(handle).unsubscribe()
    await settle()
    vi.advanceTimersByTime(RELEASE - 1)
    const again = watch(handle)
    await settle()
    vi.advanceTimersByTime(RELEASE * 2)
    expect(fake.log).toHaveLength(1)
    expect(inspect.owners(TASK, key(1))).toBe(1)
    again.unsubscribe()
  })

  it("drops every owner after a StrictMode double subscribe-unsubscribe", async () => {
    const { core, fake, inspect } = setup()
    seed(fake, 1, 1)
    const handle = core.view(keys(1))
    const listener = vi.fn()
    const off1 = handle.subscribe(listener)
    off1()
    const off2 = handle.subscribe(listener)
    await settle()
    expect(inspect.owners(TASK, key(1))).toBe(1)
    off2()
    off2()
    off1()
    vi.advanceTimersByTime(RELEASE)
    expect(inspect.owners(TASK, key(1))).toBe(0)
    expect(inspect.rowCount()).toBe(0)
    expect(inspect.violations()).toEqual([])
  })

  it("a preload answers with the rows it has read, a closed core with none", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 2)
    const read = await core.preload(keys(1))
    expect(read.status).toBe("ready")
    expect(read.rows.map((row) => row.key)).toEqual([key(1)])
    core.close("signed-out")
    expect(await core.preload(keys(2))).toEqual({ status: "purged", rows: [] })
  })

  it("holds a preload until the first subscription or ttlMs", async () => {
    const { core, fake, inspect } = setup()
    seed(fake, 1, 2)
    await core.preload(keys(1), { ttlMs: 500 })
    expect(inspect.owners(TASK, key(1))).toBe(1)
    vi.advanceTimersByTime(499)
    expect(inspect.owners(TASK, key(1))).toBe(1)
    vi.advanceTimersByTime(1)
    expect(inspect.owners(TASK, key(1))).toBe(0)

    // Перша підписка знімає утримання preload: далі тримає лише вона.
    const preloaded = core.preload(keys(2), { ttlMs: 500 })
    const sub = watch(core.view(keys(2)))
    await preloaded
    vi.advanceTimersByTime(10_000)
    expect(inspect.owners(TASK, key(2))).toBe(1)
    sub.unsubscribe()
    vi.advanceTimersByTime(RELEASE)
    expect(inspect.owners(TASK, key(2))).toBe(0)
    expect(readsOf(fake, TASK)).toHaveLength(2)
  })

  it("merges two refresh() calls during an active load into one trailing request", async () => {
    const { core, fake } = setup({ mode: "manual" })
    seed(fake, 1, 1)
    const handle = core.view(keys(1))
    watch(handle)
    await settle()
    expect(fake.pending).toHaveLength(1)
    handle.refresh()
    handle.refresh()
    await settle()
    expect(fake.pending).toHaveLength(1)
    fake.take().answer()
    await settle()
    expect(fake.pending).toHaveLength(1)
    fake.take().answer()
    await settle()
    expect(fake.pending).toHaveLength(0)
    expect(fake.log).toHaveLength(2)
  })

  it("does not write a response of an old generation after a new request and after release", async () => {
    const { core, fake, log, inspect } = setup({ mode: "manual" })
    seed(fake, 1, 1)
    const late = () => log.filter((e) => e.kind === "late-response").length
    const handle = core.view(keys(1))
    watch(handle).unsubscribe()
    vi.advanceTimersByTime(RELEASE)
    await settle()
    // Звільнено: відповідь нікуди не пише.
    fake.take().answer()
    await settle()
    expect(inspect.rowCount()).toBe(0)
    expect(late()).toBe(1)

    // Звільнено й підписано знову: відповідь старого покоління після нового
    // запиту не пише, нове покоління — пише.
    watch(handle).unsubscribe()
    await settle()
    vi.advanceTimersByTime(RELEASE)
    const sub = watch(handle)
    await settle()
    expect(fake.pending).toHaveLength(2)
    fake.edit(TASK, key(1), { title: "new" })
    fake.take(0).answer()
    await settle()
    expect(late()).toBe(2)
    expect(handle.getSnapshot().rows).toEqual([])
    fake.take(0).answer()
    await settle()
    expect(handle.getSnapshot().rows).toMatchObject([
      { key: key(1), state: "synced", values: { title: "new" } },
    ])
    expect(inspect.owners(TASK, key(1))).toBe(1)
    sub.unsubscribe()
  })

  // Журнал читає застосунок: набраного в пошуку там бути не може.
  it("logs a late response by the view and the object, without the values of its filter", async () => {
    const { core, fake, log } = setup({ mode: "manual" })
    watch(
      core.view({
        kind: "window",
        object: TASK,
        where: { attribute: "title", op: "startsWith", value: "secret" },
      })
    ).unsubscribe()
    vi.advanceTimersByTime(RELEASE)
    await settle()
    fake.take().answer()
    await settle()
    expect(log.filter((e) => e.kind === "late-response")).toEqual([
      { kind: "late-response", what: `view window ${TASK}` },
    ])
    expect(JSON.stringify(log)).not.toContain("secret")
  })

  it("shows a key read before its bucket horizon as stale with hidden values, re-reads it, composition unchanged", async () => {
    const { core, fake, log } = setup({
      limits: { seenMax: 1, tombstonesMax: 1, horizonBuckets: 1 },
    })
    seed(fake, 1, 3)
    let holding = true
    fake.hold = (read) => holding && keysOf(read.query).includes(key(1))
    const handle = core.view(keys(1))
    watch(handle)
    await settle()
    const first = fake.take()
    // Витіснення пам'яті версій після старту читання піднімає горизонт.
    watch(core.view(keys(2, 3))).unsubscribe()
    await settle()
    vi.advanceTimersByTime(RELEASE)
    first.answer()
    await settle()
    const hidden = handle.getSnapshot()
    expect(keysIn(hidden)).toEqual([key(1)])
    // Варіант `hidden`: лише ключ і стан, жодного значення чи факту рядка.
    expect(Object.keys(hidden.rows[0]!).sort()).toEqual(["key", "state"])
    expect(hidden.rows[0]).toMatchObject({ state: "hidden" })
    expect(log).toContainEqual({
      kind: "horizon-hidden",
      object: TASK,
      count: 1,
    })
    expect(fake.pending).toHaveLength(1)
    holding = false
    fake.take().answer()
    await settle()
    const shown = handle.getSnapshot()
    expect(keysIn(shown)).toEqual([key(1)])
    expect(shown.rows[0]).toMatchObject({
      state: "synced",
      values: { title: "t1" },
    })
  })

  it("reports refreshing, not loading, on a repeated read of a view with data", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 1)
    const handle = core.view(keys(1))
    const { seen } = watch(handle)
    expect(handle.getSnapshot().status).toBe("loading")
    await settle()
    expect(handle.getSnapshot().status).toBe("ready")
    fake.mode = "manual"
    handle.refresh()
    expect(handle.getSnapshot().status).toBe("refreshing")
    await settle()
    fake.take().answer()
    await settle()
    expect(seen.map((s) => s.status)).toEqual(["ready", "refreshing", "ready"])
  })

  it("keeps the rows on a failed read and reports error", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 1)
    const handle = core.view(keys(1))
    watch(handle)
    await settle()
    const rows = handle.getSnapshot().rows
    fake.mode = "manual"
    handle.refresh()
    await settle()
    fake.take().fail("command.unavailable")
    await settle()
    const failed = handle.getSnapshot()
    expect(failed.status).toBe("error")
    expect(failed.error).toEqual({ code: "command.unavailable" })
    expect(failed.rows).toBe(rows)
  })

  it("does not fail on 300 handles without a subscription", () => {
    const { core, fake } = setup()
    for (let n = 1; n <= 300; n++) core.view(keys(n)).getSnapshot()
    expect(fake.log).toHaveLength(0)
  })

  it("releases unsubscribed holds first, then refuses the 201st held form synchronously, preload too", async () => {
    const { core, fake, inspect } = setup()
    seed(fake, 1, 2)
    const subs = []
    for (let n = 100; n < 298; n++) subs.push(watch(core.view(keys(n))))
    void core.preload(keys(1), { ttlMs: 60_000 })
    watch(core.view(keys(2))).unsubscribe()
    await settle()
    expect(inspect.owners(TASK, key(1))).toBe(1)
    expect(inspect.owners(TASK, key(2))).toBe(1)

    subs.push(watch(core.view(keys(500))))
    subs.push(watch(core.view(keys(501))))
    await settle()
    expect(inspect.owners(TASK, key(1))).toBe(0)
    expect(inspect.owners(TASK, key(2))).toBe(0)

    const reads = fake.log.length
    expect(codeOf(() => core.view(keys(502)).subscribe(() => {}))).toBe(
      "data.views-limit"
    )
    expect(codeOf(() => core.preload(keys(503)))).toBe("data.views-limit")
    // Уже утримана форма місця не займає: підписка на неї дозволена.
    expect(
      codeOf(() => core.view(keys(100)).subscribe(() => {}))
    ).toBeUndefined()
    await settle()
    expect(fake.log).toHaveLength(reads)
    expect(inspect.violations()).toEqual([])
  })

  describe("a listener that opens a view while room is made for another", () => {
    /** Межу вичерпано: місце дає вигляд, чий рядок показує `first`. */
    async function crowded() {
      const h = setup({
        limits: { viewsMax: 2 },
        registers: [catalogEntryRegister()],
      })
      const { core, fake } = h
      fake.insert(TASK, taskValues(1, { org: key(9) }))
      const first = core.view({ kind: "full", object: TASK, include: ["org"] })
      let nested: (() => void) | undefined
      first.subscribe(() => {
        const open = nested
        nested = undefined
        open?.()
      })
      await settle()
      fake.insert(ORG, { ref: key(9) })
      const org = watch(core.view({ kind: "card", object: ORG, key: key(9) }))
      await settle()
      org.unsubscribe()
      return {
        ...h,
        whileMaking: (open: () => void) => (nested = open),
        ran: () => nested === undefined,
      }
    }
    const stock: ResultSpec = {
      ...{ kind: "result", object: "AccumulationRegister.Stock" },
      ...{ source: "movements", limit: 5 },
    }

    it.each([
      ["an object", (core: CoreSession) => core.view(card(1))],
      ["a register", (core: CoreSession) => core.result(stock)],
    ])("gets the same view of %s", async (_name, viewOf) => {
      const { core, inspect, whileMaking, ran } = await crowded()
      whileMaking(() => viewOf(core).subscribe(() => {}))
      viewOf(core).subscribe(() => {})
      expect(ran()).toBe(true)
      await settle()
      const reads = inspect
        .sync()
        .filter(({ target }) => target.kind !== "service")
      expect(reads).toHaveLength(2)
      expect(inspect.violations()).toEqual([])
      expect([...coreInternals(core).registry.held()]).toHaveLength(2)
      expect(inspect.serviceSizes().releaseTimers).toBe(0)
    })

    it("does not go over the limit with another view", async () => {
      const { core, inspect, whileMaking, ran } = await crowded()
      whileMaking(() => core.view(card(2)).subscribe(() => {}))
      expect(codeOf(() => core.view(card(1)).subscribe(() => {}))).toBe(
        "data.views-limit"
      )
      expect(ran()).toBe(true)
      expect(inspect.violations()).toEqual([])
    })
  })

  it("attaches a new handle after memo eviction to the same subset", async () => {
    const { core, fake } = setup({ limits: { viewsMax: 4 } })
    seed(fake, 1, 1)
    const first = core.view(keys(1))
    watch(first)
    await settle()
    for (let n = 10; n < 20; n++) core.view(keys(n))
    const second = core.view(keys(1))
    expect(second).not.toBe(first)
    expect(second.getSnapshot()).toBe(first.getSnapshot())
    watch(second)
    await settle()
    expect(fake.log).toHaveLength(1)
  })

  it("returns the same snapshot object for an unchanged view", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 2)
    const handle = core.view(keys(1))
    watch(handle)
    await settle()
    const before = handle.getSnapshot()
    expect(handle.getSnapshot()).toBe(before)
    watch(core.view(keys(2)))
    await settle()
    expect(handle.getSnapshot()).toBe(before)
  })

  it("refuses an unknown attribute in full at its node and no request", () => {
    const { core, fake } = setup()
    const spec: ViewSpec = {
      kind: "full",
      object: TASK,
      where: { attribute: "nope", op: "eq", value: 1 },
    }
    const refusal = expect.objectContaining({
      error: {
        code: "command.invalid",
        path: "where.attribute",
        pathKind: "structural",
      },
    }) as unknown as Error
    expect(() => core.view(spec)).toThrow(refusal)
    expect(() => core.preload(spec)).toThrow(refusal)
    expect(fake.log).toHaveLength(0)
  })

  it("rejects limits that are not positive integers", () => {
    expect(() => setup({ limits: { horizonBuckets: 0 } })).toThrow(
      expect.objectContaining({ code: "data.limit-invalid" })
    )
    expect(() => setup({ limits: { viewsMax: 1.5 } })).toThrow(
      expect.objectContaining({ code: "data.limit-invalid" })
    )
    expect(() => setup({ limits: { releaseDelayMs: -1 } })).toThrow(
      expect.objectContaining({ code: "data.limit-invalid" })
    )
  })
})

describe("tail re-read", () => {
  /** Версія 2 у пам'яті версій, потім застаріла репліка повертає версію 1. */
  async function staleInsert() {
    const h = setup()
    h.fake.insert(TASK, taskValues(1))
    const moment = h.fake.clock
    h.fake.edit(TASK, key(1), { title: "v2" })
    watch(h.core.view(keys(1))).unsubscribe()
    await settle()
    vi.advanceTimersByTime(RELEASE)
    expect(h.inspect.rowCount()).toBe(0)
    let holds = 1
    h.fake.hold = (read) => holds-- > 0 && isKeys(read)
    const handle = h.core.view(keys(1))
    const sub = watch(handle)
    await settle()
    const reads = h.fake.log.length
    return { ...h, handle, sub, reads, moment }
  }

  it("re-reads a key written stale once", async () => {
    const { fake, handle, reads, moment } = await staleInsert()
    fake.take().answer(moment)
    await settle()
    const tail = fake.log.slice(reads)
    expect(tail.filter((r) => keysOf(r.query).includes(key(1)))).toHaveLength(1)
    expect(handle.getSnapshot().rows).toMatchObject([
      { key: key(1), state: "synced", values: { title: "v2" } },
    ])
  })

  it("does not write the tail result after the view is released", async () => {
    const { fake, handle, sub, inspect, moment } = await staleInsert()
    fake.hold = (read) => isKeys(read)
    fake.take().answer(moment)
    await settle()
    expect(handle.getSnapshot().rows[0]).toMatchObject({ state: "stale" })
    expect(fake.pending).toHaveLength(1)
    sub.unsubscribe()
    vi.advanceTimersByTime(RELEASE)
    fake.take().answer()
    await settle()
    expect(inspect.rowCount()).toBe(0)
    expect(inspect.violations()).toEqual([])
  })
})

describe("card", () => {
  it("shows a row from the store at once", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 1)
    watch(core.view(keys(1)))
    await settle()
    const snapshot = core.view(card(1)).getSnapshot()
    expect(snapshot.status).not.toBe("loading")
    expect(snapshot.rows).toMatchObject([
      { key: key(1), values: { title: "t1" } },
    ])
  })

  it("reads the card form for missing lazy fields only when mounted", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 1)
    watch(core.view(keys(1)))
    await settle()
    await core.preload(card(1))
    expect(fake.log.filter(isCard)).toHaveLength(0)
    const handle = core.view(card(1))
    watch(handle)
    await settle()
    expect(fake.log.filter(isCard)).toHaveLength(1)
    expect(handle.getSnapshot().rows).toMatchObject([
      { key: key(1), values: { notes: "body 1" }, staleFields: [] },
    ])
    // Нова версія рядка зі списку: ліниве поле stale, змонтована картка дочитує.
    fake.edit(TASK, key(1), { title: "x", notes: "body 2" })
    fake.hold = (read) => isCard(read)
    core.view(keys(1)).refresh()
    await settle()
    expect(handle.getSnapshot().rows).toMatchObject([
      { values: { title: "x", notes: "body 1" }, staleFields: ["notes"] },
    ])
    fake.take().answer()
    await settle()
    expect(handle.getSnapshot().rows).toMatchObject([
      { values: { notes: "body 2" }, staleFields: [] },
    ])
  })
})

describe("a view spec of an unknown kind", () => {
  it("is refused by view and preload with data.view-spec-invalid, naming no kind", async () => {
    const { core } = setup()
    const spec = {
      kind: "KIND-FROM-CALLER",
      object: TASK,
    } as unknown as ViewSpec
    let error: unknown
    try {
      core.view(spec)
    } catch (caught) {
      error = caught
    }
    expect(error).toMatchObject({ code: "data.view-spec-invalid" })
    expect((error as Error).message).not.toContain("KIND-FROM-CALLER")
    expect(() => void core.preload(spec)).toThrow(
      expect.objectContaining({ code: "data.view-spec-invalid" })
    )
  })
})

describe("section", () => {
  const lines = [{ ref: key(901), qty: 1, lineNumber: 1 }]

  it("refuses a section the object does not declare with data.unknown-section", () => {
    const { core } = setup()
    expect(() =>
      core.view({ ...section(1), section: "nope" } as ViewSpec)
    ).toThrow(expect.objectContaining({ code: "data.unknown-section" }))
  })

  it("discards a result with a lower ownerVersion", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 1)
    const old = fake.setLines(TASK, key(1), "lines", lines)
    fake.setLines(TASK, key(1), "lines", [
      ...lines,
      { ref: key(902), qty: 2, lineNumber: 2 },
    ])
    const handle = core.view(section(1))
    watch(handle)
    await settle()
    const before = handle.getSnapshot().section
    expect(before?.lines).toHaveLength(2)
    fake.mode = "manual"
    handle.refresh()
    await settle()
    // Рядок 22: запит ТЧ — дві частини (рядки й шапка), обидві пізні.
    fake.take().answer(old)
    fake.take().answer(old)
    await settle()
    expect(handle.getSnapshot().section).toBe(before)
  })

  it("drops the lines when the last section view of the owner closes", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 1)
    fake.setLines(TASK, key(1), "lines", lines)
    const handle = core.view(section(1))
    watch(handle).unsubscribe()
    await settle()
    vi.advanceTimersByTime(RELEASE)
    fake.mode = "manual"
    watch(handle)
    const snapshot = handle.getSnapshot()
    expect(snapshot.status).toBe("loading")
    expect(snapshot.section?.lines ?? []).toEqual([])
  })

  it("marks lines stale on a new header version and re-reads a mounted section", async () => {
    const { core, fake } = setup({ epoch: EPOCH })
    seed(fake, 1, 2)
    fake.setLines(TASK, key(1), "lines", lines)
    fake.setLines(TASK, key(2), "lines", lines)
    const header = core.view(keys(1, 2))
    watch(header)
    const mounted = core.view(section(1))
    watch(mounted)
    await core.preload(section(2))
    await settle()
    const v1 = fake.setLines(TASK, key(1), "lines", [
      { ref: key(903), qty: 5, lineNumber: 1 },
    ])
    fake.setLines(TASK, key(2), "lines", [])
    fake.hold = (read) => isSection(read)
    header.refresh()
    await settle()
    const stale = mounted.getSnapshot()
    expect(stale.section!.ownerVersion).toBeLessThan(v1)
    expect(fake.pending).toHaveLength(1)
    fake.take().answer()
    await settle()
    expect(mounted.getSnapshot().section).toMatchObject({
      ownerVersion: v1,
      complete: true,
      lines: [{ key: key(903) }],
    })
    // Незмонтований (preload) вигляд ТЧ не дочитує.
    expect(fake.log.filter(isSection)).toHaveLength(3)
  })

  // Факт сховища «рядки прочитано повністю» лишається істинним, а рядки вже
  // старіші за показану шапку: чернетка від них загубила б чужу зміну ТЧ.
  it.each([
    {
      name: "an own update of the header",
      raise: async (core: CoreHarness["core"], fake: CoreHarness["fake"]) => {
        const m = core.update(
          TASK,
          key(1),
          { title: "mine" },
          { expectedVersion: fake.row(TASK, key(1))!.version }
        )
        await settle()
        expect((await m.settled).ok).toBe(true)
      },
    },
    {
      name: "a known newer version of the header",
      raise: async (core: CoreHarness["core"], fake: CoreHarness["fake"]) => {
        const v = fake.edit(TASK, key(1), { title: "theirs" })
        core.commit((w) => w.markStale(TASK, [key(1)], v), core.token())
        await settle()
      },
    },
  ])(
    "complete is false after $name until the lines are re-read",
    async ({ raise }) => {
      const { core, fake } = setup({ epoch: EPOCH })
      seed(fake, 1, 1)
      fake.setLines(TASK, key(1), "lines", lines)
      const header = core.view(card(1))
      watch(header)
      const mounted = core.view(section(1))
      watch(mounted)
      await settle()
      const before = mounted.getSnapshot().section!
      expect(before).toMatchObject({ complete: true, ownerState: "synced" })

      fake.hold = () => true
      await raise(core, fake)
      const version = fake.row(TASK, key(1))!.version
      expect(version).toBeGreaterThan(before.ownerVersion!)
      expect(mounted.getSnapshot().section).toMatchObject({
        ownerVersion: before.ownerVersion,
        lines: [{ key: key(901) }],
        complete: false,
      })

      fake.hold = undefined
      fake.deliverAll()
      header.refresh()
      mounted.refresh()
      await settle()
      expect(mounted.getSnapshot().section).toMatchObject({
        ownerVersion: version,
        complete: true,
      })
    }
  )

  it("re-reads a mounted section rejected under a horizon-hidden header once the tail resolves it", async () => {
    const { core, fake } = setup({
      epoch: EPOCH,
      limits: { seenMax: 1, tombstonesMax: 1, horizonBuckets: 1 },
    })
    seed(fake, 1, 3)
    fake.setLines(TASK, key(1), "lines", lines)
    let holding = true
    fake.hold = (read) =>
      holding && (keysOf(read.query).includes(key(1)) || isSection(read))
    const header = core.view(keys(1))
    watch(header)
    // Читання шапки й ТЧ — окремими запитами: відповідь одного пакета
    // доходить, лише коли відповіли на всі його частини.
    await settle()
    const sectionView = core.view(section(1))
    watch(sectionView)
    await settle()
    const headerRead = fake.take((r) => isKeys(r))
    const sectionRead = fake.take((r) => isSection(r))
    watch(core.view(keys(2, 3))).unsubscribe()
    await settle()
    vi.advanceTimersByTime(RELEASE)
    headerRead.answer()
    await settle()
    const hiddenHeader = header.getSnapshot().rows[0]!
    // Варіант `hidden`: лише ключ і стан, жодного значення чи факту рядка.
    expect(hiddenHeader).toMatchObject({ state: "hidden" })
    expect(Object.keys(hiddenHeader).sort()).toEqual(["key", "state"])
    // Рядки ТЧ з читання до позначки шапки відкинуто: шапку сховано.
    sectionRead.answer()
    await settle()
    expect(sectionView.getSnapshot().section?.lines ?? []).toEqual([])
    holding = false
    fake.take().answer()
    await settle()
    expect(header.getSnapshot().rows[0]).toMatchObject({ state: "synced" })
    expect(sectionView.getSnapshot().section).toMatchObject({
      complete: true,
      lines: [{ key: key(901) }],
    })
  })
})

describe("section of a removed owner", () => {
  const lines = [{ ref: key(901), qty: 1, lineNumber: 1 }]
  const hideOnce = (fake: ReturnType<typeof setup>["fake"]) => {
    // Рядок відсутній для одного читання: скоуп на мить невидимий (RLS).
    fake.setVisibleScopes([])
    fake.take().answer()
    fake.setVisibleScopes(undefined)
  }

  it("shows no lines after a newer section read while the header stays removed", async () => {
    const { core, fake, inspect } = setup({ mode: "manual" })
    seed(fake, 1, 1)
    fake.setLines(TASK, key(1), "lines", lines)
    const cardView = core.view(card(1))
    watch(cardView)
    await settle()
    fake.take().answer()
    await settle()
    cardView.refresh()
    await settle()
    hideOnce(fake)
    await settle()
    expect(cardView.getSnapshot().rows[0]?.state).toBe("removed")
    const sectionView = core.view(section(1))
    watch(sectionView)
    await settle()
    // Рядок 22: запит ТЧ несе й шапку (дві частини); власника на сервері немає.
    fake.setVisibleScopes([])
    fake.take().answer()
    fake.take().answer()
    await settle()
    expect(sectionView.getSnapshot().section?.lines ?? []).toEqual([])
    expect(sectionView.getSnapshot().section?.ownerVersion).toBeUndefined()
    expect(inspect.violations()).toEqual([])
  })

  it("restores the owner by its own load: a section mounted over a removed owner reads the header (row 22)", async () => {
    const { core, fake } = setup({ mode: "manual", epoch: EPOCH })
    seed(fake, 1, 1)
    fake.setLines(TASK, key(1), "lines", lines)
    const cardView = core.view(card(1))
    watch(cardView)
    await settle()
    fake.take().answer()
    await settle()
    cardView.refresh()
    await settle()
    hideOnce(fake)
    await settle()
    expect(cardView.getSnapshot().rows[0]?.state).toBe("removed")
    const sectionView = core.view(section(1))
    watch(sectionView)
    await settle()
    // Рядок 22: власник `removed` — вимога «шапка власника», запит ТЧ несе шапку.
    expect(fake.pending.filter(isSection)).toHaveLength(1)
    fake.take().answer()
    fake.take().answer()
    await settle()
    expect(cardView.getSnapshot().rows[0]?.state).toBe("synced")
    expect(sectionView.getSnapshot().section).toMatchObject({
      complete: true,
      ownerState: "synced",
      lines: [{ key: key(901) }],
    })
  })

  it("clears the lines of an owner without a header when a by-key read finds no row", async () => {
    const { core, fake } = setup({ mode: "manual" })
    seed(fake, 1, 1)
    fake.setLines(TASK, key(1), "lines", lines)
    const sectionView = core.view(section(1))
    watch(sectionView)
    await settle()
    fake.take().answer()
    await settle()
    // Рядок 22: ТЧ тримає шапку власника, тож її стан відомий.
    fake.take().answer()
    await settle()
    expect(sectionView.getSnapshot().section).toMatchObject({
      ownerState: "synced",
      lines: [{ key: key(901) }],
    })
    // Сервер більше не повертає власника.
    fake.setVisibleScopes([])
    // Рядок 22: картка над рядком, що тримає ТЧ, читання не потребує.
    const cardView = core.view(card(1))
    watch(cardView)
    await settle()
    expect(fake.pending).toHaveLength(0)
    sectionView.refresh()
    await settle()
    fake.take().answer()
    fake.take().answer()
    await settle()
    expect(sectionView.getSnapshot().section?.lines ?? []).toEqual([])
    expect(sectionView.getSnapshot().section?.ownerVersion).toBeUndefined()
  })

  const horizon = { seenMax: 1, tombstonesMax: 1, horizonBuckets: 1 }

  it("row 22: the horizon does not hide the header row owned by a section: the lines stay shown", async () => {
    const { core, fake } = setup({ limits: horizon })
    seed(fake, 1, 3)
    fake.setLines(TASK, key(1), "lines", lines)
    const header = core.view(keys(1))
    const held = watch(header)
    const sectionView = core.view(section(1))
    watch(sectionView)
    await settle()
    // Шапку відпущено вигляд-ключем, але її рядок тримає ТЧ: його нове читання
    // не вставляє рядок заново, тож горизонт, який підніме витіснення, його не
    // ховає (рядок 22: ТЧ — тримачка шапки).
    held.unsubscribe()
    vi.advanceTimersByTime(RELEASE)
    fake.hold = (read) => keysOf(read.query).includes(key(1))
    watch(header)
    await settle()
    const headerRead = fake.take((r) => isKeys(r))
    watch(core.view(keys(2, 3))).unsubscribe()
    await settle()
    vi.advanceTimersByTime(RELEASE)
    headerRead.answer()
    await settle()
    expect(header.getSnapshot().rows[0]).toMatchObject({ state: "synced" })
    expect(sectionView.getSnapshot().section).toMatchObject({
      ownerState: "synced",
      lines: [{ key: key(901) }],
    })
  })

  it("row 22: a header row with no owning section, inserted anew, is still hidden by the horizon", async () => {
    const { core, fake } = setup({ limits: horizon })
    seed(fake, 1, 3)
    const header = core.view(keys(1))
    const held = watch(header)
    await settle()
    held.unsubscribe()
    vi.advanceTimersByTime(RELEASE)
    fake.hold = (read) => keysOf(read.query).includes(key(1))
    watch(header)
    await settle()
    const headerRead = fake.take((r) => isKeys(r))
    watch(core.view(keys(2, 3))).unsubscribe()
    await settle()
    vi.advanceTimersByTime(RELEASE)
    headerRead.answer()
    await settle()
    expect(header.getSnapshot().rows[0]).toMatchObject({ state: "hidden" })
  })

  it("row 22: lines of a section read before the horizon rose are not shown, and the next read shows them", async () => {
    const { core, fake } = setup({ limits: horizon, mode: "manual" })
    seed(fake, 1, 3)
    fake.setLines(TASK, key(1), "lines", lines)
    const sectionView = core.view(section(1))
    watch(sectionView)
    await settle()
    const first = [fake.take(), fake.take()]
    watch(core.view(keys(2, 3))).unsubscribe()
    await settle()
    fake.take((r) => isKeys(r)).answer()
    await settle()
    vi.advanceTimersByTime(RELEASE)
    for (const read of first) read.answer()
    await settle()
    expect(sectionView.getSnapshot().section?.lines ?? []).toEqual([])
    // Читання після підйому горизонту показує рядки.
    fake.deliverAll()
    await settle()
    sectionView.refresh()
    await settle()
    fake.deliverAll()
    await settle()
    expect(sectionView.getSnapshot().section).toMatchObject({
      lines: [{ key: key(901) }],
    })
  })
})

describe("include", () => {
  const orgKey = (n: number) => key(10_000 + n)
  const full: ViewSpec = { kind: "full", object: TASK, include: ["org"] }

  function seedWithOrgs(fake: ReturnType<typeof setup>["fake"], count: number) {
    for (let n = 1; n <= count; n++) {
      fake.insert(ORG, { ref: orgKey(n) })
      fake.insert(TASK, taskValues(n, { org: orgKey(n) }))
    }
  }

  // Адаптер без `capabilities.include`: цілі дочитує ядро за ключами (`client-data.md` «Швидкодія», «`include` тим самим запитом»).
  it("reads 450 targets in three requests through the limiter", async () => {
    const { core, fake } = setup({
      adapter: (fake) => ({
        capabilities: { include: false },
        read: fake.adapter.read,
      }),
    })
    seedWithOrgs(fake, 450)
    const handle = core.view(full)
    watch(handle)
    await settle(2000)
    expect(readsOf(fake, ORG)).toHaveLength(3)
    expect(fake.maxInFlight).toBeLessThanOrEqual(
      DEFAULT_CORE_LIMITS.readParallel
    )
    const rows = handle.getSnapshot().rows
    expect(rows).toHaveLength(450)
    expect(rows[0]).toMatchObject({
      refs: { org: { key: orgKey(1), state: "synced" } },
    })
  })

  it("drops the target rows with the view", async () => {
    const { core, fake, inspect } = setup()
    seedWithOrgs(fake, 3)
    watch(core.view(full)).unsubscribe()
    await settle()
    expect(inspect.owners(ORG, orgKey(1))).toBe(1)
    vi.advanceTimersByTime(RELEASE)
    expect(inspect.rowCount()).toBe(0)
    expect(inspect.violations()).toEqual([])
  })

  it("gives null refs to a removed target", async () => {
    const { core, fake } = setup()
    seedWithOrgs(fake, 2)
    const handle = core.view(full)
    watch(handle)
    await settle()
    fake.remove(ORG, orgKey(1))
    handle.refresh()
    await settle()
    const [first, second] = handle.getSnapshot().rows
    expect(first).toMatchObject({ key: key(1), refs: { org: null } })
    expect(second).toMatchObject({ refs: { org: { key: orgKey(2) } } })
  })
})

describe("close", () => {
  it("gives one stable purged snapshot with the reason, without loading", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 1)
    const handle = core.view(keys(1))
    const { seen } = watch(handle)
    await settle()
    seen.length = 0
    core.close("signed-out")
    expect(seen).toHaveLength(1)
    const purged = seen[0]!
    expect(purged).toMatchObject({
      status: "purged",
      reason: "signed-out",
      rows: [],
    })
    expect(handle.getSnapshot()).toBe(purged)
    expect(core.view(keys(1)).getSnapshot()).toBe(purged)
    expect(core.view(card(7)).getSnapshot()).toBe(purged)
    expect(seen.some((s) => s.status === "loading")).toBe(false)
  })

  it("a preload of a closed core settles at once, without a view or a read", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 1)
    core.close("disposed")
    let settled = false
    void core.preload(keys(1)).then(() => {
      settled = true
    })
    await settle()
    expect(settled).toBe(true)
    expect(fake.log).toEqual([])
    expect([...coreInternals(core).registry.subsets()]).toEqual([])
  })

  it("sends no queued request and writes no late response after close", async () => {
    const { core, fake, inspect, log } = setup({
      mode: "manual",
      limits: { readParallel: 1 },
    })
    seed(fake, 1, 2)
    watch(core.view(keys(1)))
    // Друге читання — наступним тактом: збирач не зливає його з першим, і
    // воно стоїть у черзі обмежувача, а не йде з першим запитом.
    await settle()
    watch(core.view(keys(2)))
    await settle()
    expect(fake.pending).toHaveLength(1)
    core.close("disposed")
    fake.take().answer()
    await settle()
    expect(fake.log).toHaveLength(1)
    expect(inspect.rowCount()).toBe(0)
    expect(inspect.violations()).toEqual([])
    expect(log).toContainEqual(
      expect.objectContaining({ kind: "late-response" })
    )
    expect(vi.getTimerCount()).toBe(0)
    expect(core.view(keys(1)).subscribe(() => {})).toBeTypeOf("function")
    expect(fake.log).toHaveLength(1)
  })
})

void S

describe("fix round 1", () => {
  const lines = [{ ref: key(901), qty: 1, lineNumber: 1 }]

  it("re-reads a mounted section when its header changed during the section read", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 1)
    fake.setLines(TASK, key(1), "lines", lines)
    const header = core.view(keys(1))
    watch(header)
    const mounted = core.view(section(1))
    watch(mounted)
    await settle()
    fake.hold = (read) => isSection(read)
    mounted.refresh()
    const before = fake.clock
    const v2 = fake.edit(TASK, key(1), { title: "v2" })
    header.refresh()
    await settle()
    fake.take().answer(before)
    await settle()
    expect(mounted.getSnapshot().section!.ownerVersion).toBeLessThan(v2)
    expect(fake.pending).toHaveLength(1)
    fake.take().answer()
    await settle()
    expect(mounted.getSnapshot().section!.ownerVersion).toBe(v2)
  })

  it("re-reads a mounted card when its row changed during the card read", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 1)
    const list = core.view(keys(1))
    watch(list)
    const handle = core.view(card(1))
    watch(handle)
    await settle()
    fake.hold = (read) => isCard(read)
    handle.refresh()
    const before = fake.clock
    fake.edit(TASK, key(1), { title: "x", notes: "body 2" })
    list.refresh()
    await settle()
    fake.take().answer(before)
    await settle()
    expect(handle.getSnapshot().rows[0]).toMatchObject({
      staleFields: ["notes"],
    })
    expect(fake.pending).toHaveLength(1)
    fake.take().answer()
    await settle()
    expect(handle.getSnapshot().rows[0]).toMatchObject({
      values: { notes: "body 2" },
      staleFields: [],
    })
  })

  it("keeps no row values in subsets after close", async () => {
    const { core, fake } = setup()
    seed(fake, 1, 2)
    watch(core.view({ kind: "full", object: TASK, include: ["org"] }))
    await settle()
    const [s] = [...coreInternals(core).registry.subsets()]
    core.close("disposed")
    expect(s!.snapshot).toBeUndefined()
    expect(s!.layout).toEqual([])
    expect(s!.owned.size).toBe(0)
    expect(s!.included.size).toBe(0)
    expect(s!.refViews.size).toBe(0)
  })

  it("never repeats a row revision after its key is dropped", () => {
    const views = createRowViews()
    views.touch(TASK, key(1))
    const first = views.revision(TASK, key(1))
    views.settle(() => false)
    expect(views.revision(TASK, key(1))).toBe(0)
    views.touch(TASK, key(1))
    expect(views.revision(TASK, key(1))).not.toBe(first)
    expect(views.revision(TASK, key(1))).not.toBe(0)
  })

  it("leaves the view in error and no unowned row when applying a read throws", async () => {
    const { core, fake, inspect, log } = setup()
    seed(fake, 1, 2)
    const { ops } = coreInternals(core)
    const put = ops.put.bind(ops)
    let calls = 0
    const spy = vi.spyOn(ops, "put").mockImplementation((...args) => {
      if (++calls === 2) throw new Error("boom")
      return put(...args)
    })
    const handle = core.view(keys(1, 2))
    watch(handle)
    await settle()
    spy.mockRestore()
    expect(handle.getSnapshot()).toMatchObject({
      status: "error",
      error: { code: "command.internal" },
    })
    expect(inspect.rowCount()).toBe(0)
    expect(inspect.violations()).toEqual([])
    expect(log).toContainEqual(
      expect.objectContaining({ kind: "listener-failed" })
    )
  })
})

describe("window-open filter budget with the worst keyset", () => {
  // Спадний порядок: найгірша умова — `before` з не-NULL курсором, 11 вузлів,
  // а зразок курсора з напрямом «після» давав лише 7.
  const orderBy: OrderBy = [{ attribute: "title", direction: "desc" }]

  /** Фільтр глибини `depth` рівно з `count` вузлів: `not`-ланцюг над `or` листків. */
  const where = (count: number, depth: number): Filter => {
    let inner: Filter = {
      or: Array.from({ length: count - depth + 1 }, () => ({
        attribute: "title",
        op: "isNull" as const,
      })),
    }
    for (let level = 0; level < depth - 2; level++) inner = { not: inner }
    return inner
  }

  const open = (filter: Filter) => {
    const { core } = setup()
    core.view({ kind: "full", object: TASK, where: filter, orderBy })
  }
  const refusal = (fn: () => void) => {
    try {
      fn()
    } catch (error) {
      if (error instanceof CommandFailure) return error.error
      throw error
    }
    return undefined
  }

  it("opens a where that leaves room for the worst keyset and refuses one node more", () => {
    const room = FILTER_NODES_MAX - keysetNodesMax(orderBy) - 1
    expect(keysetNodesMax(orderBy)).toBe(11)
    expect(
      refusal(() => open(where(room, FILTER_DEPTH_MAX - 1)))
    ).toBeUndefined()
    expect(refusal(() => open(where(room + 1, FILTER_DEPTH_MAX - 1)))).toEqual({
      code: "command.invalid",
      path: "where",
      pathKind: "structural",
    })
  })

  it("refuses a where of the depth limit once the keyset is added", () => {
    expect(refusal(() => open(where(10, FILTER_DEPTH_MAX)))).toEqual({
      code: "command.invalid",
      path: "where",
      pathKind: "structural",
    })
  })
})

describe("a view of a fixed composition takes the declared key on a re-read with its row (row 20)", () => {
  it("a card that loaded with no slot owns the key once a re-read brings the row", async () => {
    const { core, fake, inspect } = setup()
    seed(fake, 1, 1)
    // Сервер рядка не віддає: завантаження картки «немає», слота ключа в сховищі нема.
    fake.setVisibleScopes([])
    const cardView = core.view(card(1))
    watch(cardView)
    await settle()
    expect(inspect.owners(TASK, key(1))).toBe(0)
    // Рядок знову видно; слот створює ТЧ власника (її читання несе шапку).
    fake.setVisibleScopes(undefined)
    fake.setLines(TASK, key(1), "lines", [
      { ref: key(901), qty: 1, lineNumber: 1 },
    ])
    const other = watch(core.view(section(1)))
    await settle()
    expect(inspect.owners(TASK, key(1))).toBe(1)
    await core.revalidate(TASK, { visibleOnly: false })
    await settle()
    // Те саме правило складу, що й у завантаженні: відповідь несе рядок
    // оголошеного ключа — вигляд бере його у власність і показує рядок.
    expect(inspect.owners(TASK, key(1))).toBe(2)
    expect(cardView.getSnapshot().rows.map((r) => r.state)).not.toContain(
      "removed"
    )
    other.unsubscribe()
  })
})
