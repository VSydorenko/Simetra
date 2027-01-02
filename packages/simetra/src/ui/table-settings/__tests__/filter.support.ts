import { act, fireEvent, render } from "@testing-library/react"
import { createElement, useMemo, useRef, useState } from "react"
import { DataRuntimeProvider } from "simetra/data/react"
import type {
  CatalogEntryAttribute,
  ConditionKind,
  DocumentBody,
} from "simetra/model"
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
import {
  CLIENT,
  CLIENT_ID,
  client,
  reference,
} from "../../__tests__/ref-targets"
import { CatalogProvider } from "../../catalog"
import type { FieldColumn } from "../../fields"
import { TYPING_PAUSE_MS } from "../../fields/ref-field"
import { readListAddress, type ListSearch } from "../../list/list-address"
import { ListBar, useListAddress } from "../../list/list-bar"
import { useListChoice, type ListChoice } from "../../list/list-choice"
import type { ScreenField } from "../../list/screen-choice"
import { LIST_LOOK } from "../../list/table-look"
import type { ChosenDocumentChoice } from "../../settings/chosen-document"
import { EPOCH } from "../../settings/__tests__/port.support"
import { SettingsPlace } from "../settings-place"

const column = (
  name: string,
  overrides: Partial<CatalogEntryAttribute>
): FieldColumn => ({
  name,
  attribute: catalogEntryAttribute({
    ...{ name, column: name, id: name },
    ...overrides,
  }),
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
const known = [
  ...available,
  column("hidden", { type: "Text" }),
  { name: "owner", attribute: reference("owner", CLIENT_ID) },
]

const entry = catalogEntry()
const objects = [entry, client()]
export const catalog = testCatalog(objects)

interface BarProps {
  search?: ListSearch
  onSearch?: Parameters<typeof useListAddress>[0]["onSearch"]
  entry?: string | undefined
  id: string
  /** The conditions the read takes at most. */
  most: number
  /** The table keeps a choice: the window has every section. */
  hasChoice: boolean
  fields: readonly ScreenField[] | undefined
  /** Instead of the two above: the choice a person has kept, and what is written. */
  kept?: KeptChoice | undefined
  /** The place of the list has given this column its value. */
  fixed?: string | undefined
}

interface KeptChoice {
  first: object | undefined
  written: unknown[]
  /** Another tab has written: the choice is read anew. */
  read?(body: object): void
}

type Body = DocumentBody<"listVariant">
const OFFERED = { available, usual: available }

/** The bar over a real choice; its store answers at once. */
function KeptBar(props: BarProps) {
  const { first, written } = props.kept!
  const [{ body, version }, setRead] = useState({
    ...{ body: first as Body | undefined, version: 1 },
  })
  props.kept!.read = (next) =>
    setRead({ body: next as Body, version: version + 1 })
  const choice = useMemo<ChosenDocumentChoice<"listVariant">>(() => {
    const write = async (next: Body | undefined) => {
      written.push(next)
      setRead({ body: next, version: version + 1 })
      return { ok: true } as const
    }
    return {
      ...{ available: true, object: `${entry.kind}.${entry.name}` },
      current:
        body === undefined
          ? { state: "none" }
          : {
              ...{ state: "ready", id: "choice", body },
              base: { version, versionEpoch: EPOCH, bodySeen: true },
            },
      ...{ set: write, clear: () => write(undefined) },
    }
  }, [body, version, written])
  const { edit, fields } = useListChoice(OFFERED, choice)
  return createElement(Bar, { ...props, fields, edit })
}

/** The rows a reference of the table may name: «Acme» and «Bolt & Co». */
export const OWNER = "00000000-0000-4000-8000-00000000a001"
export const SECOND_OWNER = "00000000-0000-4000-8000-00000000a002"

/** A field over the table, as the choice of a person gives it. */
export const field = (
  name: string,
  kind: ConditionKind,
  title?: ScreenField["title"]
): ScreenField => ({
  column: known.find((one) => one.name === name)!,
  kind,
  title,
})

const EDIT: NonNullable<ListChoice["edit"]> = {
  ...{ show: () => {}, reset: () => {}, setLook: () => {} },
  ...{ resetLook: () => {}, save: () => {} },
}

/** The bar of a table over its own address, as the list and the register have it. */
function Bar(all: BarProps & { edit?: ListChoice["edit"] }) {
  const { id, most, hasChoice, fields, fixed, ...props } = all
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
      edit: hasChoice ? (props.edit ?? EDIT) : undefined,
      isFixed: ({ name }) => name === fixed,
      look: LIST_LOOK,
      ...{ problem: undefined, fields },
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
    /** The fields over the table; `null` — the choice is still being read. */
    fields?: readonly ScreenField[] | null
    /** The fields and the choice are of this kept body; `null` — of none yet. */
    kept?: object | null
    fixed?: string
  } = {}
) {
  const fake = createFakeSource({ objects })
  fake.insert(CLIENT, { ref: OWNER, title: "Acme" })
  fake.insert(CLIENT, { ref: SECOND_OWNER, title: "Bolt & Co" })
  const { runtime } = createTestRuntime({
    fake,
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
  const written: (Body | undefined)[] = []
  const kept: KeptChoice | undefined =
    options.kept === undefined
      ? undefined
      : { first: options.kept ?? undefined, written }
  let hasChoice = options.hasChoice === true || kept !== undefined
  let fields = options.fields === null ? undefined : (options.fields ?? [])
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
    ...{ fields, kept, fixed: options.fixed },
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
          isThere
            ? createElement(
                kept === undefined ? Bar : KeptBar,
                bar("table", shown)
              )
            : null,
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
  const field = (name: string) =>
    table().querySelector<HTMLElement>(`[data-screen-field="${name}"]`)!
  const popup = () =>
    [...document.querySelectorAll<HTMLElement>(".simetra-popover")].find(
      (one) => one.closest("[hidden]") === null
    )
  const press = async (element: Element) => {
    await act(async () => (element as HTMLElement).click())
    await settleFocus()
  }
  const mark = (name: string) =>
    settings()!.querySelector<HTMLInputElement>(
      `[data-region="filter-fields"] [data-column="${name}"] input`
    )
  return {
    ...{ runtime, fake, written, replaced, press, settings, card, mark, table },
    ...{ field, popup },
    /** Another tab has written this choice. */
    readKept: (body: object) => act(async () => kept!.read!(body)),
    /** The choice of the person gives other fields. */
    setFields: (next: readonly ScreenField[]) =>
      act(async () => {
        fields = next
        view.rerender(ui())
      }),
    /** The button of a field that opens its content or leads to the window. */
    value: (name: string) =>
      field(name).querySelector<HTMLElement>(".simetra-screen-field__value")!,
    /** Ставить фокус у поле введення над таблицею й набирає. */
    async typeOver(name: string, value: string, nth = 0) {
      const input = field(name).querySelectorAll("input")[nth]!
      await act(async () => input.focus())
      await act(async () => void fireEvent.change(input, { target: { value } }))
    },
    /** Фокус пішов на кнопку «Відбір»: з поля, хоч що воно відкрило. */
    goAway: () =>
      act(async () =>
        table().querySelector<HTMLElement>('[data-action="filter"]')!.focus()
      ),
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
