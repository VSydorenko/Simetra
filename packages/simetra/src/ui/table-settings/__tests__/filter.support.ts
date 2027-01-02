import { act, fireEvent, render } from "@testing-library/react"
import { createElement, useRef } from "react"
import { DataRuntimeProvider } from "simetra/data/react"
import type { CatalogEntryAttribute } from "simetra/model"
import { vi } from "vitest"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import { createFakeSource } from "../../../data/store/testing/fake-source"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import {
  catalogEntry,
  catalogEntryAttribute,
} from "../../../model/runtime/__tests__/entries"
import { settleFocus } from "../../__tests__/dialog.support"
import { CatalogProvider } from "../../catalog"
import type { FieldColumn } from "../../fields"
import { TYPING_PAUSE_MS } from "../../fields/ref-field"
import { readListAddress, type ListSearch } from "../../list/list-address"
import { ListBar, useListAddress } from "../../list/list-bar"
import type { ListChoice } from "../../list/list-choice"
import { LIST_LOOK } from "../../list/table-look"
import { SettingsPlace } from "../settings-place"

const column = (
  name: string,
  overrides: Partial<CatalogEntryAttribute>
): FieldColumn => ({
  name,
  attribute: catalogEntryAttribute({ name, column: name, ...overrides }),
})
const status = (name: string) => ({
  ...{ name, label: name.toLowerCase() },
  title: { en: name },
})
export const available = [
  column("name", { type: "Text" }),
  column("amount", { type: "Numeric", precision: 12, scale: 2 }),
  column("due", { type: "Date" }),
  column("status", {
    type: "Ref",
    enumValues: [status("Open"), status("Closed")],
  }),
  column("done", { type: "Boolean", notNull: true }),
]
/** The address may name it, and the list of fields does not offer it. */
const known = [...available, column("hidden", { type: "Text" })]

const entry = catalogEntry()
export const catalog = testCatalog([entry])

interface BarProps {
  search?: ListSearch
  onSearch?: Parameters<typeof useListAddress>[0]["onSearch"]
  entry?: string | undefined
  id: string
  /** The conditions the read takes at most. */
  most: number
  /** The table keeps a choice: the window has every section. */
  hasChoice: boolean
}

const EDIT: NonNullable<ListChoice["edit"]> = {
  ...{ show: () => {}, reset: () => {}, setLook: () => {} },
  ...{ resetLook: () => {}, save: () => {} },
}

/** The bar of a table over its own address, as the list and the register have it. */
function Bar({ id, most, hasChoice, ...props }: BarProps) {
  const grid = useRef<HTMLDivElement | null>(null)
  const read = (search: ListSearch) => {
    const address = readListAddress(known, search, { timezone: "UTC" })
    return {
      ...address,
      filter: new Map([...address.filter].slice(0, most)),
    }
  }
  const { search, ...change } = useListAddress({
    search: props.search,
    onSearch: props.onSearch,
    initial: () => ({}),
    read,
    usual: [],
    onChange: () => {},
  })
  return createElement(
    "div",
    { id },
    createElement(ListBar, {
      ...{ known, available, shown: available, change, grid },
      titleOf: ({ name }) => name,
      address: read(search ?? {}),
      order: [],
      rowScope: null,
      store: `${entry.kind}.${entry.name}`,
      edit: hasChoice ? EDIT : undefined,
      look: LIST_LOOK,
      problem: undefined,
      name: "Tasks",
      reasonId: "reason",
      onFitColumns: () => {},
      entry: props.entry,
    }),
    createElement("output", null, JSON.stringify(search ?? {})),
    createElement("div", { ref: grid, role: "grid" })
  )
}

