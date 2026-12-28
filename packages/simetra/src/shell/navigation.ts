import type { AnyRouter, RouterHistory } from "@tanstack/react-router"
import { useRouterState } from "@tanstack/react-router"
import { useEffect } from "react"
import { recordKeyColumns, type CatalogEntryRegister } from "simetra/model"
import type {
  ExitBy,
  ExitGuard,
  NavigationAdapter,
  NewCardSource,
  OpenReportStart,
  ProceedExit,
  RegisterRecord,
} from "simetra/ui"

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
    search?: NewRecordSearch | { view: string }
    state?: (ListBehind & NewSourceState) | ReportStartState
    replace?: boolean
  }
): void {
  void router.navigate(options as never)
}

// Маршрути знаходить застосунок-власник дерева, а шляху T6 не вигадує
// (спека П4-D §6): шукаємо в дереві роутера за `staticData`.
export function findRoute(
  router: AnyRouter,
  field:
    | "simetraCard"
    | "simetraList"
    | "simetraNew"
    | "simetraRegister"
    | "simetraReport",
  object: string
): RouteLike | undefined {
  return (Object.values(router.routesById) as RouteLike[]).find((route) => {
    const data = route.options.staticData
    return data?.[field] !== undefined && data.simetraObject === object
  })
}

/** The address of a new record: what kind it is and the folder it goes into. */
export interface NewRecordSearch {
  folder?: true
  parent?: string
}

/**
 * Адреса списку, з якого відкрито картку, — у записі історії самої картки:
 * перезавантаження її не губить, а дві вкладки одна одній не заважають.
 */
interface ListBehind {
  simetraList?: { object: string; href: string }
}

/**
 * Запис, відкритий у вікні чи панелі свого списку, — теж у стані запису історії:
 * адреса лишається адресою списку, «Назад» закриває запис, F5 його лишає. Стан
 * несе об'єкт, ключ і адресу списку (`from`), над якою запис відкрито: значення
 * звідти показали б чужі дані.
 */
export interface RecordOver {
  simetraRecord?: { object: string; from?: string } & (
    | { key: string }
    | {
        record: RegisterRecord
        /** Завантаження сторінки, яке запис відкрило ({@link pageLoadOf}). */
        page: string
      }
    /** Вікно налаштувань відкритого звіту: сам екземпляр, без налаштувань. */
    | { settingsOf: string; page: string }
  )
}

const pageLoads = new WeakMap<AnyRouter, string>()

/**
 * Мітка завантаження сторінки: роутер у нього один. Стан історії переживає F5, а
 * форма запису регістра — ні: набране зникло, і відкрита сама вона вдавала б,
 * що ні.
 */
