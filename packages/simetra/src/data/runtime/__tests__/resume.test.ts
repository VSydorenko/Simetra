import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type {
  DataRequest,
  DataResponse,
  DataTransport,
  SourceAdapter,
} from "simetra/model"
import {
  OBJECTS,
  TASK,
  key,
  seed,
  settle,
} from "../../store/__tests__/core-support"
import {
  createFakeSource,
  type FakeSource,
} from "../../store/testing/fake-source"
import { coreInternals, limitsOf } from "../../store/core"
import { failurePause } from "../../store/subsets"
import { DEFAULT_CORE_LIMITS, type ViewSpec } from "../../store/types"
import { clientCatalog, ok, SERVER_HASH } from "../../__tests__/support"
import { runtimeHandleOf } from "../handle"
import { createDataRuntime, type DataRuntimeOptions } from "../runtime"

/*
 * `resume()`, `suspend()` і відмітка свіжості вигляду (`docs/architecture/client-data.md` «Швидкодія»,
 * «Частота»). Час — підроблений годинник vitest:
 * `performance.now()` рухається разом із ним.
 */

// Пауза після першого збою (`docs/architecture/client-data.md` «Стан цілі», «Пауза збоїв»), від старту невдалої спроби.
const PAUSE = failurePause(1, DEFAULT_CORE_LIMITS.revalidateIntervalMs)

// Повторний `resume()` після вікна злиття (1 с у ядрі) не зливається з першим.
const RESUME_AFTER_COALESCE = 1_000

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const partsOf = (b: DataRequest): { type: string }[] =>
  b.request.type === "read" ? (b.request.items as { type: string }[]) : []
const isVersion = (b: DataRequest) => partsOf(b)[0]?.type === "version"

/** The runtime over a fake server; `fail` makes the next reads fail. */
function setup(options: Partial<DataRuntimeOptions> = {}) {
  const fake: FakeSource = createFakeSource({ objects: OBJECTS })
  seed(fake, 1, 3)
  const calls: DataRequest[] = []
  const wire = {
    fail: false,
    delayMs: 0,
    epoch: null as string | null,
    hold: false,
    held: [] as (() => void)[],
    release() {
      wire.hold = false
      for (const deliver of wire.held.splice(0)) deliver()
    },
  }
  const transport: DataTransport = async (body) => {
    calls.push(body)
    const answer = (value: DataResponse): DataResponse => ({
      ...value,
      serverHash: SERVER_HASH,
    })
    const { request } = body
    if (request.type !== "read") return answer(ok(null))
    const parts = request.items as { type: string }[]
    const queries = parts.filter((part) => part.type === "query")
    const versionValue = {
      snapshotHash: SERVER_HASH,
      objects: Object.fromEntries(OBJECTS.map((o) => [o.id, o.kernelHash])),
    }
    // Запит без читань — лише `version`: ні збій, ні утримання його не чіпають.
    if (queries.length === 0)
      return answer(
        ok({ items: [{ ok: true, value: versionValue }], epoch: null })
      )
    // Епоха відповіді — на мить запиту, як у бази, що відповіла б тоді.
    const epoch = wire.epoch
    if (wire.fail) throw new Error("network down")
    if (wire.hold)
      await new Promise<void>((resolve) => {
        wire.held.push(resolve)
      })
    if (wire.delayMs > 0)
      await new Promise((resolve) => setTimeout(resolve, wire.delayMs))
    const read = await fake.adapter.read(
      queries as unknown as Parameters<SourceAdapter["read"]>[0]
    )
    let next = 0
    const items = parts.map((part) =>
      part.type === "version"
        ? { ok: true, value: versionValue }
        : read.items[next++]!
    )
    return answer(ok({ ...read, epoch, items }))
  }
  const runtime = createDataRuntime({
    catalog: { ...clientCatalog(), objects: [...OBJECTS] },
    transport,
    subject: "user-a",
    log: () => {},
    limits: { readParallel: 8 },
    ...options,
  })
  const core = runtimeHandleOf(runtime).core
  // Читання — частини `query`, версії — частини `version` усіх запитів:
  // збирач кладе їх в один запит, тож запитів менше, ніж частин.
  const count = (type: string) =>
    calls.reduce(
      (n, c) => n + partsOf(c).filter((part) => part.type === type).length,
      0
    )
  const reads = () => count("query")
  const versions = () => count("version")
  return { runtime, core, calls, wire, reads, versions }
}

