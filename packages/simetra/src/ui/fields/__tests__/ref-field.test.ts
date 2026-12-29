// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement, Profiler, useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { DataRuntimeProvider, type RowView } from "simetra/data/react"
import {
  standardElementId,
  type CatalogEntry,
  type CatalogEntryAttribute,
} from "simetra/model"
import { en } from "simetra/ui/model"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import { createDataRuntime } from "../../../data/runtime/runtime"
import {
  OBJECTS,
  S,
  key,
  settle,
  task,
} from "../../../data/store/__tests__/core-support"
import { createFakeSource } from "../../../data/store/testing/fake-source"
import { serverEvents } from "../../../data/store/testing/server-events"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import type { CoreLimits } from "../../../data/store/types"
import {
  catalogEntry,
  catalogEntryAttribute,
  catalogRights,
} from "../../../model/runtime/__tests__/entries"
import { CatalogProvider } from "../../catalog"
import { Dialog } from "../../primitives/dialog"
import { Field } from "../../primitives/field"
import { SelectedScopeProvider } from "../../selected-scope"
import { FieldEditor } from "../field"
import type { RowScope } from "../ref-search"

const CLIENT = "Catalog.Client"
const CLIENT_ID = "00000000-0000-4000-8000-000000000301"
const REGION_KIND_ID = "00000000-0000-4000-8000-000000000302"
/** Скоуп рядка, який редагують; вибраний скоуп — `S`. */
const ROW_SCOPE_KEY = "00000000-0000-4000-8000-0000000000b2"
const ROW_SCOPE: RowScope = { kind: "org", value: ROW_SCOPE_KEY }

const client = (overrides: Partial<CatalogEntry> = {}): CatalogEntry =>
  catalogEntry({
    id: CLIENT_ID,
    name: "Client",
    kindLabel: "client",
    table: { schema: "public", name: "client" },
    presentation: { attribute: "title" },
    tabularSections: [],
    attributes: [
      task.attributes[0]!,
      catalogEntryAttribute({ name: "title", column: "title", maxLength: 10 }),
      // Ім'я стилю `snake_case`: позначку поле знаходить за id, а не за ним.
      catalogEntryAttribute({
        id: standardElementId(CLIENT_ID, { logicalName: "deletionMark" }),
        name: "deletion_mark",
        column: "deletion_mark",
        type: "Boolean",
        maxLength: undefined,
      }),
    ],
    ...overrides,
  })
const UNSCOPED = {
  scopeKindId: undefined,
  scopeKindName: undefined,
  scopeColumn: undefined,
}

const reference = (
  overrides: Partial<CatalogEntryAttribute> = {},
  crossScope?: true
): CatalogEntryAttribute =>
  catalogEntryAttribute({
    name: "client",
    column: "client_id",
    type: "Ref",
    maxLength: undefined,
    ref: {
      object: CLIENT_ID,
      constraint: "task_client_id_fkey",
      ...(crossScope === undefined ? {} : { crossScope }),
    },
    ...overrides,
  })

type Seed = [number, string, { org?: string; marked?: boolean }?]
const SEED: Seed[] = [
  [1, "Alpha"],
  [2, "Alto"],
  [3, "Beta"],
  [4, "Alfa", { marked: true }],
]

interface Options {
  target?: CatalogEntry
  seed?: readonly Seed[]
  attribute?: CatalogEntryAttribute
  value?: string | null
  rowScope?: RowScope | null
  row?: RowView | null
  residency?: "full"
  limits?: Partial<CoreLimits>
  mode?: "manual"
  refused?: boolean
  /** Every row has a code: `C-1`, … */
  codes?: true
  /** The field stands in a window; called when the window is asked to close. */
  onClose?: () => void
}

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  for (const undo of cleanups.splice(0)) undo()
})

const flush = () => act(async () => void (await settle(1_000)))

