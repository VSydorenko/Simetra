import { useParams } from "@tanstack/react-router"
import { createElement, type ReactElement } from "react"
import type { Filter, OrderBy } from "simetra/model"
import {
  CardHost,
  ListHost,
  NewCardHost,
  cardQuery,
  listQuery,
} from "simetra/ui"
import { entryOf, type EntityDescriptor } from "./app"
import type { SimetraRouterContext } from "./context"

declare module "@tanstack/react-router" {
  // Поля `staticData`, за якими адаптер знаходить маршрути (спека П4-D §6).
  interface StaticDataRouteOption {
    /** Set on the list route of an object: its UUID. */
    simetraList?: string
    /**
     * Set on the card route of an object: its UUID. `entityCardRoute` also
     * sets {@link simetraObject}.
     */
    simetraCard?: string
    /** Set on the route of a new record of an object: its UUID. */
    simetraNew?: string
    /** The logical name of the object of a simetra route. */
    simetraObject?: string
  }
}

export interface EntityListRouteOptions {
  /**
   * The condition of the application, for the loader and the host alike. It
   * narrows what is shown and protects nothing: access is held by the policies
   * of the server. The options are read once, at module level, so the condition
   * is constant. For one that depends on the user, write your own route: the
   * same `where` in `listQuery` of its loader (it takes
   * `catalogIndex(catalog.objects)`) and in `ListHost`, and the
   * `staticData` of this one, without which `openList` does not find it. That
   * `listQuery` takes `selectedScope` of the router context too: the host has
   * it from `SelectedScopeProvider`, and a loader without it preloads another
   * view.
   */
  where?: Filter
  orderBy?: OrderBy
  include?: readonly string[]
}

/**
 * The route options of the standard list of an object: a loader that
 * preloads the list view (narrowed to `selectedScope` of the router context), the `ListHost` component, `ssr: true` and the
 * `staticData` the navigation adapter looks up (P4-D spec §6). Use it as
 * `createFileRoute("/clients/")(entityListRoute(Client))`.
 */
export function entityListRoute(
  entity: EntityDescriptor,
  options: EntityListRouteOptions = {}
) {
  // Дескриптор звіряється на рівні модуля: хибний маршрут падає на імпорті.
  const { entry, catalog } = entryOf(entity)
  return {
    loader: async ({
      context,
    }: {
      context: SimetraRouterContext
    }): Promise<void> => {
      // Без тримача чи рантайму (анонімний запит, вихід) даних не вантажимо:
      // хост покаже причину закриття сам.
      const runtime = context.data?.current()
      if (runtime === undefined) return
      await runtime.preload({
        kind: runtime.residencyOf(entity.ref),
        object: entity.ref,
        // Той самий `listQuery`, що в `ListHost`, тож loader гріє саме той
        // вигляд, на який підпишеться хост. Будується тут: вибраний скоуп
        // змінюється під час роботи.
        ...listQuery(entry, catalog, {
          ...options,
          selectedScope: context.selectedScope,
        }),
      })
    },
    component: (): ReactElement =>
      createElement(ListHost, { object: entity.ref, ...options }),
    ssr: true as const,
    staticData: { simetraList: entity.id, simetraObject: entity.ref },
  }
}

/**
 * The route options of the standard card of an object: a loader that
 * preloads the card view and its tabular sections for the `id` path
 * parameter, the `CardHost` component, `ssr: true` and the `staticData` the
 * navigation adapter looks up (P4-D spec §6). Use it as
 * `createFileRoute("/clients/$id")(entityCardRoute(Client))`.
 */
export function entityCardRoute(entity: EntityDescriptor) {
  // Той самий `cardQuery`, що в `CardHost`: loader гріє саме ті вигляди
  // (шапка й кожна ТЧ), на які підпишеться `useRow` хоста.
  const { entry, catalog } = entryOf(entity)
  const { tabularSections, include } = cardQuery(entry, catalog)
  const object = entity.ref
  return {
    loader: async ({
      context,
      params,
    }: {
      context: SimetraRouterContext
      params: { id: string }
    }): Promise<void> => {
      const runtime = context.data?.current()
      if (runtime === undefined) return
      const id = params.id
      await Promise.all([
        runtime.preload({
          kind: "card",
          object,
          key: id,
          ...(include === undefined ? {} : { include }),
        }),
        ...tabularSections.map((section) =>
          runtime.preload({ kind: "section", object, owner: id, section })
        ),
      ])
    },
    component: function EntityCard(): ReactElement {
      const { id } = useParams({ strict: false }) as { id: string }
      return createElement(CardHost, { object, id })
    },
    ssr: true as const,
    // `simetraObject` обов'язковий: за ним `openCard` знаходить маршрут.
    staticData: { simetraCard: entity.id, simetraObject: object },
  }
}

/**
 * The route options of a new record of an object: the `NewCardHost` component
 * and the `staticData` by which the list finds the route and offers to create.
 * An application without this route offers no creation of the object. Needs the
 * card route of the object: a saved record opens there. Use it as
 * `createFileRoute("/clients/new")(entityNewRoute(Client))`. The lines of the
 * tabular sections are entered in the same form and saved with the record.
 */
export function entityNewRoute(entity: EntityDescriptor) {
  entryOf(entity)
  const object = entity.ref
  return {
    component: (): ReactElement => createElement(NewCardHost, { object }),
    ssr: true as const,
    staticData: { simetraNew: entity.id, simetraObject: object },
  }
}
