// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react"
import {
  Component,
  StrictMode,
  Suspense,
  createElement,
  startTransition,
  use,
  useLayoutEffect,
  type ReactNode,
} from "react"
import { renderToString } from "react-dom/server"
import { hydrateRoot } from "react-dom/client"
import {
  frozenValues,
  type DataTransport,
  type RightsRow,
  type RightsSnapshot,
  type SourceAdapter,
} from "simetra/model"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  SCOPE_KIND_ID,
  catalogEntry,
  catalogEntryAttribute,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import { SUBJECT, clientCatalog, ok } from "../../__tests__/support"
import { writerOf } from "../../data-writer"
import { DataError } from "../../errors"
import { runtimeHandleOf } from "../../runtime/handle"
import { coreInternals } from "../../store/core"
import { createRuntimeHolder, type RuntimeHolder } from "../../runtime/holder"
import { createDataRuntime, type DataRuntime } from "../../runtime/runtime"
import {
  bigTask,
  OBJECTS,
  TASK,
  isCard,
  isSection,
  key,
  readsOf,
  S,
  seed,
  settle,
  task,
  taskValues,
} from "../../store/__tests__/core-support"
import {
  DEAL,
  DEAL_OBJECTS,
  addClient,
  addDeal,
  byClient,
} from "../../store/__tests__/foreign-support"
import { createFakeSignalTransport } from "../../store/testing/fake-signal-transport"
import { createFakeSource } from "../../store/testing/fake-source"
import { DEFAULT_CORE_LIMITS, type RowView } from "../../store/types"
import {
  DataRuntimeProvider,
  useCan,
  useCanEach,
  useLiveUpdatesLost,
  useRow,
  useMutation,
  useRows,
  useRowsEach,
  useFormCodeLog,
  useWriter,
  type Mutation,
  type UseRowResult,
  type UseRowsResult,
} from "../index"

const BIG = 9007199254740993n
// Хуки тестуються над справжнім рантаймом і фейковим сервером: перевіряється
// публічний шлях `createDataRuntime` → тримач → хук, без підміни ядра.

const runtimes: DataRuntime[] = []

function makeRuntime(
  options: {
    residency?: Record<string, "full" | "window">
    limits?: { revalidateIntervalMs: number }
    objects?: typeof OBJECTS
    transport?: DataTransport
    rightsSnapshot?: boolean
    /** The object read through the fake. */
    object?: string
  } = {}
) {
  const {
    objects = OBJECTS,
    object = TASK,
    transport,
    rightsSnapshot = false,
    ...runtimeOptions
  } = options
  const fake = createFakeSource({ objects })
  const runtime = createDataRuntime({
    catalog: {
      ...clientCatalog(),
      objects,
      ...(rightsSnapshot ? { rightsSnapshot: true } : {}),
    },
    transport: transport ?? (() => Promise.reject(new Error("unused"))),
    subject: SUBJECT,
    log: () => {},
    sources: { override: { [object]: () => fake.adapter } },
    ...runtimeOptions,
  })
  runtimes.push(runtime)
  return { fake, runtime, core: runtimeHandleOf(runtime).core }
}

afterEach(() => {
  cleanup()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})

const flush = () => act(async () => void (await settle()))

/** Рендерить хук під провайдером і складає кожен кадр його результату. */
function mount<T>(
  holder: RuntimeHolder,
  useIt: () => T,
  options: { strict?: boolean } = {}
) {
  const frames: T[] = []
  const Probe = () => {
    frames.push(useIt())
    return null
  }
  const tree = () => {
    const inner = createElement(DataRuntimeProvider, {
      holder,
      children: createElement(Probe),
    })
    return options.strict === true
      ? createElement(StrictMode, null, inner)
      : inner
  }
  const view = render(tree())
  return {
    frames,
    last: () => frames[frames.length - 1]!,
    rerender: () => view.rerender(tree()),
    unmount: () => view.unmount(),
  }
}

/**
 * Транспорт, що відповідає лише на `version`: kernelHash задачі дає тест,
 * тож інший хеш ставить об'єкту позначку stale-client (
 * `docs/architecture/client-data.md` «Звірка сумісності й контракт сесії»).
 */
const versionTransport =
  (kernelOfTask: () => string): DataTransport =>
  () =>
    Promise.resolve({
      ok: true,
      serverHash: "server-hash",
      value: {
        epoch: null,
        items: [
          {
            ok: true,
            value: {
              snapshotHash: "server-hash",
              objects: Object.fromEntries(
                OBJECTS.map((o) => [
                  o.id,
                  o.id === OBJECTS[0]!.id ? kernelOfTask() : o.kernelHash,
                ])
              ),
            },
          },
        ],
      },
    })

const rowsOf = (result: UseRowsResult) =>
  result.rows.map((r) => ("values" in r ? r.values.title : undefined))

describe("runtime holder", () => {
  it("replaces the runtime, disposes the previous and notifies", () => {
    const a = makeRuntime().runtime
    const b = makeRuntime().runtime
    const holder = createRuntimeHolder(a)
    let calls = 0
    const off = holder.subscribe(() => calls++)
    expect(holder.current()).toBe(a)
    holder.replace(b)
    expect(a.disposed).toBe(true)
    expect(holder.current()).toBe(b)
    expect(holder.closed()).toBeUndefined()
    holder.replace(undefined, "subject-changed")
    expect(b.disposed).toBe(true)
    expect(holder.current()).toBeUndefined()
    expect(holder.closed()).toBe("subject-changed")
    off()
    holder.replace(undefined)
    expect(calls).toBe(2)
  })
})

describe("useFormCodeLog", () => {
  it("one function while the runtime is; without a runtime it writes nothing", () => {
    const holder = createRuntimeHolder(makeRuntime().runtime)
    const view = mount(holder, () => useFormCodeLog())
    const first = view.last()
    act(() => view.rerender())
    expect(view.last()).toBe(first)
    act(() => holder.replace(undefined, "signed-out"))
    expect(view.last()).not.toBe(first)
    view.last()({ object: TASK, phase: "load", error: new Error("x") })
  })
})

describe("useWriter", () => {
  it("gives the writer of the held runtime, and of the new one after replace", async () => {
    const a = makeRuntime().runtime
    const b = makeRuntime().runtime
    const holder = createRuntimeHolder(a)
    const view = mount(holder, () => useWriter())
    expect(view.last()).toBe(writerOf(a))
    act(() => holder.replace(b))
    expect(view.last()).toBe(writerOf(b))
    expect(view.last()).not.toBe(writerOf(a))
    act(() => holder.replace(undefined, "signed-out"))
    // Без рантайму мутація осідає причиною закриття й нікуди не йде:
    // `run` не пішов — `not_applied`.
    const mutation = view
      .last()
      .update(TASK, key(1), {}, { expectedVersion: 1 })
    const refused = {
      ok: false,
      error: {
        code: "command.unavailable",
        reason: "disposed",
        fate: "not_applied",
      },
    }
    expect(await mutation.settled).toEqual(refused)
    expect(await view.last().create(TASK, { title: "x" }).settled).toEqual(
      refused
    )
    expect(
      await view.last().markDeletion(TASK, key(1), true, { expectedVersion: 1 })
        .settled
    ).toEqual(refused)
    expect(
      await view.last().writeRecords("InformationRegister.Rates", []).settled
    ).toEqual(refused)
    // `perform` без каталогу: закрита мутація на ціль, масив для вибору.
    const closed = refused
    const row = { key: key(1), expectedVersion: 1 }
    expect(
      await view.last().perform(TASK, "update", row, { values: {} }).settled
    ).toEqual(closed)
    const selection = view.last().perform(TASK, "markDeletion", [row, row], {
      mark: true,
    })
    expect(selection).toHaveLength(2)
    expect(await Promise.all(selection.map((m) => m.settled))).toEqual([
      closed,
      closed,
    ])
    expect(view.last().perform(TASK, "markDeletion", [])).toEqual([])
    // Каталогу без рантайму немає: початкових значень теж.
    expect(view.last().defaults(TASK)).toEqual({})
  })
})