export function pageLoadOf(router: AnyRouter): string {
  const known = pageLoads.get(router)
  if (known !== undefined) return known
  // Не `crypto.randomUUID`: без https його в браузері немає.
  const made = Math.random().toString(36).slice(2)
  pageLoads.set(router, made)
  return made
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Просте значення JSON, а посилання на кілька об'єктів — тип і ключ. */
function isKeyValue(value: unknown, isPair: boolean): boolean {
  if (value === null) return true
  if (isPair)
    return (
      isRecord(value) &&
      Object.keys(value).length === 2 &&
      typeof value.type === "string" &&
      typeof value.id === "string"
    )
  return (
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  )
}

/**
 * Вікно налаштувань, відкрите над цим екземпляром звіту. Копія, яку воно міняло,
 * перезавантаження не пережила, тож після F5 воно не відкривається.
 */
export function reportSettingsOver(
  state: object,
  over: { object: string; settingsOf: string; page: string }
): string | undefined {
  const { simetraRecord: open } = state as { simetraRecord?: unknown }
  return isRecord(open) &&
    open.object === over.object &&
    open.settingsOf === over.settingsOf &&
    open.page === over.page
    ? over.settingsOf
    : undefined
}

/**
 * Запис, відкритий над сторінкою регістра, — текстом JSON `RegisterRecord`:
 * той самий запис дає той самий текст. Стан судиться як чужий вхід: лише
 * реквізити ключа цього регістра, лише прості значення.
 */
export function registerRecordOver(
  state: object,
  register: CatalogEntryRegister,
  page: string
): string | undefined {
  const { simetraRecord: over } = state as { simetraRecord?: unknown }
  if (
    !isRecord(over) ||
    over.object !== `${register.kind}.${register.name}` ||
    over.page !== page ||
    !isRecord(over.record) ||
    register.records === undefined
  )
    return undefined
  const [part, ...others] = Object.keys(over.record)
  if (others.length > 0 || (part !== "key" && part !== "initial"))
    return undefined
  const values = over.record[part]
  if (!isRecord(values)) return undefined
  const key = recordKeyColumns(register.records)
  const named = key.filter(({ name }) => Object.hasOwn(values, name))
  if (
    named.length !== Object.keys(values).length ||
    !named.every(({ name, pair }) =>
      isKeyValue(values[name], pair !== undefined)
    )
  )
    return undefined
  // Частина ключа — не запис, а набір: зміна чи видалення зачепили б їх усі.
  // Носія скоупу людина не обирає, його знає й сам екран.
  const isWhole = key.every(
    (one) => one.service === true || named.includes(one)
  )
  if (part === "key" && !isWhole) return undefined
  return JSON.stringify({
    [part]: Object.fromEntries(
      named.map(({ name, pair }) => {
        const value = values[name]
        return [
          name,
          pair !== undefined && isRecord(value)
            ? { type: value.type, id: value.id }
            : value,
        ]
      })
    ),
  })
}

/**
 * Ключ запису `object`, відкритого над списком. Стан судиться як чужий вхід: його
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

interface NewSourceState {
  simetraNewSource?: NewCardSource
}

/**
 * Джерело нового запису зі стану переходу: в адресі ключів чужих записів немає.
 * Стан судиться як чужий вхід: його могла лишити інша людина цієї вкладки. Чи є
 * об'єкт джерелом, судить форма за каталогом. F5 стан лишає, і форма заповнюється
 * знову: людина нічого не губить.
 */
export function newSourceOf(
  state: object,
  subject: string | undefined
): NewCardSource | undefined {
  const { simetraNewSource: source } = state as { simetraNewSource?: unknown }
  if (typeof source !== "object" || source === null) return undefined
  const { subject: of, object, key, scope } = source as Record<string, unknown>
  if (subject === undefined || of !== subject) return undefined
  if (typeof object !== "string" || !isKey(key)) return undefined
  if (scope !== undefined && !isKey(scope)) return undefined
  return { subject, object, key, ...(scope === undefined ? {} : { scope }) }
}

const isKey = (value: unknown): value is string =>
  typeof value === "string" && value !== ""

/** Адреса сторінки, над якою відкрито запис; її лише порівнюють. */
export const openedFrom = (state: object): unknown =>
  (state as { simetraRecord?: { from?: unknown } }).simetraRecord?.from

/**
 * З чим відкрито звіт. Стан, а не адреса: у відборах стоять ключі записів, а
 * адресу надсилають. Сторінка бере його раз і стирає (`report-page.ts`); судить
 * вона його як чужий вхід.
 */
export interface ReportStartState {
  simetraReportStart?: OpenReportStart
}

/**
 * Новий ключ екземпляра. Не `crypto.randomUUID`: поза HTTPS, як-от за адресою в
 * мережі, його немає, а перегляд звіту від цього падати не має.
 */
export const newView = () =>
  [...crypto.getRandomValues(new Uint8Array(16))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")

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
 * Питає сторожів; `true` — вихід вільний уже зараз. Інакше його повторить
 * `repeat`, коли сторожі відпустять; `later` відкладає це повторення.
 */
type AskGuards = (
  by: ExitBy,
  repeat: () => void,
  later?: (next: () => void) => void
) => boolean

/**
 * Веде кожен перехід через `ask`. Береться `history.block`, а не `useBlocker`:
 * повторити «Назад» можна лише за індексом запису історії, а його `useBlocker`
 * не дає.
 */
function blockExits(
  router: AnyRouter,
  ask: AskGuards,
  unload: () => boolean
): () => void {
  const history: RouterHistory = router.history
  return history.block({
    enableBeforeUnload: unload,
    blockerFn: ({ currentLocation, nextLocation, action }) => {
      // Застосунок міг піти повз сторожів, як на вхід після кінця сесії:
      // зупинений перехід тоді застарів. Нова адреса тієї самої сторінки
      // (пошук списку) виходом не була.
      const isHere = () =>
        isSamePath(history.location.pathname, currentLocation.pathname) &&
        history.location.state.__TSR_index === currentLocation.state.__TSR_index
      // Мікрозадачею: відпущений у тому самому такті перехід пішов би раніше,
      // ніж історія прочитає відповідь `stay`, а та повернула б їй місце
      // картки поверх повтореного. Сторожів питає теж вона: правка, що
      // з'явилась у тому самому такті, ще встигає.
      const stopped = (by: ExitBy, move: () => void) =>
        !ask(by, () => isHere() && move(), queueMicrotask)
      if (action === "PUSH" || action === "REPLACE") {
        const { href, state } = nextLocation
        const repeat = action === "PUSH" ? history.push : history.replace
        return stopped("link", () => {
          // `reloadDocument` свою адресу не передає (обидва місця — той
          // самий об'єкт), тож повторювати нічого.
          if (nextLocation === currentLocation) return
          repeat(href, state, { ignoreBlocker: true })
        })
      }
      const delta =
        nextLocation.state.__TSR_index - currentLocation.state.__TSR_index
      // Той самий запис: відкіт `go(0)` перезавантажив би сторінку.
      if (delta === 0) return false
      return stopped("history", () =>
        history.go(delta, { ignoreBlocker: true })
      )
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
  // Сторожі змонтованих екранів, у порядку появи. Черга одна на кожен вихід:
  // блокувальник на екран після згоди першого пропускав би решту.
  const guards = new Set<ExitGuard>()
  let unblock: (() => void) | undefined
  // Останній вихід: новий замінює попередній, де б той не чекав.
  let latest: object | undefined
  const ask: AskGuards = (by, repeat, later = (next) => next()) => {
    const exit = {}
    latest = exit
    const released = new Set<ExitGuard>()
    // Щоразу всіх: доки один екран зберігав, у чистому могла з'явитися
    // правка. Хто вже відпустив цей вихід, того вдруге не питаємо, інакше
    // два екрани з правками питали б по колу. Після власного збереження
    // (`saved`) згоди на втрату ніхто не давав: той екран питаємо знову.
    const pass = () => {
      // Вікно стоїть над документом, з якого його відкрито: питає першим.
      for (const guard of [...guards].reverse()) {
        if (released.has(guard)) continue
        const resume: ProceedExit = (why) => {
          // Екрана вже немає: його зупинений вихід забуто.
          if (!guards.has(guard)) return
          if (why !== "saved") released.add(guard)
          later(() => {
            if (latest === exit && pass()) repeat()
          })
        }
        if (guard.inApp(resume, by) === "stay") return false
      }
      latest = undefined
      return true
    }
    return pass()
  }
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
    newCard(object, { folder, parent, source } = {}) {
      const route = findRoute(router, "simetraNew", object)
      if (route === undefined) return undefined
      if (findRoute(router, "simetraCard", object) === undefined)
        throw new Error(
          `routerNavigation: ${object} has a route of a new record but no card route. ` +
            "A saved record opens in its card, so an application gives both. " +
            "Add a route with entityCardRoute of the object, or remove the one with entityNewRoute. (shell.card-route-missing)"
        )
      return () =>
        go(router, {
          to: route.fullPath,
          // Без попередніх параметрів: вони інакше зробили б групою й елемент.
          search: {
            ...(folder === true ? { folder } : {}),
            ...(parent === undefined ? {} : { parent }),
          },
          state: {
            ...listBehind(router, object),
            ...(source === undefined ? {} : { simetraNewSource: source }),
          },
        })
    },
    openReport(report) {
      const route = findRoute(router, "simetraReport", report)
      if (route === undefined) return undefined
      return (start) =>
        go(router, {
          to: route.fullPath,
          search: { view: newView() },
          state: { simetraReportStart: start },
        })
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
      // Відповідь дає сторож у мить виходу, а не останній кадр, тож
      // блокувальник один на роутер і стоїть, доки є кого питати.
      useEffect(() => {
        guards.add(guard)
        unblock ??= blockExits(router, ask, () =>
          [...guards].some((one) => one.unload())
        )
        return () => {
          guards.delete(guard)
          if (guards.size > 0) return
          unblock?.()
          unblock = undefined
        }
      }, [guard])
    },
    leave(proceed) {
      if (ask("link", proceed)) proceed()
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