async function mount(options: Options = {}) {
  const target = options.target ?? client()
  const objects = [...OBJECTS, target]
  const fake = createFakeSource({ objects })
  for (const [n, title, row] of options.seed ?? SEED) {
    fake.insert(CLIENT, {
      ref: key(n),
      org: row?.org ?? S,
      title,
      ...(options.codes === true ? { code: `C-${n}` } : {}),
      deletion_mark: row?.marked === true,
    })
  }
  if (options.mode !== undefined) fake.mode = options.mode
  const catalog = testCatalog(objects)
  const { runtime } = createTestRuntime({
    fake,
    catalog,
    ...(options.limits === undefined ? {} : { limits: options.limits }),
    create: (wired) =>
      createDataRuntime({
        ...wired,
        catalog,
        ...(options.residency === undefined
          ? {}
          : { residency: { [CLIENT]: options.residency } }),
      }),
  })
  cleanups.push(() => runtime.dispose())
  const holder = createRuntimeHolder(runtime)
  const changes: unknown[] = []
  /** Whether each change completed the edit, and every `onCommit`. */
  const completed: (boolean | "commit")[] = []
  const frames: string[] = []
  const attribute = options.attribute ?? reference()
  const snapshot = () =>
    [
      document.body.innerHTML,
      ...[...document.body.querySelectorAll("input")].map(
        (input) => `${input.name}=${input.value};`
      ),
    ].join("\n")
  const host: {
    setRowScope?: (next: RowScope | undefined) => void
    reset?: () => void
  } = {}
  function Host() {
    const [value, setValue] = useState<unknown>(
      "value" in options ? options.value : null
    )
    const [refusal, setRefusal] = useState<string>()
    host.reset = () => setRefusal(undefined)
    const [rowScope, setRowScope] = useState(
      "rowScope" in options ? options.rowScope : ROW_SCOPE
    )
    host.setRowScope = setRowScope
    const field = createElement(Field, {
      label: "Client",
      error: options.refused === true ? "Refused" : refusal,
      children: (control) =>
        createElement(FieldEditor, {
          ...control,
          attribute,
          value,
          rowScope,
          target: options.row,
          onCommit: () => void completed.push("commit"),
          onChange: (next, error, done) => {
            changes.push(next)
            completed.push(done === true)
            setValue(next)
            setRefusal(error?.reason)
          },
        }),
    })
    const { onClose } = options
    return onClose === undefined
      ? field
      : createElement(Dialog, { label: "Window", onClose }, field)
  }
  render(
    createElement(
      CatalogProvider,
      { catalog },
      createElement(
        SelectedScopeProvider,
        { value: { org: S } },
        createElement(
          DataRuntimeProvider,
          { holder },
          createElement(
            Profiler,
            { id: "field", onRender: () => frames.push(snapshot()) },
            createElement(Host)
          )
        )
      )
    )
  )
  await flush()
  const input = screen.queryByRole("combobox") as HTMLInputElement
  if (input !== null) act(() => input.focus())
  return {
    fake,
    runtime,
    changes,
    completed,
    frames,
    input,
    setRowScope: async (next: RowScope | undefined) => {
      await act(async () => host.setRowScope!(next))
      await flush()
    },
    /** The host drops the edit: the refusal goes with it. */
    reset: () => act(() => host.reset!()),
    events: serverEvents(runtime),
    /** The `where` of every read of the target, in order. */
    reads: () =>
      fake.log
        .filter((read) => read.query?.object.name === "Client")
        .map((read) => ("where" in read.query! ? read.query.where : undefined)),
  }
}
type Mounted = Awaited<ReturnType<typeof mount>>

const offered = () =>
  screen.queryAllByRole("option").map((option) => option.textContent)
const status = () =>
  document
    .querySelector(".simetra-combobox__status")!
    .textContent!.replace("\u2060", "")
const press = async (o: Mounted, name: string) => {
  await act(async () => void fireEvent.keyDown(o.input, { key: name }))
  await flush()
}
const type = async (o: Mounted, value: string) => {
  await act(
    async () =>
      void fireEvent.input(o.input, {
        target: { value },
        inputType: "insertText",
      })
  )
  await flush()
}
/** The pause of typing passes, and the reads it started are answered. */
const pause = async (ms = 300) => {
  await act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
  await flush()
}
const open = (o: Mounted) => press(o, "ArrowDown")
const click = async (name: string) => {
  await act(
    async () => void fireEvent.click(screen.getByRole("option", { name }))
  )
  await flush()
}
const leave = async (o: Mounted) => {
  await press(o, "Escape")
}

const marked = { attribute: "deletion_mark", op: "eq", value: false }
const scoped = { attribute: "org", op: "eq", value: ROW_SCOPE_KEY }

