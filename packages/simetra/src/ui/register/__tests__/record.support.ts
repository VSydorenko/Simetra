import { act, cleanup, fireEvent, render } from "@testing-library/react"
import {
  createElement,
  StrictMode,
  useEffect,
  type ReactElement,
  type ReactNode,
} from "react"
import { afterEach, vi } from "vitest"
import type { DataRuntime } from "simetra/data"
import { DataRuntimeProvider } from "simetra/data/react"
import {
  standardElementId,
  type CatalogEntry,
  type CatalogEntryAttribute,
  type CatalogEntryRegister,
  type ClientCatalog,
  type CommandError,
  type RightsRow,
} from "simetra/model"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import {
  OBJECTS,
  ORG,
  S,
  TASK,
  key,
  settle,
  taskValues,
} from "../../../data/store/__tests__/core-support"
import {
  grant,
  readRow,
  snapshotOf,
} from "../../../data/store/__tests__/rights-support"
import { createFakeSource } from "../../../data/store/testing/fake-source"
import { serverEvents } from "../../../data/store/testing/server-events"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import { CommandFailure } from "../../../model/runtime"
import {
  catalogRights,
  KERNEL_HASH,
  OBJECT_ID,
  SCOPE_KIND_ID,
  catalogEntryAttribute,
  catalogEntryRecords,
} from "../../../model/runtime/__tests__/entries"
import { installStyles } from "../../__tests__/stylesheet"
import { CatalogProvider } from "../../catalog"
import { LIST_HEIGHT, ROW_HEIGHT } from "../../list/geometry"
import { MessagesProvider } from "../../messages"
import {
  NavigationProvider,
  type ExitGuard,
  type NavigationAdapter,
  type ProceedExit,
} from "../../navigation"
import { SelectedScopeProvider, type SelectedScope } from "../../selected-scope"

/*
 * Запис регістра над справжнім ядром і фейковим сервером: спільне вікна запису
 * (`record-window.test.ts`) і екрана регістра (`register-records.test.ts`).
 */

export const PRICES = "InformationRegister.Prices"
const ID = "00000000-0000-4000-8000-0000000004a0"
const id = (n: number) => `00000000-0000-4000-8000-0000000004b${n}`

const column = (
  n: number,
  name: string,
  over: Partial<CatalogEntryAttribute>
) =>
  catalogEntryAttribute({
    ...{ id: id(n), name, column: `${name}_col`, required: false },
    ...over,
  })

const PERIOD = {
  ...column(0, "period", { type: "DateTime", required: true, notNull: true }),
  id: standardElementId(ID, { logicalName: "period" }),
}
const GOODS = column(1, "goods", {
  ...{ type: "Ref", required: true, notNull: true },
  ref: { object: OBJECT_ID, constraint: "prices_goods_fkey" },
})
const PRICE = column(2, "price", { type: "Numeric", scale: 2 })
export const NOTE = column(3, "note", { type: "String", maxLength: 100 })
const CARRIER = catalogEntryAttribute({
  ...{ name: "org", column: "org_id", type: "UUID" },
  ...{ required: true, service: true },
})

/** Ціни товарів: `price` — ресурс, `note` — реквізит; типово — за днем. */
export function pricesOf(
  options: {
    periodicity?: CatalogEntryRegister["periodicity"]
    scoped?: boolean
    price?: Partial<CatalogEntryAttribute>
    goods?: Partial<CatalogEntryAttribute>
    note?: Partial<CatalogEntryAttribute>
  } = {}
): CatalogEntryRegister {
  const { periodicity = "Day", scoped = false } = options
  const price = { ...PRICE, ...options.price }
  const goods = { ...GOODS, ...options.goods }
  const note = { ...NOTE, ...options.note }
  const columns = [
    ...(scoped ? [CARRIER] : []),
    ...(periodicity === "NonPeriodic" ? [] : [PERIOD]),
    ...[goods, price, note],
  ]
  return catalogEntryRecords({
    ...{ id: ID, name: "Prices", kindLabel: "prices", periodicity },
    title: { en: "Prices", uk: "Ціни" },
    scopeKind: scoped ? SCOPE_KIND_ID : undefined,
    fields: [
      { ...goods, role: "dimension" },
      { ...price, role: "resource" },
      { ...note, role: "attribute" },
    ],
    records: {
      columns,
      // Порядок каталогу: носій, виміри, період.
      key: [CARRIER, goods, PERIOD]
        .filter((one) => columns.includes(one))
        .map((one) => one.column),
    },
    virtualTables:
      periodicity === "NonPeriodic"
        ? []
        : [
            {
              ...{ kind: "sliceLast", parameters: ["at"], columns },
              key: ["goods_col"],
            },
          ],
    kernelHash: KERNEL_HASH,
  })
}

