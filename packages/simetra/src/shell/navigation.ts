import type { AnyRouter, RouterHistory } from "@tanstack/react-router"
import { useRouterState } from "@tanstack/react-router"
import { useEffect } from "react"
import type { ExitGuard, NavigationAdapter, ProceedExit } from "simetra/ui"

type RouteLike = {
  fullPath: string
  options: { staticData?: Record<string, unknown> }
}

// Адаптер не знає дерева маршрутів застосунку: опції `navigate` типізує
// `Register` застосунку-споживача (у ньому цього маршруту може й не бути на
// момент перевірки типів), а тут шлях — рядок, знайдений за `staticData`.
function go(
  router: AnyRouter,
  options: {
    to: string
    params?: Record<string, string>
    state?: ListBehind
    replace?: boolean
  }
): void {
  void router.navigate(options as never)
}

// Маршрути знаходить застосунок-власник дерева, а шляху T6 не вигадує
// (спека П4-D §6): шукаємо в дереві роутера за `staticData`.
export function findRoute(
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
 * Адреса списку, з якого відкрито картку, — у записі історії самої картки:
 * перезавантаження її не губить, а дві вкладки одна одній не заважають.
 */
interface ListBehind {
  simetraList?: { object: string; href: string }
}

/**
 * Запис, відкритий у вікні над своїм списком, — теж у стані запису історії:
 * адреса лишається адресою списку, «Назад» закриває вікно, F5 його лишає. Стан
 * несе лише об'єкт і ключ: значення звідти показали б чужі дані.
 */
export interface RecordOver {
  simetraRecord?: { object: string; key: string }
}

/**
 * Ключ запису `object`, відкритого у вікні. Стан судиться як чужий вхід: його
 * могла лишити інша версія застосунку чи інший список.
 */
export function recordOver(state: object, object: string): string | undefined {
  const { simetraRecord: record } = state as { simetraRecord?: unknown }
  if (typeof record !== "object" || record === null) return undefined
  const { object: of, key } = record as Record<string, unknown>
  return of === object && typeof key === "string" && key !== ""
    ? key
    : undefined
}

/**
 * Одна форма шляху: адресу роутер тримає розкодованою, а шлях маршруту — ні, і
 * параметр не латинкою чи з пропуском робив би з однієї сторінки дві.
 */
function plainPath(path: string): string {
  const trimmed = path.replace(/\/+$/, "")
  try {
    return decodeURI(trimmed)
  } catch {
    return trimmed
  }
}

export const isSamePath = (a: string, b: string) =>
  plainPath(a) === plainPath(b)

export function listBehind(router: AnyRouter, object: string): ListBehind {
  // `latestLocation` і маршрут за її шляхом: `state.matches` під час переходу ще
  // тримає попередню сторінку.
  const { pathname, publicHref, state } = router.latestLocation
  const [, , current] = router.getMatchedRoutes(pathname)
  const data = (current as RouteLike | undefined)?.options.staticData
  const onList =
    data?.simetraList !== undefined && data.simetraObject === object
  if (onList) return { simetraList: { object, href: publicHref } }
  // Збережений новий запис стає карткою: список за ним той самий.
  const { simetraList } = state as ListBehind
  return simetraList?.object === object ? { simetraList } : {}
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
  // Сторожі змонтованих екранів, у порядку появи: `leave` питає їх без
  // переходу, тож черги блокувальників історії йому мало.
  const guards = new Set<ExitGuard>()
  // Останній вихід: новий натиск замінює попередній, де б той не чекав.
  let latest: object | undefined
  return {
    openCard(object, key, { replace = false, still } = {}) {
      const route = findRoute(router, "simetraCard", object)
      if (route === undefined) {
        throw new Error(`routerNavigation: no card route for ${object}`)
      }
      const to = {
        to: route.fullPath,
        params: { id: key },
        state: listBehind(router, object),
        replace,
      }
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
      return () =>
        go(router, { to: route.fullPath, state: listBehind(router, object) })
    },
    list(object) {
      const route = findRoute(router, "simetraList", object)
      if (route === undefined) return undefined
      return () => {
        // Списків об'єкта може бути кілька: вертаємось у той, з якого прийшли, а
        // перший маршрут — лише для входу без попереднього списку.
        const behind = listBehind(router, object).simetraList
        if (behind === undefined) go(router, { to: route.fullPath })
        else router.history.push(behind.href)
      }
    },
    useExitGuard(guard) {
      // Блокувальник ставиться раз на картку: відповідь дає сторож у мить
      // переходу, а не останній кадр.
      useEffect(() => {
        const unblock = blockExits(router, guard)
        guards.add(guard)
        return () => {
          guards.delete(guard)
          unblock()
        }
      }, [guard])
    },
    leave(proceed) {
      const exit = {}
      latest = exit
      const released = new Set<ExitGuard>()
      const ask = () => {
        if (latest !== exit) return
        // Щоразу всіх: доки один екран зберігав, у чистому могла з'явитися
        // правка. Хто вже відпустив цей вихід, того вдруге не питаємо, інакше
        // два екрани з правками питали б по колу. Після власного збереження
        // (`saved`) згоди на втрату ніхто не давав: той екран питаємо знову.
        for (const guard of guards) {
          if (released.has(guard)) continue
          const resume: ProceedExit = (why) => {
            if (why !== "saved") released.add(guard)
            ask()
          }
          if (guard.inApp(resume, "link") === "stay") return
        }
        latest = undefined
        proceed()
      }
      ask()
    },
    useLeaving: () =>
      useRouterState({ router, select: isLeaving } as never) as boolean,
  }
}

/** Чи вантажиться сторінка з іншим шляхом, доки на екрані ще ця. */
function isLeaving({
  status,
  location,
  matches,
}: Pick<AnyRouter["state"], "status" | "location" | "matches">): boolean {
  // Показану сторінку каже `matches`: `resolvedLocation` роутер міняє вже після
  // її кадру, тож нова картка народжувалася б без введення й без фокуса.
  const shown = matches.at(-1)?.pathname
  return (
    status === "pending" &&
    shown !== undefined &&
    !isSamePath(location.pathname, shown)
  )
}
