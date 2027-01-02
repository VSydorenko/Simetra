// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react"
import type { RouterHistory } from "@tanstack/react-router"
import { createElement, useSyncExternalStore } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { DataRuntimeProvider } from "simetra/data/react"
import { standardElementId } from "simetra/model"
import { NavigationProvider } from "simetra/ui"
import { defineObjectForm, en, objectFormChange } from "simetra/ui/model"
import { failedWrite } from "../../data/__tests__/support"
import { createRuntimeHolder } from "../../data/runtime/holder"
import { createDataRuntime } from "../../data/runtime/runtime"
import {
  OBJECTS,
  ORG,
  S,
  TASK,
  key,
  org,
  rankedTask,
  readsOf,
  seed,
  settle,
  task as taskEntry,
} from "../../data/store/__tests__/core-support"
import {
  DEAL,
  DEAL_OBJECTS,
  addClient,
  addDeal,
  byClient,
} from "../../data/store/__tests__/foreign-support"
import { createFakeSource } from "../../data/store/testing/fake-source"
import {
  createTestRuntime,
  testCatalog,
} from "../../data/store/testing/test-runtime"
import {
  SECTION_ID,
  catalogEntry,
  catalogEntryAttribute,
  catalogEntrySection,
} from "../../model/runtime/__tests__/entries"
import {
  askedQuestion as question,
  confirmDiscard,
  pressEscape,
  settleFocus,
} from "../../ui/__tests__/dialog.support"
import {
  CLIENT,
  CLIENT_ID,
  client,
  reference,
} from "../../ui/__tests__/ref-targets"
import { NewCardWindow } from "../../ui/card/new-card-window"
import {
  OBJECT,
  documentsCatalog,
  documentsEntry,
} from "../../ui/settings/__tests__/documents.support"
import { simetraApp } from "../app"
import { entityCardRoute, entityListRoute, entityNewRoute } from "../routes"
import { browserHistory, formOf, harness, memoryRouter, route } from "./support"

const flush = () => act(async () => void (await settle()))
const task = { kind: "Catalog", name: "Task" } as const

// jsdom прокрутки не має, а роутер відновлює її після кожного переходу.
beforeEach(() => void vi.spyOn(window, "scrollTo").mockReturnValue())
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("entityListRoute", () => {
  it("preloads the very view the host subscribes to", async () => {
    const { app, runtime, events, holder } = harness()
    const preload = vi.spyOn(runtime, "preload")
    const entity = app.object(task)
    const { router, element } = memoryRouter({
      app,
      data: holder,
      initial: "/tasks",
      routes: (root) => [route(root, "/tasks", entityListRoute(entity))],
    })
    await router.load()
    // Читання, яке зробив loader: хост після нього нового читання не шле.
    const loaded = events.viewRequests(TASK).length
    const { container } = render(element)
    await flush()

    expect(preload).toHaveBeenCalledTimes(1)
    const preloaded = preload.mock.calls[0]![0]
    expect(preloaded).toMatchObject({ kind: "window", object: TASK })
    // Один `spec`: хост бере те саме, що loader уже втримав, — читань сервера не більшає.
    expect(loaded).toBeGreaterThan(0)
    expect(events.viewRequests(TASK)).toHaveLength(loaded)
    // Хост справді змонтовано й він показує дані, які втримав loader (jsdom без розкладки рядків не малює).
    expect(
      container
        .querySelector('[data-region="list"]')
        ?.getAttribute("data-view-state")
    ).toBe("ready")
  })

  it("passes the options to the loader and to the host alike", async () => {
    const { app, runtime, events, holder } = harness()
    const preload = vi.spyOn(runtime, "preload")
    const options = {
      where: { attribute: "title", op: "ne" as const, value: "t2" },
      orderBy: [{ attribute: "title", direction: "desc" as const }],
      include: [],
    }
    const { router, element } = memoryRouter({
      app,
      data: holder,
      initial: "/tasks",
      routes: (root) => [
        route(root, "/tasks", entityListRoute(app.object(task), options)),
      ],
    })
    await router.load()
    const loaded = events.viewRequests(TASK).length
    const { container } = render(element)
    await flush()
    const preloaded = preload.mock.calls[0]![0]
    expect(preloaded).toMatchObject({
      where: options.where,
      orderBy: options.orderBy,
    })
    expect(loaded).toBeGreaterThan(0)
    expect(events.viewRequests(TASK)).toHaveLength(loaded)
    // Хост справді змонтовано й він показує дані, які втримав loader (jsdom без розкладки рядків не малює).
    expect(
      container
        .querySelector('[data-region="list"]')
        ?.getAttribute("data-view-state")
    ).toBe("ready")
  })

  it("an order through references of an object with residency full: a window, the same for the host", async () => {
    const catalog = testCatalog(DEAL_OBJECTS)
    const app = simetraApp(catalog)
    const fake = createFakeSource({ objects: DEAL_OBJECTS })
    addClient(fake, 1)
    addDeal(fake, 1, 1)
    const { runtime } = createTestRuntime({
      fake,
      catalog,
      create: (options) =>
        createDataRuntime({
          ...options,
          catalog,
          residency: { [DEAL]: "full" },
        }),
    })
    const preload = vi.spyOn(runtime, "preload")
    const entity = app.object({ kind: "Catalog", name: "Deal" })
    const { router, element } = memoryRouter({
      app,
      data: createRuntimeHolder(runtime),
      initial: "/deals",
      routes: (root) => [
        route(
          root,
          "/deals",
          entityListRoute(entity, { orderBy: byClient(), include: [] })
        ),
      ],
    })
    await router.load()
    expect(preload.mock.calls[0]![0]).toMatchObject({
      kind: "window",
      object: DEAL,
      orderBy: byClient(),
    })
    const loaded = readsOf(fake, DEAL).length
    expect(loaded).toBeGreaterThan(0)
    const { container } = render(element)
    await flush()
    expect(readsOf(fake, DEAL)).toHaveLength(loaded)
    expect(
      container
        .querySelector('[data-region="list"]')
        ?.getAttribute("data-view-state")
    ).toBe("ready")
  })

  it("the selected scope: the loader preloads the narrowed view the host subscribes to", async () => {
    const { app, runtime, events, holder } = harness()
    const preload = vi.spyOn(runtime, "preload")
    const { router, element } = memoryRouter({
      app,
      data: holder,
      selectedScope: { org: S },
      initial: "/tasks",
      routes: (root) => [
        route(root, "/tasks", entityListRoute(app.object(task))),
      ],
    })
    await router.load()
    const loaded = events.viewRequests(TASK).length
    const { container } = render(element)
    await flush()
    expect(preload.mock.calls[0]![0]).toMatchObject({
      where: { attribute: "org", op: "eq", value: S },
    })
    expect(loaded).toBeGreaterThan(0)
    expect(events.viewRequests(TASK)).toHaveLength(loaded)
    expect(
      container
        .querySelector('[data-region="list"]')
        ?.getAttribute("data-view-state")
    ).toBe("ready")
  })

  // Перший кадр хоста вже має вибрані колонки: інакше вони перескочили б.
  it("preloads the columns the person chose beside the rows", async () => {
    const { rights, ...documents } = documentsEntry(await documentsCatalog())
    expect(rights).toBeDefined()
    const statusId = standardElementId(taskEntry.id, { logicalName: "status" })
    const listed = {
      ...taskEntry,
      attributes: taskEntry.attributes.map((a) =>
        a.name === "status" ? { ...a, id: statusId } : a
      ),
    }
    const { app, fake, holder } = harness({ objects: [listed, org, documents] })
    fake.insert(OBJECT, {
      ref: key(500),
      description: "listVariant",
      documentKind: "listVariant",
      target: taskEntry.id,
      sharing: "personal",
      deletionMark: false,
      createdAt: "2031-01-01T00:00:00Z",
      updatedAt: "2031-01-01T00:00:00Z",
      body: { kind: "listVariant", format: 1, columns: [statusId] },
    })
    const { router, element } = memoryRouter({
      app,
      data: holder,
      initial: "/tasks",
      routes: (root) => [
        route(root, "/tasks", entityListRoute(app.object(task))),
      ],
    })
    await router.load()
    const { container } = render(element)
    expect(
      [...container.querySelectorAll<HTMLElement>("[data-column]")].map(
        (header) => header.dataset.column
      )
    ).toEqual(["status"])
    await flush()
  })

  it("does not preload without a runtime in the context", async () => {
    const { app, runtime, holder } = harness()
    const preload = vi.spyOn(runtime, "preload")
    const { router } = memoryRouter({
      app,
      data: null,
      holder,
      initial: "/tasks",
      routes: (root) => [
        route(root, "/tasks", entityListRoute(app.object(task))),
      ],
    })
    await router.load()
    expect(preload).not.toHaveBeenCalled()
    expect(router.state.location.pathname).toBe("/tasks")
    // Loader не падає без тримача: збій лишився б у стані збігу.
    expect(router.state.matches.map((match) => match.status)).not.toContain(
      "error"
    )

    // Тримач без рантайму (вихід) — так само.
    const closed = createRuntimeHolder()
    const second = memoryRouter({
      app,
      data: closed,
      initial: "/tasks",
      routes: (root) => [
        route(root, "/tasks", entityListRoute(app.object(task))),
      ],
    })
    await second.router.load()
    expect(preload).not.toHaveBeenCalled()
  })

  it("carries the staticData the adapter looks up", () => {
    const { app } = harness()
    const entity = app.object(task)
    expect(entityListRoute(entity)).toMatchObject({
      ssr: true,
      staticData: { simetraList: entity.id, simetraObject: TASK },
    })
  })
})