describe("useMutation", () => {
  it("reads the status from the journal frame by frame, actions included", async () => {
    const { runtime } = makeRuntime()
    const holder = createRuntimeHolder(runtime)
    const mutation = writerOf(runtime).update(
      TASK,
      key(1),
      { title: "x" },
      { expectedVersion: 1 }
    )
    const view = mount(holder, () => useMutation(mutation))
    expect(view.last()).toEqual({ id: mutation.id, state: "pending" })
    await flush()
    const unknown = view.last()
    expect(unknown).toMatchObject({
      id: mutation.id,
      state: "unknown",
      error: { code: "command.unavailable" },
    })
    if (unknown?.state !== "unknown") throw new Error("not unknown")
    act(() => void unknown.dismiss())
    expect(view.last()).toMatchObject({
      state: "settled",
      result: { ok: false, error: { code: "command.unavailable" } },
    })
  })

  it("a mutation of a holder without a runtime: refused with dismiss only, no state of the host", () => {
    const holder = createRuntimeHolder(undefined)
    const writer = mount(holder, () => useWriter()).last()
    const mutation = writer.update(TASK, key(1), {}, { expectedVersion: 1 })
    const view = mount(holder, () => useMutation(mutation))
    const refused = view.last()
    expect(refused).toMatchObject({
      state: "refused",
      error: { code: "command.unavailable", reason: "disposed" },
    })
    if (refused?.state !== "refused") throw new Error("not refused")
    act(() => void refused.dismiss())
    expect(view.last()).toMatchObject({ state: "settled" })
  })

  it("no mutation — undefined; an object no data writer made — DataError data.not-a-mutation", () => {
    const holder = createRuntimeHolder(undefined)
    expect(mount(holder, () => useMutation(undefined)).last()).toBeUndefined()
    const foreign: Mutation = {
      id: "m0",
      settled: Promise.resolve({
        ok: true,
        key: undefined,
        rows: [],
        writtenVersions: [],
        versionEpoch: undefined,
      }),
    }
    const quiet = console.error
    console.error = () => {}
    let thrown: unknown
    try {
      mount(holder, () => useMutation(foreign))
    } catch (error) {
      thrown = error
    } finally {
      console.error = quiet
    }
    expect(thrown).toBeInstanceOf(DataError)
    expect((thrown as DataError).code).toBe("data.not-a-mutation")
  })
})

describe("hooks without a provider", () => {
  it("throws an Error", () => {
    const Bare = () => {
      useRows({ object: TASK })
      return null
    }
    const quiet = console.error
    console.error = () => {}
    try {
      expect(() => render(createElement(Bare))).toThrow(Error)
    } finally {
      console.error = quiet
    }
  })
})

describe("useRows", () => {
  it("loads a window and keeps the result while the view is unchanged", async () => {
    const { fake, runtime } = makeRuntime()
    seed(fake, 1, 3)
    const holder = createRuntimeHolder(runtime)
    const view = mount(holder, () => useRows({ object: TASK }))
    expect(view.last().status).toBe("loading")
    expect(view.last().rows).toEqual([])
    await flush()
    expect(view.last().status).toBe("ready")
    expect(rowsOf(view.last())).toEqual(["t1", "t2", "t3"])
    expect(view.last().strategy).toBe("window")
    const settled = view.last()
    view.rerender()
    expect(view.last()).toBe(settled)
  })

  it("picks full or window by the runtime residency", async () => {
    const { fake, runtime } = makeRuntime({ residency: { [TASK]: "full" } })
    seed(fake, 1, 2)
    const view = mount(createRuntimeHolder(runtime), () =>
      useRows({ object: TASK })
    )
    await flush()
    expect(view.last().strategy).toBe("full")
    expect(rowsOf(view.last())).toEqual(["t1", "t2"])
  })

  it("reads a window of a full object when asked, as a view of its own", async () => {
    const { fake, runtime } = makeRuntime({ residency: { [TASK]: "full" } })
    seed(fake, 1, 2)
    const asked: { residency?: "window" } = {}
    const view = mount(createRuntimeHolder(runtime), () => ({
      list: useRows({ object: TASK }),
      picker: useRows({ object: TASK, ...asked }),
    }))
    await flush()
    expect(view.last().picker.strategy).toBe("full")
    asked.residency = "window"
    view.rerender()
    await flush()
    expect(view.last().picker.strategy).toBe("window")
    expect(rowsOf(view.last().picker)).toEqual(["t1", "t2"])
    expect(view.last().list.strategy).toBe("full")
    expect(rowsOf(view.last().list)).toEqual(["t1", "t2"])
  })

  it("opens an order through references as a window, whatever the residency", async () => {
    const { fake, runtime } = makeRuntime({
      objects: DEAL_OBJECTS,
      object: DEAL,
      residency: { [DEAL]: "full" },
    })
    addClient(fake, 1)
    addDeal(fake, 1, 1)
    const asked = { object: DEAL, orderBy: byClient() }
    const view = mount(createRuntimeHolder(runtime), () => [
      useRows(asked),
      ...useRowsEach([asked, { object: DEAL }]),
    ])
    await flush()
    expect(view.last().map(({ strategy }) => strategy)).toEqual([
      "window",
      "window",
      "full",
    ])
    expect(view.last()[0]!.cells!.get(key(1))!.values).toEqual({
      "client.name": "c1",
    })
  })

  it.each(["full", "window"] as const)(
    "refuses pageSize without residency window, also for a %s object",
    (residency) => {
      const { runtime } = makeRuntime({ residency: { [TASK]: residency } })
      expect(() =>
        mount(createRuntimeHolder(runtime), () =>
          useRows({ object: TASK, pageSize: 5 })
        )
      ).toThrow(expect.objectContaining({ code: "data.page-size-invalid" }))
    }
  )

  it("reads a page of the given size, and a new size is another view", async () => {
    const { fake, runtime } = makeRuntime()
    seed(fake, 1, 9)
    let pageSize = 5
    const view = mount(createRuntimeHolder(runtime), () =>
      useRows({ object: TASK, residency: "window", pageSize })
    )
    await flush()
    expect(rowsOf(view.last())).toHaveLength(5)
    expect(view.last().atEnd).toBe(false)
    pageSize = 7
    view.rerender()
    await flush()
    expect(rowsOf(view.last())).toHaveLength(7)
  })

  it("throws data.provider-missing for a hook without a provider", () => {
    expect(() =>
      renderToString(
        createElement(() => {
          useRows({ object: TASK })
          return null
        })
      )
    ).toThrow(expect.objectContaining({ code: "data.provider-missing" }))
  })

  it("renders the first frame on the server from the same snapshot", () => {
    const { runtime } = makeRuntime()
    const html = renderToString(
      createElement(DataRuntimeProvider, {
        holder: createRuntimeHolder(runtime),
        children: createElement(() => {
          const { status, rows } = useRows({ object: TASK })
          return createElement("p", null, `${status}:${rows.length}`)
        }),
      })
    )
    expect(html).toBe("<p>loading:0</p>")
  })

  it("StrictMode reads once and never shows an empty frame after rows", async () => {
    const plain = makeRuntime()
    seed(plain.fake, 1, 2)
    mount(createRuntimeHolder(plain.runtime), () => useRows({ object: TASK }))
    await flush()
    const strict = makeRuntime()
    seed(strict.fake, 1, 2)
    const view = mount(
      createRuntimeHolder(strict.runtime),
      () => useRows({ object: TASK }),
      { strict: true }
    )
    await flush()
    expect(strict.fake.log.length).toBe(plain.fake.log.length)
    const shown = view.frames.findIndex((f) => f.rows.length > 0)
    expect(shown).toBeGreaterThan(-1)
    expect(view.frames.slice(shown).every((f) => f.rows.length > 0)).toBe(true)
  })

  it("shows hidden, purged and removed in the frame of the core commit", async () => {
    const { fake, runtime, core } = makeRuntime()
    seed(fake, 1, 3)
    const view = mount(createRuntimeHolder(runtime), () =>
      useRows({ object: TASK })
    )
    await flush()
    const handle = core.view({ kind: "window", object: TASK })

    const before = view.frames.length
    act(() => {
      core.commit((w) => w.hide(TASK, [key(1)]), core.token())
    })
    // Один `commit` ядра — один новий кадр, і він збігається зі знімком ядра.
    expect(view.frames.length).toBe(before + 1)
    expect(view.last().rows).toBe(handle.getSnapshot().rows)
    const hidden = view.last().rows.find((r) => r.key === key(1))
    expect(hidden?.state).toBe("hidden")

    act(() => {
      core.commit(
        (w) =>
          w.apply(TASK, { rows: [], absent: [key(2)] }, core.readEpoch(), null),
        core.token()
      )
    })
    expect(view.last().rows).toBe(handle.getSnapshot().rows)
    expect(view.last().rows.find((r) => r.key === key(2))?.state).toBe(
      "removed"
    )

    act(() => {
      core.commit((w) => w.purge(TASK, { keys: [key(3)] }), core.token())
    })
    expect(view.last().rows).toBe(handle.getSnapshot().rows)
    expect(view.last().rows.some((r) => r.key === key(3))).toBe(false)
  })

  it("keeps a closed runtime as a stable snapshot with the reason", async () => {
    const { fake, runtime } = makeRuntime()
    seed(fake, 1, 2)
    const view = mount(createRuntimeHolder(runtime), () =>
      useRows({ object: TASK })
    )
    await flush()
    act(() => runtime.dispose())
    expect(view.last().status).toBe("purged")
    expect(view.last().reason).toBe("disposed")
    expect(view.last().rows).toEqual([])
    const stable = view.last()
    view.rerender()
    expect(view.last()).toBe(stable)
  })

  it("shows a stable closed snapshot when the holder has no runtime", () => {
    const holder = createRuntimeHolder()
    const view = mount(holder, () => useRows({ object: TASK }))
    expect(view.last().status).toBe("loading")
    act(() => holder.replace(undefined, "signed-out"))
    expect(view.last().status).toBe("purged")
    expect(view.last().reason).toBe("signed-out")
    const stable = view.last()
    view.rerender()
    expect(view.last()).toBe(stable)
  })

  it("moves a mounted hook to the new runtime without the previous rows", async () => {
    const first = makeRuntime()
    seed(first.fake, 1, 2)
    const second = makeRuntime()
    second.fake.insert(TASK, taskValues(9))
    const holder = createRuntimeHolder(first.runtime)
    const view = mount(holder, () => useRows({ object: TASK }))
    await flush()
    expect(rowsOf(view.last())).toEqual(["t1", "t2"])
    act(() => holder.replace(second.runtime))
    expect(view.last().rows).toEqual([])
    await flush()
    expect(rowsOf(view.last())).toEqual(["t9"])
    expect(
      view.frames.some((f) => f.rows.some((r) => r.key === key(1))) &&
        view.last().rows.some((r) => r.key === key(1))
    ).toBe(false)
  })

  it("passes a synchronous refusal of the filter to the error boundary", () => {
    const { runtime } = makeRuntime()
    const caught: unknown[] = []
    class Boundary extends Component<
      { children?: ReactNode },
      { failed: boolean }
    > {
      override state = { failed: false }
      static getDerivedStateFromError() {
        return { failed: true }
      }
      override componentDidCatch(error: unknown) {
        caught.push(error)
      }
      override render() {
        return this.state.failed ? "failed" : this.props.children
      }
    }
    const Bad = () => {
      useRows({
        object: TASK,
        where: { attribute: "nope", op: "eq", value: 1 },
      })
      return null
    }
    const quiet = console.error
    console.error = () => {}
    try {
      render(
        createElement(DataRuntimeProvider, {
          holder: createRuntimeHolder(runtime),
          children: createElement(Boundary, null, createElement(Bad)),
        })
      )
    } finally {
      console.error = quiet
    }
    expect(caught.length).toBe(1)
  })

  // Вигляд відмовляє раніше за мапер; індекс вузла ненульовий, щоб шлях без
  // нього був видимий.
  it.each<[string, Omit<Parameters<typeof useRows>[0], "object">, string]>([
    [
      "where",
      {
        where: {
          and: [
            { attribute: "title", op: "isNull" },
            { attribute: "nope", op: "isNull" },
          ],
        },
      },
      "where.and.1.attribute",
    ],
    [
      "orderBy",
      {
        orderBy: [
          { attribute: "title", direction: "asc" },
          { attribute: "nope", direction: "asc" },
        ],
      },
      "orderBy.1.attribute",
    ],
  ])(
    "throws command.invalid for an unknown name in %s, without a request",
    (_, input, path) => {
      const { fake, runtime } = makeRuntime()
      const Bad = () => {
        useRows({ object: TASK, ...input })
        return null
      }
      const quiet = console.error
      console.error = () => {}
      try {
        expect(() =>
          render(
            createElement(DataRuntimeProvider, {
              holder: createRuntimeHolder(runtime),
              children: createElement(Bad),
            })
          )
        ).toThrow(
          expect.objectContaining({
            error: {
              code: "command.invalid",
              path,
              pathKind: "structural",
            },
          })
        )
      } finally {
        console.error = quiet
      }
      expect(fake.log).toHaveLength(0)
    }
  )

  it("throws data.unknown-object in render for an unknown object", () => {
    const { runtime } = makeRuntime()
    const Bad = () => {
      useRows({ object: "Catalog.Nope" })
      return null
    }
    const quiet = console.error
    console.error = () => {}
    try {
      expect(() =>
        render(
          createElement(DataRuntimeProvider, {
            holder: createRuntimeHolder(runtime),
            children: createElement(Bad),
          })
        )
      ).toThrow(expect.objectContaining({ code: "data.unknown-object" }))
    } finally {
      console.error = quiet
    }
  })

  it("reads a bigint operand of the filter as its integer text", async () => {
    const { fake, runtime } = makeRuntime({
      objects: [bigTask, ...OBJECTS.slice(1)],
    })
    const view = mount(createRuntimeHolder(runtime), () => {
      const where = (value: unknown) => ({
        attribute: "big",
        op: "eq" as const,
        value: value as never,
      })
      return [
        useRows({ object: TASK, where: where(BIG) }),
        useRows({ object: TASK, where: where(String(BIG)) }),
      ] as const
    })
    await flush()
    const [asBigint, asText] = view.last()
    expect(asBigint.status).toBe("ready")
    expect(asBigint.rows).toBe(asText.rows)
    expect(readsOf(fake, TASK).map((read) => read.query)).toMatchObject([
      { where: { attribute: "big", op: "eq", value: "9007199254740993" } },
    ])
  })

  it("acts on the view: showNew and refresh are bound to the handle", async () => {
    const { fake, runtime } = makeRuntime()
    seed(fake, 1, 2)
    const view = mount(createRuntimeHolder(runtime), () =>
      useRows({ object: TASK })
    )
    await flush()
    const chain = view.last().chain
    fake.insert(TASK, taskValues(3))
    act(() => view.last().refresh())
    await flush()
    expect(view.last().chain).not.toBe(chain)
    expect(rowsOf(view.last())).toEqual(["t1", "t2", "t3"])
  })
})

