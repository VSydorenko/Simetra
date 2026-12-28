// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react"
import { Component, createElement, type ReactNode } from "react"
import { renderToString } from "react-dom/server"
import type { SourceAdapter } from "simetra/model"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  KERNEL_HASH,
  RECORDER_ID,
  catalogEntry,
  catalogEntryRecords,
} from "../../../model/runtime/__tests__/entries"
import { SUBJECT, clientCatalog, ok } from "../../__tests__/support"
import { runtimeHandleOf } from "../../runtime/handle"
import { createRuntimeHolder } from "../../runtime/holder"
import { createDataRuntime, type DataRuntime } from "../../runtime/runtime"
import {
  OBJECTS,
  S,
  key,
  registerReads,
  seed,
  settle,
} from "../../store/__tests__/core-support"
import {
  STOCK,
  hours,
  movement,
  named,
} from "../../store/__tests__/result-support"
import { createFakeSource } from "../../store/testing/fake-source"
import {
  DataRuntimeProvider,
  useResult,
  type UseResultInput,
  type UseResultResult,
} from "../index"

// Хук над справжнім рантаймом і фейковим сервером: публічний шлях
// `createDataRuntime` → тримач → хук.

// Параметр `recorder` регістра вимагає документа-реєстратора в каталозі.
/** Регістр, у який пишуть: відповіді на запис транспорт тут не має. */
const rates = catalogEntryRecords({ kernelHash: KERNEL_HASH })
const objects = [
  ...OBJECTS,
  catalogEntry({
    ...{ id: RECORDER_ID, kind: "Document", name: "Doc", kindLabel: "doc" },
  }),
]
/** Більше за перший крок (200) і менше за другий. */
const ROWS = 300
const runtimes: DataRuntime[] = []
afterEach(() => {
  cleanup()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})
const flush = () => act(async () => void (await settle()))

function setup() {
  const fake = createFakeSource({ objects, registers: [named, rates] })
  fake.setRegisterRows(
    STOCK,
    "movements",
    Array.from({ length: ROWS }, (_, i) => ({
      ...movement(i + 1, String(i + 1)),
      task: key(i + 1),
    }))
  )
  seed(fake, 1, 2)
  const runtime = createDataRuntime({
    catalog: { ...clientCatalog(), objects, registers: [named, rates] },
    transport: async (body) => {
      if (body.request.type !== "read") return ok(null)
      return ok(
        await fake.adapter.read(
          body.request.items as Parameters<SourceAdapter["read"]>[0]
        )
      )
    },
    subject: SUBJECT,
    log: () => {},
  })
  runtimes.push(runtime)
  return { fake, runtime, reads: () => registerReads(fake, STOCK).length }
}

const input = (over: Partial<UseResultInput> = {}): UseResultInput => ({
  query: {
    register: { kind: "AccumulationRegister", name: "Stock" },
    source: "movements",
  },
  ...over,
})

function mount(runtime: DataRuntime | undefined, first: UseResultInput) {
  const holder = createRuntimeHolder(runtime)
  const frames: UseResultResult[] = []
  const Probe = ({ value }: { value: UseResultInput }) => {
    frames.push(useResult(value))
    return null
  }
  const tree = (value: UseResultInput) =>
    createElement(DataRuntimeProvider, {
      holder,
      children: createElement(Probe, { value }),
    })
  const view = render(tree(first))
  return {
    ...{ holder, frames, tree },
    last: () => frames[frames.length - 1]!,
    rerender: (value: UseResultInput) => view.rerender(tree(value)),
  }
}