describe("entityCardRoute", () => {
  it("preloads the very card and section views the host subscribes to", async () => {
    const { app, runtime, events, holder } = harness()
    const preload = vi.spyOn(runtime, "preload")
    const { router, element } = memoryRouter({
      app,
      data: holder,
      initial: `/tasks/${key(2)}`,
      routes: (root) => [
        route(root, "/tasks/$id", entityCardRoute(app.object(task))),
      ],
    })
    await router.load()
    const loaded = events.viewRequests(TASK).length
    const { container } = render(element)
    await flush()

    const preloaded = preload.mock.calls.map((call) => call[0])
    expect(preloaded).toEqual([
      { kind: "card", object: TASK, key: key(2) },
      { kind: "section", object: TASK, owner: key(2), section: "lines" },
    ])
    // Картка й ТЧ хоста — ті самі вигляди, що втримав loader: нових читань немає.
    expect(loaded).toBeGreaterThan(0)
    expect(events.viewRequests(TASK)).toHaveLength(loaded)
    expect(container.querySelector('[data-region="card"]')).not.toBeNull()
    expect(container.querySelector('[data-section="lines"]')).not.toBeNull()
    // Хост узяв `id` з параметрів шляху.
    const card = container.querySelector('[data-region="card"]')
    expect(card?.getAttribute("data-key")).toBe(key(2))
    expect(
      container.querySelector<HTMLInputElement>('input[data-field="title"]')
        ?.value
    ).toBe("t2")
  })

  it("does not preload without a runtime in the context", async () => {
    const { app, runtime, holder } = harness()
    const preload = vi.spyOn(runtime, "preload")
    const { router } = memoryRouter({
      app,
      data: null,
      holder,
      initial: `/tasks/${key(1)}`,
      routes: (root) => [
        route(root, "/tasks/$id", entityCardRoute(app.object(task))),
      ],
    })
    await router.load()
    expect(preload).not.toHaveBeenCalled()
    expect(router.state.matches.map((match) => match.status)).not.toContain(
      "error"
    )
  })

  // Таблиці картки мають стати одразу з вибраними колонками.
  it.each<[string, string, boolean]>([
    ["card", `/tasks/${key(2)}`, true],
    ["new record", "/tasks/new", true],
    ["card without sections", `/tasks/${key(2)}`, false],
    ["new record without sections", "/tasks/new", false],
  ])(
    "the choice of the sections is read by the loader, not by the host: %s",
    async (_, initial, withSections) => {
      const { rights, ...documents } = documentsEntry(await documentsCatalog())
      expect(rights).toBeDefined()
      const entry = withSections
        ? taskEntry
        : { ...taskEntry, tabularSections: [] }
      const { app, fake, holder } = harness({
        objects: [entry, org, documents],
      })
      fake.insert(OBJECT, {
        ref: key(500),
        description: "cardVariant",
        documentKind: "cardVariant",
        target: taskEntry.id,
        sharing: "personal",
        deletionMark: false,
        createdAt: "2031-01-01T00:00:00Z",
        updatedAt: "2031-01-01T00:00:00Z",
        body: {
          kind: "cardVariant",
          format: 1,
          sections: { [SECTION_ID]: { widths: { a: 120 } } },
        },
      })
      const { router, element } = memoryRouter({
        app,
        data: holder,
        selectedScope: { org: S },
        initial,
        routes: (root) => [
          route(root, "/tasks/new", entityNewRoute(app.object(task))),
          route(root, "/tasks/$id", entityCardRoute(app.object(task))),
        ],
      })
      await router.load()
      // Нового запису перехід не чекає, а читання loader уже летять.
      await settle()
      const loaded = readsOf(fake, OBJECT).length
      expect(loaded > 0).toBe(withSections)
      const { container } = render(element)
      await flush()
      // Форму справді відкрито: закрита картка вибору не читала б і так.
      expect(
        container.querySelector('input[data-field="title"]')
      ).not.toBeNull()
      expect(readsOf(fake, OBJECT)).toHaveLength(loaded)
    }
  )

  // Форма нового запису стає одразу: таблиці дочекаються вибору самі.
  it.each([
    ["the browser opens the form without the choice", true],
    ["the server waits for it", false],
  ])("new record: %s", async (_, inBrowser) => {
    const { rights, ...documents } = documentsEntry(await documentsCatalog())
    expect(rights).toBeDefined()
    const { app, fake, holder } = harness({
      objects: [taskEntry, org, documents],
    })
    fake.hold = (read) => read.query?.object.name === documents.name
    const { handler } = entityNewRoute(app.object(task)).loader
    const opened = vi.fn()
    const browser = window
    if (!inBrowser) vi.stubGlobal("window", undefined)
    const loading = handler({
      context: { data: holder } as Parameters<typeof handler>[0]["context"],
    }).then(opened)
    vi.stubGlobal("window", browser)
    await settle()
    vi.unstubAllGlobals()
    expect(opened).toHaveBeenCalledTimes(inBrowser ? 1 : 0)
    expect(fake.pending.length).toBeGreaterThan(0)
    fake.hold = undefined
    fake.deliverAll()
    await loading
  })

  const offline = () => Promise.reject(new Error("offline"))
  it.each<[string, () => Promise<void>, boolean, string]>([
    ["card, loaded", () => Promise.resolve(), true, `/tasks/${key(1)}`],
    ["card, not loaded", offline, false, `/tasks/${key(1)}`],
    ["new record, loaded", () => Promise.resolve(), true, "/tasks/new"],
    ["new record, not loaded", offline, false, "/tasks/new"],
  ])(
    "waits for the form code with the data: %s",
    async (_, arrived, isLoaded, initial) => {
      const load = vi.fn(async () => {
        // Довше за дані: маршрут, що не чекає, віддав би сторінку раніше.
        await new Promise((resolve) => setTimeout(resolve, 50))
        await arrived()
        return { default: defineObjectForm({ change() {} }) }
      })
      const { app, holder } = harness({
        forms: { [TASK]: load },
        interface: {
          objects: [
            {
              ...{ id: taskEntry.id, icon: "book", commands: [] },
              ...{ form: formOf(taskEntry), changeHandler: true },
              elements: { attributes: [], relatedLists: [] },
            },
          ],
          components: [],
          subsystems: [],
        },
      })
      const { router } = memoryRouter({
        app,
        data: holder,
        initial,
        routes: (root) => [
          route(root, "/tasks/new", entityNewRoute(app.object(task))),
          route(root, "/tasks/$id", entityCardRoute(app.object(task))),
        ],
      })
      await router.load()
      expect(load).toHaveBeenCalledOnce()
      expect(objectFormChange(load) !== undefined).toBe(isLoaded)
      // Без коду форми картка працює: сторінку збій не валить.
      expect(router.state.matches.map((match) => match.status)).not.toContain(
        "error"
      )
    }
  )

  it("carries the staticData the adapter looks up; openCard finds it", async () => {
    const { app, holder } = harness()
    const entity = app.object(task)
    expect(entityCardRoute(entity)).toMatchObject({
      ssr: true,
      staticData: { simetraCard: entity.id, simetraObject: TASK },
    })
    const { router, navigation } = memoryRouter({
      app,
      data: holder,
      initial: "/",
      routes: (root) => [
        route(root, "/", { component: () => null }),
        route(root, "/tasks/$id", {
          ...entityCardRoute(entity),
          component: () => null,
        }),
      ],
    })
    await router.load()
    navigation.openCard(TASK, key(3))
    await vi.waitFor(() =>
      expect(router.state.location.pathname).toBe(`/tasks/${key(3)}`)
    )
  })
})