/** Одна таблиця над історією браузера: її адреса приходить, коли скажуть. */
export async function opened(
  options: {
    filter?: Record<string, unknown>
    /** The rows come later: the address changes only by `arrive`. */
    isSlow?: boolean
    /** The list keeps its filter itself. */
    isOwn?: boolean
    most?: number
    /** One more table on the page. */
    hasSecond?: boolean
    /** A person keeps a choice of the columns and of the look here. */
    hasChoice?: boolean
  } = {}
) {
  const { runtime } = createTestRuntime({
    fake: createFakeSource({ objects: [entry] }),
    catalog,
  })
  const holder = createRuntimeHolder(runtime)
  const first: ListSearch = options.filter ? { filter: options.filter } : {}
  const history: ListSearch[] = [{ q: "before" }, first]
  const replaced: boolean[] = []
  let at = 1
  let shown = first
  let date: string | undefined
  let isThere = true
  let hasChoice = options.hasChoice === true
  const waiting: (() => void)[] = []
  const settle = () => {
    shown = history[at]!
    view.rerender(ui())
    for (const one of waiting.splice(0)) one()
  }
  const onSearch = (
    change: (latest: ListSearch) => ListSearch,
    { replace }: { replace: boolean }
  ) => {
    const next = change(history[at]!)
    replaced.push(replace)
    if (!replace) at += 1
    history.splice(at, history.length, next)
    const settled = new Promise<ListSearch>((done) =>
      waiting.push(() => done(history[at]!))
    )
    if (options.isSlow !== true) queueMicrotask(() => void act(settle))
    return settled
  }
  const follow = (filter: object) => {
    at += 1
    history.splice(at, history.length, { filter })
  }
  const bar = (id: string, search: object): BarProps => ({
    ...{ id, entry: date, most: options.most ?? 99, hasChoice },
    ...(options.isOwn ? {} : { search, onSearch }),
  })
  const ui = () =>
    createElement(
      CatalogProvider,
      { catalog },
      createElement(
        DataRuntimeProvider,
        { holder },
        createElement(
          SettingsPlace,
          null,
          isThere ? createElement(Bar, bar("table", shown)) : null,
          options.hasSecond ? createElement(Bar, bar("second", {})) : null
        )
      )
    )
  const view = render(ui())
  const table = (id = "table") => document.getElementById(id)!
  const settings = () =>
    document.querySelector<HTMLElement>('[data-region="table-settings"]')
  const card = (name: string) =>
    settings()!.querySelector<HTMLElement>(`[data-condition="${name}"]`)
  const press = async (element: Element) => {
    await act(async () => (element as HTMLElement).click())
    await settleFocus()
  }
  const mark = (name: string) =>
    settings()!.querySelector<HTMLInputElement>(
      `[data-region="filter-fields"] [data-column="${name}"] input`
    )
  return {
    ...{ runtime, replaced, press, settings, card, mark, table },
    /** Записи історії, починаючи з відкритого списку. */
    filters: () => history.slice(1).map(({ filter }) => filter ?? {}),
    address: () => {
      const text = table().querySelector("output")!.textContent
      return (JSON.parse(text) as ListSearch).filter ?? {}
    },
    /** What the router has now, shown or not. */
    latest: () => history[at]!.filter ?? {},
    open: () => press(table().querySelector('[data-action="filter"]')!),
    chip: (name: string) =>
      table().querySelector<HTMLElement>(`[data-filter="${name}"] button`)!,
    unchip: (name: string) =>
      press(
        table().querySelector(`[data-filter="${name}"] .simetra-chip__remove`)!
      ),
    lines: () =>
      [...settings()!.querySelectorAll<HTMLElement>("[data-condition]")].map(
        (one) => one.dataset.condition!
      ),
    input: (name: string, nth = 0) =>
      card(name)!.querySelectorAll<HTMLInputElement>(
        ".simetra-filter-card__value input:not([aria-hidden])"
      )[nth]!,
    async type(name: string, value: string, nth = 0) {
      const field = this.input(name, nth)
      field.focus()
      await act(async () => void fireEvent.change(field, { target: { value } }))
    },
    /** Вибирає пункт списку `nth` картки. */
    async choose(name: string, label: string, nth = 0) {
      const list =
        card(name)!.querySelectorAll<HTMLElement>("[role=combobox]")[nth]!
      await press(list)
      const option = [
        ...document.querySelectorAll<HTMLElement>("[role=option]"),
      ].find((one) => one.textContent === label)
      if (option === undefined) throw new Error(`no option «${label}»`)
      fireEvent.pointerDown(option, { pointerType: "mouse" })
      await press(option)
    },
    wait: (ms: number) =>
      act(async () => void (await vi.advanceTimersByTimeAsync(ms))),
    pause: () =>
      act(
        async () => void (await vi.advanceTimersByTimeAsync(TYPING_PAUSE_MS))
      ),
    /** The rows have come. */
    arrive: () => act(async () => settle()),
    /** Кнопка браузера: адреса йде на крок назад. */
    async back() {
      at -= 1
      await act(async () => settle())
    },
    /** Another link of the same list is pressed; its rows are on their way. */
    follow,
    /** Another link of the same list. */
    async visit(filter: object) {
      follow(filter)
      await act(async () => settle())
    },
    /** The register goes to another day: an entry of the history of its own. */
    async toDate(next: string) {
      date = next
      at += 1
      history.splice(at, history.length, history[at - 1]!)
      await act(async () => settle())
    },
    /** Nothing keeps the choice any more. */
    loseChoice: () =>
      act(async () => {
        hasChoice = false
        view.rerender(ui())
      }),
    tabs: () =>
      [...settings()!.querySelectorAll<HTMLElement>("[role=tab]")].map(
        (one) => one.textContent
      ),
    tab: (id: string) =>
      press(settings()!.querySelector(`[data-tab="${id}"]`)!),
    leave: () =>
      act(async () => {
        isThere = false
        view.rerender(ui())
      }),
  }
}
