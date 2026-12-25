// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react"
import { Component, createElement, type ReactNode } from "react"
import { renderToString } from "react-dom/server"
import type { SourceAdapter } from "simetra/model"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  OBJECT_ID,
  RECORDER_ID,
  catalogEntry,
  catalogEntryAttribute,
  catalogEntryRegister,
} from "../../../model/runtime/__tests__/entries"
import { SUBJECT, clientCatalog, ok } from "../../__tests__/support"
import { createRuntimeHolder } from "../../runtime/holder"
import { createDataRuntime, type DataRuntime } from "../../runtime/runtime"
import {
  OBJECTS,
  key,
  registerReads,
  seed,
  settle,
} from "../../store/__tests__/core-support"
import { STOCK, hours, movement } from "../../store/__tests__/result-support"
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
const objects = [
  ...OBJECTS,
  catalogEntry({
    ...{ id: RECORDER_ID, kind: "Document", name: "Doc", kindLabel: "doc" },
  }),
]
const base = catalogEntryRegister()
const stock = catalogEntryRegister({
  movements: {
    ...base.movements!,
    columns: [
      ...base.movements!.columns,
      catalogEntryAttribute({
        ...{ name: "task", column: "task_id", type: "Ref", required: false },
        ref: { object: OBJECT_ID, constraint: "stock_task_id_fkey" },
      }),
    ],
  },
})

const runtimes: DataRuntime[] = []
afterEach(() => {
  cleanup()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})
const flush = () => act(async () => void (await settle()))

function setup() {
  const fake = createFakeSource({ objects, registers: [stock] })
  fake.setRegisterRows(
    STOCK,
    "movements",
    [1, 2, 3].map((n) => ({ ...movement(n, String(n)), task: key(n) }))
  )
  seed(fake, 1, 2)
  const runtime = createDataRuntime({
    catalog: { ...clientCatalog(), objects, registers: [stock] },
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
  limit: 2,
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
  it("gives the page with its names and turns it", async () => {
    const { runtime, reads } = setup()
    const view = mount(runtime, input({ include: ["task"] }))
    expect(view.last()).toMatchObject({ status: "loading", rows: [] })
    await flush()
    expect(view.last()).toMatchObject({
      ...{ status: "ready", offset: 0, hasNext: true, hasPrevious: false },
      ...{ atOffsetLimit: false, isStale: false },
    })
    expect(view.last().rows.map(({ refs }) => refs.task)).toMatchObject([
      { values: { title: "t1" } },
      { values: { title: "t2" } },
    ])
    act(() => view.last().nextPage())
    expect(hours(view.last())).toEqual(["1", "2"])
    await flush()
    expect(hours(view.last())).toEqual(["3"])
    act(() => view.last().previousPage())
    await flush()
    expect(hours(view.last())).toEqual(["1", "2"])
    expect(reads()).toBe(3)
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

  it("another limit is another view from its first page", async () => {
    const { runtime } = setup()
    const view = mount(runtime, input())
    await flush()
    act(() => view.last().nextPage())
    await flush()
    expect(view.last().offset).toBe(2)
    view.rerender(input({ limit: 1 }))
    await flush()
    expect(view.last().offset).toBe(0)
    expect(hours(view.last())).toEqual(["1"])
  })

  it("without a runtime it is loading, and after its close purged with the reason", async () => {
    const { runtime } = setup()
    const view = mount(undefined, input())
    expect(view.last()).toMatchObject({ status: "loading", rows: [] })
    act(() => view.holder.replace(runtime))
    await flush()
    expect(hours(view.last())).toEqual(["1", "2"])
    act(() => view.holder.replace(undefined, "signed-out"))
    expect(view.last()).toMatchObject({
      ...{ status: "purged", reason: "signed-out", rows: [] },
    })
    act(() => view.last().nextPage())
  })

  it("renders on the server as loading and sends nothing", () => {
    const { runtime, reads } = setup()
    const holder = createRuntimeHolder(runtime)
    const Status = () =>
      createElement("i", null, useResult(input()).status) as ReactNode
    expect(
      renderToString(
        createElement(DataRuntimeProvider, {
          holder,
          children: createElement(Status),
        })
      )
    ).toBe("<i>loading</i>")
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