describe("RefField — the chosen value", () => {
  it("shows the presentation of the row; at rest there is no view of the list", async () => {
    const o = await mount({
      value: key(3),
      target: client(UNSCOPED),
    })
    expect(o.input.value).toBe("Beta")
    expect(screen.getByRole("combobox", { name: "Client" })).toBe(o.input)
    // Один рядок за ключем, а не перелік.
    expect(o.reads()).toEqual([undefined])
  })

  it("an empty value reads nothing", async () => {
    const o = await mount({ target: client(UNSCOPED) })
    expect(o.input.value).toBe("")
    expect(o.reads()).toEqual([])
  })

  it("shows no key while the row is being read", async () => {
    const o = await mount({
      value: key(3),
      target: client(UNSCOPED),
      mode: "manual",
    })
    expect(o.reads()).toHaveLength(1)
    expect(o.input.value).toBe("")
    await act(async () => o.fake.deliverAll())
    await flush()
    expect(o.input.value).toBe("Beta")
  })

  it("takes the label from the row the host gives and reads nothing", async () => {
    const row: RowView = {
      key: key(3),
      version: 1,
      values: { title: "From host" },
      state: "synced",
      stale: false,
      staleFields: [],
      fields: {},
    }
    const o = await mount({ value: key(3), row, target: client(UNSCOPED) })
    expect(o.input.value).toBe("From host")
    expect(o.reads()).toEqual([])
  })

  it("a row the host gives for another key is not the label", async () => {
    const row: RowView = {
      key: key(1),
      version: 1,
      values: { title: "Other" },
      state: "synced",
      stale: false,
      staleFields: [],
      fields: {},
    }
    const o = await mount({ value: key(3), row, target: client(UNSCOPED) })
    expect(o.input.value).toBe("Beta")
  })

  it.each([
    ["a row that does not exist", { value: key(9) }],
    ["no row for the host", { value: key(9), row: null }],
  ])("%s is «no access»", async (_, options) => {
    const o = await mount({ ...options, target: client(UNSCOPED) })
    expect(o.input.value).toBe("")
    expect(o.input.placeholder).toBe("no access")
  })

  it("a removed row is «no access»", async () => {
    const o = await mount({ value: key(3) })
    expect(o.input.value).toBe("Beta")
    await act(() => o.events.rowRemoved(CLIENT, key(3)))
    expect(o.input.value).toBe("")
    expect(o.input.placeholder).toBe("no access")
  })

  it("a hidden row has neither a name nor words: it is being read again", async () => {
    const o = await mount({
      value: key(3),
      target: client({ rights: catalogRights() }),
      rowScope: { kind: "org", value: S },
    })
    expect(o.input.value).toBe("Beta")
    await act(() => o.events.rightsNarrowed({ hold: true }))
    await flush()
    expect([o.input.value, o.input.placeholder]).toEqual(["", ""])
  })

  it("a marked choice is still shown by its presentation", async () => {
    const o = await mount({ value: key(4), target: client(UNSCOPED) })
    expect(o.input.value).toBe("Alfa")
    await open(o)
    expect(o.input.value).toBe("Alfa")
    expect(offered()).toEqual(["Alpha", "Alto", "Beta"])
  })

  it("access lost to the target leaves no presentation in the document", async () => {
    const o = await mount({
      target: client({ rights: catalogRights() }),
      rowScope: { kind: "org", value: S },
    })
    await open(o)
    await click("Beta")
    expect(o.input.value).toBe("Beta")
    await act(() => o.events.accessLost())
    await flush()
    expect(o.input.value).toBe("")
    expect(o.input.placeholder).toBe("no access")
    expect(document.body.innerHTML).not.toContain("Beta")
  })
})

describe("RefField — a record without a name", () => {
  const seed: Seed[] = [
    [1, "Alpha"],
    [5, "  "],
  ]
  const unnamed = () => mount({ value: key(5), seed, target: client(UNSCOPED) })

  it("the words are a hint, never a text of the input; the match has them too", async () => {
    const o = await unnamed()
    expect([o.input.value, o.input.placeholder]).toEqual(["", "Untitled"])
    await open(o)
    expect(offered()).toEqual(["Untitled", "Alpha"])
    await leave(o)
    expect(o.changes).toEqual([])
    expect(o.input.placeholder).toBe("Untitled")
  })

  it("a failed read is not «no access»", async () => {
    const o = await mount({
      value: key(5),
      seed,
      target: client(UNSCOPED),
      mode: "manual",
    })
    expect([o.input.value, o.input.placeholder]).toEqual(["", ""])
    await act(async () => o.fake.take().fail("command.unavailable"))
    await flush()
    expect(o.input.placeholder).toBe("The name could not be read")
  })

  it("only the typed text is searched, and the same words typed are no choice", async () => {
    vi.useFakeTimers()
    const o = await unnamed()
    await type(o, "Untitled")
    await pause()
    expect(JSON.stringify(o.reads().at(-1))).toContain("Untitled")
    expect(o.input.placeholder).toBe("")
    const next = document.body.appendChild(document.createElement("button"))
    await act(async () => next.focus())
    await flush()
    next.remove()
    // Набране — не назва обраного: без вибору це відмова.
    expect(o.input.value).toBe("Untitled")
    expect(o.completed).toEqual([false])
    expect(o.changes).toEqual([key(5)])
  })

  it.each(["Backspace", "Delete"])("%s erases the choice", async (name) => {
    const o = await unnamed()
    await press(o, name)
    expect(o.changes).toEqual([null])
    expect([o.input.value, o.input.placeholder]).toEqual(["", ""])
  })

  it("a character typed and erased clears the choice without a refusal", async () => {
    const o = await unnamed()
    await type(o, "x")
    await type(o, "")
    const next = document.body.appendChild(document.createElement("button"))
    await act(async () => next.focus())
    await flush()
    next.remove()
    expect(o.changes).toEqual([null])
    expect(o.completed).toEqual([true])
    expect([o.input.value, o.input.placeholder]).toEqual(["", ""])
  })

  it("Escape after a typed character gives the choice back", async () => {
    const o = await unnamed()
    await type(o, "x")
    expect([o.input.value, o.input.placeholder]).toEqual(["x", ""])
    await press(o, "Escape")
    expect([o.input.value, o.input.placeholder]).toEqual(["", "Untitled"])
    expect(o.changes).toEqual([])
  })

  it.each<[string, (o: Mounted) => Promise<void>]>([
    ["Backspace", (o) => press(o, "Backspace")],
    ["Delete", (o) => press(o, "Delete")],
    [
      "a character typed and erased",
      async (o) => {
        await type(o, "x")
        await type(o, "")
        await press(o, "Escape")
      },
    ],
  ])("%s does not clear a field that is never empty", async (_, erase) => {
    const o = await mount({
      value: key(5),
      seed,
      target: client(UNSCOPED),
      attribute: reference({ notNull: true }),
    })
    await erase(o)
    expect(o.changes).toEqual([])
    expect(o.input.placeholder).toBe("Untitled")
  })

  it("a match without a name is told by its code", async () => {
    const o = await mount({
      seed,
      target: client({
        ...UNSCOPED,
        attributes: [
          ...client().attributes,
          catalogEntryAttribute({
            id: standardElementId(CLIENT_ID, { logicalName: "code" }),
            ...{ name: "code", column: "code" },
          }),
        ],
      }),
      codes: true,
    })
    await open(o)
    expect(offered()).toEqual(["Untitledcode: C-5", "Alpha"])
  })
})

