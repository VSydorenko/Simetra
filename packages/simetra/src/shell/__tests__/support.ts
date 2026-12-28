import {
  Outlet,
  RouterProvider,
  createBrowserHistory,
  createMemoryHistory,
  createRootRouteWithContext,
  createRouter,
  createRoute,
  type AnyRoute,
  type RouterHistory,
} from "@tanstack/react-router"
import { createElement, type ReactElement } from "react"
import { DataRuntimeProvider } from "simetra/data/react"
import type {
  CatalogEntry,
  CatalogInterfaceObject,
  ClientCatalog,
} from "simetra/model"
import {
  DeviceSettingsProvider,
  NavigationProvider,
  SelectedScopeProvider,
  type SelectedScope,
} from "simetra/ui"
import type { ObjectForms } from "simetra/ui/model"
import { defaultForm } from "../../compiler/interface/default-form"
import {
  createRuntimeHolder,
  type RuntimeHolder,
} from "../../data/runtime/holder"
import { OBJECTS, seed } from "../../data/store/__tests__/core-support"
import { createFakeSource } from "../../data/store/testing/fake-source"
import { serverEvents } from "../../data/store/testing/server-events"
import {
  createTestRuntime,
  testCatalog,
} from "../../data/store/testing/test-runtime"
import { simetraApp, type SimetraApp } from "../app"
import type { SimetraRouterContext } from "../context"
import { routerNavigation } from "../navigation"

export const catalog: ClientCatalog = testCatalog(OBJECTS)

/** The form the compiler gives an object that declares none. */
export const formOf = (entry: CatalogEntry) =>
  defaultForm(entry, new Map(), new Set())

/** An app and a runtime over the fake server. */
export function harness(
  options: {
    create?: boolean
    objects?: typeof OBJECTS
    interface?: ClientCatalog["interface"]
    reports?: ClientCatalog["reports"]
    registers?: ClientCatalog["registers"]
    /** `presentation.openMode` of every object. */
    openMode?: CatalogInterfaceObject["openMode"]
    /** The form code of the objects, which `interface` then declares. */
    forms?: ObjectForms
    /** The project zone; without it — that of the test catalog. */
    timezone?: string
  } = {}
) {
  const own = options.objects ?? OBJECTS
  const objects = options.create
    ? own.map((o) => ({
        ...o,
        operationFacts: { create: { right: "create" as const } },
      }))
    : own
  const { openMode } = options
  const catalog: ClientCatalog = {
    ...testCatalog(objects),
    ...(options.timezone === undefined ? {} : { timezone: options.timezone }),
    ...(options.interface && { interface: options.interface }),
    ...(options.reports && { reports: options.reports }),
    ...(options.registers && { registers: options.registers }),
    ...(openMode === undefined
      ? {}
      : {
          interface: {
            objects: objects.map((entry) => ({
              id: entry.id,
              icon: "book",
              form: formOf(entry),
              commands: [],
              openMode,
              elements: { attributes: [], relatedLists: [] },
            })),
            components: [],
            subsystems: [],
          },
        }),
  }
  const { forms } = options
  const app = simetraApp(catalog, forms && { forms })
  // Епоха — умова підтвердження запису: без неї відповідь не має рядка.
  const fake = createFakeSource({
    ...{ objects, epoch: "e".repeat(64) },
    ...(options.registers && { registers: options.registers }),
  })
  seed(fake, 1, 3)
  const { runtime, wire } = createTestRuntime({
    fake,
    catalog,
    create: (options) => app.createRuntime(options),
  })
  return {
    app,
    catalog,
    fake,
    runtime,
    wire,
    events: serverEvents(runtime),
    holder: createRuntimeHolder(runtime),
  }
}

/**
 * A history over the jsdom window that starts at `initial`: unlike the
 * in-memory one, it asks the blockers on «Back» and «Forward». `destroy()` it
 * after the test.
 */
export function browserHistory(initial: string): RouterHistory {
  window.history.replaceState(null, "", initial)
  return createBrowserHistory()
}

/**
 * An in-memory router, or one over `history`. `routes` builds the child routes of the root;
 * `data` is the router context (`null` — no runtime), `holder` what the
 * hosts read; `selectedScope` goes to the loaders and to the hosts;
 * `extra` renders beside the outlet, `frame` around it.
 */
export function memoryRouter(options: {
  app: SimetraApp
  data: RuntimeHolder | null
  holder?: RuntimeHolder
  selectedScope?: SelectedScope
  initial: string
  routes: (root: AnyRoute) => unknown[]
  extra?: () => ReactElement | null
  frame?: (page: ReactElement) => ReactElement
  history?: RouterHistory
}) {
  const page = createElement(Outlet)
  const hostsHolder = options.holder ?? options.data ?? createRuntimeHolder()
  const root = createRootRouteWithContext<SimetraRouterContext>()({
    component: () =>
      createElement(
        options.app.Provider,
        null,
        createElement(
          DataRuntimeProvider,
          { holder: hostsHolder },
          createElement(
            DeviceSettingsProvider,
            null,
            createElement(
              SelectedScopeProvider,
              { value: options.selectedScope ?? {} },
              options.frame?.(page) ?? page
            )
          ),
          options.extra?.() ?? null
        )
      ),
  })
  const router = createRouter({
    routeTree: root.addChildren(
      options.routes(root as unknown as AnyRoute) as never
    ) as unknown as AnyRoute,
    history:
      options.history ??
      createMemoryHistory({ initialEntries: [options.initial] }),
    context: { data: options.data, selectedScope: options.selectedScope },
    defaultNotFoundComponent: () => null,
  })
  const navigation = routerNavigation(router)
  const element = createElement(
    NavigationProvider,
    { adapter: navigation },
    createElement(RouterProvider, { router })
  )
  return { router, navigation, element }
}

/**
 * A child of the root route. The generic route types of the library do not
 * line up between a test's route and `AnyRoute`, so the tests take it as
 * opaque and `memoryRouter` hands it to `addChildren`.
 */
export const route = (
  root: AnyRoute,
  path: string,
  options: Record<string, unknown> = {}
): unknown =>
  createRoute({ getParentRoute: () => root, path, ...options } as never)
