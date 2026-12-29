// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react"
import { createElement, StrictMode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { catalogRights } from "../../../model/runtime/__tests__/entries"
import { createRuntimeHolder } from "../../runtime/holder"
import { runtimeHandleOf } from "../../runtime/handle"
import type { DataRuntime } from "../../runtime/runtime"
import { inspectCore } from "../../store/core"
import { REJOIN_JITTER_MS } from "../../store/receiver"
import {
  OBJECTS,
  ORG,
  S,
  TASK,
  key,
  seed,
  settle,
  taskValues,
} from "../../store/__tests__/core-support"
import { createFakeSource } from "../../store/testing/fake-source"
import { serverEvents } from "../../store/testing/server-events"
import {
  createTestRuntime,
  readGrant,
  testCatalog,
} from "../../store/testing/test-runtime"
import {
  DataRuntimeProvider,
  useRows,
  useTargets,
  type UseTargetsInput,
} from "../index"

// Хук над справжнім ядром. Оракул — те, що показав би підпис: назва рядка,
// `null` чи «читається», у кожному кадрі, а не лише в останньому.

const runtimes: DataRuntime[] = []
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})
const flush = () => act(async () => void (await settle(2_000)))

const RIGHTS = OBJECTS.map((o) => ({ ...o, rights: catalogRights() }))
const OTHER = "00000000-0000-4000-8000-0000000000b2"
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => key(from + i))

function mount(
  first: readonly UseTargetsInput[],
  {
    rows = 10,
    denied = false,
    runtime = true,
    strict = false,
    twin = false,
  }: {
    rows?: number
    denied?: boolean
    runtime?: boolean
    strict?: boolean
    /** Поруч другий хост тих самих цілей. */
    twin?: boolean
  } = {}
) {
  const fake = createFakeSource({ objects: RIGHTS, epoch: "e".repeat(64) })
  seed(fake, 1, rows)
  fake.insert(ORG, { ref: S })
  // Рядок іншого скоупу: права на нього можна забрати окремо.
  fake.insert(TASK, taskValues(900, { org: OTHER, title: "other" }))
  const grant = readGrant(RIGHTS)
  fake.rightsSnapshot = {
    ...grant,
    scopeSets: [...grant.scopeSets, { ...grant.scopeSets[0]!, scope: OTHER }],
    rights: [
      ...grant.rights,
      ...grant.rights.map((r) => ({ ...r, scope: OTHER })),
    ],
  }
  fake.rightsVersion = "1".repeat(64)
  if (denied) {
    fake.rightsSnapshot = { ...readGrant(RIGHTS), scopeSets: [], rights: [] }
    fake.rightsVersion = "2".repeat(64)
  }
  const made = createTestRuntime({ fake, catalog: testCatalog(RIGHTS) })
  runtimes.push(made.runtime)
  const holder = createRuntimeHolder(runtime ? made.runtime : undefined)
  const frames: Record<string, string | null>[] = []
  const Probe = ({ input }: { input: readonly UseTargetsInput[] }) => {
    const targetOf = useTargets(input)
    frames.push(
      Object.fromEntries(
        input.flatMap(({ object, keys }) =>
          keys.map((k) => {
            const row = targetOf(object, k)
            return [
              k,
              row === null || row === "reading"
                ? row
                : "values" in row
                  ? String(row.values.title ?? row.key)
                  : row.state,
            ]
          })
        )
      )
    )
    return null
  }
  const Twin = ({ input }: { input: readonly UseTargetsInput[] }) => {
    useTargets(input)
    return null
  }
  /** Список вибору поруч: тримає ті самі рядки, доки відкритий. */
  const Picker = () => {
    useRows({ object: TASK, residency: "window" })
    return null
  }
  const tree = (input: readonly UseTargetsInput[], picker: boolean) => {
    const body = createElement(
      DataRuntimeProvider,
      { holder },
      createElement(Probe, { key: "probe", input }),
      twin ? createElement(Twin, { key: "twin", input }) : null,
      picker ? createElement(Picker, { key: "picker" }) : null
    )
    return strict ? createElement(StrictMode, null, body) : body
  }
  const view = render(tree(first, false))
  const { core } = runtimeHandleOf(made.runtime)
  return {
    fake,
    holder,
    runtime: made.runtime,
    events: serverEvents(made.runtime),
    last: () => frames.at(-1)!,
    /** Кадри, яких ще не було, коли покликали `run`. */
    async framesOf(run: () => unknown) {
      const from = frames.length
      await run()
      return frames.slice(from)
    },
    show: (input: readonly UseTargetsInput[], picker = false) =>
      view.rerender(tree(input, picker)),
    unmount: () => view.unmount(),
    views: () =>
      inspectCore(core)
        .sync()
        .filter((s) => s.target.kind === "view").length,
    reads: () => fake.requestParts.length,
  }
}
const tasks = (...keys: string[]) => [{ object: TASK, keys }]

