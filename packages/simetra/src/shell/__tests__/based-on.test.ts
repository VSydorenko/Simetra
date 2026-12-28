// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { CommandFailure } from "simetra/model"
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
} from "../../data/store/__tests__/core-support"
import type { CatalogEntry } from "../../model/runtime"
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
    initial?: string
    selected?: Record<string, string>
    state?: (subject: string) => object
    answer?: (request: WireFillRequest) => Promise<unknown>
  } = {}
) {
  const based = {
    ...taskEntry,
    basisOf: [taskEntry.id],
    filling: {},
    ...options.entry,
  }
  const made = harness({ create: true, objects: [based, OBJECTS[1]!] })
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
  const { container } = render(element)
  await flush()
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

  it("без оголошених об'єктів пункту немає", async () => {
    const o = await opened({ entry: { basisOf: undefined } })
    expect(o.container.querySelector('[data-action="more"]')).toBeNull()
  })

  const source = (subject: string) => ({
    ...{ subject, object: TASK, key: key(2), scope: S },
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
    expect(
      o.container.querySelector('input[data-field="title"]')
    ).not.toBeNull()
  })
})
