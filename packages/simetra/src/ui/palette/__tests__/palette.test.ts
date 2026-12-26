// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createDataRuntime, type DataRuntime } from "simetra/data"
import { DataRuntimeProvider } from "simetra/data/react"
import type { CatalogEntry } from "simetra/model"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import { S, settle, task } from "../../../data/store/__tests__/core-support"
import {
  T,
  grant,
  readRow,
  snapshotOf,
} from "../../../data/store/__tests__/rights-support"
import {
  createFakeSource,
  type FakeSource,
} from "../../../data/store/testing/fake-source"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import {
  catalogEntryAttribute,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import { CatalogProvider } from "../../catalog"
import { MessagesProvider } from "../../messages"
import { NavigationProvider } from "../../navigation"
import { SelectedScopeProvider, type SelectedScope } from "../../selected-scope"
import { Palette, type PaletteObject } from "../palette"

// Правила палітри, від яких залежать чужі дані, зайві запити й «не той запис».
// Вигляд, фокус і перехід судить e2e.

const runtimes: DataRuntime[] = []
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})

const idOf = (n: number) =>
  `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`
const name = (n: number) => `Kind${n}`
const ref = (n: number) => `Catalog.${name(n)}`
const label = (n: number) => `kind${n}`

/** Скоуплений об'єкт із власним правом, пошуком за назвою й кодом. */
const kind = (n: number, over: Partial<CatalogEntry> = {}): CatalogEntry => ({
  ...task,
  id: idOf(n),
  name: name(n),
  title: { en: `Things ${n}` },
  kindLabel: label(n),
  table: { schema: "public", name: label(n) },
  tabularSections: [],
  attributes: [
    ...task.attributes,
    catalogEntryAttribute({
      id: `${idOf(n)}#number`,
      ...{ name: "number", column: "number", maxLength: 11 },
    }),
  ],
  presentation: { attribute: "title" },
  search: { fields: ["title", "number"], mode: "contains" },
  operationFacts: { create: { right: "create" } },
  rights: catalogRights({
    actions: [
      { action: "read", extents: [{ form: "any" }] },
      { action: "create", extents: [{ form: "any" }] },
    ],
  }),
  ...over,
})

const flush = () => act(async () => void (await settle()))
const pause = async () => {
  await act(async () => void (await vi.advanceTimersByTimeAsync(260)))
  await flush()
}

// Право є в обох скоупах: чужий рядок прибирає умова запиту, а не права.
function rightsFor(fake: FakeSource, numbers: number[]) {
  grant(
    fake,
    snapshotOf(
      numbers.flatMap((n) =>
        [S, T].flatMap((scope) => [
          readRow(scope, { object: label(n) }),
          readRow(scope, { object: label(n), action: "create" }),
        ])
      )
    )
  )
}

async function opened(
  count: number,
  options: {
    readable?: number[]
    scope?: SelectedScope
  } = {}
) {
  vi.useFakeTimers()
  const numbers = Array.from({ length: count }, (_, i) => i + 1)
  const entries = numbers.map((n) => kind(n))
  const fake = createFakeSource({ objects: entries })
  for (const n of numbers) {
    const row = (k: number, title: string, org = S, number = "") =>
      fake.insert(ref(n), {
        ref: idOf(n * 100 + k),
        ...{ org, title, number, notes: "" },
      })
    row(1, `Vector ${n}`, S, "00000000123")
    row(2, `Vesta ${n}`)
    row(3, `Vector alien ${n}`, T)
  }
  rightsFor(fake, options.readable ?? numbers)
  const catalog = testCatalog(entries)
  const { runtime } = createTestRuntime({
    fake,
    catalog,
    // Без власних адаптерів об'єктів: спільний транспорт і складає їх в один
    // запит.
    create: (given) =>
      createDataRuntime({ ...given, sources: undefined, catalog }),
  })
  runtimes.push(runtime)
  const holder = createRuntimeHolder(runtime)
  const calls: string[] = []
  const onClose = vi.fn()
  const objects = numbers.map((n): PaletteObject => ({
    object: ref(n),
    title: `Things ${n}`,
    openCard: (key) => void calls.push(`card ${n} ${key}`),
    openList: (text) => void calls.push(`list ${n} ${text}`),
  }))
  const element = (open: boolean) =>
    createElement(
      MessagesProvider,
      { locale: "en" },
      createElement(
        CatalogProvider,
        { catalog },
        createElement(
          SelectedScopeProvider,
          { value: options.scope ?? { org: S } },
          createElement(
            NavigationProvider,
            {
              adapter: {
                openCard: vi.fn(),
                list: vi.fn(),
                newCard: (object) => () => void calls.push(`new ${object}`),
                useExitGuard: () => {},
                leave: (proceed) => proceed(),
                useLeaving: () => false,
              },
            },
            createElement(
              DataRuntimeProvider,
              { holder },
              createElement(Palette, { open, onClose, objects, groups: [] })
            )
          )
        )
      )
    )
  const view = render(element(true))
  onClose.mockImplementation(() => view.rerender(element(false)))
  await flush()
  const input = () => document.querySelector<HTMLInputElement>("input")!
  return {
    fake,
    calls,
    holder,
    onClose,
    input,
    type: (value: string) =>
      act(() => void fireEvent.change(input(), { target: { value } })),
    press: (key: string) =>
      act(async () => {
        fireEvent.keyDown(input(), { key })
        await settle()
      }),
    lines: (group: string) =>
      [
        ...document.querySelectorAll(
          `[data-group="${group}"] .simetra-command__title`
        ),
      ].map((one) => one.textContent),
    status: () =>
      document.querySelector(".simetra-command__status")?.textContent,
    /** Об'єкти сторінок, які питали, за запитами. */
    asked: () =>
      fake.requestParts
        .map((parts) =>
          parts.flatMap(({ query }) =>
            query !== undefined && "where" in query
              ? [`${query.object.kind}.${query.object.name}`]
              : []
          )
        )
        .filter((one) => one.length > 0),
  }
}

