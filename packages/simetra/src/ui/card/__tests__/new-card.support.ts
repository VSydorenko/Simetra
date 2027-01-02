import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { createElement, StrictMode, type FunctionComponent } from "react"
import { renderToString } from "react-dom/server"
import { afterEach, expect, vi } from "vitest"
import type { DataRuntime } from "simetra/data"
import { DataRuntimeProvider } from "simetra/data/react"
import type {
  CatalogEntry,
  CatalogForm,
  ClientCatalog,
  CommandError,
  RightsSnapshot,
  WireFillRequest,
} from "simetra/model"
import { en, type MessageKey, type ObjectForms } from "simetra/ui/model"
import { createRuntimeHolder } from "../../../data/runtime/holder"
import {
  OBJECTS,
  S,
  TASK,
  key,
  org,
  seed,
  settle,
  task,
} from "../../../data/store/__tests__/core-support"
import { grant } from "../../../data/store/__tests__/rights-support"
import {
  createFakeSource,
  type FakeSource,
} from "../../../data/store/testing/fake-source"
import { serverEvents } from "../../../data/store/testing/server-events"
import {
  createTestRuntime,
  testCatalog,
} from "../../../data/store/testing/test-runtime"
import { CommandFailure } from "../../../model/runtime"
import { catalogRights } from "../../../model/runtime/__tests__/entries"
import type { CalendarSource } from "../../calendar-source"
import { CatalogProvider } from "../../catalog"
import { MessagesProvider } from "../../messages"
import { documentServer } from "../../model/__tests__/document-server"
import { NavigationProvider, type ExitGuard } from "../../navigation"
import { SelectedScopeProvider, type SelectedScope } from "../../selected-scope"
import { NewCardHost } from "../new-card-host"

/*
 * Екран нового запису над справжнім ядром і фейковим сервером: спільне тестів
 * картки (`new-card-host.test.ts`) і таблиці її рядків (`lines-table.test.ts`).
 */

export const CREATE_RIGHTS = catalogRights({
  actions: [
    { action: "read", extents: [{ form: "any" }] },
    { action: "create", extents: [{ form: "any" }] },
  ],
})
export const LOST: CommandError = {
  code: "command.unavailable",
  fate: "unknown",
}

export const REPLACE = {
  replace: true,
  still: expect.any(Function) as () => boolean,
}
const runtimes: DataRuntime[] = []
afterEach(() => {
  cleanup()
  for (const runtime of runtimes.splice(0)) runtime.dispose()
  vi.restoreAllMocks()
})
export const flush = () => act(async () => void (await settle()))