describe("useTargets", () => {
  it("300 рядків — один вигляд: до відповіді «читається», далі всі назви", async () => {
    const o = mount(tasks(...range(1, 300)), { rows: 300 })
    expect(new Set(Object.values(o.last()))).toEqual(new Set(["reading"]))
    await flush()
    expect(Object.values(o.last())).toEqual(
      Array.from({ length: 300 }, (_, i) => `t${i + 1}`)
    )
    expect(o.views()).toBe(1)
  })

  it("різні об'єкти — один виклик; порожній набір і повторений об'єкт вигляду не додають", async () => {
    const o = mount([
      { object: TASK, keys: [key(1)] },
      { object: ORG, keys: [S] },
      { object: TASK, keys: [key(2)] },
      { object: ORG, keys: [] },
    ])
    await flush()
    expect(o.last()).toEqual({ [key(1)]: "t1", [key(2)]: "t2", [S]: S })
    expect(o.views()).toBe(2)
    o.show([])
    await flush()
    const empty = mount([{ object: TASK, keys: [] }])
    await flush()
    expect(empty.views()).toBe(0)
  })

  it("інший порядок і повтори ключів — той самий вигляд, без читання", async () => {
    const o = mount(tasks(key(1), key(2)))
    await flush()
    const reads = o.reads()
    o.show(tasks(key(2), key(1), key(2)))
    await flush()
    expect(o.last()).toEqual({ [key(1)]: "t1", [key(2)]: "t2" })
    expect([o.reads(), o.views()]).toEqual([reads, 1])
  })

  it("ключа без рядка немає: `null`, і перечитування його не блимає", async () => {
    const o = mount(tasks(key(1), key(99)))
    await flush()
    expect(o.last()[key(1)]).toBe("t1")
    expect([null, "removed"]).toContain(o.last()[key(99)])
    const seen = await o.framesOf(() =>
      act(() => o.events.foreignChange(TASK, key(1), { title: "renamed" }))
    )
    expect(o.last()[key(1)]).toBe("renamed")
    for (const frame of seen) expect(frame[key(99)]).not.toBe("reading")
  })

  it("набір змінили: прочитані назви стоять у кожному кадрі, новий ключ читається", async () => {
    const o = mount(tasks(key(1), key(2)))
    await flush()
    const seen = await o.framesOf(async () => {
      o.show(tasks(key(1), key(2), key(3)))
      expect(o.last()[key(3)]).toBe("reading")
      expect(o.views()).toBe(2)
      await flush()
    })
    for (const frame of seen)
      expect(frame).toMatchObject({ [key(1)]: "t1", [key(2)]: "t2" })
    expect(o.last()[key(3)]).toBe("t3")
  })

  it("набір змінюють швидше, ніж сервер відповідає: чинний лишається, доки не прочитано останній", async () => {
    const o = mount(tasks(key(1)))
    await flush()
    o.fake.hold = () => true
    const seen = await o.framesOf(async () => {
      for (const n of [2, 3, 4]) {
        o.show(tasks(...range(1, n)))
        await flush()
      }
      await act(() => o.events.release())
      await flush()
    })
    for (const frame of seen) expect(frame[key(1)]).toBe("t1")
    expect(Object.values(o.last())).toEqual(["t1", "t2", "t3", "t4"])
  })

  it("цілі двох об'єктів у польоті, прочитано один: чинний набір другого лишається", async () => {
    const o = mount([...tasks(key(1)), { object: ORG, keys: [] }])
    await flush()
    o.fake.hold = (read) => read.object === TASK
    const seen = await o.framesOf(async () => {
      // Двома запитами: один запит тримав би й відповідь про інший об'єкт.
      o.show([...tasks(key(1), key(2)), { object: ORG, keys: [] }])
      await flush()
      o.show([...tasks(key(1), key(2)), { object: ORG, keys: [S] }])
      await flush()
    })
    expect(o.last()).toEqual({ [key(1)]: "t1", [key(2)]: "reading", [S]: S })
    for (const frame of seen) expect(frame[key(1)]).toBe("t1")
  })

  it("рядок забраного скоупу — `null`; перечитування решти його не блимає", async () => {
    const o = mount(tasks(key(1), key(900)))
    await flush()
    expect(o.last()).toEqual({ [key(1)]: "t1", [key(900)]: "other" })
    // Права лишились тільки на свій скоуп.
    o.fake.rightsSnapshot = readGrant(RIGHTS)
    await act(() => o.events.rightsNarrowed())
    await flush()
    expect(o.last()).toEqual({ [key(1)]: "t1", [key(900)]: null })
    const seen = await o.framesOf(async () => {
      await act(async () => {
        await o.events.channelLost(TASK)
        o.fake.edit(TASK, key(1), { title: "new" })
        await o.events.channelRejoined(TASK)
      })
      await flush()
    })
    expect(seen.at(-1)).toEqual({ [key(1)]: "new", [key(900)]: null })
    for (const frame of seen) expect(frame).toMatchObject({ [key(900)]: null })
  })

  it("читання нового набору впало: прочитані назви лишаються, новий ключ — `null`", async () => {
    const o = mount(tasks(key(1)))
    await flush()
    o.fake.hold = () => true
    o.show(tasks(key(1), key(2)))
    await flush()
    await act(async () => {
      o.fake.take().fail("command.unavailable")
      await settle()
    })
    expect(o.last()).toEqual({ [key(1)]: "t1", [key(2)]: null })
  })

  it("щойно вибраний рядок має назву в першому ж кадрі й тримає її, хоч читання довге, а список закрито", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const o = mount(tasks(key(1)))
    await flush()
    o.show(tasks(key(1)), true)
    await flush()
    o.fake.hold = () => true
    const seen = await o.framesOf(async () => {
      o.show(tasks(key(1), key(2)))
      // Довше за `releaseDelayMs`: сховище вже відпустило рядки списку.
      await act(() => vi.advanceTimersByTimeAsync(3_000))
      o.show(tasks(key(1), key(2)))
    })
    expect(seen.length).toBeGreaterThan(1)
    for (const frame of seen)
      expect(frame).toEqual({ [key(1)]: "t1", [key(2)]: "t2" })
    await act(() => o.events.release())
    expect(o.last()).toEqual({ [key(1)]: "t1", [key(2)]: "t2" })
  })

  it("доступ забрали, доки читається новий набір: ні чинний, ні щойно вибраний рядок не видно в жодному кадрі", async () => {
    const o = mount(tasks(key(1)))
    await flush()
    o.show(tasks(key(1)), true)
    await flush()
    o.fake.hold = () => true
    o.show(tasks(key(1), key(2)))
    // Читання пішло окремим запитом: права сервер відповідає, не чекаючи його.
    await flush()
    expect(o.last()).toEqual({ [key(1)]: "t1", [key(2)]: "t2" })
    const seen = await o.framesOf(async () => {
      await act(() => o.events.accessLost())
      await flush()
    })
    expect(seen.length).toBeGreaterThan(0)
    for (const frame of seen)
      for (const shown of Object.values(frame))
        expect(shown).not.toMatch(/^t\d/)
  })

  it("права звузили: рядки сховано, доки їх не підтверджено, і в чинному, і в щойно вибраному", async () => {
    const o = mount(tasks(key(1)))
    await flush()
    o.show(tasks(key(1)), true)
    await flush()
    o.fake.hold = () => true
    o.show(tasks(key(1), key(2)))
    await flush()
    await act(() => o.events.rightsNarrowed({ hold: true }))
    await flush()
    expect(o.last()).toEqual({ [key(1)]: "hidden", [key(2)]: "hidden" })
  })

  it("читати об'єкт не можна: `null`, а не вічне «читається»", async () => {
    const o = mount(tasks(key(1)), { denied: true })
    expect(o.last()).toEqual({ [key(1)]: "reading" })
    await flush()
    expect(["removed", null]).toContain(o.last()[key(1)])
  })

  it("рантайму ще немає — читається; закрито — `null` у тому самому кадрі", async () => {
    const o = mount(tasks(key(1)), { runtime: false })
    expect(o.last()).toEqual({ [key(1)]: "reading" })
    act(() => o.holder.replace(o.runtime))
    await flush()
    expect(o.last()).toEqual({ [key(1)]: "t1" })
    const seen = await o.framesOf(() =>
      act(() => o.holder.replace(undefined, "signed-out"))
    )
    for (const frame of seen) expect(frame).toEqual({ [key(1)]: null })
    expect(seen.length).toBeGreaterThan(0)
  })
})