/** Запис ціни товару `n` за день. */
export const priceRow = (
  n: number,
  day: string,
  price: string | null,
  over: Record<string, unknown> = {}
) => ({
  ...{ goods: key(n), period: `${day}T00:00:00.000000Z`, price, note: null },
  ...over,
})

export const mayDo = (...actions: string[]): RightsRow[] =>
  actions.map((action) => readRow(S, { object: "prices", action }))

const readTargets = [readRow(S), readRow(S, { object: "organization" })]

const runtimes: DataRuntime[] = []
afterEach(() => {
  cleanup()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
  vi.useRealTimers()
  vi.restoreAllMocks()
})
export const flush = () => act(async () => void (await settle()))

/** Адаптер, який питає сторожів, як роутер: останній сторож — перший, а хто погодився, того вдруге не питають. */
export function guardedNavigation() {
  const guards = new Set<ExitGuard>()
  const openCard = vi.fn()
  const leave = (proceed: () => void, agreed: readonly ExitGuard[] = []) => {
    for (const guard of [...guards].reverse()) {
      if (agreed.includes(guard)) continue
      const again: ProceedExit = (why) =>
        leave(proceed, why === "saved" ? agreed : [...agreed, guard])
      if (guard.inApp(again, "link") === "stay") return
    }
    proceed()
  }
  const adapter = {
    ...{
      openCard,
      list: () => undefined,
      newCard: () => undefined,
      openReport: () => undefined,
    },
    useExitGuard(guard: ExitGuard) {
      useEffect(() => {
        guards.add(guard)
        return () => void guards.delete(guard)
      }, [guard])
    },
    leave: (proceed: () => void) => leave(proceed),
    useLeaving: () => false,
  } satisfies NavigationAdapter
  return { adapter, openCard }
}

/** jsdom розкладки не має, а рядки малює віртуалізатор: розміри дають заглушки. */
export function stubLayout() {
  installStyles("simetra-virtual")
  const measure = (name: string, value: number) =>
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      get: () => value,
    })
  measure("scrollHeight", 3_000 * ROW_HEIGHT)
  measure("clientHeight", LIST_HEIGHT)
  measure("clientWidth", 1000)
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const height = this.hasAttribute("data-scroll") ? LIST_HEIGHT : ROW_HEIGHT
    return { top: 0, bottom: height, height } as DOMRect
  }
}

export interface ScreenOptions {
  register?: CatalogEntryRegister
  /** Регістр сервера, новіший за каталог клієнта. */
  server?: CatalogEntryRegister
  rows?: readonly Record<string, unknown>[]
  /** Дії людини над регістром; типово — читання й запис. */
  actions?: string[]
  scope?: SelectedScope
  timezone?: string
  locale?: string
  strict?: boolean
  /** Розділ інтерфейсу каталогу: рантайм його не читає. */
  presentation?: ClientCatalog["interface"]
  /** Ще об'єкти каталогу: документи, у яких живе вибір людини. */
  targets?: readonly CatalogEntry[]
}