describe("routerNavigation", () => {
  const listRoute = (
    app: ReturnType<typeof harness>["app"],
    root: Parameters<typeof route>[0]
  ) =>
    route(root, "/tasks", {
      ...entityListRoute(app.object(task)),
      component: () => null,
    })

  it("openCard without a card route throws Error", async () => {
    const { app, holder } = harness()
    const { router, navigation } = memoryRouter({
      app,
      data: holder,
      initial: "/tasks",
      routes: (root) => [listRoute(app, root)],
    })
    await router.load()
    expect(() => navigation.openCard(TASK, key(1))).toThrow(Error)
  })

  it("openCard goes to the route with the staticData of the object", async () => {
    const { app, holder } = harness()
    const entity = app.object(task)
    const { router, navigation } = memoryRouter({
      app,
      data: holder,
      initial: "/tasks",
      routes: (root) => [
        listRoute(app, root),
        route(root, "/tasks/$id", {
          component: () => null,
          staticData: { simetraCard: entity.id, simetraObject: TASK },
        }),
        // Картка іншого об'єкта: шукаємо за об'єктом, а не за першою карткою.
        route(root, "/orgs/$id", {
          component: () => null,
          staticData: {
            simetraCard: app.object({ kind: "Catalog", name: "Organization" })
              .id,
            simetraObject: ORG,
          },
        }),
      ],
    })
    await router.load()
    navigation.openCard(TASK, key(2))
    await vi.waitFor(() =>
      expect(router.state.location.pathname).toBe(`/tasks/${key(2)}`)
    )
    navigation.openCard(ORG, key(3))
    await vi.waitFor(() =>
      expect(router.state.location.pathname).toBe(`/orgs/${key(3)}`)
    )
    navigation.list(TASK)!()
    await vi.waitFor(() =>
      expect(router.state.location.pathname).toBe("/tasks")
    )
    expect(navigation.list(ORG)).toBeUndefined()
  })

  // Рядки після першої дії ще їдуть, тож екран тримає попередню адресу: друга
  // дія від показаного вернула б щойно знятий відбір.
  it("two filters taken off in a row are both gone", async () => {
    const { app, holder } = harness({ objects: [rankedTask, org] })
    const filter = { title: { eq: "t2" }, rank: { empty: true } }
    const { router, element } = memoryRouter({
      app,
      data: holder,
      initial: `/tasks?filter=${encodeURIComponent(JSON.stringify(filter))}`,
      routes: (root) => [
        route(root, "/tasks", entityListRoute(app.object(task))),
      ],
    })
    await router.load()
    const { container } = render(element)
    await flush()
    const remove = [
      ...container.querySelectorAll<HTMLElement>(".simetra-chip__remove"),
    ]
    expect(remove).toHaveLength(2)
    await act(async () => {
      for (const button of remove) button.click()
    })
    await flush()
    expect(router.state.location.href).toBe("/tasks")
  })

  // Адреса попереду екрана, доки рядки їдуть: «Назад» скасовує пошук, якого
  // людина ще не побачила, а пауза набору не пише в адресу чужої сторінки.
  describe("the search while its rows are on the way", () => {
    async function searching() {
      const { app, fake, holder } = harness({
        objects: OBJECTS.map((entry) => ({
          ...entry,
          search: { fields: ["title"], mode: "contains" },
        })),
      })
      const { router, element } = memoryRouter({
        app,
        data: holder,
        initial: "/tasks",
        routes: (root) => [
          route(root, "/tasks", entityListRoute(app.object(task))),
          route(root, "/other", entityListRoute(app.object(task))),
        ],
      })
      await router.load()
      const { container } = render(element)
      await flush()
      const input = container.querySelector<HTMLInputElement>(
        ".simetra-search input"
      )!
      const release = () =>
        act(async () => {
          fake.mode = "auto"
          fake.deliverAll()
          await settle()
        })
      return { router, fake, container, input, release }
    }

    it("«Back» leaves the field with the text of the page", async () => {
      const { router, fake, container, input, release } = await searching()
      await act(() => router.navigate({ to: "/tasks?sort=-title" as never }))
      await flush()
      fake.mode = "manual"
      fireEvent.change(input, { target: { value: "t2" } })
      fireEvent.keyDown(input, { key: "Enter" })
      await vi.waitFor(() =>
        expect(router.latestLocation.search).toHaveProperty("q", "t2")
      )
      act(() => router.history.back())
      await release()
      await vi.waitFor(() => expect(input.value).toBe(""))
      expect(router.state.location.search).toEqual({})
      expect(container.querySelector("[data-searching]")).toBeNull()
    })

    it("a pause that ends after the person has left writes nothing", async () => {
      const { router, fake, input, release } = await searching()
      fireEvent.change(input, { target: { value: "t2" } })
      fake.mode = "manual"
      act(() => void router.navigate({ to: "/other?sort=-title" as never }))
      await vi.waitFor(() =>
        expect(router.latestLocation.pathname).toBe("/other")
      )
      fireEvent.keyDown(input, { key: "Enter" })
      await release()
      expect(router.state.location.search).toEqual({ sort: "-title" })
    })
  })

  // Списків об'єкта два: вертатись треба в другий, а не в перший знайдений.
  it("the way back leads to the very list and address, through a new record too", async () => {
    const { app, runtime, events, holder } = harness({
      objects: OBJECTS.map((entry) => ({
        ...entry,
        search: { fields: ["title"], mode: "contains" },
      })),
    })
    const preload = vi.spyOn(runtime, "preload")
    const entity = app.object(task)
    const LIST =
      "/tasks/mine?sort=-title&filter=%7B%22title%22%3A%7B%22eq%22%3A%22t2%22%7D%7D&q=t"
    const { router, navigation, element } = memoryRouter({
      app,
      data: holder,
      initial: LIST,
      routes: (root) => [
        route(root, "/tasks", entityListRoute(entity)),
        route(root, "/tasks/mine", entityListRoute(entity)),
        route(root, "/tasks/new", {
          component: () => null,
          staticData: { simetraNew: entity.id, simetraObject: TASK },
        }),
        route(root, "/tasks/$id", {
          component: () => null,
          staticData: { simetraCard: entity.id, simetraObject: TASK },
        }),
      ],
    })
    await router.load()
    // Завантажувач і хост читають той самий вигляд з адреси.
    const loaded = events.viewRequests(TASK).length
    render(element)
    await flush()
    expect(preload.mock.calls[0]![0]).toMatchObject({
      where: {
        and: [
          { attribute: "title", op: "eq", value: "t2" },
          { attribute: "title", op: "contains", value: "t" },
        ],
      },
      orderBy: [{ attribute: "title", direction: "desc" }],
    })
    expect(loaded).toBeGreaterThan(0)
    expect(events.viewRequests(TASK)).toHaveLength(loaded)

    const at = (path: string) =>
      vi.waitFor(() => expect(router.state.location.pathname).toBe(path))
    navigation.newCard(TASK)!()
    await at("/tasks/new")
    navigation.newCard(TASK, { folder: true, parent: key(3) })!()
    await vi.waitFor(() =>
      expect(router.state.location.search).toEqual({
        ...{ folder: true, parent: key(3) },
      })
    )
    navigation.newCard(TASK, { folder: false })!()
    await vi.waitFor(() => expect(router.state.location.search).toEqual({}))
    navigation.openCard(TASK, key(1), { replace: true })
    await at(`/tasks/${key(1)}`)
    navigation.list(TASK)!()
    await at("/tasks/mine")
    expect(router.state.location.href).toBe(LIST)
  })
})

