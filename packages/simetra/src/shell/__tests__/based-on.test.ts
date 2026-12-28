// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { hydrateRoot, type Root } from "react-dom/client"
import { renderToString } from "react-dom/server"
import { CommandFailure, standardElementId } from "simetra/model"
import type { WireFillRequest } from "simetra/model"
import { en } from "simetra/ui/model"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  OBJECTS,
  S,
  TASK,
  key,
  settle,
  task as taskEntry,
  taskValues,
} from "../../data/store/__tests__/core-support"
import {
  grant,
  readRow,
  snapshotOf,
} from "../../data/store/__tests__/rights-support"
import type { FakeSource } from "../../data/store/testing/fake-source"
import type { CatalogEntry } from "../../model/runtime"
import {
  catalogEntryAttribute,
  catalogRights,
} from "../../model/runtime/__tests__/entries"
import { entityCardRoute, entityNewRoute } from "../routes"
import { harness, memoryRouter, route } from "./support"

/*
 * «Створити: …» від меню картки до запиту `fill`: справжні роутер, хости й ядро,
 * відповідає лише сервер. Джерело йде станом переходу, тож судиться тут як чужий
 * вхід.
 */

const flush = () => act(async () => void (await settle()))
const ref = { kind: "Catalog", name: "Task" } as const
const CREATE = "Create: Task"

beforeEach(() => void vi.spyOn(window, "scrollTo").mockReturnValue())
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

async function opened(
  options: {
    entry?: Partial<CatalogEntry>
    /** Рядки й права сервера понад звичайні. */
    server?: (fake: FakeSource) => void
    initial?: string
    selected?: Record<string, string>
    render?: boolean
    state?: (subject: string) => object
    answer?: (request: WireFillRequest) => Promise<unknown>
  } = {}
) {
  const based = {
    ...taskEntry,
    basisOf: [taskEntry.id],
    filling: {},
    operationFacts: { create: { right: "create" as const } },
    ...options.entry,
  }
  const made = harness({ objects: [based, OBJECTS[1]!] })
  options.server?.(made.fake)
  const asks: WireFillRequest[] = []
  made.wire.fill = (request) => {
    asks.push(request)
    return options.answer?.(request) ?? Promise.resolve({ values: {} })
  }
  const { app, holder, runtime } = made
  const { router, element } = memoryRouter({
    ...{ app, data: holder, selectedScope: options.selected ?? {} },
    initial: options.initial ?? `/tasks/${key(1)}`,
    routes: (root) => [
      route(root, "/tasks/new", entityNewRoute(app.object(ref))),
      route(root, "/tasks/$id", entityCardRoute(app.object(ref))),
    ],
  })
  if (options.state !== undefined)
    await router.navigate({
      ...{ to: "/tasks/new", state: options.state(runtime.subject!) },
    } as never)
  await router.load()
  if (options.render !== false) render(element)
  await flush()
  const container = document.body
  const item = async () => {
    await act(async () => {
      container.querySelector<HTMLElement>('[data-action="more"]')!.click()
      await settle()
    })
    return screen
      .queryAllByRole("menuitem")
      .find(({ textContent }) => textContent!.startsWith(CREATE))
  }
  return { ...made, asks, router, container, item }
}
const source = (subject: string) => ({
  ...{ subject, object: TASK, key: key(2), scope: S },
})
const standard = (name: string) =>
  catalogEntryAttribute({
    ...{ id: standardElementId(taskEntry.id, { logicalName: name }) },
    ...{ name, column: name, type: "Boolean", maxLength: undefined },
    ...{ required: false, insert: false, update: false },
  })
const line = (container: HTMLElement) =>
  container.querySelector('[data-region="card-source"]')
const button = (container: HTMLElement, text: string) =>
  [...container.querySelectorAll("button")].find(
    (one) => one.textContent === text
  )