describe("isStale", () => {
  const EA = "a".repeat(64)
  const EB = "b".repeat(64)

  it("follows the stale-client mark of the object, not the state of a row", async () => {
    let kernel = OBJECTS[0]!.kernelHash
    const { fake, runtime, core } = makeRuntime({
      transport: versionTransport(() => kernel),
    })
    seed(fake, 1, 2)
    const holder = createRuntimeHolder(runtime)
    const list = mount(holder, () => useRows({ object: TASK }))
    const card = mount(holder, () => useRow({ object: TASK, id: key(1) }))
    await flush()
    expect(list.last().isStale).toBe(false)
    expect(card.last().isStale).toBe(false)
    // Стан рядка `stale` (markStale) об'єкта застарілим не робить.
    const shown = card.last().row
    const version =
      shown !== undefined && "version" in shown ? shown.version : 0
    act(() => {
      core.commit((w) => w.markStale(TASK, [key(1)], version + 1), core.token())
    })
    expect(card.last().row).toMatchObject({ state: "stale" })
    expect(list.last().isStale).toBe(false)
    expect(card.last().isStale).toBe(false)
    // Позначка об'єкта — відповіддю `version` з іншим kernelHash.
    kernel = "1".repeat(64)
    await act(async () => {
      core.requestVersion()
      await settle()
    })
    expect(list.last().isStale).toBe(true)
    expect(card.last().isStale).toBe(true)
    // Позначка липка (ядро даних «Звірка сумісності й контракт сесії»): збіг
    // kernelHash її не знімає до перезавантаження.
    kernel = OBJECTS[0]!.kernelHash
    await act(async () => {
      core.requestVersion()
      await settle()
    })
    expect(list.last().isStale).toBe(true)
    expect(card.last().isStale).toBe(true)
  })

  it("a version-epoch switch makes rows stale but not the object", async () => {
    const { fake, runtime, core } = makeRuntime({
      limits: { revalidateIntervalMs: 1 },
    })
    fake.epoch = EA
    seed(fake, 1, 2)
    const holder = createRuntimeHolder(runtime)
    const list = mount(holder, () => useRows({ object: TASK }))
    const card = mount(holder, () => useRow({ object: TASK, id: key(1) }))
    await flush()
    expect(list.last().isStale).toBe(false)
    expect(card.last().isStale).toBe(false)
    const { version } = card.last()
    expect(card.last().versionEpoch).toBe(EA)
    // Вкладка прихована: такт (інтервал 1 мс) і строк перемикання епохи нічого
    // не шлють, тож жодне читання не обжене перевірку й не підтвердить рядки
    // само: його відповідь в іншій епосі перемкнула б епоху й підтвердила б їх.
    act(() => core.suspend())
    // Читання вже з іншою епохою: ядро перемикає епоху й позначає рядки
    // `stale` до власного перечитування. Сервер тримає читання, поки тест
    // їх не відпустить.
    fake.epoch = EB
    fake.insert(TASK, taskValues(3))
    fake.mode = "manual"
    act(() => {
      void core.preload({ kind: "card", object: TASK, key: key(3) })
    })
    await flush()
    act(() => fake.take().answer())
    await flush()
    expect(card.last().row).toMatchObject({ state: "stale" })
    expect(list.last().isStale).toBe(false)
    expect(card.last().isStale).toBe(false)
    // Строк перемикання минув, але вкладка прихована: перечитування не йде.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30))
      await settle()
    })
    expect(fake.pending).toHaveLength(0)
    expect(card.last().row).toMatchObject({ state: "stale" })
    // Повернення бере об'єкт перемикання; відповідь тримає сервер.
    act(() => core.resume())
    await flush()
    expect(fake.pending.length).toBeGreaterThan(0)
    expect(card.last().row).toMatchObject({ state: "stale" })
    // До доказу рядок лишається в епосі, у якій видано його номер.
    expect(card.last().versionEpoch).toBe(EA)
    fake.mode = "auto"
    await act(async () => {
      fake.deliverAll()
      await new Promise((r) => setTimeout(r, 30))
      await settle()
    })
    expect(card.last().row).toMatchObject({ state: "synced" })
    // Номер той самий, а пара інша.
    expect(card.last()).toMatchObject({ version, versionEpoch: EB })
    expect(list.last().rows[0]).toMatchObject({ version, versionEpoch: EB })
    expect(list.last().isStale).toBe(false)
    expect(card.last().isStale).toBe(false)
  })
})