describe("адреса нового запису", () => {
  const standard = (name: string, extra: object) =>
    catalogEntryAttribute({
      ...{ id: `${taskEntry.id}#${name}`, name, column: name },
      ...{ type: "Ref", maxLength: undefined, ...extra },
    })
  const withFolders = {
    ...taskEntry,
    attributes: [
      ...taskEntry.attributes,
      standard("parent", {
        ref: { object: taskEntry.id, constraint: "self_fk" },
      }),
      standard("isFolder", { type: "Boolean" }),
    ],
  }

  it.each([
    ["folder=true", true, []],
    [`folder=true&parent=${key(3)}`, true, [key(3)]],
    [`parent=${key(3)}`, false, [key(3)]],
    ["folder=yes&parent=x&tab=1", false, []],
    ["folder=1&parent=7", false, []],
    ["folder=false", false, []],
  ])("%s: група — %s, батька читано — %j", async (address, folder, read) => {
    const { app, fake, holder } = harness({
      objects: [withFolders, OBJECTS[1]!],
    })
    const { router, element } = memoryRouter({
      app,
      data: holder,
      selectedScope: { org: S },
      initial: `/tasks/new?${address}`,
      routes: (root) => [
        route(
          root,
          "/tasks/new",
          entityNewRoute(app.object({ kind: "Catalog", name: "Task" }))
        ),
      ],
    })
    await router.load()
    const { container } = render(element)
    await flush()
    expect(container.querySelector("h1")!.textContent!.includes("folder")).toBe(
      folder
    )
    const asked = JSON.stringify(readsOf(fake, TASK))
    expect([key(3), '"x"'].filter((one) => asked.includes(one))).toEqual(read)
  })
})