// Склад `keys`-вигляду береже список, який людина бачить; у цілей його не видно.
describe("useTargets — рядок, що з'явився пізніше", () => {
  beforeEach(() => void vi.useFakeTimers({ shouldAdvanceTime: true }))
  /** Наступна хвиля перечитування йде не раніше ніж за `REJOIN_JITTER_MS`. */
  const nextWave = () =>
    act(() => vi.advanceTimersByTimeAsync(REJOIN_JITTER_MS + 100))
  /** Системне перечитування виглядів об'єкта: воно й бачить новий рядок. */
  const reread = async (o: ReturnType<typeof mount>, object = TASK) => {
    await act(async () => {
      await o.events.channelLost(object)
      await o.events.channelRejoined(object)
    })
    await flush()
    await nextWave()
  }
  /** Перечитування проходить, а читання, яке воно спричинило, стоїть. */
  const rereadAndHold = async (o: ReturnType<typeof mount>) => {
    let reads = 0
    await act(async () => {
      await o.events.channelLost(TASK)
      o.fake.hold = () => reads++ > 0
      await o.events.channelRejoined(TASK)
    })
    await flush()
    expect(reads).toBe(2)
  }
  const late = (o: ReturnType<typeof mount>) =>
    o.fake.insert(TASK, taskValues(50, { title: "late" }))

  it.each([false, true])(
    "дістає назву, одним читанням; решта не блимає (StrictMode: %s)",
    async (strict) => {
      const o = mount(tasks(key(1), key(50), key(99)), { strict })
      await flush()
      const before = o.reads()
      await reread(o)
      const wave = o.reads() - before
      expect(o.last()).toEqual({
        [key(1)]: "t1",
        [key(50)]: null,
        [key(99)]: null,
      })
      late(o)
      const from = o.reads()
      const seen = await o.framesOf(() => reread(o))
      expect(o.last()).toEqual({
        [key(1)]: "t1",
        [key(50)]: "late",
        [key(99)]: null,
      })
      expect(o.reads() - from).toBe(wave + 1)
      expect(seen.length).toBeGreaterThan(1)
      for (const frame of seen) {
        expect(frame).toMatchObject({ [key(1)]: "t1", [key(99)]: null })
        expect(frame[key(50)]).not.toBe("reading")
      }
    }
  )

  it("рядок другого об'єкта дістає назву так само", async () => {
    const o = mount([
      { object: ORG, keys: [S] },
      { object: TASK, keys: [key(1), key(50)] },
    ])
    await flush()
    late(o)
    await reread(o)
    expect(o.last()).toEqual({ [S]: S, [key(1)]: "t1", [key(50)]: "late" })
  })

  it("два хости з тими самими цілями — одне читання", async () => {
    const o = mount(tasks(key(1), key(50)), { twin: true })
    await flush()
    const before = o.reads()
    await reread(o)
    const wave = o.reads() - before
    late(o)
    const from = o.reads()
    await reread(o)
    expect(o.last()[key(50)]).toBe("late")
    expect(o.reads() - from).toBe(wave + 1)
  })

  it("сервер рядка вже не віддає: одне читання, далі тиша до нового сигналу", async () => {
    const o = mount(tasks(key(1), key(50)))
    await flush()
    late(o)
    await rereadAndHold(o)
    // Рядок бачило лише перечитування: до читання набору його вже немає.
    o.fake.remove(TASK, key(50))
    await act(() => o.events.release())
    await flush()
    expect(o.last()).toEqual({ [key(1)]: "t1", [key(50)]: null })
    const quiet = o.reads()
    for (let i = 0; i < 5; i++) {
      o.show(tasks(key(1), key(50)))
      await flush()
    }
    expect(o.reads()).toBe(quiet)
  })

  it("читання нового рядка впало: читань не ллється, а назва приходить, коли ядро прочитає вигляд знову", async () => {
    const o = mount(tasks(key(1), key(50)))
    await flush()
    late(o)
    await rereadAndHold(o)
    const seen = await o.framesOf(() =>
      act(async () => {
        o.fake.take().fail("command.unavailable")
        await settle()
      })
    )
    expect(seen.length).toBeGreaterThan(0)
    expect(o.last()).toEqual({ [key(1)]: "t1", [key(50)]: null })
    const failed = o.reads()
    for (let i = 0; i < 5; i++) {
      o.show(tasks(key(1), key(50)))
      await flush()
    }
    expect(o.reads()).toBe(failed)
    await act(() => o.events.release())
    // Пауза ядра після збою.
    await act(() => vi.advanceTimersByTimeAsync(10_000))
    await flush()
    expect(o.last()).toEqual({ [key(1)]: "t1", [key(50)]: "late" })
  })

  it("розмонтовано, доки читається новий рядок: виглядів і читань більше немає", async () => {
    const o = mount(tasks(key(1), key(50)))
    await flush()
    late(o)
    await rereadAndHold(o)
    const reads = o.reads()
    o.unmount()
    await act(() => o.events.release())
    await act(() => vi.advanceTimersByTimeAsync(3_000))
    expect([o.views(), o.reads()]).toEqual([0, reads])
  })

  it("доступ до одного рядка забрали й повернули: назва на місці", async () => {
    const o = mount(tasks(key(1), key(2)))
    await flush()
    // Сервер рядка більше не віддає, сигналу про нього немає.
    o.fake.remove(TASK, key(2))
    await reread(o)
    expect(o.last()).toEqual({ [key(1)]: "t1", [key(2)]: "removed" })
    o.fake.insert(TASK, taskValues(2))
    await reread(o)
    expect(o.last()).toEqual({ [key(1)]: "t1", [key(2)]: "t2" })
  })

  it("доступ до всього забрали й повернули: назви на місці", async () => {
    const o = mount(tasks(key(1), key(900)))
    await flush()
    let back: () => Promise<void> = async () => {}
    await act(async () => void (back = await o.events.accessLost()))
    await flush()
    for (const shown of Object.values(o.last()))
      expect(String(shown)).not.toMatch(/t1|other/)
    await act(() => back())
    await flush()
    expect(o.last()).toEqual({ [key(1)]: "t1", [key(900)]: "other" })
  })

  it("один скоуп забрали й повернули: його назва на місці, сусідня не блимає", async () => {
    const o = mount(tasks(key(1), key(900)))
    await flush()
    const all = o.fake.rightsSnapshot
    o.fake.rightsSnapshot = readGrant(RIGHTS)
    await act(() => o.events.rightsNarrowed())
    await flush()
    expect(o.last()).toEqual({ [key(1)]: "t1", [key(900)]: null })
    o.fake.rightsSnapshot = all
    await act(() => o.events.rightsNarrowed())
    await flush()
    expect(o.last()).toEqual({ [key(1)]: "t1", [key(900)]: "other" })
  })
})