describe("useRow", () => {
  it("shows a row the list already read at once, without a skeleton", async () => {
    const { fake, runtime } = makeRuntime()
    seed(fake, 1, 2)
    const holder = createRuntimeHolder(runtime)
    const list = mount(holder, () => useRows({ object: TASK }))
    await flush()
    expect(list.last().status).toBe("ready")
    const card = mount(holder, () => useRow({ object: TASK, id: key(2) }))
    const first = card.frames[0]!
    expect(first.row?.state).toBe("synced")
    expect(first.version).toBeGreaterThan(0)
  })

  it("reads the header and a tabular section; editable when versions match", async () => {
    const { fake, runtime } = makeRuntime()
    // Без відомої епохи версій ядро не підтверджує жодного рядка.
    fake.epoch = "e".repeat(64)
    seed(fake, 1, 1)
    fake.setLines(TASK, key(1), "lines", [
      { ref: key(11), qty: 1 },
      { ref: key(12), qty: 2 },
    ])
    const card = mount(createRuntimeHolder(runtime), () =>
      useRow({ object: TASK, id: key(1), tabularSections: ["lines"] })
    )
    expect(card.last().editable).toBe(false)
    await flush()
    const result: UseRowResult = card.last()
    expect(result.status).toBe("ready")
    expect(result.tabularSections.lines?.lines.length).toBe(2)
    expect(result.tabularSections.lines?.complete).toBe(true)
    expect(result.editable).toBe(true)
    expect(result.writable).toBe("ok")
    expect(result.isStale).toBe(false)
    const stable = card.last()
    card.rerender()
    expect(card.last()).toBe(stable)
  })

  // Числа — літерали: інший шар між хуком і ядром не сміє додати ні утримання,
  // ні читання.
  it.each<[string, readonly string[], boolean, number, number, number]>([
    ["header", [], false, 1, 1, 0],
    ["header, StrictMode", [], true, 1, 1, 0],
    ["header and section", ["lines"], false, 2, 2, 1],
    ["header and section, StrictMode", ["lines"], true, 2, 2, 1],
  ])(
    "%s: holds and reads each view once",
    async (_, tabularSections, strict, holds, cards, sections) => {
      const { fake, runtime, core } = makeRuntime()
      seed(fake, 1, 1)
      fake.setLines(TASK, key(1), "lines", [{ ref: key(11), qty: 1 }])
      let held = 0
      let most = 0
      const view = core.view.bind(core)
      const counted = new Set<unknown>()
      vi.spyOn(core, "view").mockImplementation((spec) => {
        const handle = view(spec)
        if (counted.has(handle)) return handle
        counted.add(handle)
        const subscribe = handle.subscribe.bind(handle)
        handle.subscribe = (listener) => {
          const release = subscribe(listener)
          most = Math.max(most, ++held)
          return () => {
            held--
            release()
          }
        }
        return handle
      })
      const card = mount(
        createRuntimeHolder(runtime),
        () => useRow({ object: TASK, id: key(1), tabularSections }),
        { strict }
      )
      await flush()
      expect(card.last().status).toBe("ready")
      expect([held, most]).toEqual([holds, holds])
      expect(readsOf(fake, TASK).filter(isCard)).toHaveLength(cards)
      expect(readsOf(fake, TASK).filter(isSection)).toHaveLength(sections)
      card.unmount()
      expect(held).toBe(0)
    }
  )

  it("the header is editable while its lines are of an older version; a full array of them is not allowed", async () => {
    // Задача без лінивого поля: повторно застосована шапка не робить жодного
    // поля `stale`, тож `editable` залежить лише від збігу версій.
    const task = OBJECTS[0]!
    const { fake, runtime, core } = makeRuntime({
      objects: [
        {
          ...task,
          attributes: task.attributes.filter((a) => a.name !== "notes"),
        },
        ...OBJECTS.slice(1),
      ],
    })
    fake.insert(TASK, { ref: key(1), org: S, title: "t1" })
    fake.setLines(TASK, key(1), "lines", [{ ref: key(11), qty: 1 }])
    const card = mount(createRuntimeHolder(runtime), () =>
      useRow({ object: TASK, id: key(1), tabularSections: ["lines"] })
    )
    await flush()
    expect(card.last().editable).toBe(true)
    // Шапку оновив зовнішній запис (сигнал), а рядки ТЧ ще старої версії.
    fake.edit(TASK, key(1), { title: "changed" })
    const row = fake.row(TASK, key(1))!
    // Перечитування ТЧ за новою версією шапки стартує мікрозадачею: `act`
    // його чекає, а відповідь тримає сервер.
    fake.mode = "manual"
    await act(async () => {
      core.commit(
        (w) =>
          w.apply(TASK, { rows: [row], absent: [] }, core.readEpoch(), null),
        core.token()
      )
      await settle()
    })
    const shown = card.last().row
    expect(shown?.state).toBe("synced")
    expect(
      shown !== undefined && "staleFields" in shown ? shown.staleFields : []
    ).toEqual([])
    expect(card.last().needsRefresh).toBe(false)
    expect(card.last().version).toBe(row.version)
    // Рядки ще старі, і повного масиву з них не скласти; шапка від них не
    // залежить.
    expect(card.last().tabularSections.lines?.complete).toBe(false)
    expect(core.writable(TASK, key(1))).toBe("ok")
    expect(card.last().editable).toBe(true)
  })

  it("is not editable while the values are hidden", async () => {
    const { fake, runtime, core } = makeRuntime()
    seed(fake, 1, 1)
    const card = mount(createRuntimeHolder(runtime), () =>
      useRow({ object: TASK, id: key(1) })
    )
    await flush()
    expect(card.last().editable).toBe(true)
    // Читання, почате після позначки, її знімає; до відповіді ключ схований.
    fake.mode = "manual"
    act(() => {
      core.commit((w) => w.hide(TASK, [key(1)]), core.token())
    })
    expect(card.last().editable).toBe(false)
    expect(core.writable(TASK, key(1))).toBe("hidden")
    expect(card.last().writable).toBe("hidden")
  })

  /** A mounted card of task 1, editable before the case changes one fact. */
  async function editableCard(
    options: Parameters<typeof makeRuntime>[0] = {},
    tabularSections?: readonly string[]
  ) {
    const made = makeRuntime(options)
    seed(made.fake, 1, 1)
    made.fake.setLines(TASK, key(1), "lines", [{ ref: key(11), qty: 1 }])
    const card = mount(createRuntimeHolder(made.runtime), () =>
      useRow({
        object: TASK,
        id: key(1),
        ...(tabularSections === undefined ? {} : { tabularSections }),
      })
    )
    await flush()
    expect(card.last().editable).toBe(true)
    expect(made.core.writable(TASK, key(1))).toBe("ok")
    // Перечитування, яке позначка запускає, тримає сервер: перевіряється
    // стан саме з позначкою.
    made.fake.mode = "manual"
    return { ...made, card }
  }

  const versionOf = (row: RowView | undefined) =>
    row === undefined || !("version" in row) ? 0 : row.version

  it("is not editable while the row carries a stale mark, and nothing else", async () => {
    const { core, card } = await editableCard()
    const version = versionOf(card.last().row)
    act(() => {
      core.commit((w) => w.markStale(TASK, [key(1)], version + 1), core.token())
    })
    const shown = card.last()
    expect(shown.row).toMatchObject({ stale: true, staleFields: [] })
    expect(shown.row).not.toMatchObject({ state: "hidden" })
    expect(shown.needsRefresh).toBe(false)
    expect(shown.isStale).toBe(false)
    expect(shown.editable).toBe(false)
    expect(core.writable(TASK, key(1))).toBe("stale-row")
    expect(card.last().writable).toBe("stale-row")
  })

  it("answers stale-client after a direct dispose of the held runtime", async () => {
    const { runtime, card } = await editableCard()
    // Тримач і далі повертає закритий рантайм: живість читається з ядра.
    act(() => {
      runtime.dispose()
    })
    const shown = card.last()
    expect(shown.writable).toBe("stale-client")
    expect(shown.fieldWritable("title")).toBe("stale-client")
    expect(shown.editable).toBe(false)
  })

  it("writable and fieldWritable give one answer after hide, then a stale mark", async () => {
    const { core, card } = await editableCard()
    const version = versionOf(card.last().row)
    act(() => {
      core.commit((w) => w.hide(TASK, [key(1)]), core.token())
    })
    const hidden = card.last()
    expect(hidden.writable).toBe("hidden")
    expect(hidden.fieldWritable("title")).toBe("hidden")
    act(() => {
      core.commit((w) => w.markStale(TASK, [key(1)], version + 1), core.token())
    })
    // Позначка застарілості — новий результат хука тієї самої форми `hidden`.
    const stale = card.last()
    expect(stale).not.toBe(hidden)
    expect(stale.row).toMatchObject({ state: "hidden" })
    expect(stale.writable).toBe("stale-row")
    expect(stale.fieldWritable("title")).toBe(stale.writable)
  })

  it("is not editable while the object is marked stale-client, and nothing else", async () => {
    let kernel = OBJECTS[0]!.kernelHash
    const { core, card } = await editableCard({
      transport: versionTransport(() => kernel),
    })
    kernel = "1".repeat(64)
    await act(async () => {
      core.requestVersion()
      await settle()
    })
    const shown = card.last()
    expect(shown.isStale).toBe(true)
    // Несумісний клієнт ховає рядок (ядро даних «Звірка сумісності й контракт
    // сесії»): UI не читає його значень.
    expect(shown.row).toMatchObject({ state: "hidden" })
    expect(shown.needsRefresh).toBe(false)
    expect(shown.editable).toBe(false)
    expect(core.writable(TASK, key(1))).toBe("stale-client")
    expect(card.last().writable).toBe("stale-client")
  })

  it("is not editable while a field is stale, and nothing else", async () => {
    const { fake, core, card } = await editableCard()
    // Новіша шапка без лінивої колонки: `notes` — `stale` на рівні поля.
    fake.edit(TASK, key(1), { title: "changed" })
    const fresh = fake.row(TASK, key(1))!
    const values = { ...fresh.values }
    delete values.notes
    const row = { ...fresh, values: frozenValues(values) }
    // Дочитування поля змонтованою карткою стартує мікрозадачею: `act` його
    // чекає, а відповідь тримає сервер.
    await act(async () => {
      core.commit(
        (w) =>
          w.apply(TASK, { rows: [row], absent: [] }, core.readEpoch(), null),
        core.token()
      )
      await settle()
    })
    const shown = card.last()
    expect(shown.row).toMatchObject({ staleFields: ["notes"] })
    expect(shown.row).toMatchObject({ stale: false })
    expect(shown.row).not.toMatchObject({ state: "hidden" })
    expect(shown.needsRefresh).toBe(false)
    expect(shown.isStale).toBe(false)
    expect(shown.editable).toBe(false)
    // Із назвою поля відмовляє лише воно; без назви — будь-яке застаріле.
    expect(core.writable(TASK, key(1), "title")).toBe("ok")
    expect(core.writable(TASK, key(1), "notes")).toBe("stale-field")
    expect(core.writable(TASK, key(1))).toBe("stale-field")
    expect(shown.writable).toBe("stale-field")
    expect(shown.fieldWritable("title")).toBe("ok")
    expect(shown.fieldWritable("notes")).toBe("stale-field")
    // Той самий знімок — та сама функція.
    const stable = card.last().fieldWritable
    card.rerender()
    expect(card.last().fieldWritable).toBe(stable)
  })

  it("stays editable while a view needsRefresh", async () => {
    const { core, card } = await editableCard()
    act(() => {
      core.commit(
        (w) => w.markViews(TASK, { needsRefresh: true }),
        core.token()
      )
    })
    const shown = card.last()
    expect(shown.needsRefresh).toBe(true)
    expect(shown.row).toMatchObject({ state: "synced", staleFields: [] })
    expect(shown.row).toMatchObject({ stale: false })
    expect(shown.isStale).toBe(false)
    expect(shown.editable).toBe(true)
    expect(core.writable(TASK, key(1))).toBe("ok")
  })

  it("is not editable once the row is removed, and writable has the answer", async () => {
    const { fake, core, card } = await editableCard()
    expect(core.writable(TASK, key(9))).toBe("stale-row")
    fake.remove(TASK, key(1))
    await act(async () => {
      core.commit(
        (w) =>
          w.apply(TASK, { rows: [], absent: [key(1)] }, core.readEpoch(), null),
        core.token()
      )
      await settle()
    })
    expect(card.last().row).toMatchObject({ state: "removed" })
    expect(card.last().editable).toBe(false)
    expect(core.writable(TASK, key(1))).toBe("removed")
    expect(card.last().writable).toBe("removed")
  })

  it("refresh re-reads the header and the sections, needsRefresh clears after the answer", async () => {
    const { fake, core, card } = await editableCard({}, ["lines"])
    act(() => {
      core.commit(
        (w) => w.markViews(TASK, { needsRefresh: true }),
        core.token()
      )
    })
    expect(card.last().needsRefresh).toBe(true)
    const cards = readsOf(fake, TASK).filter(isCard).length
    const sections = readsOf(fake, TASK).filter(isSection).length
    act(() => card.last().refresh())
    // Читання йдуть у запит мікрозадачею збирача.
    await act(async () => {
      await settle()
    })
    // Рядок 22: частина шапки в запиті ТЧ — теж читання формою картки.
    expect(readsOf(fake, TASK).filter(isCard).length).toBe(cards + 2)
    expect(readsOf(fake, TASK).filter(isSection).length).toBe(sections + 1)
    expect(card.last().needsRefresh).toBe(true)
    await act(async () => {
      fake.deliverAll()
      await settle()
    })
    expect(card.last().needsRefresh).toBe(false)
    expect(card.last().editable).toBe(true)
  })

  it("is closed with the reason when the runtime is disposed", async () => {
    const { fake, runtime } = makeRuntime()
    seed(fake, 1, 1)
    const card = mount(createRuntimeHolder(runtime), () =>
      useRow({ object: TASK, id: key(1) })
    )
    await flush()
    act(() => runtime.dispose())
    expect(card.last().status).toBe("purged")
    expect(card.last().reason).toBe("disposed")
    expect(card.last().editable).toBe(false)
  })

  it("answers stale-client, for a field too, while the holder has no runtime", async () => {
    const { fake, runtime } = makeRuntime()
    seed(fake, 1, 1)
    const holder = createRuntimeHolder(runtime)
    const card = mount(holder, () => useRow({ object: TASK, id: key(1) }))
    await flush()
    expect(card.last().writable).toBe("ok")
    act(() => holder.replace(undefined))
    expect(card.last().writable).toBe("stale-client")
    expect(card.last().fieldWritable("title")).toBe("stale-client")
    expect(card.last().editable).toBe(false)
  })
})