describe("сторож виходу на справжньому роутері", () => {
  const histories: RouterHistory[] = []
  afterEach(async () => {
    cleanup()
    // Розмонтування повторює зупинене посилання: історія має дійти до кінця,
    // перш ніж її розібрано.
    await settle()
    for (const history of histories.splice(0)) history.destroy()
  })

  const CARD = `/tasks/${key(1)}`
  const screenOf = (name: string) => () =>
    createElement("p", { "data-screen": name })

  /** Дає дійти переходам історії jsdom: кожен — таймер, відкіт — ще один. */
  const drain = () =>
    act(async () => {
      for (let n = 0; n < 12; n++) {
        await new Promise<void>((done) => setTimeout(done, 0))
        await settle()
      }
    })

  /** Runs `body` with the scheduling of a browser instead of `act`. */
  const unscheduled = async (body: () => void) => {
    const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    env.IS_REACT_ACT_ENVIRONMENT = false
    try {
      body()
      await new Promise<void>((done) => setTimeout(done, 20))
    } finally {
      env.IS_REACT_ACT_ENVIRONMENT = true
    }
  }

  /**
   * Історія /a (0), /b (1), картка (2), /z (3); відкрито картку.
   * `signedInOnly` — застосунок без сесії картки не малює.
   */
  async function onCard(signedInOnly = false) {
    const made = harness({ create: true })
    const { app, holder } = made
    const history = browserHistory("/a")
    histories.push(history)
    const entity = app.object(task)
    const blocks = vi.spyOn(history, "block")
    const card = entityCardRoute(entity)
    const SignedIn = () =>
      useSyncExternalStore(
        holder.subscribe,
        () => holder.current() !== undefined
      )
        ? createElement(card.component)
        : createElement("p", { "data-screen": "signed-out" })
    const { router, navigation, element } = memoryRouter({
      app,
      data: holder,
      history,
      initial: "/a",
      routes: (root) => [
        ...["/a", "/b", "/z", "/o", "/login"].map((path) =>
          route(root, path, { component: screenOf(path) })
        ),
        route(
          root,
          "/tasks/$id",
          signedInOnly ? { ...card, component: SignedIn } : card
        ),
      ],
    })
    const { container } = render(element)
    await drain()
    /** The window of a new record over the card, under the same adapter. */
    const over = (onClose: () => void) =>
      createElement(
        app.Provider,
        null,
        createElement(
          DataRuntimeProvider,
          { holder },
          createElement(
            NavigationProvider,
            { adapter: navigation },
            createElement(NewCardWindow, {
              object: TASK,
              scope: S,
              onCreated: () => {},
              onClose,
            })
          )
        )
      )
    const o = { ...made, router, history, container, blocks, over }
    for (const to of ["/b", CARD, "/z"]) await go(o, to)
    await back()
    expect(where(o)).toEqual(at(CARD, 2))
    return o
  }
  type OnCard = Awaited<ReturnType<typeof onCard>>

  /** Адреса вкладки, індекс запису, місце роутера й історії, екран. */
  const where = (o: Pick<OnCard, "router" | "history" | "container">) => ({
    path: window.location.pathname,
    index: (window.history.state as { __TSR_index: number }).__TSR_index,
    router: o.router.state.location.pathname,
    history: o.history.location.pathname,
    historyIndex: o.history.location.state.__TSR_index,
    screen: screen(o),
  })
  const screen = ({ container }: Pick<OnCard, "container">) => {
    const row = container
      .querySelector('[data-region="card"]')
      ?.getAttribute("data-key")
    return row == null
      ? container.querySelector("[data-screen]")?.getAttribute("data-screen")
      : `/tasks/${row}`
  }
  const at = (path: string, index: number) => ({
    path,
    index,
    router: path,
    history: path,
    historyIndex: index,
    screen: path,
  })

  // Проміс зупиненого переходу не завершується: його не чекаємо.
  const go = async (o: Pick<OnCard, "router">, to: string) => {
    act(() => void o.router.navigate({ to }))
    await drain()
  }
  const back = async () => {
    act(() => window.history.back())
    await drain()
  }
  const forward = async () => {
    act(() => window.history.forward())
    await drain()
  }

  // Питання модальне: поки воно є, натиснути можна лише його кнопки.
  const press = async (o: OnCard, name: string) => {
    const scope = question() ?? o.container
    const button = [...scope.querySelectorAll("button")].find(
      (b) => b.textContent === name
    )
    expect(button, name).toBeDefined()
    act(() => void fireEvent.click(button!))
    await drain()
  }
  const title = (o: OnCard) =>
    o.container.querySelector<HTMLInputElement>('input[data-field="title"]')!
  const type = (o: OnCard, value: string) =>
    act(() => void fireEvent.change(title(o), { target: { value } }))
  const closeTab = () => {
    const event = new Event("beforeunload", { cancelable: true })
    window.dispatchEvent(event)
    return event.defaultPrevented
  }

  const link = (o: OnCard) => go(o, "/o")
  const MOVES: [
    string,
    ((o: OnCard) => Promise<void>)[],
    ReturnType<typeof at>,
  ][] = [
    ["посилання", [link], at("/o", 3)],
    [
      "інший id того самого маршруту",
      [(o) => go(o, `/tasks/${key(2)}`)],
      at(`/tasks/${key(2)}`, 3),
    ],
    ["«Назад»", [back], at("/b", 1)],
    ["«Вперед»", [forward], at("/z", 3)],
    ["«Назад» двічі", [back, back], at("/b", 1)],
    ["«Назад» і «Вперед»", [back, forward], at("/z", 3)],
    ["«Назад» і посилання", [back, link], at("/o", 3)],
    ["посилання й «Назад»", [link, back], at("/b", 1)],
    [
      "перехід на два записи назад",
      [
        async () => {
          act(() => window.history.go(-2))
          await drain()
        },
      ],
      at("/a", 0),
    ],
  ]

  describe.each(MOVES)("%s", (_, moves, target) => {
    /** Правка й переходи: кожен зупинено, адреса й екран — картка. */
    async function stopped() {
      const o = await onCard()
      type(o, "mine")
      title(o).focus()
      for (const move of moves) {
        await move(o)
        expect(where(o)).toEqual(at(CARD, 2))
        expect(question()).not.toBeNull()
      }
      return o
    }

    it("«Вийти» веде саме туди; нова правка на картці знову охороняється", async () => {
      const o = await stopped()
      await press(o, "Leave")
      expect(where(o)).toEqual(target)
      expect(question()).toBeNull()

      await go(o, `/tasks/${key(3)}`)
      type(o, "again")
      await back()
      expect(screen(o)).toBe(`/tasks/${key(3)}`)
      expect(question()).not.toBeNull()
    })

    it.each<[string, (o: OnCard) => Promise<void>]>([
      ["«Лишитися»", (o) => press(o, "Stay")],
      [
        "Esc",
        async () => {
          pressEscape()
          await drain()
        },
      ],
    ])(
      "%s — картка з правкою й фокусом; «Назад» знову питає",
      async (_, stay) => {
        const o = await stopped()
        await stay(o)
        expect(where(o)).toEqual(at(CARD, 2))
        expect(question()).toBeNull()
        expect(title(o).value).toBe("mine")
        await settleFocus()
        expect(document.activeElement).toBe(title(o))
        await back()
        expect(where(o)).toEqual(at(CARD, 2))
        expect(question()).not.toBeNull()
      }
    )
  })

  it("чиста картка: переходи вільні, вкладка не питає; блокувальник один на картку", async () => {
    const o = await onCard()
    const mounted = o.blocks.mock.calls.length
    expect(closeTab()).toBe(false)
    type(o, "mine")
    type(o, "mine too")
    expect(closeTab()).toBe(true)
    await press(o, "Cancel")
    confirmDiscard()
    expect(closeTab()).toBe(false)
    expect(o.blocks.mock.calls.length).toBe(mounted)
    await back()
    expect(where(o)).toEqual(at("/b", 1))
  })

  it("#807: повернення на картку з відмовою в журналі — вихід питає", async () => {
    const o = await onCard()
    type(o, "mine")
    o.wire.replies.push(
      failedWrite({ code: "command.busy", fate: "not_applied" })
    )
    await press(o, "Save")
    await link(o)
    await press(o, "Leave")
    expect(where(o)).toEqual(at("/o", 3))
    // Картка нова, правок у неї немає — лишилася відмова журналу.
    await back()
    expect(where(o)).toEqual(at(CARD, 2))
    const draft = o.container.querySelector('[data-region="card"]')
    expect(draft?.getAttribute("data-draft")).toBe("failed")
    await link(o)
    expect(where(o)).toEqual(at(CARD, 2))
    expect(question()).not.toBeNull()
    expect(closeTab()).toBe(true)
  })

  it("«Лишитися», потім успішне збереження — картка лишається", async () => {
    const o = await onCard()
    type(o, "mine")
    await link(o)
    await press(o, "Stay")
    await press(o, "Save")
    expect(o.fake.row(TASK, key(1))!.values).toMatchObject({ title: "mine" })
    expect(where(o)).toEqual(at(CARD, 2))
  })

  it("«Зберегти» й одразу посилання — без питання, вихід після успіху; вкладка питає", async () => {
    const o = await onCard()
    type(o, "mine")
    o.wire.hold = true
    await press(o, "Save")
    await link(o)
    expect(where(o)).toEqual(at(CARD, 2))
    expect(question()).toBeNull()
    expect(closeTab()).toBe(true)
    act(() => o.wire.release())
    await drain()
    expect(where(o)).toEqual(at("/o", 3))
  })

  it("«Зберегти» й «Назад» — після успіху картка лишається, друге «Назад» виходить", async () => {
    const o = await onCard()
    type(o, "mine")
    o.wire.hold = true
    await press(o, "Save")
    await back()
    act(() => o.wire.release())
    await drain()
    expect(where(o)).toEqual(at(CARD, 2))
    expect(closeTab()).toBe(false)
    await back()
    expect(where(o)).toEqual(at("/b", 1))
  })

  it("«Зберегти», «Назад», успіх до кінця відкоту, нова правка, «Назад» — питання", async () => {
    const o = await onCard()
    type(o, "mine")
    o.wire.hold = true
    await press(o, "Save")
    // Перший `popstate` — сам «Назад», другий — відкіт: відповідь сервера
    // приходить між ними.
    const pops: string[] = []
    const onPop = () => {
      pops.push(window.location.pathname)
      if (pops.length === 1) o.wire.release()
    }
    window.addEventListener("popstate", onPop)
    await back()
    window.removeEventListener("popstate", onPop)
    expect(pops).toEqual(["/b", CARD])
    expect(where(o)).toEqual(at(CARD, 2))
    expect(closeTab()).toBe(false)
    type(o, "newer")
    await back()
    expect(where(o)).toEqual(at(CARD, 2))
    expect(question()).not.toBeNull()
  })

  it.each<[string, (o: OnCard) => Promise<void>]>([
    [
      "вихід: заміна рантайму, розмонтування, потім перехід",
      async (o) => {
        await act(async () => {
          // Порядок `signOut` шаблону: перехід — у продовженні промісу.
          const signOut = async () => {
            await Promise.resolve()
            o.holder.replace(undefined, "signed-out")
          }
          await signOut().then(
            () => void o.router.navigate({ to: "/login", replace: true })
          )
        })
        await drain()
      },
    ],
    [
      "заміна рантайму й перехід в одному такті",
      async (o) => {
        // Порядок `clientTransport` шаблону. Поза `act`: розклад справжній —
        // React малює мікрозадачею, поставленою раніше за відповідь
        // блокувальника, тож розмонтування її випереджає.
        await unscheduled(() => {
          o.holder.replace(undefined, "signed-out")
          void o.router.navigate({ to: "/login", replace: true })
        })
        await drain()
      },
    ],
  ])("виняток безпеки (%s) — вхід без питання", async (_, leaveSession) => {
    for (const asked of [true, false]) {
      const o = await onCard()
      type(o, "mine")
      if (asked) await back()
      expect(question() !== null).toBe(asked)
      await leaveSession(o)
      expect(where(o)).toEqual(at("/login", 2))
      expect(question()).toBeNull()
      cleanup()
      o.history.destroy()
    }
  })

  describe("зупинене посилання й закриття картки", () => {
    const toLogin = (o: OnCard, ignoreBlocker = false) =>
      void o.router.navigate({ to: "/login", replace: true, ignoreBlocker })
    /** Порядок `signOut` шаблону з розкладом браузера, а не `act`. */
    const signOut = async (o: OnCard) => {
      await unscheduled(() => {
        const done = (async () => {
          await Promise.resolve()
          o.holder.replace(undefined, "signed-out")
        })()
        void done.then(() => toLogin(o))
      })
      await drain()
    }
    /** Рантайм закрився сам: картка дістає кадр `purged` до заміни. */
    const closedFirst = async (o: OnCard) => {
      await unscheduled(() => o.runtime.dispose())
      const card = o.container.querySelector('[data-region="card"]')
      expect(card?.getAttribute("data-draft")).toBe("purged")
      await signOut(o)
    }
    /** Вхід на місці картки, а під ним — запис, що був під нею. */
    const expectLogin = async (o: OnCard) => {
      expect(where(o)).toEqual(at("/login", 2))
      expect(question()).toBeNull()
      await back()
      expect(where(o)).toEqual(at("/b", 1))
    }

    it.each<[string, (o: OnCard) => Promise<void>, boolean]>([
      ["без кадру purged", signOut, false],
      ["без кадру purged, застосунок картки вже не малює", signOut, true],
      ["із кадром purged", closedFirst, false],
    ])("питання відкрито, вихід %s — лише вхід", async (_, leave, only) => {
      const o = await onCard(only)
      type(o, "mine")
      await link(o)
      expect(question()).not.toBeNull()
      await leave(o)
      await expectLogin(o)
    })

    it.each<[string, (o: OnCard) => Promise<void>]>([
      ["без кадру purged", signOut],
      ["із кадром purged", closedFirst],
    ])(
      "повільне збереження, посилання чекає, вихід %s — лише вхід",
      async (_, leave) => {
        const o = await onCard()
        type(o, "mine")
        o.wire.hold = true
        await press(o, "Save")
        await link(o)
        expect(where(o)).toEqual(at(CARD, 2))
        expect(question()).toBeNull()
        await leave(o)
        await expectLogin(o)
      }
    )

    it("закриття рантайму й перенаправлення в одному такті — вхід, а не зависання", async () => {
      const o = await onCard()
      type(o, "mine")
      await unscheduled(() => {
        o.runtime.dispose()
        toLogin(o)
      })
      await drain()
      await expectLogin(o)
    })

    it("вихід у мить, коли питання з'явилось, — вхід, а не зависання", async () => {
      const o = await onCard()
      type(o, "mine")
      let left = 0
      // Мікрозадача після коміту, що поставив питання на сторінку, раніше за
      // таймери й кадр: посилання ще зупинене.
      const observer = new MutationObserver(() => {
        if (question() === null) return
        observer.disconnect()
        left++
        o.holder.replace(undefined, "signed-out")
        toLogin(o)
      })
      observer.observe(document.body, { childList: true, subtree: true })
      await unscheduled(() => void o.router.navigate({ to: "/o" }))
      await drain()
      expect(left).toBe(1)
      await expectLogin(o)
    })

    it("закриття в мить, коли питання з'явилось, забуває зупинене посилання", async () => {
      const o = await onCard()
      type(o, "mine")
      const at = o.router.state.location.href
      let closed = 0
      const observer = new MutationObserver(() => {
        if (question() === null) return
        observer.disconnect()
        closed++
        o.runtime.dispose()
      })
      observer.observe(document.body, { childList: true, subtree: true })
      await unscheduled(() => void o.router.navigate({ to: "/o" }))
      await drain()
      expect(closed).toBe(1)
      expect(question()).toBeNull()
      expect(o.router.state.location.href).toBe(at)
    })

    it("перехід повз сторожів веде на свою адресу", async () => {
      const o = await onCard()
      type(o, "mine")
      await link(o)
      expect(question()).not.toBeNull()
      await unscheduled(() => toLogin(o, true))
      await drain()
      await expectLogin(o)
    })

    it("рядок вилучено за відкритого питання — посилання повторено", async () => {
      const o = await onCard()
      type(o, "mine")
      await link(o)
      expect(question()).not.toBeNull()
      await act(() => o.events.rowRemoved(TASK, key(1)))
      await drain()
      expect(where(o)).toEqual(at("/o", 3))
    })
  })

  it("інший рантайм і посилання в одному такті — нова картка охороняється", async () => {
    const o = await onCard()
    type(o, "mine")
    const next = harness().runtime
    await unscheduled(() => {
      o.holder.replace(next)
      void o.router.navigate({ to: `/tasks/${key(3)}` })
    })
    await drain()
    const target = at(`/tasks/${key(3)}`, 3)
    expect(where(o)).toEqual(target)
    type(o, "newer")
    await back()
    expect(where(o)).toEqual(target)
    expect(question()).not.toBeNull()
  })

  describe("над карткою стоїть вікно нового запису", () => {
    const inWindow = () =>
      document.querySelector<HTMLInputElement>(
        '[role="dialog"] input[data-field="title"]'
      )
    /** Правка в картці, над нею вікно з набраним. */
    async function both() {
      const o = await onCard()
      type(o, "mine")
      const { unmount } = render(o.over(() => {}))
      await drain()
      act(
        () =>
          void fireEvent.change(inWindow()!, { target: { value: "in window" } })
      )
      return { ...o, closeWindow: () => act(unmount) }
    }
    const EXITS: [
      string,
      (o: OnCard) => Promise<void>,
      ReturnType<typeof at>,
    ][] = [
      ["посилання", link, at("/o", 3)],
      ["«Назад»", back, at("/b", 1)],
      ["«Вперед»", forward, at("/z", 3)],
    ]

    it.each(EXITS)(
      "%s: питає вікно, тоді картка; «Лишитися» береже обох",
      async (_, exit, target) => {
        const o = await both()
        for (let times = 0; times < 2; times++) {
          await exit(o)
          expect(question()?.textContent).toContain("Task: New record")
          await press(o, "Leave")
          // Друге питання — вже картки: вікно свою відповідь дало.
          expect(question()?.textContent).toContain("Task: Untitled")
          expect(where(o)).toEqual(at(CARD, 2))
          await press(o, "Stay")
          expect(question()).toBeNull()
          expect(where(o)).toEqual(at(CARD, 2))
          expect(title(o).value).toBe("mine")
          expect(inWindow()?.value).toBe("in window")
        }
        await exit(o)
        await press(o, "Leave")
        await press(o, "Leave")
        expect(where(o)).toEqual(target)
      }
    )

    it("перше питання — вікна: власник його закрив, і питання немає", async () => {
      const o = await both()
      await link(o)
      expect(question()).not.toBeNull()
      o.closeWindow()
      await drain()
      expect(question()).toBeNull()
      expect(where(o)).toEqual(at(CARD, 2))
      expect(title(o).value).toBe("mine")
    })

    it("рантайм закрито за другого питання — лише вхід", async () => {
      const o = await both()
      await link(o)
      await press(o, "Leave")
      expect(question()).not.toBeNull()
      await unscheduled(() => {
        o.holder.replace(undefined, "signed-out")
        // Шаблон після кінця сесії веде на вхід саме так, повз сторожів.
        void o.router.navigate({
          to: "/login",
          replace: true,
          ignoreBlocker: true,
        })
      })
      await drain()
      expect(where(o)).toEqual(at("/login", 2))
    })
  })

  it("reloadDocument — питання є, «Вийти» лише закриває його", async () => {
    const o = await onCard()
    type(o, "mine")
    act(() => void o.router.navigate({ to: "/o", reloadDocument: true }))
    await drain()
    expect(question()).not.toBeNull()
    const length = window.history.length
    await press(o, "Leave")
    expect(question()).toBeNull()
    expect(where(o)).toEqual(at(CARD, 2))
    expect(window.history.length).toBe(length)
  })

  it("подія історії про той самий запис переходом не є", async () => {
    const o = await onCard()
    type(o, "mine")
    const rollback = vi.spyOn(window.history, "go")
    act(() => void window.dispatchEvent(new PopStateEvent("popstate")))
    await drain()
    expect(question()).toBeNull()
    expect(rollback).not.toHaveBeenCalled()
    rollback.mockRestore()
  })
})

