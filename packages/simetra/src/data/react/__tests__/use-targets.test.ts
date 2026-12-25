// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { catalogRights } from "../../../model/runtime/__tests__/entries"
import { createRuntimeHolder } from "../../runtime/holder"
import { runtimeHandleOf } from "../../runtime/handle"
import type { DataRuntime } from "../../runtime/runtime"
import { inspectCore } from "../../store/core"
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
  }: { rows?: number; denied?: boolean; runtime?: boolean } = {}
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
  /** Список вибору поруч: тримає ті самі рядки, доки відкритий. */
  const Picker = () => {
    useRows({ object: TASK, residency: "window" })
    return null
  }
  const tree = (input: readonly UseTargetsInput[], picker: boolean) =>
    createElement(
      DataRuntimeProvider,
      { holder },
      createElement(Probe, { key: "probe", input }),
      picker ? createElement(Picker, { key: "picker" }) : null
    )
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
        await o.events.channelRejoined(TASK)
      })
      await flush()
    })
    expect(seen.length).toBeGreaterThan(0)
    for (const frame of seen)
      expect(frame).toEqual({ [key(1)]: "t1", [key(900)]: null })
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