// ядро даних «Кеш прав клієнта» «Обчислювач»: `useCan` — `useSyncExternalStore`
// над `DataRuntime.can` і `onRightsChange`; знімок — лише ядра.
describe("useCan", () => {
  const USER = "00000000-0000-4000-8000-0000000000a1"
  const right = (over: Partial<RightsRow> = {}): RightsRow => ({
    level: "scope",
    levelId: null,
    scope: S,
    container: null,
    object: "task",
    action: "read",
    extent: "any",
    dimensionId: null,
    ...over,
  })
  const snapshotOf = (rights: RightsRow[]): RightsSnapshot => ({
    userId: USER,
    scopeSets: [{ scopeKind: SCOPE_KIND_ID, scope: S }],
    rights,
    members: [],
    heldContainers: [],
    dimensionValues: [],
  })
  let versions = 0
  const grant = (
    fake: { rightsSnapshot?: RightsSnapshot; rightsVersion?: string },
    snapshot: RightsSnapshot
  ) => {
    fake.rightsSnapshot = snapshot
    fake.rightsVersion = (++versions).toString(16).padStart(64, "0")
  }

  /** A runtime whose transport answers the rights part from the fake. */
  function rightsRuntime(limits?: { revalidateIntervalMs: number }) {
    const objects = [
      { ...OBJECTS[0]!, rights: catalogRights() },
      ...OBJECTS.slice(1),
    ]
    const box: { read?: SourceAdapter["read"] } = {}
    const transport: DataTransport = async (body) =>
      ok(
        await box.read!(
          (body.request as { items: unknown }).items as Parameters<
            SourceAdapter["read"]
          >[0]
        )
      )
    const made = makeRuntime({
      objects,
      transport,
      rightsSnapshot: true,
      ...(limits === undefined ? {} : { limits }),
    })
    box.read = (items) => made.fake.adapter.read(items)
    grant(made.fake, snapshotOf([right()]))
    return made
  }

  const reread = (core: { requestRights(): void }) =>
    act(async () => {
      core.requestRights()
      await settle()
    })

  it("renders again only on a replacement that changed the answer", async () => {
    const { fake, runtime, core } = rightsRuntime()
    const probe = mount(createRuntimeHolder(runtime), () =>
      useCan("read", TASK, { scope: S })
    )
    // Перший кадр — уже як після підписки: хук сам поставить вимогу знімка.
    expect(probe.frames).toEqual(["awaiting-snapshot"])
    expect(runtime.can("read", TASK, { scope: S })).toBe("awaiting-snapshot")
    // Перший утримувач без знімка читає його сам.
    await flush()
    expect(probe.frames).toEqual(["awaiting-snapshot", "allowed"])
    grant(fake, snapshotOf([right(), right({ action: "update" })]))
    await reread(core)
    expect(core.rights()?.rightsVersion).toBe(fake.rightsVersion)
    // Заміна знімка без зміни відповіді — 0 рендерів.
    expect(probe.frames).toEqual(["awaiting-snapshot", "allowed"])
    grant(fake, snapshotOf([right({ extent: "own" })]))
    await reread(core)
    expect(probe.frames).toEqual([
      "awaiting-snapshot",
      "allowed",
      "server-decides",
    ])
    expect(runtime.can("read", TASK, { scope: S })).toBe("server-decides")
    expect(fake.rightsReads).toHaveLength(3)
  })

  it("StrictMode: one rights read for the first interest", async () => {
    const { fake, runtime } = rightsRuntime()
    const probe = mount(
      createRuntimeHolder(runtime),
      () => useCan("read", TASK, { scope: S }),
      { strict: true }
    )
    await flush()
    expect(probe.last()).toBe("allowed")
    expect(fake.rightsReads).toEqual([undefined])
    expect(fake.requests).toEqual([1])
  })

  it("a re-render with new options keeps the one subscription", async () => {
    const { runtime, core } = rightsRuntime()
    core.requestRights()
    await settle()
    const subscribe = vi.spyOn(runtime, "onRightsChange")
    const probe = mount(createRuntimeHolder(runtime), () =>
      useCan("read", TASK, { scope: S })
    )
    probe.rerender()
    probe.rerender()
    expect(probe.frames).toEqual(["allowed", "allowed", "allowed"])
    expect(subscribe).toHaveBeenCalledTimes(1)
  })

  it("useRows and useCan mounted together: one rights read", async () => {
    const { fake, runtime } = rightsRuntime()
    seed(fake, 1, 2)
    const holder = createRuntimeHolder(runtime)
    const can = mount(holder, () => useCan("read", TASK, { scope: S }))
    const list = mount(holder, () => useRows({ object: TASK }))
    await flush()
    expect(list.last().rows).toHaveLength(2)
    expect(can.last()).toBe("allowed")
    expect(fake.rightsReads).toEqual([undefined])
  })

  it("the server render answers from the same snapshot as the client", async () => {
    const { runtime, core } = rightsRuntime()
    core.requestRights()
    await settle()
    const Answer = () => String(useCan("read", TASK, { scope: S }))
    const html = renderToString(
      createElement(DataRuntimeProvider, {
        holder: createRuntimeHolder(runtime),
        children: createElement(Answer),
      })
    )
    expect(html).toBe("allowed")
  })

  it("dehydrate → hydrate: the client answers as the HTML, with no commit after the hydration (client-data.md «SSR-гідратація»)", async () => {
    const server = rightsRuntime()
    server.core.requestRights()
    await settle()
    const Answer = () => String(useCan("read", TASK, { scope: S }))
    const html = renderToString(
      createElement(DataRuntimeProvider, {
        holder: createRuntimeHolder(server.runtime),
        children: createElement(Answer),
      })
    )
    expect(html).toBe("allowed")
    const snapshot = JSON.parse(JSON.stringify(server.runtime.dehydrate()))

    const client = rightsRuntime()
    client.fake.rightsSnapshot = server.fake.rightsSnapshot!
    client.fake.rightsVersion = server.fake.rightsVersion!
    client.runtime.hydrate(snapshot)
    const frames: string[] = []
    const Probe = () => {
      const answer = String(useCan("read", TASK, { scope: S }))
      frames.push(answer)
      return answer
    }
    const container = document.createElement("div")
    container.innerHTML = html
    const errors: unknown[] = []
    let root: ReturnType<typeof hydrateRoot> | undefined
    await act(async () => {
      root = hydrateRoot(
        container,
        createElement(DataRuntimeProvider, {
          holder: createRuntimeHolder(client.runtime),
          children: createElement(Probe),
        }),
        { onRecoverableError: (error) => errors.push(error) }
      )
      await settle()
    })
    await act(async () => {
      client.runtime.endHydration()
      await settle()
    })
    expect(errors).toEqual([])
    expect(frames).toEqual(["allowed"])
    expect(container.textContent).toBe("allowed")
    // Звірка підтвердила той самий знімок `known`, без заміни.
    expect(client.fake.rightsReads).toEqual([server.fake.rightsVersion])
    act(() => root!.unmount())
  })

  // Читання прав
  // заплановане гідратацією, тож «вирішить знімок» чекає на обох боках.
  it("without a rights snapshot the server and the hydration frame both await it, also when the server read failed; endHydration goes straight to the snapshot", async () => {
    const server = rightsRuntime()
    server.fake.rightsError = { code: "command.unavailable" }
    server.core.requestRights()
    await settle()
    expect(server.core.rights()).toBeUndefined()
    const Answer = () => String(useCan("read", TASK, { scope: S }))
    const html = renderToString(
      createElement(DataRuntimeProvider, {
        holder: createRuntimeHolder(server.runtime),
        children: createElement(Answer),
      })
    )
    expect(html).toBe("awaiting-snapshot")
    // Поза гідратацією без підписника читання немає — суд бази.
    expect(server.runtime.can("read", TASK, { scope: S })).toBe(
      "server-decides"
    )
    const snapshot = JSON.parse(JSON.stringify(server.runtime.dehydrate()))

    const client = rightsRuntime()
    client.runtime.hydrate(snapshot)
    // Між `hydrate` і `endHydration` читання заплановане й без підписника.
    expect(client.runtime.can("read", TASK, { scope: S })).toBe(
      "awaiting-snapshot"
    )
    const frames: string[] = []
    const Probe = () => {
      const answer = String(useCan("read", TASK, { scope: S }))
      frames.push(answer)
      return answer
    }
    const container = document.createElement("div")
    container.innerHTML = html
    const errors: unknown[] = []
    let root: ReturnType<typeof hydrateRoot> | undefined
    client.fake.holdRights = true
    await act(async () => {
      root = hydrateRoot(
        container,
        createElement(DataRuntimeProvider, {
          holder: createRuntimeHolder(client.runtime),
          children: createElement(Probe),
        }),
        { onRecoverableError: (error) => errors.push(error) }
      )
      await settle()
    })
    expect(errors).toEqual([])
    expect(frames).toEqual(["awaiting-snapshot"])
    await act(async () => {
      client.runtime.endHydration()
      await settle()
    })
    expect(frames).toEqual(["awaiting-snapshot"])
    client.fake.releaseRights()
    await flush()
    // «Вимкнена → за знімком», без проміжного `server-decides`.
    expect(frames).toEqual(["awaiting-snapshot", "allowed"])
    expect(container.textContent).toBe("allowed")
    act(() => root!.unmount())
  })

  // Той самий суд і та сама підписка, що в `useCan`, над переліком меню.
  describe("useCanEach", () => {
    const OTHER = "00000000-0000-4000-8000-0000000000b2"
    // Різні відповіді: переплутаний порядок видно.
    const targets = () => [
      { object: TASK, scope: S },
      { object: TASK, scope: OTHER },
      { object: TASK },
    ]
    const WITH_SNAPSHOT = ["allowed", "denied", "server-decides"]
    const WITHOUT = ["awaiting-snapshot", "awaiting-snapshot", "server-decides"]

    const htmlOf = (runtime: DataRuntime) => {
      const Answers = () => useCanEach("read", targets()).join(" ")
      return renderToString(
        createElement(DataRuntimeProvider, {
          holder: createRuntimeHolder(runtime),
          children: createElement(Answers),
        })
      )
    }

    it("answers every target in order; a new array on every render neither loops, resubscribes nor changes the result", async () => {
      const { fake, runtime } = rightsRuntime()
      const subscribe = vi.spyOn(runtime, "onRightsChange")
      const probe = mount(createRuntimeHolder(runtime), () =>
        useCanEach("read", targets())
      )
      expect(probe.frames).toEqual([WITHOUT])
      await flush()
      expect(probe.frames).toEqual([WITHOUT, WITH_SNAPSHOT])
      probe.rerender()
      expect(probe.frames).toHaveLength(3)
      expect(probe.last()).toBe(probe.frames[1])
      expect(subscribe).toHaveBeenCalledTimes(1)
      expect(fake.rightsReads).toEqual([undefined])
    })

    it("an empty list gives an empty list", () => {
      const { runtime } = rightsRuntime()
      const probe = mount(createRuntimeHolder(runtime), () =>
        useCanEach("read", [])
      )
      expect(probe.last()).toEqual([])
    })

    it("a revoked right reaches the hook", async () => {
      const { fake, runtime, core } = rightsRuntime()
      const probe = mount(createRuntimeHolder(runtime), () =>
        useCanEach("read", targets())
      )
      await flush()
      expect(probe.last()).toEqual(WITH_SNAPSHOT)
      grant(fake, snapshotOf([]))
      await reread(core)
      expect(probe.last()).toEqual(["denied", "denied", "server-decides"])
    })

    it("follows the runtime of the holder: the new one is judged and listened to, none — server-decides", async () => {
      const a = rightsRuntime()
      const b = rightsRuntime()
      grant(b.fake, snapshotOf([]))
      const holder = createRuntimeHolder(a.runtime)
      const probe = mount(holder, () => useCanEach("read", targets()))
      await flush()
      expect(probe.last()).toEqual(WITH_SNAPSHOT)
      act(() => holder.replace(b.runtime))
      expect(probe.last()).toEqual(WITHOUT)
      await flush()
      expect(probe.last()).toEqual(["denied", "denied", "server-decides"])
      grant(b.fake, snapshotOf([right()]))
      await reread(b.core)
      expect(probe.last()).toEqual(WITH_SNAPSHOT)
      act(() => holder.replace(undefined))
      expect(probe.last()).toEqual([
        "server-decides",
        "server-decides",
        "server-decides",
      ])
    })

    it.each([
      { name: "with a snapshot", failed: false, expected: WITH_SNAPSHOT },
      { name: "after a failed read", failed: true, expected: WITHOUT },
    ])(
      "preloadRights $name: the HTML and the hydration frame are equal",
      async ({ failed, expected }) => {
        const server = rightsRuntime()
        if (failed) server.fake.rightsError = { code: "command.unavailable" }
        await server.runtime.preloadRights()
        const html = htmlOf(server.runtime)
        expect(html).toBe(expected.join(" "))
        expect(server.runtime.can("read", TASK, { scope: S })).toBe(
          failed ? "server-decides" : "allowed"
        )
        const snapshot = JSON.parse(JSON.stringify(server.runtime.dehydrate()))

        const client = rightsRuntime()
        client.runtime.hydrate(snapshot)
        const frames: string[] = []
        const Probe = () => {
          const answer = useCanEach("read", targets()).join(" ")
          frames.push(answer)
          return answer
        }
        const container = document.createElement("div")
        container.innerHTML = html
        const errors: unknown[] = []
        let root: ReturnType<typeof hydrateRoot> | undefined
        client.fake.holdRights = true
        await act(async () => {
          root = hydrateRoot(
            container,
            createElement(DataRuntimeProvider, {
              holder: createRuntimeHolder(client.runtime),
              children: createElement(Probe),
            }),
            { onRecoverableError: (error) => errors.push(error) }
          )
          await settle()
        })
        expect(errors).toEqual([])
        expect(frames).toEqual([html])
        expect(container.textContent).toBe(html)
        act(() => root!.unmount())
      }
    )
  })

  it("a catalog without rightsSnapshot: the server render does not await a snapshot", () => {
    const { runtime } = makeRuntime({
      objects: [
        { ...OBJECTS[0]!, rights: catalogRights() },
        ...OBJECTS.slice(1),
      ],
    })
    const Answer = () => String(useCan("read", TASK, { scope: S }))
    const html = renderToString(
      createElement(DataRuntimeProvider, {
        holder: createRuntimeHolder(runtime),
        children: createElement(Answer),
      })
    )
    expect(html).toBe("server-decides")
  })

  it("a snapshot of another subject brings no rights into the runtime", async () => {
    const server = rightsRuntime()
    server.core.requestRights()
    await settle()
    const snapshot = JSON.parse(JSON.stringify(server.runtime.dehydrate()))
    const client = rightsRuntime()
    expect(() =>
      client.runtime.hydrate({
        ...snapshot,
        meta: { subject: "another-user" },
      })
    ).toThrow(
      expect.objectContaining({ code: "data.snapshot-subject-mismatch" })
    )
    expect(client.runtime.can("read", TASK, { scope: S })).toBe(
      "server-decides"
    )
    expect(client.core.rights()).toBeUndefined()
  })

  it("server-decides once the runtime is disposed, and without a runtime in the holder", async () => {
    const { runtime, core } = rightsRuntime()
    core.requestRights()
    await settle()
    const holder = createRuntimeHolder(runtime)
    const probe = mount(holder, () => useCan("read", TASK, { scope: S }))
    expect(probe.last()).toBe("allowed")
    // Тримач ще тримає рантайм: відповідь міняє сповіщення закриття.
    act(() => runtime.dispose())
    expect(probe.last()).toBe("server-decides")
    act(() => holder.replace(undefined))
    expect(probe.last()).toBe("server-decides")
  })

  describe("with fake timers", () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    // Змонтований хук сам
    // проходить очікування, суд бази після вичерпаного бюджету й нове
    // очікування на наступному читанні.
    it("a mounted useCan goes awaiting-snapshot → server-decides → awaiting-snapshot with no foreign render", async () => {
      vi.useFakeTimers()
      const { fake, runtime, core } = rightsRuntime()
      fake.rightsError = { code: "command.unavailable" }
      const probe = mount(createRuntimeHolder(runtime), () =>
        useCan("read", TASK, { scope: S })
      )
      // Повтори вимоги (0,5 + 1 + 2 с) до вичерпання бюджету.
      for (let i = 0; i < 50; i++)
        await act(async () => {
          await vi.advanceTimersByTimeAsync(200)
          await settle()
        })
      expect(fake.rightsReads).toHaveLength(4)
      expect(probe.frames).toEqual(["awaiting-snapshot", "server-decides"])
      fake.rightsError = undefined
      fake.holdRights = true
      act(() => core.requestRights())
      expect(probe.frames.at(-1)).toBe("awaiting-snapshot")
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10)
        await settle()
      })
      expect(fake.rightsReads).toHaveLength(5)
      fake.releaseRights()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10)
        await settle()
      })
      expect(probe.frames).toEqual([
        "awaiting-snapshot",
        "server-decides",
        "awaiting-snapshot",
        "allowed",
      ])
    })

    it("a hook mounted over a spent retry budget answers server-decides from its first frame", async () => {
      vi.useFakeTimers()
      const { fake, runtime } = rightsRuntime()
      fake.rightsError = { code: "command.unavailable" }
      runtime.onRightsChange(() => {})
      for (let i = 0; i < 50; i++)
        await act(async () => {
          await vi.advanceTimersByTimeAsync(200)
          await settle()
        })
      expect(fake.rightsReads).toHaveLength(4)
      expect(runtime.can("read", TASK, { scope: S })).toBe("server-decides")
      const probe = mount(createRuntimeHolder(runtime), () =>
        useCan("read", TASK, { scope: S })
      )
      await flush()
      // Перший кадр дорівнює значенню після підписки: вимога вже стоїть
      // вичерпаною, підписка нового читання не ставить.
      expect(probe.frames).toEqual(["server-decides"])
      expect(fake.rightsReads).toHaveLength(4)
      // Знімок сервера React того самого рантайму чекає: після гідратації
      // читання прав іде з новим бюджетом.
      const Answer = () => String(useCan("read", TASK, { scope: S }))
      expect(
        renderToString(
          createElement(DataRuntimeProvider, {
            holder: createRuntimeHolder(runtime),
            children: createElement(Answer),
          })
        )
      ).toBe("awaiting-snapshot")
    })

    it("holds the snapshot interval with no rows in the store; unmount drops it", async () => {
      vi.useFakeTimers()
      const I = 60_000
      const { fake, runtime, core } = rightsRuntime({ revalidateIntervalMs: I })
      const probe = mount(createRuntimeHolder(runtime), () =>
        useCan("read", TASK, { scope: S })
      )
      await flush()
      expect(fake.rightsReads).toEqual([undefined])
      expect(
        [...coreInternals(core).objects.values()].every(
          (o) => o.rows.size === 0
        )
      ).toBe(true)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(I)
        await settle()
      })
      expect(fake.rightsReads).toHaveLength(2)
      probe.unmount()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * I)
        await settle()
      })
      expect(fake.rightsReads).toHaveLength(2)
    })
  })
})