describe("entityCardRoute — targets of the references", () => {
  const many = Array.from(
    { length: 17 },
    (_, i) => `r${String(i + 1).padStart(2, "0")}`
  )
  it.each<[string, string[], string[]]>([
    ["one reference", [], ["client"]],
    ["a target outside the catalog", ["assignee"], ["client"]],
    ["more references than one read", many, ["client", ...many.slice(0, 15)]],
  ])(
    "%s: preloads the include of the host, no second read of the header",
    async (_, extra, included) => {
      const clientId = "00000000-0000-4000-8000-000000000301"
      const client = catalogEntry({
        id: clientId,
        name: "Client",
        kindLabel: "client",
        table: { schema: "public", name: "client" },
        tabularSections: [],
      })
      const objects = [
        {
          ...taskEntry,
          attributes: [
            ...taskEntry.attributes,
            catalogEntryAttribute({
              id: "00000000-0000-4000-8000-000000000320",
              name: "client",
              column: "client_id",
              type: "Ref",
              required: false,
              maxLength: undefined,
              ref: { object: clientId, constraint: "task_client_id_fkey" },
            }),
            ...extra.map((name, i) =>
              catalogEntryAttribute({
                id: `00000000-0000-4000-8000-0000000005${String(i).padStart(2, "0")}`,
                name,
                column: `${name}_id`,
                type: "Ref",
                required: false,
                maxLength: undefined,
                ref: {
                  object:
                    name === "assignee"
                      ? "00000000-0000-4000-8000-000000000399"
                      : clientId,
                  constraint: `task_${name}_id_fkey`,
                },
              })
            ),
          ],
        },
        ...OBJECTS.slice(1),
        client,
      ]
      const catalog = testCatalog(objects)
      const app = simetraApp(catalog)
      const fake = createFakeSource({ objects })
      seed(fake, 1, 1)
      const { runtime } = createTestRuntime({
        fake,
        catalog,
        create: (options) => app.createRuntime(options),
      })
      const preload = vi.spyOn(runtime, "preload")
      const { router, element } = memoryRouter({
        app,
        data: createRuntimeHolder(runtime),
        initial: `/tasks/${key(1)}`,
        routes: (root) => [
          route(root, "/tasks/$id", entityCardRoute(app.object(task))),
        ],
      })
      await router.load()
      await flush()
      expect(preload.mock.calls[0]![0]).toEqual({
        kind: "card",
        object: TASK,
        key: key(1),
        include: included,
      })
      const loaded = fake.log.length
      expect(loaded).toBeGreaterThan(0)
      render(element)
      await flush()
      // Хост підписався на той самий вигляд: читань сервера не більшає.
      expect(fake.log).toHaveLength(loaded)
    }
  )
})