describe("новий запис на підставі збереженого", () => {
  it("меню веде у форму, яка питає раз і з джерелом, у його скоупі", async () => {
    const o = await opened()
    const chosen = await o.item()
    await act(async () => {
      chosen!.click()
      await settle()
    })
    await waitFor(() =>
      expect(o.router.state.location.pathname).toBe("/tasks/new")
    )
    await flush()
    expect(o.asks).toHaveLength(1)
    expect(o.asks[0]).toMatchObject({
      cause: { type: "new" },
      source: { object: taskEntry.id, id: key(1) },
      target: { new: true, scope: S },
    })
    expect(line(o.container)!.textContent).toContain(en["card.basedOn"])
    // Адресу надсилають: ключа чужого запису в ній немає
    expect(o.router.state.location.href).toBe("/tasks/new")
  })

  it("з незбереженими змінами пункт вимкнено, а причину сказано в ньому", async () => {
    const o = await opened()
    fireEvent.change(o.container.querySelector('[data-field="title"]')!, {
      target: { value: "new" },
    })
    const chosen = (await o.item())!
    expect(chosen.getAttribute("aria-disabled")).toBe("true")
    expect(chosen.textContent).toContain(en["card.saveFirst"])
    // Вимкнений пункт клавіатура досягає, тож диктор читає причину
    chosen.focus()
    expect(document.activeElement).toBe(chosen)
  })

  it("джерело йде лише з відкриттям: дальша зміна питає вже без нього", async () => {
    const o = await opened({
      ...{ initial: "/tasks/new", selected: { org: S } },
      entry: { filling: { whenChanged: [{ attribute: "title" }] } },
      state: (subject) => ({ simetraNewSource: source(subject) }),
    })
    const title = o.container.querySelector<HTMLInputElement>(
      'input[data-field="title"]'
    )!
    act(() => title.focus())
    fireEvent.change(title, { target: { value: "new" } })
    act(() => title.blur())
    await flush()
    expect(o.asks.map(({ cause }) => cause.type)).toEqual(["new", "change"])
    expect(o.asks.map((ask) => ask.source !== undefined)).toEqual([true, false])
  })

  it("без права на позначку видалення пункт створення лишається", async () => {
    const facts = (right: "create" | "markDeletion") => ({ [right]: { right } })
    const actions = ["read", "create", "markDeletion"] as const
    const o = await opened({
      entry: {
        operationFacts: { ...facts("create"), ...facts("markDeletion") },
        attributes: [...taskEntry.attributes, standard("deletionMark")],
        rights: catalogRights({
          actions: actions.map((action) => ({
            action,
            extents: [{ form: "any" as const }],
          })),
        }),
      },
      server: (fake) =>
        grant(
          fake,
          snapshotOf([
            readRow(S, { action: "read" }),
            readRow(S, { action: "create" }),
          ])
        ),
    })
    expect(await o.item()).toBeDefined()
    expect(screen.queryAllByRole("menuitem")).toHaveLength(1)
  })

  it("група створення не дає", async () => {
    const o = await opened({
      initial: `/tasks/${key(4)}`,
      entry: { attributes: [...taskEntry.attributes, standard("isFolder")] },
      server: (fake) => fake.insert(TASK, taskValues(4, { isFolder: true })),
    })
    expect(o.container.querySelector('[data-region="card"]')).not.toBeNull()
    expect(o.container.querySelector('[data-action="more"]')).toBeNull()
  })

  it("HTML сервера чекає, і браузер питає раз — одразу з джерелом", async () => {
    const o = await opened({ render: false })
    const routes = (root: Parameters<typeof route>[0]) => [
      route(root, "/tasks/new", entityNewRoute(o.app.object(ref))),
    ]
    const options = {
      ...{ app: o.app, data: o.holder, routes, selectedScope: { org: S } },
      initial: "/tasks/new",
    }
    const server = memoryRouter(options)
    await server.router.load()
    const html = renderToString(server.element)
    const client = memoryRouter(options)
    await client.router.navigate({
      to: "/tasks/new",
      state: { simetraNewSource: source(o.runtime.subject!) },
    } as never)
    await client.router.load()
    const container = document.body.appendChild(document.createElement("div"))
    container.innerHTML = html
    const problems: unknown[] = []
    let page!: Root
    await act(async () => {
      page = hydrateRoot(container, client.element, {
        onRecoverableError: (error) => problems.push(error),
      })
      await settle()
    })
    expect(problems).toEqual([])
    expect(o.asks.map((ask) => ask.source?.id)).toEqual([key(2)])
    act(() => page.unmount())
    container.remove()
  })

  it("без оголошених об'єктів пункту немає", async () => {
    const o = await opened({ entry: { basisOf: undefined } })
    expect(o.container.querySelector('[data-action="more"]')).toBeNull()
  })

  it.each<[string, (subject: string) => object, boolean]>([
    ["власний", (subject) => ({ simetraNewSource: source(subject) }), true],
    ["іншої людини", () => ({ simetraNewSource: source("other") }), false],
    [
      "об'єкт поза `basedOn`",
      (subject) => ({
        simetraNewSource: {
          ...source(subject),
          object: "Catalog.Organization",
        },
      }),
      false,
    ],
    [
      "хибної форми",
      (subject) => ({ simetraNewSource: { ...source(subject), key: 7 } }),
      false,
    ],
  ])("стан переходу: %s", async (_, state, taken) => {
    const o = await opened({
      ...{ initial: "/tasks/new", selected: { org: S }, state },
    })
    expect(o.asks).toHaveLength(1)
    expect(o.asks[0]!.source).toEqual(
      taken ? { object: taskEntry.id, id: key(2) } : undefined
    )
    expect(line(o.container) !== null).toBe(taken)
  })

  it("недоступне джерело: слова й той самий запис без заповнення", async () => {
    const o = await opened({
      initial: "/tasks/new",
      state: (subject) => ({ simetraNewSource: source(subject) }),
      answer: (request) =>
        request.source === undefined
          ? Promise.resolve({ values: {} })
          : Promise.reject(
              new CommandFailure({
                ...{ code: "command.forbidden", reason: "no-right" },
              })
            ),
    })
    expect(o.container.textContent).toContain(en["form.sourceUnavailable"])
    act(() => button(o.container, en["form.withoutSource"])!.click())
    await flush()
    expect(o.asks).toHaveLength(2)
    expect(o.asks[1]).toMatchObject({ target: { new: true, scope: S } })
    expect(o.asks[1]!.source).toBeUndefined()
    expect(line(o.container)).toBeNull()
    expect(document.activeElement).toBe(
      o.container.querySelector('[data-region="card"]')
    )
    expect(
      o.container.querySelector('input[data-field="title"]')
    ).not.toBeNull()
  })
})