describe("useRow().now()", () => {
  const opened = () => {
    const made = makeRuntime()
    seed(made.fake, 1, 3)
    return { ...made, holder: createRuntimeHolder(made.runtime) }
  }
  const NEVER = new Promise<never>(() => {})

  it("рантайму ще не було — не purged; тримач закрито — purged", () => {
    const holder = createRuntimeHolder()
    const card = mount(holder, () => useRow({ object: TASK, id: key(1) }))
    expect(card.last().now()).toEqual({ row: undefined, purged: false })
    act(() => holder.replace(undefined, "signed-out"))
    expect(card.last().now()).toEqual({ row: undefined, purged: true })
  })

  it("дає рядок і закриття миті виклику, яких кадр ще не показав", async () => {
    const { holder, core } = opened()
    const card = mount(holder, () => useRow({ object: TASK, id: key(1) }))
    await flush()
    const frame = card.last()
    act(() => {
      core.commit((w) => w.hide(TASK, [key(1)]), core.token())
      expect(frame.row?.state).not.toBe("hidden")
      expect(frame.now().row?.state).toBe("hidden")
      holder.replace(undefined, "signed-out")
      expect(frame.now()).toEqual({ row: undefined, purged: true })
      expect(card.last()).toBe(frame)
    })
  })

  it("незакомічений кадр іншого рядка не підміняє показаного", async () => {
    const { holder } = opened()
    const rendered: string[] = []
    const shown = { current: undefined as UseRowResult | undefined }
    const Card = ({ id }: { id: string }) => {
      const card = useRow({ object: TASK, id })
      rendered.push(id)
      useLayoutEffect(() => void (shown.current = card))
      return null
    }
    const Sibling = ({ id }: { id: string }) => {
      if (id === key(2)) use(NEVER)
      return null
    }
    const tree = (id: string) =>
      createElement(DataRuntimeProvider, {
        holder,
        children: createElement(
          Suspense,
          { fallback: null },
          createElement(Card, { id }),
          createElement(Sibling, { id })
        ),
      })
    const view = render(tree(key(1)))
    await flush()
    await act(async () => startTransition(() => view.rerender(tree(key(2)))))
    expect(rendered.at(-1)).toBe(key(2))
    expect(shown.current!.now().row?.key).toBe(key(1))
  })

  it("після розмонтування й звільнення вигляду не кидає й не каже purged", async () => {
    const { holder, core } = opened()
    const card = mount(holder, () => useRow({ object: TASK, id: key(1) }))
    await flush()
    vi.useFakeTimers()
    try {
      card.unmount()
      expect(card.last().now().row?.key).toBe(key(1))
      vi.advanceTimersByTime(DEFAULT_CORE_LIMITS.releaseDelayMs)
      expect(core.activeViews(TASK)).toHaveLength(0)
      expect(card.last().now().purged).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})

// `client-data.md` «Публічний API читання»: `useLiveUpdatesLost` — факт
// рантайму; сервер і кадр гідратації кажуть `false`.
describe("useLiveUpdatesLost", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  /** A runtime that holds the rights channels and never sees them join. */
  async function offline() {
    const signals = createFakeSignalTransport()
    const box: { read?: SourceAdapter["read"] } = {}
    const made = createDataRuntime({
      catalog: { ...clientCatalog(), objects: OBJECTS, rightsSnapshot: true },
      transport: async (body) =>
        ok(
          await box.read!(
            (body.request as { items: unknown }).items as Parameters<
              SourceAdapter["read"]
            >[0]
          )
        ),
      subject: SUBJECT,
      log: () => {},
      signals: () => signals,
    })
    runtimes.push(made)
    const fake = createFakeSource({ objects: OBJECTS })
    fake.rightsSnapshot = {
      userId: "00000000-0000-4000-8000-0000000000a1",
      scopeSets: [],
      rights: [],
      members: [],
      heldContainers: [],
      dimensionValues: [],
    }
    fake.rightsVersion = "1".repeat(64)
    box.read = (items) => fake.adapter.read(items)
    made.onRightsChange(() => {})
    await settle()
    expect(signals.subscribed().size).toBeGreaterThan(0)
    return made
  }
  const pass = (ms: number) =>
    act(async () => void (await vi.advanceTimersByTimeAsync(ms)))

  it("follows the runtime and shows the state of the new one after replace", async () => {
    const runtime = await offline()
    const holder = createRuntimeHolder(runtime)
    const probe = mount(holder, () => useLiveUpdatesLost())
    expect(probe.frames).toEqual([false])
    await pass(10_000)
    expect(probe.frames).toEqual([false, true])
    const next = await offline()
    act(() => holder.replace(next))
    expect(probe.last()).toBe(false)
    await pass(10_000)
    expect(probe.last()).toBe(true)
  })

  it("answers false without a runtime", () => {
    const probe = mount(createRuntimeHolder(), () => useLiveUpdatesLost())
    expect(probe.frames).toEqual([false])
  })

  it("answers false on the server and in the hydration frame", async () => {
    const runtime = await offline()
    await pass(10_000)
    expect(runtime.liveUpdatesLost).toBe(true)
    const holder = createRuntimeHolder(runtime)
    const frames: string[] = []
    const Probe = () => {
      const answer = String(useLiveUpdatesLost())
      frames.push(answer)
      return answer
    }
    const tree = () =>
      createElement(DataRuntimeProvider, {
        holder,
        children: createElement(Probe),
      })
    const html = renderToString(tree())
    expect(html).toBe("false")
    frames.length = 0
    const container = document.createElement("div")
    container.innerHTML = html
    const errors: unknown[] = []
    let root: ReturnType<typeof hydrateRoot> | undefined
    await act(async () => {
      root = hydrateRoot(container, tree(), {
        onRecoverableError: (error) => errors.push(error),
      })
    })
    expect(frames).toEqual(["false", "true"])
    expect(errors).toEqual([])
    act(() => root!.unmount())
  })
})

// `client-data.md` «Публічний API читання», «Картка `useRow`»: без ключа хук
// не тримає вигляду й не читає.
describe("useRow without a key", () => {
  const silent = {
    row: undefined,
    tabularSections: {},
    writable: "stale-row",
    editable: false,
    status: "ready",
    needsRefresh: false,
    isStale: false,
  }

  it("null → key → null: no view and no read at null, the view is released after the key", async () => {
    const { fake, runtime, core } = makeRuntime()
    seed(fake, 1, 1)
    let id: string | null = null
    const card = mount(createRuntimeHolder(runtime), () =>
      useRow({ object: TASK, id, tabularSections: ["lines"] })
    )
    await flush()
    expect(card.last()).toMatchObject(silent)
    expect(card.last().fieldWritable("title")).toBe("stale-row")
    expect(card.last().now()).toEqual({ row: undefined, purged: false })
    card.last().refresh()
    await flush()
    expect(core.activeViews(TASK)).toHaveLength(0)
    expect(fake.log).toHaveLength(0)

    id = key(1)
    card.rerender()
    await flush()
    expect(card.last().row?.key).toBe(key(1))
    expect(core.activeViews(TASK)).not.toHaveLength(0)

    vi.useFakeTimers()
    try {
      id = null
      card.rerender()
      expect(card.last()).toMatchObject(silent)
      vi.advanceTimersByTime(DEFAULT_CORE_LIMITS.releaseDelayMs)
      expect(core.activeViews(TASK)).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("without a runtime a null key is ready, not loading", () => {
    const probe = mount(createRuntimeHolder(), () =>
      useRow({ object: TASK, id: null })
    )
    expect(probe.frames).toHaveLength(1)
    expect(probe.last()).toMatchObject(silent)
  })
})

describe("useRow with include", () => {
  it("a changed include is another view: the targets come with the row", async () => {
    const clientId = "00000000-0000-4000-8000-000000000301"
    const client = catalogEntry({
      id: clientId,
      name: "Client",
      kindLabel: "client",
      table: { schema: "public", name: "client" },
      tabularSections: [],
    })
    const { fake, runtime } = makeRuntime({
      objects: [
        {
          ...task,
          attributes: [
            ...task.attributes,
            catalogEntryAttribute({
              id: "00000000-0000-4000-8000-000000000320",
              name: "client",
              column: "client_id",
              type: "Ref",
              required: false,
              maxLength: undefined,
              ref: { object: clientId, constraint: "task_client_id_fkey" },
            }),
          ],
        },
        ...OBJECTS.slice(1),
        client,
      ],
    })
    fake.insert("Catalog.Client", {
      ref: key(2),
      org: S,
      title: "Alpha",
      notes: "",
    })
    seed(fake, 1, 1)
    fake.edit(TASK, key(1), { client: key(2) })
    let include: string[] = []
    const card = mount(createRuntimeHolder(runtime), () =>
      useRow({ object: TASK, id: key(1), include })
    )
    await flush()
    include = ["client"]
    card.rerender()
    await flush()
    // Рядок уже в сховищі, тож новий вигляд сам не читає: цілі несе читання.
    card.last().refresh()
    await flush()
    expect(card.last().row).toMatchObject({
      refs: { client: { key: key(2) } },
    })
  })
})