describe("entityNewRoute", () => {
  /** Список, новий запис і картка над історією вікна. */
  async function opened(
    withNew = true,
    withCard = true,
    objects: typeof OBJECTS = OBJECTS
  ) {
    const { app, fake, runtime, wire, holder } = harness({
      create: true,
      objects,
    })
    // Поле, якого не дали, база заповнює сама; фейк колонок не знає.
    const served = fake.server.run.bind(fake.server)
    fake.server.run = (request) => {
      const { operation } = request as unknown as {
        operation: { values: object }
      }
      Object.assign(operation, { values: { notes: null, ...operation.values } })
      return served(request)
    }
    const entity = app.object(task)
    /** Сторінка, що вантажиться, доки тест її не відпустить. */
    let release = () => {}
    const other = new Promise<void>((resolve) => (release = resolve))
    const history = browserHistory("/tasks")
    const { router, element } = memoryRouter({
      app,
      data: holder,
      selectedScope: { org: S },
      initial: "/tasks",
      history,
      routes: (root) => [
        route(root, "/tasks", entityListRoute(entity)),
        ...(withNew ? [route(root, "/tasks/new", entityNewRoute(entity))] : []),
        route(root, "/other", { loader: () => other }),
        ...(withCard
          ? [route(root, "/tasks/$id", entityCardRoute(entity))]
          : []),
        // Ціль посилання: «Створити» поле дає лише з маршрутом нового.
        ...objects
          .filter(({ name }) => name === "Client")
          .map(({ kind, name }) => app.object({ kind, name } as never))
          .flatMap((target) => [
            route(root, "/clients/new", entityNewRoute(target)),
            route(root, "/clients/$id", entityCardRoute(target)),
          ]),
      ],
    })
    await router.load()
    const { container } = render(element)
    await flush()
    const button = (name: RegExp) =>
      [...container.querySelectorAll("button")].find((b) =>
        name.test(b.textContent ?? "")
      )
    const at = () => router.state.location
    return {
      fake,
      runtime,
      wire,
      history,
      router,
      release: () => release(),
      container,
      button,
      at,
    }
  }

  it("the list, a new record and a card name the browser tab", async () => {
    const o = await opened()
    expect(document.title).toBe("Task — TestApp")
    act(() => void fireEvent.click(o.button(/^Create$/)!))
    await flush()
    expect(document.title).toBe("New record — Task — TestApp")
    await act(() => o.router.navigate({ to: `/tasks/${key(1)}` } as never))
    await flush()
    const name = o.container.querySelector(".simetra-card__name")!.textContent
    expect(name).not.toBe("")
    expect(document.title).toBe(`${name} — Task — TestApp`)
    expect(document.querySelectorAll("title")).toHaveLength(1)
  })

  it("an application without the route offers no creation", async () => {
    const { container } = await opened(false)
    expect(container.querySelector('[data-action="create"]')).toBeNull()
  })

  it("a double press opens one history entry; a saved record takes its place, and «Back» returns to the list", async () => {
    const o = await opened()
    const start = o.at().state.__TSR_index
    act(() => {
      fireEvent.click(o.button(/^Create$/)!)
      fireEvent.click(o.button(/^Create$/)!)
    })
    await flush()
    expect(o.at().pathname).toBe("/tasks/new")
    expect(o.at().state.__TSR_index).toBe(start + 1)
    fireEvent.change(o.container.querySelector('[data-field="title"]')!, {
      target: { value: "first" },
    })
    o.container.querySelector<HTMLElement>('[data-field="title"]')!.focus()
    // jsdom дає фокус і під `inert`, браузер — ні: судимо мить фокуса.
    const focused: boolean[] = []
    const onFocusIn = ({ target }: Event) =>
      void focused.push((target as Element).closest("[inert]") === null)
    document.addEventListener("focusin", onFocusIn)
    act(() => void fireEvent.click(o.button(/^Save$/)!))
    await flush()
    await flush()
    const run = o.wire.calls.find(({ request }) => request.type === "run")!
    const { id } = (run.request as { operation: { id: string } }).operation
    expect(o.at().pathname).toBe(`/tasks/${id}`)
    expect(o.at().state.__TSR_index).toBe(start + 1)
    expect(
      o.container.querySelector<HTMLInputElement>('[data-field="title"]')!.value
    ).toBe("first")
    // Фокус стояв у полі форми — стоїть у тому самому полі картки.
    expect(document.activeElement).toBe(
      o.container.querySelector('[data-field="title"]')
    )
    document.removeEventListener("focusin", onFocusIn)
    expect(focused).toEqual([true])
    await act(async () => {
      o.history.back()
      await new Promise((go) => setTimeout(go, 50))
    })
    await flush()
    expect(o.at().pathname).toBe("/tasks")
    o.history.destroy()
  })

  it("a value typed while the saved card loads stays: the form leaves only after the next save", async () => {
    const o = await opened()
    act(() => void fireEvent.click(o.button(/^Create$/)!))
    await flush()
    const title = () =>
      o.container.querySelector<HTMLInputElement>('[data-field="title"]')!
    fireEvent.change(title(), { target: { value: "first" } })
    // Картка запису їде довго.
    let arrive = () => {}
    const preload = o.runtime.preload.bind(o.runtime)
    const loading = new Promise<void>((resolve) => (arrive = resolve))
    const held = vi
      .spyOn(o.runtime, "preload")
      .mockImplementation(async (spec) => {
        await loading
        return preload(spec)
      })
    act(() => void fireEvent.click(o.button(/^Save$/)!))
    await flush()
    expect(held).toHaveBeenCalled()
    expect(o.at().pathname).toBe("/tasks/new")
    fireEvent.change(title(), { target: { value: "second" } })
    arrive()
    await flush()
    await flush()
    expect(o.at().pathname).toBe("/tasks/new")
    expect(title().value).toBe("second")
    act(() => void fireEvent.click(o.button(/^Save$/)!))
    await flush()
    await flush()
    expect(o.at().pathname).toMatch(/^\/tasks\/[0-9a-f-]{36}$/)
    expect(title().value).toBe("second")
    o.history.destroy()
  })

  it.each(["a link", "«Back»"])(
    "the user leaves by %s while the saved card loads: the late card does not pull them back",
    async (how) => {
      const o = await opened()
      act(() => void fireEvent.click(o.button(/^Create$/)!))
      await flush()
      fireEvent.change(o.container.querySelector('[data-field="title"]')!, {
        target: { value: "first" },
      })
      // Повільно їде все: і картка запису, і сторінка, на яку людина пішла.
      const preload = o.runtime.preload.bind(o.runtime)
      const waiting: { kind: string; go: () => void }[] = []
      vi.spyOn(o.runtime, "preload").mockImplementation(async (spec) => {
        await new Promise<void>((go) => waiting.push({ kind: spec.kind, go }))
        return preload(spec)
      })
      const arrive = async (card: boolean) => {
        for (const { kind, go } of waiting)
          if ((kind === "card" || kind === "section") === card) go()
        await flush()
        await act(() => new Promise((go) => setTimeout(go, 20)))
      }
      act(() => void fireEvent.click(o.button(/^Save$/)!))
      await flush()
      expect(waiting.some(({ kind }) => kind === "card")).toBe(true)
      await act(async () => {
        if (how === "a link") void o.router.navigate({ to: "/other" } as never)
        else o.history.back()
        await new Promise((go) => setTimeout(go, 20))
      })
      const target = how === "a link" ? "/other" : "/tasks"
      expect(o.history.location.pathname).toBe(target)
      await arrive(true)
      expect(o.history.location.pathname).toBe(target)
      o.release()
      await arrive(false)
      expect(o.at().pathname).toBe(target)
      o.history.destroy()
    }
  )

  describe("a field of a new record while it is being saved", () => {
    const ACTIONS: string[] = [en["ref.pickFromList"], en["action.create"]]
    const offered = () =>
      [...document.querySelectorAll('[role="option"]')].map(
        (option) => option.textContent
      )
    const windows = () => document.querySelectorAll('[role="dialog"]').length

    /** A new record with a line; the header and the line refer to a client. */
    async function creating() {
      const toClient = () => reference("client", CLIENT_ID)
      const o = await opened(true, true, [
        {
          ...taskEntry,
          attributes: [...taskEntry.attributes, toClient()],
          tabularSections: [catalogEntrySection({ attributes: [toClient()] })],
        },
        ...OBJECTS.slice(1),
        client({ rights: undefined }),
      ])
      o.fake.insert(CLIENT, { ref: key(11), title: "Alpha" })
      act(() => void fireEvent.click(o.button(/^Create$/)!))
      await flush()
      act(
        () =>
          void fireEvent.click(
            o.container.querySelector('[data-do="addLine"]')!
          )
      )
      const title = () =>
        o.container.querySelector<HTMLInputElement>('[data-field="title"]')!
      fireEvent.change(title(), { target: { value: "first" } })
      const fields = () => [
        ...o.container.querySelectorAll<HTMLInputElement>(
          'input[data-field="client"]'
        ),
      ]
      expect(fields()).toHaveLength(2)
      return {
        ...o,
        title,
        save: async () => {
          act(() => void fireEvent.click(o.button(/^Save$/)!))
          await flush()
        },
        /** Opens the list of every field in turn; what each one offers. */
        lists: async () => {
          const seen: (string | null)[][] = []
          for (const input of fields()) {
            act(() => input.focus())
            act(() => void fireEvent.keyDown(input, { key: "ArrowDown" }))
            await flush()
            seen.push(offered())
            act(() => void fireEvent.keyDown(input, { key: "Escape" }))
            await flush()
          }
          return seen
        },
        /** Opens the list of the header field and leaves it open. */
        list: async () => {
          act(() => fields()[0]!.focus())
          act(() => void fireEvent.keyDown(fields()[0]!, { key: "ArrowDown" }))
          await flush()
        },
        /** The press on «Create» of the open list, when the list has it. */
        pressCreate: async () => {
          const item = [...document.querySelectorAll('[role="option"]')].find(
            ({ textContent }) => textContent === en["action.create"]
          )
          if (item !== undefined) act(() => void fireEvent.click(item))
          await flush()
        },
        creates: () =>
          o.wire.calls.filter(({ request }) => request.type === "run").length,
      }
    }

    /** The preloads of the saved card wait until `arrive`. */
    function slowCard(o: Awaited<ReturnType<typeof creating>>) {
      let arrive = () => {}
      const loading = new Promise<void>((resolve) => (arrive = resolve))
      const preload = o.runtime.preload.bind(o.runtime)
      const held = vi
        .spyOn(o.runtime, "preload")
        .mockImplementation(async (spec) => {
          await loading
          return preload(spec)
        })
      return { held, arrive: () => arrive() }
    }

    it("offers no window while the write is in flight and while the card loads; the page then changes", async () => {
      const o = await creating()
      const both = [
        ["Alpha", ...ACTIONS],
        ["Alpha", ...ACTIONS],
      ]
      expect(await o.lists()).toEqual(both)
      const card = slowCard(o)
      o.wire.hold = true
      // Перелік, відкритий до збереження, дій теж не лишає.
      await o.list()
      expect(offered()).toEqual(["Alpha", ...ACTIONS])
      await o.save()
      expect(o.creates()).toBe(1)
      expect(offered()).toEqual(["Alpha"])
      // Рядків ТЧ до прочитаного запису не правлять: лишається поле шапки.
      expect(await o.lists()).toEqual([["Alpha"]])
      o.wire.hold = false
      await act(async () => o.wire.release())
      await flush()
      expect(card.held).toHaveBeenCalled()
      expect(o.at().pathname).toBe("/tasks/new")
      expect(await o.lists()).toEqual([["Alpha"], ["Alpha"]])
      card.arrive()
      await flush()
      await flush()
      expect(o.at().pathname).toMatch(/^\/tasks\/[0-9a-f-]{36}$/)
      o.history.destroy()
    })

    it("offers no window while the created row is being read", async () => {
      const o = await creating()
      o.fake.hold = (read) => read.object === TASK
      await o.save()
      expect(o.creates()).toBe(1)
      expect(o.fake.pending.length).toBeGreaterThan(0)
      expect(await o.lists()).toEqual([["Alpha"]])
      o.history.destroy()
    })

    it.each(["the write is in flight", "the card loads"])(
      "the presses that open «Create» open and create nothing while %s",
      async (when) => {
        const o = await creating()
        const card = slowCard(o)
        o.wire.hold = when === "the write is in flight"
        await o.save()
        expect(o.at().pathname).toBe("/tasks/new")
        await o.list()
        await o.pressCreate()
        expect(windows()).toBe(0)
        o.wire.hold = false
        await act(async () => o.wire.release())
        card.arrive()
        await flush()
        await flush()
        expect(windows()).toBe(0)
        expect(question()).toBeNull()
        expect(o.creates()).toBe(1)
        o.history.destroy()
      }
    )

    it("a letter typed during the save keeps the form: a window works again, until the next save", async () => {
      const o = await creating()
      o.wire.hold = true
      await o.save()
      fireEvent.change(o.title(), { target: { value: "second" } })
      o.wire.hold = false
      await act(async () => o.wire.release())
      await flush()
      await flush()
      expect(o.at().pathname).toBe("/tasks/new")
      expect((await o.lists())[0]).toEqual(["Alpha", ...ACTIONS])
      await o.list()
      await o.pressCreate()
      expect(windows()).toBe(1)
      act(pressEscape)
      await flush()
      expect(windows()).toBe(0)
      expect(o.title().value).toBe("second")
      // Наступне збереження міняє сторінку так само, як перше.
      o.wire.hold = true
      await o.save()
      expect(o.creates()).toBe(2)
      expect((await o.lists())[0]).toEqual(["Alpha"])
      o.wire.hold = false
      await act(async () => o.wire.release())
      await flush()
      await flush()
      expect(o.at().pathname).toMatch(/^\/tasks\/[0-9a-f-]{36}$/)
      o.history.destroy()
    })

    it("offers no window while the fate of the next save is unknown", async () => {
      const o = await creating()
      o.wire.hold = true
      await o.save()
      fireEvent.change(o.title(), { target: { value: "second" } })
      o.wire.hold = false
      await act(async () => o.wire.release())
      await flush()
      await flush()
      expect((await o.lists())[0]).toEqual(["Alpha", ...ACTIONS])
      o.fake.afterWrite = "unknown"
      o.fake.hold = (read) => read.object === TASK
      await o.save()
      expect(o.at().pathname).toBe("/tasks/new")
      expect(o.container.querySelector('[data-state="unknown"]')).not.toBeNull()
      expect((await o.lists())[0]).toEqual(["Alpha"])
      o.history.destroy()
    })
  })

  it("a route of a new record without a card route names the missing route at once, not after the save", async () => {
    vi.spyOn(console, "error").mockReturnValue()
    const { container } = await opened(true, false)
    expect(container.textContent).toContain("shell.card-route-missing")
  })
})