describe("RefField — choosing", () => {
  it("typing narrows, arrows and Enter choose, the key is never shown", async () => {
    vi.useFakeTimers()
    const o = await mount({ target: client(UNSCOPED) })
    await type(o, "Al")
    await pause()
    expect(offered()).toEqual(["Alpha", "Alto"])
    await press(o, "ArrowDown")
    await press(o, "ArrowDown")
    const before = o.frames.length
    await press(o, "Enter")
    expect(o.changes).toEqual([key(2)])
    expect(o.input.value).toBe("Alto")
    expect(screen.queryByRole("listbox")).toBeNull()
    expect(o.frames.length).toBeGreaterThan(before)
    // Видиме поле не має `name`: його несе прихований input зі значенням.
    expect(o.frames.at(-1)).toMatch(/^=Alto;/m)
    for (const frame of o.frames.slice(before))
      expect(frame).not.toMatch(new RegExp(`^=${key(2)};`, "m"))
  })

  it("the mouse chooses, and the chosen item is marked", async () => {
    const o = await mount({ value: key(1), target: client(UNSCOPED) })
    await act(async () => void fireEvent.mouseDown(o.input))
    await flush()
    expect(
      screen
        .getByRole("option", { name: "Alpha" })
        .getAttribute("aria-selected")
    ).toBe("true")
    await click("Beta")
    expect(o.changes).toEqual([key(3)])
    expect(o.completed).toEqual([true])
    expect(o.input.value).toBe("Beta")
  })

  it("Escape and leaving without a choice give the label back", async () => {
    const o = await mount({ value: key(3), target: client(UNSCOPED) })
    await type(o, "Al")
    expect(o.input.value).toBe("Al")
    await leave(o)
    expect(o.input.value).toBe("Beta")
    await press(o, "Escape")
    expect(o.input.value).toBe("Beta")
    expect(o.changes).toEqual([])
  })

  /** The user goes on to another control. */
  const goOn = async () => {
    const next = document.body.appendChild(document.createElement("button"))
    await act(async () => next.focus())
    await flush()
    next.remove()
  }
  /** The pause of typing in real time. */
  const searched = async () => {
    await act(async () => void (await new Promise((r) => setTimeout(r, 300))))
    await flush()
  }
  const refusal = () =>
    document.querySelector(".simetra-field__error")?.textContent

  it("a typed text without a choice stays with a refusal, and the value is the one before", async () => {
    const o = await mount({ value: key(3), target: client(UNSCOPED) })
    await type(o, "Al")
    await goOn()
    expect(o.input.value).toBe("Al")
    expect(refusal()).toBe("ref-not-chosen")
    expect(o.changes).toEqual([key(3)])
    // Набране без вибору — відмова: завершувати нічого.
    expect(o.completed).toEqual([false])
  })

  it.each<[string, (o: Mounted) => Promise<void> | void, string]>([
    [
      "a choice",
      async (o) => {
        act(() => o.input.focus())
        await open(o)
        await searched()
        await click("Alpha")
      },
      "Alpha",
    ],
    [
      "the same choice again",
      async (o) => {
        act(() => o.input.focus())
        await type(o, "Be")
        await searched()
        await click("Beta")
      },
      "Beta",
    ],
    ["Escape", (o) => press(o, "Escape"), "Beta"],
    ["the host that dropped the edit", (o) => o.reset(), "Beta"],
  ])("%s takes the refusal away", async (_, answer, shown) => {
    const o = await mount({ value: key(3), target: client(UNSCOPED) })
    await type(o, "Al")
    await goOn()
    await answer(o)
    await flush()
    expect(refusal()).toBeUndefined()
    expect(o.input.value).toBe(shown)
  })

  it.each<[string, (o: Mounted) => Promise<void>]>([
    ["Escape", (o) => press(o, "Escape")],
    [
      "the erased text",
      async (o) => {
        act(() => o.input.focus())
        await type(o, "")
        await goOn()
      },
    ],
  ])("%s takes the refusal of a field never filled away", async (_, answer) => {
    // У новому записі поля без типового значення немає зовсім.
    const o = await mount({ value: undefined, target: client(UNSCOPED) })
    await type(o, "Al")
    await goOn()
    expect(refusal()).toBe("ref-not-chosen")
    await answer(o)
    await flush()
    expect(refusal()).toBeUndefined()
    expect(o.changes.at(-1)).toBeNull()
  })

  it("in a window «Esc» first gives the label back, and only then closes", async () => {
    const onClose = vi.fn()
    const o = await mount({
      value: key(3),
      target: client(UNSCOPED),
      onClose,
    })
    act(() => o.input.focus())
    await type(o, "Al")
    await goOn()
    expect(o.input.value).toBe("Al")
    expect(screen.queryByRole("listbox")).toBeNull()

    await press(o, "Escape")
    expect(o.input.value).toBe("Beta")
    expect(onClose).not.toHaveBeenCalled()
    await press(o, "Escape")
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("Enter with a typed text submits no form around the field", async () => {
    const o = await mount({ value: key(3), target: client(UNSCOPED) })
    await type(o, "Al")
    let allowed = true
    await act(async () => {
      allowed = fireEvent.keyDown(o.input, { key: "Enter" })
    })
    expect(allowed).toBe(false)
  })

  it("erased text clears a column that takes an empty value", async () => {
    const o = await mount({ value: key(3), target: client(UNSCOPED) })
    await type(o, "")
    expect(o.changes).toEqual([null])
    expect(o.completed).toEqual([true])
    expect(o.input.value).toBe("")
  })

  it.each([
    ["Escape", "Beta"],
    ["Enter", ""],
  ])(
    "%s after erasing the text of a NOT NULL column leaves %j in the field",
    async (name, left) => {
      const o = await mount({
        value: key(3),
        target: client(UNSCOPED),
        attribute: reference({ notNull: true }),
      })
      await type(o, "")
      expect(o.input.value).toBe("")
      await press(o, name)
      expect(document.activeElement).toBe(o.input)
      expect(o.input.value).toBe(left)
      expect(o.changes).toEqual([])
    }
  )

  it("Enter with no highlighted row keeps the list and the typed text", async () => {
    vi.useFakeTimers()
    const o = await mount({ value: key(3), target: client(UNSCOPED) })
    await type(o, "Al")
    await pause()
    await press(o, "Enter")
    expect(screen.getByRole("listbox")).toBeTruthy()
    expect(o.input.value).toBe("Al")
    expect(offered()).toEqual(["Alpha", "Alto"])
    expect(o.changes).toEqual([])
  })

  it.each([{ notNull: true }, { notNullForItem: true }] as const)(
    "erased text keeps the value of an attribute that is never empty: %o",
    async (fact) => {
      const o = await mount({
        value: key(3),
        target: client(UNSCOPED),
        attribute: reference(fact),
      })
      await type(o, "")
      expect(o.changes).toEqual([])
      await act(async () => o.input.blur())
      await flush()
      expect(o.input.value).toBe("Beta")
    }
  )

  it("a field of a target without a text presentation only shows it", async () => {
    const o = await mount({
      value: key(3),
      target: client({ ...UNSCOPED, presentation: undefined }),
    })
    expect(o.input).toBeNull()
    expect(document.querySelector('[data-field="client"]')!.textContent).toBe(
      "Untitled"
    )
  })

  // `mainPresentation: "Code"` з цілим кодом: числового пошуку немає.
  it("a field of a target presented by a numeric code only shows it", async () => {
    const o = await mount({
      value: key(3),
      target: client({
        ...UNSCOPED,
        presentation: { attribute: "code" },
        attributes: [
          ...client().attributes,
          catalogEntryAttribute({
            name: "code",
            column: "code",
            type: "Integer",
            maxLength: undefined,
          }),
        ],
      }),
    })
    expect(o.input).toBeNull()
    expect(document.querySelector('[data-field="client"]')!.textContent).toBe(
      "The name could not be read"
    )
    expect(o.reads()).toEqual([])
  })
})

describe("RefField — the scope of the row", () => {
  const rows: Seed[] = [
    [1, "Selected"],
    [2, "Row", { org: ROW_SCOPE_KEY }],
  ]
  const region = {
    scopeKindId: REGION_KIND_ID,
    scopeKindName: "region",
  }

  it.each([
    [
      "the same kind",
      client(),
      reference(),
      { and: [scoped, marked] },
      ["Row"],
    ],
    [
      "the same kind, crossScope",
      client(),
      reference({}, true),
      marked,
      ["Row", "Selected"],
    ],
    ["another kind", client(region), reference(), marked, ["Row", "Selected"]],
    ["no scope", client(UNSCOPED), reference(), marked, ["Row", "Selected"]],
  ])("%s", async (_, target, attribute, where, names) => {
    const o = await mount({ seed: rows, target, attribute })
    await open(o)
    expect(o.reads()).toEqual([where])
    expect(offered()).toEqual(names)
  })

  it.each<[string, RowScope | undefined, string[]]>([
    ["another scope", { kind: "org", value: S }, ["Selected"]],
    ["a scope that became known", undefined, []],
  ])("follows the row to %s under the open list", async (_, first, before) => {
    const o = await mount({ seed: rows, rowScope: first })
    await open(o)
    expect(offered()).toEqual(before)
    const frames = o.frames.length
    await o.setRowScope(ROW_SCOPE)
    // Рядків попереднього скоупу немає вже в коміті зі зміною.
    expect(o.frames.length).toBeGreaterThan(frames)
    for (const frame of o.frames.slice(frames)) {
      expect(frame).not.toContain("Selected")
    }
    expect(offered()).toEqual(["Row"])
  })

  it("a target across scopes asks the right without the scope of the row", async () => {
    // Права сіду — лише на `S`, а скоуп рядка інший: спитане під ним право
    // відмовило б.
    const o = await mount({
      target: client({ rights: catalogRights() }),
      attribute: reference({}, true),
    })
    await open(o)
    expect(offered()).toEqual(["Alpha", "Alto", "Beta"])
  })

  it("an unknown scope of the row offers nothing and reads nothing", async () => {
    const o = await mount({ seed: rows, rowScope: undefined, value: null })
    await open(o)
    expect(offered()).toEqual([])
    expect(status()).toBe(
      "The scope of this row is not known yet, so no matches are offered"
    )
    expect(o.reads()).toEqual([])
  })
})

describe("RefField — what the list does not offer", () => {
  it.each<[string, (o: Mounted) => Promise<void>, string[]]>([
    [
      "marked under the open list",
      (o) =>
        act(() =>
          o.events.foreignChange(CLIENT, key(2), { deletion_mark: true })
        ),
      ["Alpha", "Beta"],
    ],
    [
      "removed",
      (o) => act(() => o.events.rowRemoved(CLIENT, key(2))),
      ["Alpha", "Beta"],
    ],
    ["hidden", (o) => act(() => o.events.rightsNarrowed({ hold: true })), []],
  ])("a row %s is not offered", async (_, event, rest) => {
    const o = await mount({
      target: client({ rights: catalogRights() }),
      rowScope: { kind: "org", value: S },
    })
    await open(o)
    expect(offered()).toEqual(["Alpha", "Alto", "Beta"])
    await event(o)
    await flush()
    expect(offered()).toEqual(rest)
  })

  it("leaves the text to the server: a renamed row stays until the next query", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const o = await mount({
      target: client(),
      rowScope: { kind: "org", value: S },
    })
    await type(o, "Al")
    await pause()
    expect(offered()).toEqual(["Alpha", "Alto"])
    await act(() => o.events.foreignChange(CLIENT, key(2), { title: "Gamma" }))
    await flush()
    expect(offered()).toEqual(["Alpha", "Gamma"])
    await type(o, "Alp")
    await pause()
    expect(offered()).toEqual(["Alpha"])
  })
})

describe("RefField — the highlighted row and a list that changes", () => {
  const highlighted = (o: Mounted) =>
    document.getElementById(o.input.getAttribute("aria-activedescendant") ?? "")
      ?.textContent
  const mark = async (o: Mounted, n: number, value: boolean) => {
    await act(() =>
      o.events.foreignChange(CLIENT, key(n), { deletion_mark: value })
    )
    await flush()
  }
  // Права й скоуп — щоб чужа зміна рядка дійшла до клієнта.
  const mountSeen = () =>
    mount({
      target: client({ rights: catalogRights() }),
      rowScope: { kind: "org", value: S },
    })
  /** Walks the list with the arrow down to `name`. */
  const walkTo = async (o: Mounted, name: string) => {
    for (let step = 0; step < 4 && highlighted(o) !== name; step++) {
      await press(o, "ArrowDown")
    }
    expect(highlighted(o)).toBe(name)
  }

  it("Enter after the highlighted row left chooses nothing", async () => {
    const o = await mountSeen()
    await open(o)
    await walkTo(o, "Alto")
    await mark(o, 2, true)
    expect(offered()).toEqual(["Alpha", "Beta"])
    expect(highlighted(o)).toBeUndefined()
    await press(o, "Enter")
    expect(o.changes).toEqual([])
  })

  it("Enter after a row above left chooses the highlighted row", async () => {
    const o = await mountSeen()
    await open(o)
    await walkTo(o, "Alto")
    await mark(o, 1, true)
    expect(offered()).toEqual(["Alto", "Beta"])
    await press(o, "Enter")
    expect(o.changes).toEqual([key(2)])
  })

  it("Enter after a row appeared above chooses the highlighted row", async () => {
    const o = await mountSeen()
    await open(o)
    await mark(o, 1, true)
    expect(offered()).toEqual(["Alto", "Beta"])
    await walkTo(o, "Alto")
    await mark(o, 1, false)
    expect(offered()).toEqual(["Alpha", "Alto", "Beta"])
    await press(o, "Enter")
    expect(o.changes).toEqual([key(2)])
  })
})

describe("RefField — reads", () => {
  it("one view per pause, not per letter; none after the list closes", async () => {
    vi.useFakeTimers()
    const o = await mount({ target: client(UNSCOPED) })
    expect(o.reads()).toEqual([])
    for (const text of ["A", "Al", "Alt"]) {
      await type(o, text)
      await pause(100)
    }
    expect(o.reads()).toEqual([marked])
    // Поки на набраний текст немає відповіді, не пропонується нічого.
    expect(offered()).toEqual([])
    expect(status()).toBe("Loading…")
    await pause()
    expect(o.reads()).toEqual([
      marked,
      { and: [marked, { attribute: "title", op: "startsWith", value: "Alt" }] },
    ])
    expect(offered()).toEqual(["Alto"])
  })

  it("Enter inside the pause chooses no row of the old text", async () => {
    vi.useFakeTimers()
    const o = await mount({ target: client(UNSCOPED) })
    await open(o)
    await type(o, "B")
    await press(o, "ArrowDown")
    await press(o, "Enter")
    expect(o.changes).toEqual([])
  })

  it("an arrow inside the pause and Enter after the answer choose no row of the old text", async () => {
    vi.useFakeTimers()
    const o = await mount({ target: client(UNSCOPED) })
    await open(o)
    expect(offered()).toEqual(["Alpha", "Alto", "Beta"])
    await type(o, "B")
    await press(o, "ArrowDown")
    await pause()
    expect(offered()).toEqual(["Beta"])
    await press(o, "Enter")
    expect(o.changes).toEqual([])
  })

  // Вигляд видно з сервера: зміну рядка, який щось тримає, клієнт
  // перечитує, а звільненого — ні.
  it("holds no view of the list once it is closed", async () => {
    // Анімація виходу не закінчується: перелік ще в документі, а вигляду
    // вже немає.
    const never = {
      finished: new Promise<never>(() => {}),
      effect: { getTiming: () => ({ duration: 100, iterations: 1 }) },
    }
    Element.prototype.getAnimations = () => [never as unknown as Animation]
    cleanups.push(() => {
      delete (Element.prototype as Partial<Element>).getAnimations
    })
    const o = await mount({
      rowScope: { kind: "org", value: S },
      limits: { releaseDelayMs: 10 },
    })
    const changed = async (title: string) => {
      const before = o.reads().length
      await act(() => o.events.foreignChange(CLIENT, key(2), { title }))
      await flush()
      return o.reads().length - before
    }
    await open(o)
    expect(await changed("Alto 1")).toBeGreaterThan(0)
    await leave(o)
    await act(() => new Promise((done) => setTimeout(done, 50)))
    expect(await changed("Alto 2")).toBe(0)
  })

  it("searches a target with residency full by a window on the server", async () => {
    vi.useFakeTimers()
    const o = await mount({
      target: client(UNSCOPED),
      residency: "full",
    })
    await open(o)
    expect(offered()).toEqual(["Alpha", "Alto", "Beta"])
    await type(o, "Be")
    await pause()
    expect(offered()).toEqual(["Beta"])
    expect(o.reads()).toEqual([
      marked,
      { and: [marked, { attribute: "title", op: "startsWith", value: "Be" }] },
    ])
    // Сторінка поля, а не сторінка всієї множини.
    expect(
      o.fake.log.flatMap(({ query }) =>
        query !== undefined && "limit" in query ? [query.limit] : []
      )
    ).toEqual([21, 21])
  })
})

describe("RefField — a match in any part", () => {
  const SEARCHED = client({
    ...UNSCOPED,
    search: { fields: ["title"], mode: "contains" },
  })
  const kinds = (o: Mounted) =>
    o
      .reads()
      .slice(1)
      .map((where) => /contains|startsWith/.exec(JSON.stringify(where))?.[0])

  it("the starts stand first and are shown before the scan is answered", async () => {
    vi.useFakeTimers()
    const o = await mount({
      target: SEARCHED,
      seed: [
        [1, "Bolt M8"],
        [2, "Big bolt"],
        [3, "Nut"],
      ],
    })
    await open(o)
    o.fake.mode = "manual"
    await type(o, "bolt")
    await pause()
    const deliver = async () => {
      await act(async () => o.fake.deliverAll())
      await flush()
    }
    await deliver()
    expect(offered()).toEqual(["Bolt M8"])
    expect(status()).toBe("Loading…")
    await deliver()
    expect(offered()).toEqual(["Bolt M8", "Big bolt"])
    expect(status()).toBe("")
  })

  it("a failed re-read of the starts takes nothing away", async () => {
    vi.useFakeTimers()
    const o = await mount({
      target: SEARCHED,
      seed: [
        [1, "Bolt M8"],
        [2, "Big bolt"],
      ],
    })
    await type(o, "bolt")
    await pause()
    expect(offered()).toEqual(["Bolt M8", "Big bolt"])
    o.fake.mode = "manual"
    await pause(70_000)
    const failed = o.fake.log.length
    await act(async () => {
      for (;;)
        try {
          o.fake.take().fail("command.timeout")
        } catch {
          return
        }
    })
    await flush()
    expect(failed).toBeGreaterThan(3)
    expect(offered()).toEqual(["Bolt M8", "Big bolt"])
  })

  it("a failed scan leaves the starts and says they are not all", async () => {
    vi.useFakeTimers()
    const o = await mount({ target: SEARCHED })
    await open(o)
    o.fake.mode = "manual"
    await type(o, "Al")
    await pause()
    await act(async () => o.fake.take().answer())
    await flush()
    await act(async () => o.fake.take().fail("command.timeout"))
    await flush()
    expect(offered()).toEqual(["Alpha", "Alto"])
    expect(status()).toBe(en["ref.part"])
  })

  it.each([
    // Один знак перебрав би весь скоуп.
    ["one letter", "A", SEED, ["startsWith"], 2],
    [
      "enough starts",
      "Al",
      Array.from({ length: 21 }, (_, i): Seed => [i + 1, `Al${10 + i}`]),
      ["startsWith"],
      20,
    ],
    ["few starts", "Al", SEED, ["startsWith", "contains"], 2],
  ])("%s: the reads", async (_, text, seed, asked, shown) => {
    vi.useFakeTimers()
    const o = await mount({ target: SEARCHED, seed })
    await open(o)
    await type(o, text)
    await pause()
    expect(kinds(o)).toEqual(asked)
    expect(offered()).toHaveLength(shown)
  })
})

describe("RefField — states of the list", () => {
  it("is named by the label and described by the refusal", async () => {
    const o = await mount({ target: client(UNSCOPED), refused: true })
    expect(o.input.getAttribute("aria-invalid")).toBe("true")
    expect(
      screen.getByRole("combobox", { name: "Client", description: "Refused" })
    ).toBe(o.input)
  })

  it("names the list of matches by the label of the field", async () => {
    const o = await mount({ target: client(UNSCOPED) })
    await open(o)
    expect(screen.getByRole("listbox", { name: "Client" })).toBeTruthy()
  })

  it("says that it reads a new text, not the failure of the old one", async () => {
    const o = await mount({ target: client(UNSCOPED), mode: "manual" })
    await open(o)
    await act(async () => o.fake.take().fail("command.internal"))
    await flush()
    await type(o, "B")
    expect(status()).toBe("Loading…")
  })

  it("says that it reads", async () => {
    const o = await mount({ target: client(UNSCOPED), mode: "manual" })
    await open(o)
    expect(status()).toBe("Loading…")
    await act(async () => o.fake.deliverAll())
    await flush()
    expect(status()).toBe("")
    expect(offered()).toEqual(["Alpha", "Alto", "Beta"])
  })

  it("says that nothing is found", async () => {
    vi.useFakeTimers()
    const o = await mount({ target: client(UNSCOPED) })
    await type(o, "zz")
    await pause()
    expect(status()).toBe("Nothing found")
    expect(offered()).toEqual([])
  })

  const many = (count: number): NonNullable<Options["seed"]> =>
    Array.from({ length: count }, (_, i) => [
      i + 1,
      `M${String(i + 1).padStart(2, "0")}`,
    ])

  // Без дій поля радити «зі списку» нема де: лише уточнити текст.
  it.each([
    [20, ""],
    [21, en["ref.part"]],
  ])("of %i matches shows twenty and says %j", async (count, said) => {
    const o = await mount({ target: client(UNSCOPED), seed: many(count) })
    await open(o)
    expect(offered()).toHaveLength(20)
    expect(status()).toBe(said)
  })

  it("every match read has left the filter, and there are more: not «Nothing found»", async () => {
    const o = await mount({
      // Права й скоуп — щоб чужа зміна рядка дійшла до клієнта.
      target: client({ rights: catalogRights() }),
      rowScope: { kind: "org", value: S },
      seed: many(25),
    })
    await open(o)
    for (let n = 1; n <= 20; n++)
      await act(() =>
        o.events.foreignChange(CLIENT, key(n), { deletion_mark: true })
      )
    expect(offered()).toEqual([])
    expect(status()).toBe(en["ref.part"])
  })

  it("a text the database cannot store finds nothing without a read", async () => {
    vi.useFakeTimers()
    const o = await mount({ target: client(UNSCOPED) })
    await type(o, "Al\u0000")
    await pause()
    expect(status()).toBe("Nothing found")
    expect(o.reads()).toEqual([marked])
  })

  it("shows a failure and reads again on retry", async () => {
    const o = await mount({ target: client(UNSCOPED), mode: "manual" })
    await open(o)
    await act(async () => o.fake.take().fail("command.internal"))
    await flush()
    expect(status()).toContain("Could not load the matches")
    o.fake.mode = "auto"
    const retry = screen.getByRole("button", { name: "Retry" })
    act(() => retry.focus())
    expect(document.activeElement).toBe(retry)
    await act(async () => void fireEvent.click(retry))
    await flush()
    // Кнопка зникла разом зі збоєм: фокус — у полі, а не на `body`.
    expect(document.activeElement).toBe(o.input)
    expect(offered()).toEqual(["Alpha", "Alto", "Beta"])
  })

  it("after a failure Enter in the field reads again and submits no form", async () => {
    const o = await mount({ target: client(UNSCOPED), mode: "manual" })
    await open(o)
    await act(async () => o.fake.take().fail("command.internal"))
    await flush()
    expect(status()).toContain("Could not load the matches")
    o.fake.mode = "auto"
    let allowed = true
    await act(async () => {
      allowed = fireEvent.keyDown(o.input, { key: "Enter" })
    })
    await flush()
    expect(allowed).toBe(false)
    expect(document.activeElement).toBe(o.input)
    expect(offered()).toEqual(["Alpha", "Alto", "Beta"])
    expect(o.changes).toEqual([])
  })

  it("no right to read the target: says so and reads nothing", async () => {
    // Права сіду — лише на `S`, а скоуп рядка інший.
    const o = await mount({
      value: key(1),
      target: client({ rights: catalogRights() }),
    })
    await open(o)
    expect(status()).toBe("No right to read the list of choices")
    expect(o.input.value).toBe("")
    expect(o.input.placeholder).toBe("no access")
    expect(o.reads()).toEqual([])
  })
})
