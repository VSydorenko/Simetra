import type { AnyRouter, RouterHistory } from "@tanstack/react-router"
import { useEffect } from "react"
import type { ExitGuard, NavigationAdapter } from "simetra/ui"

type RouteLike = {
  fullPath: string
  options: { staticData?: Record<string, unknown> }
}

// Адаптер не знає дерева маршрутів застосунку: опції `navigate` типізує
// `Register` застосунку-споживача (у ньому цього маршруту може й не бути на
// момент перевірки типів), а тут шлях — рядок, знайдений за `staticData`.
function go(
  router: AnyRouter,
  options: { to: string; params?: Record<string, string>; replace?: boolean }
): void {
  void router.navigate(options as never)
}

// Маршрути знаходить застосунок-власник дерева, а шляху T6 не вигадує
// (спека П4-D §6): шукаємо в дереві роутера за `staticData`.
function findRoute(
  router: AnyRouter,
  field: "simetraCard" | "simetraList" | "simetraNew",
  object: string
): RouteLike | undefined {
  return (Object.values(router.routesById) as RouteLike[]).find((route) => {
    const data = route.options.staticData
    return data?.[field] !== undefined && data.simetraObject === object
  })
}

/**
 * Питає сторожа перед кожним переходом. Береться `history.block`, а не
 * `useBlocker`: повторити «Назад» можна лише за індексом запису історії, а
 * його `useBlocker` не дає.
 */
function blockExits(router: AnyRouter, guard: ExitGuard): () => void {
  const history: RouterHistory = router.history
  return history.block({
    enableBeforeUnload: () => guard.unload(),
    blockerFn: ({ currentLocation, nextLocation, action }) => {
      if (action === "PUSH" || action === "REPLACE") {
        const { href, state } = nextLocation
        const repeat = action === "PUSH" ? history.push : history.replace
        const proceed = () => {
          // `reloadDocument` свою адресу не передає (обидва місця — той
          // самий об'єкт), тож повторювати нічого.
          if (nextLocation === currentLocation) return
          // Мікрозадачею: розмонтування в тому самому такті повторює перехід
          // раніше, ніж історія прочитає відповідь `stay`, а та повернула б їй
          // місце картки поверх повтореного.
          queueMicrotask(() => repeat(href, state, { ignoreBlocker: true }))
        }
        return guard.inApp(proceed, "link") === "stay"
      }
      const delta =
        nextLocation.state.__TSR_index - currentLocation.state.__TSR_index
      // Той самий запис: відкіт `go(0)` перезавантажив би сторінку.
      if (delta === 0) return false
      const proceed = () => history.go(delta, { ignoreBlocker: true })
      return guard.inApp(proceed, "history") === "stay"
    },
  })
}

/**
 * The navigation adapter of T5 over TanStack Router (P4-D spec §6). The card
 * route is the one with `staticData.simetraCard` of the object, the list
 * route the one with `simetraList`, the route of a new record the one with
 * `simetraNew`; the path comes from the app's route tree.
 */
export function routerNavigation(router: AnyRouter): NavigationAdapter {
  return {
    openCard(object, key, { replace = false, still } = {}) {
      const route = findRoute(router, "simetraCard", object)
      if (route === undefined) {
        throw new Error(`routerNavigation: no card route for ${object}`)
      }
      const to = { to: route.fullPath, params: { id: key }, replace }
      if (still === undefined) return go(router, to)
      // Спершу код і дані картки: після зміни адреси стара форма ще стояла б у
      // DOM, доки вони їдуть, і набране в ній зникло б без питання. Збій
      // завантаження покаже сам перехід.
      const from = router.latestLocation
      void router
        .preloadRoute(to as never)
        .catch(() => undefined)
        .then(() => {
          // Людина вже пішла сама, хоча стара форма ще стоїть, доки вантажиться
          // її сторінка: назад не повертаємо.
          if (router.latestLocation === from && still()) go(router, to)
        })
    },
    newCard(object) {
      const route = findRoute(router, "simetraNew", object)
      if (route === undefined) return undefined
      if (findRoute(router, "simetraCard", object) === undefined)
        throw new Error(
          `routerNavigation: ${object} has a route of a new record but no card route. ` +
            "A saved record opens in its card, so an application gives both. " +
            "Add a route with entityCardRoute of the object, or remove the one with entityNewRoute. (shell.card-route-missing)"
        )
      return () => go(router, { to: route.fullPath })
    },
    openList(object) {
      const route = findRoute(router, "simetraList", object)
      if (route === undefined) {
        throw new Error(`routerNavigation: no list route for ${object}`)
      }
      go(router, { to: route.fullPath })
    },
    useExitGuard(guard) {
      // Блокувальник ставиться раз на картку: відповідь дає сторож у мить
      // переходу, а не останній кадр.
      useEffect(() => blockExits(router, guard), [guard])
    },
  }
}