describe("the records", () => {
  it("one request after the pause: by the start of the name, in the scope of the list; the rest in the lists", async () => {
    const o = await opened(13)
    o.type("v")
    await pause()
    expect(o.asked()).toEqual([])
    expect(o.status()).toBe("Type at least two characters to find records")
    o.type("create")
    expect(o.lines("commands")).toHaveLength(13)
    o.type("ve")
    o.type("vec")
    await pause()
    // 13-й об'єкт не питаємо, решта — одним запитом.
    expect(o.asked()).toEqual([
      Array.from({ length: 12 }, (_, i) => ref(i + 1)),
    ])
    expect(o.lines("records")).toEqual(
      Array.from({ length: 12 }, (_, i) => `Vector ${i + 1}`)
    )
    expect(o.status()).toBe("Look for the rest in their own lists")
    expect(o.lines("lists")).toEqual(
      [1, 2, 3, 4, 5].map((n) => `Search for «vec» in the list: Things ${n}`)
    )
  })

  it("a short number finds the record; no match says the list looks inside", async () => {
    const o = await opened(1)
    o.type("123")
    await pause()
    expect(o.lines("records")).toEqual(["Vector 1"])
    o.type("ctor")
    await pause()
    expect(o.lines("records")).toEqual([])
    expect(o.status()).toContain("also searches inside the name")
    expect(o.lines("lists")).toHaveLength(1)
  })

  it("an object without the right to read: no request, no line of its list", async () => {
    const o = await opened(2, { readable: [2] })
    o.type("vec")
    await pause()
    expect(o.asked()).toEqual([[ref(2)]])
    expect(o.lines("records")).toEqual(["Vector 2"])
    expect(o.lines("lists")).toEqual(["Search for «vec» in the list: Things 2"])
  })

  it("a revoked right and another runtime take the found records away", async () => {
    const o = await opened(2)
    o.type("vec")
    await pause()
    expect(o.lines("records")).toEqual(["Vector 1", "Vector 2"])
    rightsFor(o.fake, [2])
    await act(async () => {
      // Повернення до вкладки звіряє права.
      o.holder.current()!.suspend()
      await vi.advanceTimersByTimeAsync(60_000)
      o.holder.current()!.resume()
      await vi.advanceTimersByTimeAsync(5_000)
      await settle()
    })
    expect(o.lines("records")).toEqual(["Vector 2"])
    await act(async () => {
      o.holder.replace(undefined)
      await settle()
    })
    expect(o.lines("records")).toEqual([])
  })

  it("an answer for an older text is not shown under a newer one", async () => {
    const o = await opened(1)
    o.fake.mode = "manual"
    o.type("vec")
    await pause()
    o.type("ves")
    await act(async () => {
      o.fake.deliverAll()
      await settle()
    })
    expect(o.lines("records")).toEqual([])
    await pause()
    await act(async () => {
      o.fake.deliverAll()
      await settle()
    })
    expect(o.lines("records")).toEqual(["Vesta 1"])
  })
})

describe("the keyboard", () => {
  it("Enter runs the first line once the palette is closed", async () => {
    const o = await opened(1)
    await o.press("Enter")
    expect(o.onClose).toHaveBeenCalledTimes(1)
    expect(o.calls).toEqual([`new ${ref(1)}`])
  })

  it("a line that cannot run says why, and Enter leaves the palette as it is", async () => {
    const o = await opened(1, { scope: {} })
    expect(document.querySelector("[data-line]")!.textContent).toContain(
      "first choose"
    )
    await o.press("Enter")
    expect(o.onClose).toHaveBeenCalledTimes(0)
    expect(o.calls).toEqual([])
  })

  it("Esc closes and runs nothing", async () => {
    const o = await opened(1)
    await act(async () => void (await vi.advanceTimersByTimeAsync(50)))
    await o.press("Escape")
    expect(o.onClose).toHaveBeenCalledTimes(1)
    expect(o.calls).toEqual([])
  })

  // Рядки записів стають над рядком списку, який людина вже вибрала стрілкою.
  it("a line that slid under the highlight is not run", async () => {
    const o = await opened(2)
    o.type("vec")
    await o.press("ArrowDown")
    await pause()
    expect(o.lines("records")).toEqual(["Vector 1", "Vector 2"])
    await o.press("Enter")
    expect(o.calls).toEqual([])
    await o.press("Enter")
    expect(o.calls).toEqual([`card 2 ${idOf(201)}`])
  })
})