const card = (n: number): ViewSpec => ({
  kind: "card",
  object: TASK,
  key: key(n),
})
const list: ViewSpec = { kind: "keys", object: TASK, keys: [key(1), key(2)] }

/** A runtime with one list view loaded and visible; counters start at zero. */
async function loaded(options: Partial<DataRuntimeOptions> = {}) {
  const t = setup(options)
  t.core.view(list).subscribe(() => {})
  await settle()
  expect(t.reads()).toBe(1)
  t.calls.length = 0
  return t
}

describe("resume()", () => {
  it("sends nothing before the coalescing limit after an accepted resume", async () => {
    const t = await loaded()
    vi.advanceTimersByTime(20_000)
    t.runtime.resume()
    await settle()
    expect(t.versions()).toBe(1)
    t.calls.length = 0
    vi.advanceTimersByTime(999)
    t.runtime.resume()
    await settle()
    expect(t.calls).toHaveLength(0)
  })

  it("is accepted as a part `version` and a re-read of overdue visible views", async () => {
    const t = await loaded()
    t.core.view(card(3)).subscribe(() => {})
    await settle()
    t.calls.length = 0
    vi.advanceTimersByTime(20_000)
    t.runtime.resume()
    await settle()
    expect(t.versions()).toBe(1)
    expect(t.reads()).toBe(2)
    // Одна звірка — один запит: `version` першою частиною, без хвоста.
    expect(t.calls).toHaveLength(1)
    expect(isVersion(t.calls[0]!)).toBe(true)
  })

  it("counts the coalescing from the accepted call: 1st, 3rd and 5th of five at 600 ms", async () => {
    // Межа частоти 1 мс: перечитування тут не заважає лічити прийняті виклики.
    const t = await loaded({
      limits: { readParallel: 8, resumeMinIntervalMs: 1 },
    })
    for (let i = 0; i < 5; i++) {
      if (i > 0) vi.advanceTimersByTime(600)
      t.runtime.resume()
      await settle()
    }
    expect(t.versions()).toBe(3)
  })

  it("does not re-read a view refreshed a moment ago, and still asks for the version", async () => {
    const t = await loaded()
    vi.advanceTimersByTime(20_000)
    t.runtime.resume()
    await settle()
    t.calls.length = 0
    vi.advanceTimersByTime(2_000)
    t.runtime.resume()
    await settle()
    expect(t.versions()).toBe(1)
    expect(t.reads()).toBe(0)
  })

  // Межа — на віку відмітки: 14 999 мс ще свіжий, 15 000 мс уже прострочений.
  it.each([
    [14_999, 0],
    [15_000, 1],
  ])("a view marked %i ms ago is re-read %i times", async (age, reads) => {
    const t = await loaded()
    vi.advanceTimersByTime(age)
    t.runtime.resume()
    await settle()
    expect(t.reads()).toBe(reads)
  })

  it("re-reads a hydrated view whose reconciliation read failed: it has no mark", async () => {
    const server = setup()
    server.core.view(list).subscribe(() => {})
    await settle()
    const snapshot = server.runtime.dehydrate()
    const t = setup()
    t.runtime.hydrate(snapshot)
    t.core.view(list).subscribe(() => {})
    t.wire.fail = true
    t.runtime.endHydration()
    await settle()
    expect(t.reads()).toBe(1)
    t.wire.fail = false
    t.calls.length = 0
    // Пауза після збою діє й на `resume()`: у ній вигляд не читається.
    vi.advanceTimersByTime(1)
    t.runtime.resume()
    await settle()
    expect(t.reads()).toBe(0)
    vi.advanceTimersByTime(PAUSE)
    t.runtime.resume()
    await settle()
    expect(t.reads()).toBe(1)
  })

  it("does not re-read an invisible view", async () => {
    const t = await loaded()
    t.core.setVisible(list, false)
    vi.advanceTimersByTime(20_000)
    t.runtime.resume()
    await settle()
    expect(t.versions()).toBe(1)
    expect(t.reads()).toBe(0)
  })

  it("sets no mark on a failed read: the next resume re-reads again", async () => {
    const t = await loaded()
    vi.advanceTimersByTime(20_000)
    t.wire.fail = true
    t.runtime.resume()
    await settle()
    expect(t.reads()).toBe(1)
    t.wire.fail = false
    t.calls.length = 0
    // Пауза після збою діє й на `resume()`: у ній вигляд не читається.
    vi.advanceTimersByTime(1_500)
    t.runtime.resume()
    await settle()
    expect(t.reads()).toBe(0)
    vi.advanceTimersByTime(PAUSE)
    t.runtime.resume()
    await settle()
    expect(t.reads()).toBe(1)
  })

  it("sets no mark on a discarded answer: resume does not duplicate the retry in flight", async () => {
    // Відповідь відкинуто (читання почалось до перемикання епохи): він нічого не
    // записав, тож і свіжості не дав.
    const EA = "a".repeat(64)
    const EB = "b".repeat(64)
    vi.spyOn(Math, "random").mockReturnValue(0.99)
    const t = setup()
    t.wire.epoch = EA
    t.core.view(list).subscribe(() => {})
    await settle()
    const subset = coreInternals(t.core).registry.find(list)!
    const marked = subset.targetState.refreshedAt
    vi.advanceTimersByTime(20_000)
    t.wire.hold = true
    t.runtime.resume()
    await settle()
    expect(t.reads()).toBe(2)
    // Інше читання приносить відповідь нової епохи, доки перше тримається.
    t.wire.hold = false
    t.wire.epoch = EB
    t.core.view(card(3)).subscribe(() => {})
    await settle()
    t.wire.release()
    // Повтор відкинутого читання теж тримається: він не ставить відмітки.
    t.wire.hold = true
    await settle()
    // Відкинуте читання повторюється після паузи: це доводить відкидання.
    t.calls.length = 0
    await vi.advanceTimersByTimeAsync(1_500)
    expect(t.reads()).toBe(1)
    // Відкинута відповідь відмітки не дала.
    expect(marked).toBeDefined()
    expect(subset.targetState.refreshedAt).toBe(marked)
    // Повтор у польоті: `resume()` вигляд у польоті не бере (`client-data.md` «Життєвий цикл», «Single-flight»), тож
    // дубля читання немає.
    t.calls.length = 0
    vi.advanceTimersByTime(RESUME_AFTER_COALESCE)
    t.runtime.resume()
    await settle()
    expect(t.reads()).toBe(0)
  })

  it("takes the first-load mark at its start, not at its settling", async () => {
    const t = setup()
    t.wire.delayMs = 10_000
    t.core.view(list).subscribe(() => {})
    await vi.advanceTimersByTimeAsync(10_000)
    t.wire.delayMs = 0
    expect(t.reads()).toBe(1)
    t.calls.length = 0
    vi.advanceTimersByTime(5_000)
    t.runtime.resume()
    await settle()
    expect(t.reads()).toBe(1)
  })

  it("takes the mark at the start of the read, not at its settling", async () => {
    // Запис, що з'явився під час читання, міг не потрапити в нього: свіжість
    // рахується від старту, тож межа не обіцяє більшого.
    const t = await loaded()
    vi.advanceTimersByTime(20_000)
    t.wire.delayMs = 10_000
    t.runtime.resume()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(t.reads()).toBe(1)
    t.wire.delayMs = 0
    t.calls.length = 0
    await vi.advanceTimersByTimeAsync(5_000)
    t.runtime.resume()
    await settle()
    expect(t.reads()).toBe(1)
  })

  it("sends no read of a stale-client object", async () => {
    const t = await loaded()
    t.core.staleClient(TASK)
    await settle()
    t.calls.length = 0
    vi.advanceTimersByTime(20_000)
    t.runtime.resume()
    await settle()
    expect(t.reads()).toBe(0)
  })

  it("leaves the views of a stale-client object stale, not in error", async () => {
    const t = await loaded()
    t.core.staleClient(TASK)
    await settle()
    vi.advanceTimersByTime(20_000)
    t.runtime.resume()
    await settle()
    const snap = t.core.view(list).getSnapshot()
    expect(snap.isStale).toBe(true)
    expect(snap.status).not.toBe("error")
    expect(snap.error).toBeUndefined()
  })

  it("does nothing after dispose()", async () => {
    const t = await loaded()
    t.runtime.dispose()
    vi.advanceTimersByTime(20_000)
    t.runtime.resume()
    t.runtime.suspend()
    await settle()
    expect(t.calls).toHaveLength(0)
  })
})