export async function opened(
  options: {
    entry?: Partial<CatalogEntry>
    /** Зміни організації — кореня виду скоупу. */
    root?: Partial<CatalogEntry>
    scope?: SelectedScope
    object?: string
    /** Форма — сторінка, а не вбудований хост. */
    page?: boolean
    strict?: boolean
    /** Знімок прав людини; без нього прав не судимо. */
    rights?: RightsSnapshot
    /** Читання прав стоїть, доки тест його не відпустить. */
    holdRights?: boolean
    /** Об'єкти поруч із завданням: цілі посилань. */
    targets?: readonly CatalogEntry[]
    /** Рядки сервера понад посіяні. */
    seed?: (fake: FakeSource) => void
    /** `DEFAULT` колонок ТЧ на сервері. */
    lineDefaults?: Record<string, unknown>
    timezone?: string
    /** Що стоїть замість `NewCardHost`; вікно — портал, тож `c` тоді — сторінка. */
    host?: FunctionComponent<{ object: string }>
    /** Хук сторожа застосунку поруч із записаним сюди. */
    useExitGuard?: (guard: ExitGuard) => void
    /** Елементи оголошеної форми завдання. */
    form?: CatalogForm["elements"]
    /** Календар полів дати; без нього їхня кнопка не стоїть. */
    calendar?: CalendarSource
    /** Код форм об'єктів. */
    forms?: ObjectForms
    /** Відповідь сервера на `fill`, з першого ж запиту форми. */
    fill?: (request: WireFillRequest) => Promise<unknown>
  } = {}
) {
  const { rights } = options
  const objects = [...OBJECTS, ...(options.targets ?? [])]
    .map((plain) => ({
      ...plain,
      ...(rights === undefined ? {} : { rights: CREATE_RIGHTS }),
    }))
    .map((o) =>
      o.id === task.id
        ? { ...o, ...options.entry }
        : o.id === org.id
          ? { ...o, rootCreate: true as const, ...options.root }
          : o
    )
  const fake = createFakeSource({ objects, epoch: "e".repeat(64) })
  seed(fake, 1, 1)
  options.seed?.(fake)
  if (rights !== undefined) grant(fake, rights)
  if (options.holdRights === true) fake.holdRights = true
  const catalog = {
    ...testCatalog(objects),
    ...(options.timezone === undefined ? {} : { timezone: options.timezone }),
  }
  // Картка бере з розділу лише форму, а рантайм — нічого.
  const shown =
    options.form === undefined
      ? catalog
      : ({
          ...catalog,
          interface: {
            objects: [
              {
                id: task.id,
                form: {
                  ...{ arrangement: "tabs", threshold: 4, customizable: true },
                  elements: options.form,
                },
              },
            ],
          },
        } as unknown as ClientCatalog)
  const made = createTestRuntime({ fake, catalog })
  runtimes.push(made.runtime)
  if (options.fill !== undefined) made.wire.fill = options.fill
  const server = documentServer(made, TASK, options.lineDefaults)
  const { run } = fake.server
  // Людина прийшла зі списку: епоху версій сесія вже знає.
  const release = made.runtime.preload({
    kind: "card",
    object: TASK,
    key: key(1),
  })
  await settle()
  void release
  const holder = createRuntimeHolder(made.runtime)
  const openCard = vi.fn()
  const openList = vi.fn()
  const guards: ExitGuard[] = []
  const tree = (scope: SelectedScope) => {
    const body = createElement(
      MessagesProvider,
      { locale: "en" },
      createElement(
        CatalogProvider,
        { catalog: shown, forms: options.forms, calendar: options.calendar },
        createElement(
          SelectedScopeProvider,
          { value: scope },
          createElement(
            NavigationProvider,
            {
              adapter: {
                openCard,
                list: (object: string) => () => openList(object),
                newCard: () => undefined,
                openReport: () => undefined,
                useExitGuard: (guard: ExitGuard) => {
                  guards.push(guard)
                  options.useExitGuard?.(guard)
                },
                leave: (proceed: () => void) => proceed(),
                useLeaving: () => false,
              },
            },
            createElement(
              DataRuntimeProvider,
              { holder },
              options.host === undefined
                ? createElement(NewCardHost, {
                    object: options.object ?? TASK,
                    ...(options.page === undefined
                      ? {}
                      : { page: options.page }),
                  })
                : createElement(options.host, {
                    object: options.object ?? TASK,
                  })
            )
          )
        )
      )
    )
    return options.strict ? createElement(StrictMode, null, body) : body
  }
  const view = render(tree(options.scope ?? { org: S }))
  await flush()
  const c = options.host === undefined ? view.container : document.body
  const button = (k: MessageKey) =>
    [...c.querySelectorAll("button")].find((b) => b.textContent === en[k])
  return {
    c,
    fake,
    events: serverEvents(made.runtime),
    holder,
    runtime: made.runtime,
    /** Ще один живий рантайм того самого сервера: інший користувач. */
    another: () => {
      const next = createTestRuntime({ fake, catalog })
      runtimes.push(next.runtime)
      return next.runtime
    },
    /** Скоуп, назву якого видно над полями. */
    shownScope: () =>
      c.querySelector<HTMLElement>('[data-region="card-scope"]')?.dataset.scope,
    wire: made.wire,
    server,
    openCard,
    openList,
    run,
    button,
    enabled: (k: MessageKey) =>
      button(k) !== undefined &&
      button(k)!.getAttribute("aria-disabled") !== "true",
    input: (name: string) =>
      c.querySelector<HTMLInputElement>(`[data-field="${name}"]`),
    slots: () =>
      [...c.querySelectorAll<HTMLElement>("[data-field-slot]")].map(
        (slot) => slot.dataset.fieldSlot
      ),
    stage: () =>
      c.querySelector<HTMLElement>('[data-region="card"]')!.dataset.stage,
    status: () => c.querySelector('[data-status="status"]')?.textContent,
    /** Розмітка сервера, який уже має прочитане цим екраном. */
    served: () => renderToString(tree(options.scope ?? { org: S })),
    /** Новий кадр із тими самими даними. */
    rerender: () => view.rerender(tree(options.scope ?? { org: S })),
    leaves: () => guards.at(-1)!.inApp(() => {}, "link"),
    select: async (scope: SelectedScope) => {
      view.rerender(tree(scope))
      await flush()
    },
    loseAnswer: () =>
      vi.spyOn(fake.server, "run").mockImplementationOnce(async (request) => {
        await run(request)
        throw new CommandFailure(LOST)
      }),
    rightsChanged: async () => {
      made.runtime.resume()
      await settle()
    },
    runs: () =>
      made.wire.calls.flatMap(({ request }) =>
        request.type === "run"
          ? [
              request.operation as {
                action: string
                id: string
                values: Record<string, unknown>
              },
            ]
          : []
      ),
  }
}
export type Opened = Awaited<ReturnType<typeof opened>>

export const type = (o: Opened, name: string, value: string) =>
  act(() => void fireEvent.change(o.input(name)!, { target: { value } }))
export const click = (o: Opened, k: MessageKey) =>
  act(() => void fireEvent.click(o.button(k)!))
export const save = async (o: Opened) => {
  click(o, "action.save")
  await flush()
}