describe("entityNewRoute: день нового документа", () => {
  const dated = OBJECTS.map((entry) =>
    entry.id === taskEntry.id
      ? {
          ...entry,
          attributes: [
            ...entry.attributes,
            catalogEntryAttribute({
              name: "date",
              column: "date",
              type: "DateTime",
              required: false,
              notNull: true,
              autotime: true,
            }),
          ],
        }
      : entry
  )

  beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }))
  afterEach(() => void vi.useRealTimers())

  function opened(initial: string, timezone?: string) {
    const { app, holder } = harness({
      create: true,
      objects: dated,
      ...(timezone === undefined ? {} : { timezone }),
    })
    const entity = app.object(task)
    const { router, element } = memoryRouter({
      app,
      data: holder,
      selectedScope: { org: S },
      initial,
      routes: (root) => [
        route(root, "/tasks", entityListRoute(entity)),
        route(root, "/tasks/new", entityNewRoute(entity)),
      ],
    })
    const go = async (to: string) => {
      await act(async () => void (await router.navigate({ to })))
      await flush()
    }
    return { router, element, go }
  }
  const date = (container: HTMLElement) =>
    container.querySelector<HTMLInputElement>('input[data-field="date"]')!

  it("перший кадр показує день loader, хоч північ уже минула", async () => {
    // Пояс проєкту тестового каталогу — UTC.
    vi.setSystemTime("2026-12-31T23:59:59.900Z")
    const { router, element, go } = opened("/tasks/new")
    await router.load()
    vi.setSystemTime("2027-01-01T00:00:00.100Z")
    const { container } = render(element)
    await flush()
    expect(date(container).value).toBe("2026-12-31")
    // Обов'язковості в нового немає, а під полем — що буде з часом.
    const slot = date(container).closest("[data-field-slot]")!
    expect(slot.querySelector("[data-required]")).toBeNull()
    expect(slot.textContent).toContain(en["value.timeAutomatic"])
    // Незаймана форма йде без питання.
    await go("/tasks")
    expect(router.state.location.pathname).toBe("/tasks")
  })

  it("день — поясу проєкту, а не UTC", async () => {
    // У Києві вже наступний день.
    vi.setSystemTime("2026-12-31T22:30:00Z")
    const { router, element } = opened("/tasks/new", "Europe/Kyiv")
    await router.load()
    const { container } = render(element)
    await flush()
    expect(date(container).value).toBe("2027-01-01")
  })

  it.each<[string, boolean]>([
    ["повторний вхід", false],
    ["перехід після preload", true],
  ])("%s читає день наново", async (_, preload) => {
    vi.setSystemTime("2026-12-30T12:00:00Z")
    const { router, element, go } = opened("/tasks")
    await router.load()
    const { container } = render(element)
    await flush()
    await go("/tasks/new")
    expect(date(container).value).toBe("2026-12-30")
    await go("/tasks")
    if (preload) {
      vi.setSystemTime("2026-12-30T23:59:59Z")
      await router.preloadRoute({ to: "/tasks/new" })
    }
    // Preload щойно був: роутер за замовчуванням вважав би його свіжим.
    vi.setSystemTime(preload ? "2026-12-31T00:00:05Z" : "2027-01-02T12:00:00Z")
    await go("/tasks/new")
    expect(date(container).value).toBe(preload ? "2026-12-31" : "2027-01-02")
  })
})