describe("suspend() and the visible option", () => {
  it("are idempotent and add no timer", async () => {
    const t = await loaded()
    const timers = vi.getTimerCount()
    t.runtime.suspend()
    t.runtime.suspend()
    expect(t.runtime.visible).toBe(false)
    t.runtime.resume()
    t.runtime.resume()
    await settle()
    expect(t.runtime.visible).toBe(true)
    expect(vi.getTimerCount()).toBe(timers)
    expect(t.calls.filter(isVersion)).toHaveLength(1)
  })

  it("starts as options.visible says and sends nothing by itself", async () => {
    const t = setup({ visible: false })
    expect(t.runtime.visible).toBe(false)
    t.runtime.suspend()
    await settle()
    expect(t.calls).toHaveLength(0)
  })

  it("does not quench the reconciliation after hydration when visible: false", async () => {
    const source = setup()
    source.core.view(list).subscribe(() => {})
    await settle()
    const snapshot = source.runtime.dehydrate()
    const t = setup({ visible: false })
    t.runtime.hydrate(snapshot)
    t.core.view(list).subscribe(() => {})
    t.runtime.endHydration()
    await settle()
    expect(t.versions()).toBe(1)
    expect(t.reads()).toBe(1)
  })
})

describe("limits.resumeMinIntervalMs", () => {
  it("defaults to 15 s but not above revalidateIntervalMs", () => {
    expect(limitsOf(undefined).resumeMinIntervalMs).toBe(15_000)
    expect(limitsOf({ revalidateIntervalMs: 5_000 }).resumeMinIntervalMs).toBe(
      5_000
    )
    expect(limitsOf({ revalidateIntervalMs: 1 }).resumeMinIntervalMs).toBe(1)
  })

  it.each([
    ["zero", { resumeMinIntervalMs: 0 }, "data.limit-invalid"],
    ["negative", { resumeMinIntervalMs: -1 }, "data.limit-invalid"],
    ["a fraction", { resumeMinIntervalMs: 1.5 }, "data.limit-invalid"],
    [
      "above revalidateIntervalMs",
      { resumeMinIntervalMs: 2_000, revalidateIntervalMs: 1_000 },
      "data.limit-order",
    ],
    [
      "above the default interval",
      { resumeMinIntervalMs: 60_001 },
      "data.limit-order",
    ],
  ])("refuses %s with its code", (_, limits, code) => {
    expect(() => limitsOf(limits)).toThrow(expect.objectContaining({ code }))
  })

  it("takes an explicit value up to the interval", () => {
    expect(
      limitsOf({ resumeMinIntervalMs: 1_000, revalidateIntervalMs: 1_000 })
        .resumeMinIntervalMs
    ).toBe(1_000)
  })
})