describe("useResult", () => {
  it("gives the rows with their names and grows", async () => {
    const { runtime, reads } = setup()
    const view = mount(runtime, input({ include: ["task"] }))
    expect(view.last()).toMatchObject({ status: "loading", rows: [] })
    await flush()
    expect(view.last()).toMatchObject({
      ...{ status: "ready", hasMore: true, atLimit: false },
      ...{ isStale: false, isUnconfirmed: false },
    })
    expect(
      view
        .last()
        .rows.slice(0, 2)
        .map(({ refs }) => refs.task)
    ).toMatchObject([{ values: { title: "t1" } }, { values: { title: "t2" } }])
    act(() => view.last().loadMore())
    expect(view.last()).toMatchObject({ status: "refreshing", hasMore: true })
    expect(view.last().rows).toHaveLength(200)
    await flush()
    expect(view.last()).toMatchObject({ status: "ready", hasMore: false })
    expect(view.last().rows).toHaveLength(ROWS)
    expect(reads()).toBe(2)
  })

  it("an equal input in a new object is the same view, and the result the same object", async () => {
    const { runtime, reads } = setup()
    const view = mount(runtime, input())
    await flush()
    const before = view.last()
    view.rerender(input())
    await flush()
    expect(view.last()).toBe(before)
    expect(reads()).toBe(1)
  })

  it("another query is another view from its first rows", async () => {
    const { runtime } = setup()
    const view = mount(runtime, input())
    await flush()
    act(() => view.last().loadMore())
    await flush()
    expect(view.last().rows).toHaveLength(ROWS)
    const { query } = input()
    const orderBy = [{ attribute: "lineNumber", direction: "asc" }] as const
    view.rerender(input({ query: { ...query, orderBy: [...orderBy] } }))
    await flush()
    expect(view.last()).toMatchObject({ status: "ready", hasMore: true })
    expect(view.last().rows).toHaveLength(200)
  })

  it("without a runtime it is loading, and after its close purged with the reason", async () => {
    const { runtime } = setup()
    const view = mount(undefined, input())
    expect(view.last()).toMatchObject({ status: "loading", rows: [] })
    expect(view.last().isUnconfirmed).toBe(false)
    act(() => view.holder.replace(runtime))
    await flush()
    expect(hours(view.last()).slice(0, 2)).toEqual(["1", "2"])
    act(() => view.holder.replace(undefined, "signed-out"))
    expect(view.last()).toMatchObject({
      ...{ status: "purged", reason: "signed-out", rows: [] },
      ...{ hasMore: false, atLimit: false, isUnconfirmed: false },
    })
    act(() => view.last().loadMore())
  })

  it("a write with a lost answer renders the rows as unconfirmed until they are read", async () => {
    const { fake, runtime } = setup()
    const row = { org: S, region: S, rate: "41" }
    fake.setRegisterRows("InformationRegister.Rates", "records", [row])
    const register = { kind: "InformationRegister", name: "Rates" } as const
    const view = mount(runtime, { query: { register, source: "records" } })
    await flush()
    const shown = (from = 0) =>
      view.frames
        .slice(from)
        .map((frame) => [
          frame.status,
          frame.isUnconfirmed,
          frame.rows[0]?.values.rate,
        ])
    expect(shown().at(-1)).toEqual(["ready", false, "41"])
    const from = view.frames.length
    fake.hold = (read) => read.register !== undefined
    runtimeHandleOf(runtime).writer.writeRecords("InformationRegister.Rates", [
      {
        ...{ mode: "merge", filter: { org: S, region: S } },
        ...{ records: [{ rate: "43" }], expected: [row] },
      },
    ])
    await flush()
    expect(shown(from).at(-1)).toEqual(["refreshing", true, "41"])
    fake.hold = undefined
    act(() => fake.deliverAll())
    await flush()
    expect(shown().at(-1)).toEqual(["ready", false, "41"])
  })

  it("renders on the server as loading and sends nothing", () => {
    const { runtime, reads } = setup()
    const holder = createRuntimeHolder(runtime)
    const Status = () => {
      const { status, isUnconfirmed } = useResult(input())
      return createElement("i", null, `${status} ${isUnconfirmed}`)
    }
    expect(
      renderToString(
        createElement(DataRuntimeProvider, {
          holder,
          children: createElement(Status),
        })
      )
    ).toBe("<i>loading false</i>")
    expect(reads()).toBe(0)
  })

  it("throws a refused input to the error boundary", () => {
    const { runtime, reads } = setup()
    const caught: unknown[] = []
    class Boundary extends Component<{ children?: ReactNode }> {
      override state = { failed: false }
      static getDerivedStateFromError = () => ({ failed: true })
      override componentDidCatch(error: unknown) {
        caught.push(error)
      }
      override render() {
        return this.state.failed ? null : this.props.children
      }
    }
    vi.spyOn(console, "error").mockImplementation(() => {})
    const Probe = () => {
      useResult(input({ include: ["recorder"] }))
      return null
    }
    render(
      createElement(DataRuntimeProvider, {
        holder: createRuntimeHolder(runtime),
        children: createElement(Boundary, null, createElement(Probe)),
      })
    )
    vi.restoreAllMocks()
    expect(caught).toMatchObject([{ code: "data.include-not-ref" }])
    expect(reads()).toBe(0)
  })
})
