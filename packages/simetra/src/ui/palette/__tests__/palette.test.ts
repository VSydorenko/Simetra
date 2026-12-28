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
import { serverEvents } from "../../../data/store/testing/server-events"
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
import { Palette, type PaletteItem, type PaletteObject } from "../palette"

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
      id: `${idOf(n)}#code`,
      ...{ name: "code", column: "code", maxLength: 11 },
    }),
  ],
  presentation: { attribute: "title" },
  search: { fields: ["title", "code"], mode: "contains" },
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
function rightsFor(fake: FakeSource, numbers: number[], creates = numbers) {
  grant(
    fake,
    snapshotOf(
      numbers.flatMap((n) =>
        [S, T].flatMap((scope) => [
          readRow(scope, { object: label(n) }),
          ...(creates.includes(n)
            ? [readRow(scope, { object: label(n), action: "create" })]
            : []),
        ])
      )
    )
  )
}

async function opened(
  count: number,
  options: {
    readable?: number[]
    creatable?: number[]
    scope?: SelectedScope
    frame?: Partial<
      Record<"commands" | "openPages" | "recent" | "sections", string[]>
    >
  } = {}
) {
  vi.useFakeTimers()
  const numbers = Array.from({ length: count }, (_, i) => i + 1)
  const entries = numbers.map((n) => kind(n))
  const fake = createFakeSource({ objects: entries })
  for (const n of numbers) {
    const row = (k: number, title: string, org = S, code = "") =>
      fake.insert(ref(n), {
        ref: idOf(n * 100 + k),
        ...{ org, title, code, notes: "" },
      })
    row(1, `Vector ${n}`, S, "00000000123")
    row(2, `Vesta ${n}`)
    row(3, `Vector alien ${n}`, T)
  }
  rightsFor(fake, options.readable ?? numbers, options.creatable)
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
  const given = (group: "commands" | "openPages" | "recent" | "sections") =>
    (options.frame?.[group] ?? []).map((title): PaletteItem => ({
      id: `${group}:${title}`,
      title,
      run: () => void calls.push(title),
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
                openReport: () => undefined,
                useLeaving: () => false,
              },
            },
            createElement(
              DataRuntimeProvider,
              { holder },
              createElement(Palette, {
                ...{ open, onClose, objects },
                commands: given("commands"),
                openPages: given("openPages"),
                recent: given("recent"),
                groups: [
                  { id: "sections", title: "S", lines: given("sections") },
                ],
              })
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
    events: serverEvents(runtime),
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
    title: (group: string) =>
      document.querySelector(`[data-group="${group}"] .simetra-command__group`)
        ?.textContent,
    groups: () =>
      [...document.querySelectorAll<HTMLElement>("[data-group]")].map(
        (one) => one.dataset.group
      ),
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

describe("the groups", () => {
  it("idle: five of a group and every command of the frame, the recent before the sections; a text takes the recent away and puts the matches last", async () => {
    const many = [1, 2, 3, 4, 5, 6].map((n) => `Vector page ${n}`)
    const o = await opened(6, {
      frame: {
        commands: ["Theme: Dark", "Theme: Light"],
        openPages: many,
        recent: ["Vector recent"],
        sections: ["Vector section"],
      },
    })
    expect(o.groups()).toEqual(["commands", "open", "records", "sections"])
    expect(o.lines("commands")).toHaveLength(7)
    expect(o.lines("commands").slice(5)).toEqual([
      "Theme: Dark",
      "Theme: Light",
    ])
    expect(o.lines("open")).toEqual(many.slice(0, 5))
    expect(o.lines("records")).toEqual(["Vector recent"])
    expect(o.title("records")).toBe("Opened recently")

    o.type("vector")
    await pause()
    // Збіги — нижче: перший рядок під `Enter` від них не зсувається.
    expect(o.groups()).toEqual(["open", "sections", "records", "lists"])
    expect(o.lines("open")).toEqual(many)
    expect(o.lines("records")).not.toContain("Vector recent")
    expect(o.title("records")).toBe("Records")
    o.type("theme")
    expect(o.lines("commands")).toEqual(["Theme: Dark", "Theme: Light"])
  })
})

describe("the records", () => {
  it("two requests after the pause: by an index, then a scan for the objects with too few; the rest in the lists", async () => {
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
    // 13-й об'єкт не питаємо, решта — одним запитом кожної хвилі.
    const twelve = Array.from({ length: 12 }, (_, i) => ref(i + 1))
    expect(o.asked()).toEqual([twelve, twelve])
    // Стільки, скільки показуємо, із запасом, а не сторінка списку.
    expect(
      o.fake.log.flatMap(({ query }) =>
        query !== undefined && "limit" in query ? [query.limit] : []
      )
    ).toEqual(Array.from({ length: 24 }, () => 5))
    expect(o.lines("records")).toEqual(
      Array.from({ length: 12 }, (_, i) => `Vector ${i + 1}`)
    )
    expect(o.status()).toBe("Look for the rest in their own lists")
    expect(o.lines("lists")).toEqual(
      [1, 2, 3, 4, 5].map((n) => `Search for «vec» in the list: Things ${n}`)
    )
  })

  it("a short code and a part of the name find the record; the line says the field that is not the name", async () => {
    const o = await opened(1)
    const notes = () =>
      [
        ...document.querySelectorAll(
          '[data-group="records"] .simetra-command__note'
        ),
      ].map((one) => one.textContent)
    o.type("123")
    await pause()
    expect(o.lines("records")).toEqual(["Vector 1"])
    expect(notes()).toEqual(["code: 00000000123 · Things 1"])
    o.type("ctor")
    await pause()
    expect(o.lines("records")).toEqual(["Vector 1"])
    expect(notes()).toEqual(["Things 1"])
  })

  it("enough matches by the index: no scan", async () => {
    const o = await opened(1)
    for (const k of [10, 11])
      o.fake.insert(ref(1), {
        ref: idOf(100 + k),
        ...{ org: S, title: `Vector 1${k}`, code: "", notes: "" },
      })
    o.type("vec")
    await pause()
    expect(o.lines("records")).toHaveLength(3)
    expect(o.asked()).toHaveLength(1)
  })

  it("the scan adds its rows below; until it is answered the palette says it reads, and a failure hides nothing", async () => {
    const o = await opened(2)
    o.fake.insert(ref(1), {
      ref: idOf(110),
      ...{ org: S, title: "Big vector", code: "", notes: "" },
    })
    o.fake.mode = "manual"
    o.type("vec")
    await pause()
    const answer = (step: () => void) =>
      act(async () => {
        step()
        await settle()
      })
    await answer(() => o.fake.deliverAll())
    expect(o.lines("records")).toEqual(["Vector 1", "Vector 2"])
    expect(o.status()).toBe("Loading…")
    await answer(() => {
      o.fake.take().answer()
      o.fake.take().fail("command.timeout")
    })
    expect(o.lines("records")).toEqual(["Vector 1", "Vector 2", "Big vector"])
    expect(o.status()).toBe("Look for the rest in their own lists")
  })

  // База дочитує й те, від чого людина пішла: скани не мають накопичуватись.
  it("one scan at a time: none for a text already left", async () => {
    const o = await opened(1)
    o.fake.mode = "manual"
    const deliver = () =>
      act(async () => {
        o.fake.deliverAll()
        await settle()
      })
    const scans = () =>
      o.fake.log.flatMap(({ query }) =>
        JSON.stringify(query).includes('"contains"') ? [query] : []
      ).length
    o.type("vec")
    await pause()
    o.type("ves")
    await deliver()
    expect(scans()).toBe(0)
    await pause()
    await deliver()
    expect(scans()).toBe(1)
    const running = o.fake.take()
    o.type("vect")
    await pause()
    await deliver()
    expect(o.lines("records")).toEqual(["Vector 1"])
    expect(scans()).toBe(1)
    await act(async () => {
      running.answer()
      await settle()
    })
    expect(scans()).toBe(2)
  })

  it("an object that was asked has more than was read: the rest is named, and «nothing» is not said", async () => {
    const o = await opened(1)
    for (let k = 10; k < 16; k++)
      o.fake.insert(ref(1), {
        ref: idOf(100 + k),
        ...{ org: S, title: `Zeta ${k}`, code: "", notes: "" },
      })
    o.type("zeta")
    await pause()
    expect(o.lines("records")).toHaveLength(3)
    // Прочитані п'ять переїхали в чужий скоуп: суддя відсіює всі.
    for (let k = 10; k < 15; k++)
      await act(async () => {
        const change = o.events.foreignChange(ref(1), idOf(100 + k), { org: T })
        await vi.advanceTimersByTimeAsync(500)
        await change
      })
    expect(o.lines("records")).toEqual([])
    expect(o.status()).toBe("Look for the rest in their own lists")
  })

  it("no match in the first twelve objects of thirteen: both are said", async () => {
    const o = await opened(13)
    o.type("zzz")
    await pause()
    expect(o.status()).toBe(
      "Nothing found Look for the rest in their own lists"
    )
  })

  it("an object without the right to read: no request, no line of its list", async () => {
    const o = await opened(2, { readable: [2] })
    o.type("vec")
    await pause()
    expect(o.asked().flat()).toEqual([ref(2), ref(2)])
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

describe("the lines", () => {
  it("«Create» asks the right of each object, not of a neighbour", async () => {
    await opened(3, { creatable: [1, 3] })
    expect(
      [...document.querySelectorAll<HTMLElement>("[data-line]")].map(
        (one) => one.dataset.line
      )
    ).toEqual([`create:${ref(1)}`, `create:${ref(3)}`])
  })

  it("more matches of one object than shown: a line says so", async () => {
    const o = await opened(1)
    for (const k of [10, 11, 12])
      o.fake.insert(ref(1), {
        ref: idOf(100 + k),
        ...{ org: S, title: `Vector 1${k}`, code: "", notes: "" },
      })
    o.type("vec")
    await pause()
    expect(o.lines("records")).toHaveLength(3)
    expect(o.status()).toBe("Look for the rest in their own lists")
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

  it("a line that slid under the highlight by the scan is not run", async () => {
    const o = await opened(1)
    o.fake.insert(ref(1), {
      ref: idOf(110),
      ...{ org: S, title: "Big vector", code: "", notes: "" },
    })
    o.fake.mode = "manual"
    const deliver = () =>
      act(async () => {
        o.fake.deliverAll()
        await settle()
      })
    o.type("vec")
    await pause()
    await deliver()
    expect(o.lines("records")).toEqual(["Vector 1"])
    // Перший рядок підсвічено й без стрілки; стрілка — на рядок списку.
    await o.press("ArrowDown")
    await deliver()
    expect(o.lines("records")).toEqual(["Vector 1", "Big vector"])
    await o.press("Enter")
    expect(o.calls).toEqual([])
  })
})