/** Екран `ui` над рядками цін; `ui` кличеться щокадру. */
export async function openedOver(
  ui: () => ReactElement,
  options: ScreenOptions = {}
) {
  const { register = pricesOf(), actions = ["read", "write"] } = options
  // Картка ховає рядок за зміною прав лише в об'єкта з їхнім контрактом.
  const rights =
    options.presentation === undefined ? {} : { rights: catalogRights() }
  const objects = [
    ...OBJECTS.map((one) =>
      one.id === OBJECT_ID
        ? { ...one, ...rights, presentation: { attribute: "title" } }
        : one
    ),
    ...(options.targets ?? []),
  ]
  const fake = createFakeSource({
    ...{
      objects,
      registers: [options.server ?? register],
      epoch: "e".repeat(64),
    },
  })
  fake.insert(ORG, { ref: S })
  for (const n of [1, 2])
    fake.insert(TASK, taskValues(n, { title: `Nail ${n}` }))
  const setRows = (rows: readonly Record<string, unknown>[]) =>
    fake.setRegisterRows(PRICES, "records", rows)
  setRows(options.rows ?? [])
  const allow = (...may: string[]) =>
    snapshotOf([...readTargets, ...mayDo(...may)])
  grant(fake, allow(...actions))
  const { run } = fake.server
  const port = {
    /** Стоять до сервера: запис ще не дійшов. */
    held: undefined as (() => void)[] | undefined,
    refusal: undefined as CommandError | undefined,
    runs: 0,
  }
  fake.server.run = async (request) => {
    port.runs += 1
    const { held, refusal } = port
    if (held !== undefined) await new Promise<void>((go) => held.push(go))
    if (refusal !== undefined) throw new CommandFailure(refusal)
    return run(request)
  }
  const catalog = {
    ...testCatalog(objects),
    registers: [register],
    ...(options.timezone === undefined ? {} : { timezone: options.timezone }),
  }
  const { runtime } = createTestRuntime({ fake, catalog })
  runtimes.push(runtime)
  const holder = createRuntimeHolder(runtime)
  const { adapter, openCard } = guardedNavigation()
  let { scope = {} } = options
  const provided = (children: ReactNode) =>
    createElement(
      MessagesProvider,
      { locale: options.locale ?? "en" },
      createElement(
        CatalogProvider,
        {
          catalog:
            options.presentation === undefined
              ? catalog
              : { ...catalog, interface: options.presentation },
        },
        createElement(
          SelectedScopeProvider,
          { value: scope },
          createElement(
            NavigationProvider,
            { adapter },
            createElement(DataRuntimeProvider, { holder }, children)
          )
        )
      )
    )
  const tree = () =>
    options.strict
      ? createElement(StrictMode, null, provided(ui()))
      : provided(ui())
  const { container, rerender } = render(tree())
  await flush()
  const within = (name: string) => {
    const slot = document.querySelector<HTMLElement>(
      `[data-region="record"] [data-field-slot="${name}"]`
    )
    if (slot === null) throw new Error(`the form shows no «${name}»`)
    return slot
  }
  const button = (label: string) =>
    [
      ...document.querySelectorAll<HTMLButtonElement>(
        '[data-region="record"] button'
      ),
    ].find((one) => one.textContent === label)
  return {
    ...{ fake, runtime, container, openCard, port, setRows, button },
    stored: () => fake.registerRows(PRICES, "records"),
    show: async () => {
      rerender(tree())
      await flush()
    },
    /** Людина вибрала інший скоуп. */
    select: async (next: SelectedScope) => {
      scope = next
      rerender(tree())
      await flush()
    },
    /** Права людини над регістром стали іншими. */
    allow: async (...may: string[]) => {
      grant(fake, allow(...may))
      await act(() => serverEvents(runtime).rightsReissued())
      await flush()
    },
    /** Інша людина в тій самій вкладці: рантайм замінено під відкритою формою. */
    swap: async () => {
      const other = createTestRuntime({ fake, catalog })
      runtimes.push(other.runtime)
      await act(async () => holder.replace(other.runtime))
      await flush()
    },
    slot: within,
    input: (name: string) => within(name).querySelector("input"),
    form: () => document.querySelector<HTMLElement>('[data-region="record"]'),
    status: () =>
      document.querySelector('[data-region="record"] [role="status"]')!
        .textContent,
    alert: () =>
      document.querySelector('[data-region="record"] [role="alert"]')!
        .textContent,
    type(name: string, value: string) {
      const input = within(name).querySelector("input")
      if (input === null) throw new Error(`«${name}» has no input`)
      act(() => input.focus())
      fireEvent.change(input, { target: { value } })
      act(() => input.blur())
    },
    press(label: string) {
      const one = button(label)
      if (one === undefined) throw new Error(`the form offers no «${label}»`)
      act(() => one.focus())
      fireEvent.click(one)
    },
    release: async () => {
      const held = port.held ?? []
      port.held = undefined
      for (const go of held) go()
      await flush()
    },
  }
}
export type Screen = Awaited<ReturnType<typeof openedOver>>
