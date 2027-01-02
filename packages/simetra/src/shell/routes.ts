import {
  useLoaderData,
  useMatch,
  useNavigate,
  useParams,
  useRouter,
  useRouterState,
  useSearch,
  type AnyRouter,
} from "@tanstack/react-router"
import {
  createElement,
  useCallback,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from "react"
import { useDataRuntime } from "simetra/data/react"
import { dayInZone, type Filter, type OrderBy } from "simetra/model"
import {
  CardHost,
  ListHost,
  NewCardHost,
  RegisterHost,
  cardQuery,
  listQuery,
  preloadCardTables,
  preloadListColumns,
  preloadRegisterColumns,
  registerQuery,
  type ListSearch,
  type RegisterSearch,
} from "simetra/ui"
import { loadObjectForm } from "simetra/ui/model"
import {
  entryOf,
  registerOf,
  type EntityDescriptor,
  type RegisterDescriptor,
  type ReportDescriptor,
} from "./app"
import type { SimetraRouterContext } from "./context"
import {
  isSamePath,
  newSourceOf,
  pageLoadOf,
  recordOver,
  registerRecordOver,
  type NewRecordSearch,
} from "./navigation"
import { RecordsOver, useRegisterRecordOver } from "./record-window"
import { ReportPage as ReportPageHost } from "./report-page"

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
    /** Set on the route of a report: its UUID. */
    simetraReport?: string
    /** Set on the route of a register: its UUID. */
    simetraRegister?: string
    /** The logical name of the object, the register or the report of a simetra route. */
    simetraObject?: string
    /** `false` — `AppFrame` draws no menu and no bar on this route, as on a sign-in page. */
    simetraFrame?: boolean
  }
}

export interface EntityListRouteOptions {
  /**
   * The condition of the application, for the loader and the host alike. It
   * narrows what is shown and protects nothing: access is held by the policies
   * of the server. The options are read once, at module level, so the condition
   * is constant. For one that depends on the user, write your own route: the
   * same `where` in `listQuery` of its loader (it takes
   * `catalogIndex(catalog.objects, catalog.registers, catalog.interface)`:
   * the declared order comes from the last one) and in `ListHost`, and the
   * `staticData` of this one, without which the card does not find the way to
   * the list. That `listQuery` takes `selectedScope` of the router context and
   * `address` of the page too: the host has the first from
   * `SelectedScopeProvider` and the second from `search`, and a loader without
   * them preloads another view. `page: true` on the `ListHost` names the browser
   * tab, as this route does.
   */
  where?: Filter
  orderBy?: OrderBy
  include?: readonly string[]
}

// Адреса — чужий вхід: текст, що не є ключем, до читання не доходить.
const KEY = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

// На сторінці, а не у `validateSearch`: роутер кладе її відповідь поверх сирих
// параметрів, тож відкинуте дійшло б до форми.
const newRecordSearch = ({
  folder,
  parent,
}: Record<string, unknown>): NewRecordSearch => ({
  ...(folder === true ? { folder } : {}),
  ...(typeof parent === "string" && KEY.test(parent) ? { parent } : {}),
})

/** Частина адреси, якою володіє список; решта параметрів — застосунку. */
const listSearch = ({ sort, filter, q }: ListSearch): ListSearch => ({
  ...(sort === undefined ? {} : { sort }),
  ...(filter === undefined ? {} : { filter }),
  ...(q === undefined ? {} : { q }),
})

/**
 * Адреса сторінки, доки екран живий: `pick` — частина, якою він володіє.
 * `isOver` — чи стоїть над сторінкою запис зі стану запису історії.
 */
function usePageSearch<Search extends object>(
  pick: (search: Search) => Search,
  isOver: (state: object, router: AnyRouter) => boolean
) {
  // Окремо: під `as` вивід бере `Search`, і з типами роутера застосунку виклик
  // не збирається.
  const found: object = useSearch({ strict: false })
  const search = found as Search
  const navigate = useNavigate()
  const router = useRouter()
  const here = useMatch({ strict: false }).pathname
  const onSearch = useCallback(
    async (
      change: (latest: Search) => Search,
      { replace }: { replace: boolean }
    ): Promise<Search> => {
      const settled = () => pick(router.latestLocation.search as Search)
      // Людина вже йде на іншу сторінку, а ця ще на екрані, доки та
      // вантажиться: пауза пошуку дописала б `q` у чужу адресу.
      if (!isSamePath(router.latestLocation.pathname, here)) return settled()
      const over = isOver(router.latestLocation.state, router)
      const going = navigate({
        to: ".",
        search: (all: Search) => {
          const own = pick(all)
          const gone = Object.keys(own).map((name) => [name, undefined])
          // Параметри застосунку лишаються; `undefined` з адреси зникає.
          return { ...all, ...Object.fromEntries(gone), ...change(own) }
        },
        // Поруч із відкритим записом сторінка жива: нова адреса без стану
        // закрила б його. Запис лишається, тож це не вихід, і сторож картки
        // не питає; а новий запис історії «Назад» проходив би, не
        // закриваючи запису.
        state: true,
        ignoreBlocker: over,
        replace: replace || over,
      } as never)
      // Історія браузера зливає зміни одного такту в останню: натиск рядка, що
      // закриває вікно відбору, лишив би цій сторінці адресу без недосланого.
      router.history.flush()
      await going
      return settled()
    },
    [navigate, router, here, pick, isOver]
  )
  return { here, search, onSearch }
}

/**
 * The route options of the standard list of an object: the filter, the sort and
 * the searched text in the page address (`filter`, `sort`, `q`), a loader that preloads the list view
 * (narrowed to `selectedScope` of the router context), the `ListHost`
 * component, `ssr: true` and the `staticData` the navigation adapter looks up (P4-D spec §6). A row
 * of an object with `presentation.openMode` `"window"` or `"panel"` opens in a
 * window over the list or in a panel beside it, on a wide screen and without
 * `Ctrl` or `Cmd`. Use it as
 * `createFileRoute("/clients/")(entityListRoute(Client))`.
 */
export function entityListRoute(
  entity: EntityDescriptor,
  options: EntityListRouteOptions = {}
) {
  // Дескриптор звіряється на рівні модуля: хибний маршрут падає на імпорті.
  const { entry, catalog, timezone } = entryOf(entity)
  const isOver = (state: object) => recordOver(state, entity.ref) !== undefined
  return {
    // Лише бере своє: хибне судить `ListHost`, бо людина має про нього дізнатись.
    validateSearch: (search: Record<string, unknown>): ListSearch =>
      listSearch(search),
    loaderDeps: ({ search }: { search: ListSearch }): ListSearch =>
      listSearch(search),
    loader: async ({
      context,
      deps,
    }: {
      context: SimetraRouterContext
      deps: ListSearch
    }): Promise<void> => {
      // Без тримача чи рантайму (анонімний запит, вихід) даних не вантажимо:
      // хост покаже причину закриття сам.
      const runtime = context.data?.current()
      if (runtime === undefined) return
      // Той самий `listQuery`, що в `ListHost`, тож loader гріє саме той
      // вигляд, на який підпишеться хост. Будується тут: вибраний скоуп
      // змінюється під час роботи.
      const query = listQuery(entry, catalog, {
        ...options,
        selectedScope: context.selectedScope,
        address: { search: deps, timezone },
      })
      await Promise.all([
        runtime.preload({
          kind: runtime.residencyOf(entity.ref, query.orderBy),
          object: entity.ref,
          ...query,
        }),
        preloadListColumns(runtime, entry, catalog),
      ])
    },
    component: function EntityList(): ReactElement {
      const { here, search, onSearch } = usePageSearch(listSearch, isOver)
      return createElement(RecordsOver, {
        entity,
        here,
        list: (current) =>
          createElement(ListHost, {
            object: entity.ref,
            page: true,
            ...options,
            search,
            onSearch,
            current,
          }),
      })
    },
    ssr: true as const,
    staticData: { simetraList: entity.id, simetraObject: entity.ref },
  }
}

/**
 * The route options of the standard card of an object: a loader that
 * preloads the card view and its tabular sections for the `id` path
 * parameter, the columns the person chose for the sections and the form code of
 * the object, the `CardHost` component,
 * `ssr: true` and the `staticData` the navigation adapter looks up (P4-D spec
 * §6). Use it as
 * `createFileRoute("/clients/$id")(entityCardRoute(Client))`.
 */
export function entityCardRoute(entity: EntityDescriptor) {
  // Той самий `cardQuery`, що в `CardHost`: loader гріє саме ті вигляди
  // (шапка й кожна ТЧ), на які підпишеться `useRow` хоста.
  const { entry, catalog, loadForm } = entryOf(entity)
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
        preloadCardTables(runtime, entry, catalog),
        // Збій сторінки не валить: без коду форми працює й картка, вона ж і
        // каже про нього.
        ...(loadForm === undefined
          ? []
          : [loadObjectForm(object, loadForm).catch(() => {})]),
      ])
    },
    component: function EntityCard(): ReactElement {
      const { id } = useParams({ strict: false }) as { id: string }
      return createElement(CardHost, { object, id, page: true })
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
 * tabular sections are entered in the same form and saved with the record. For
 * a catalog with folders the address says what is created: `folder=true` — a
 * folder, `parent` — the key of the folder it goes into. Anything else there
 * means nothing. The loader reads the day a new document opens with and the
 * columns the person chose for the tabular sections, and loads the form code of
 * the object; in the browser the form opens without waiting for the columns.
 */
export function entityNewRoute(entity: EntityDescriptor) {
  const { timezone, loadForm, catalog, entry } = entryOf(entity)
  const object = entity.ref
  const hasSources = [...catalog.byRef.values()].some((one) =>
    one.basisOf?.includes(entity.id)
  )
  return {
    // День читається тут, а не під час рендера: сервер і перший кадр браузера
    // по різні боки півночі дали б різний.
    loader: {
      handler: async ({
        context,
      }: {
        context: SimetraRouterContext
      }): Promise<{ today: string }> => {
        const runtime = context.data?.current()
        const tables = runtime && preloadCardTables(runtime, entry, catalog)
        // Збій, якого не чекає ніхто: про нього каже картка.
        tables?.catch(() => {})
        await Promise.all([
          // У браузері форма стає одразу, а таблиці беруть читання, що вже
          // летить. Розмітка сервера без нього була б із типовими колонками.
          typeof window === "undefined" ? tables : undefined,
          // Про збій каже картка, як і для наявного запису.
          loadForm && loadObjectForm(object, loadForm).catch(() => {}),
        ])
        return { today: dayInZone(new Date().toISOString(), timezone) }
      },
      // Форма читає день раз: кешований (повторний вхід, preload) дочитати
      // після першого кадру вже нічим.
      staleReloadMode: "blocking" as const,
    },
    staleTime: 0,
    preloadStaleTime: 0,
    component: function EntityNew(): ReactElement {
      const { folder, parent } = newRecordSearch(useSearch({ strict: false }))
      const loaded = useLoaderData({ strict: false }) as
        { today?: string } | undefined
      const { source, waits } = useNewSource(hasSources)
      return createElement(NewCardHost, {
        source,
        waits,
        object,
        page: true,
        folder,
        parent,
        today: loaded?.today,
      })
    },
    ssr: true as const,
    staticData: { simetraNew: entity.id, simetraObject: object },
  }
}

const never = () => () => {}

/**
 * З якого запису відкрито форму. Стану переходу сервер не має, тож форма об'єкта,
 * який узагалі має джерела, чекає першого кадру браузера: запит на заповнення
 * один, і він уже з джерелом.
 */
function useNewSource(hasSources: boolean) {
  const isKnown = useSyncExternalStore(
    never,
    () => true,
    () => false
  )
  const subject = useDataRuntime()?.subject
  const here = useMatch({ strict: false }).pathname
  const state = useRouterState({
    select: ({ location }) =>
      // Людина вже йде далі: стан — чужої сторінки, а форма ще стоїть.
      isSamePath(location.pathname, here) ? location.state : undefined,
  })
  const [held, setHeld] = useState(state)
  if (state !== undefined && state !== held) setHeld(state)
  const now = state ?? held
  const source = useMemo(
    () => (now === undefined ? undefined : newSourceOf(now, subject)),
    [now, subject]
  )
  return hasSources && isKnown
    ? { source, waits: false }
    : { source: undefined, waits: hasSources }
}

/**
 * The route options of a report: the `ReportHost` component and the `staticData`
 * by which the menu and the bar find the route. The address says which one of the
 * open ones it is (`?view=`); what the user chose is kept in this browser. It has no loader: only the user forms a report, so the server
 * render holds no numbers, and the address holds no settings. Use it as
 * `createFileRoute("/reports/sales")(reportRoute(Sales))`.
 */
export function reportRoute(report: ReportDescriptor) {
  return {
    component: function ReportPage(): ReactElement {
      return createElement(ReportPageHost, { report: report.ref })
    },
    ssr: true as const,
    staticData: { simetraReport: report.id, simetraObject: report.ref },
  }
}

/**
 * Скільки сторінка чекає читань регістра. Відбір за колонкою без індексу база
 * рахує й секунди: далі екран стає без рядків, а хост бере те саме читання.
 */
const ROWS_WAIT_MS = 1_000

async function noLongerThan(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise((resolve) => (timer = setTimeout(resolve, ms)))
  await Promise.race([work, late]).finally(() => clearTimeout(timer))
}

/** Частина адреси, якою володіє регістр. */
const registerSearch = ({
  sort,
  filter,
  at,
}: RegisterSearch): RegisterSearch => ({
  ...(sort === undefined ? {} : { sort }),
  ...(filter === undefined ? {} : { filter }),
  ...(at === undefined ? {} : { at }),
})

/**
 * The route options of the standard screen of a register: the filter, the sort
 * and the date of the records in force in the page address (`filter`, `sort`,
 * `at`), a loader that preloads the first rows (narrowed to `selectedScope` of
 * the router context) and the columns the person chose and reads the day of the
 * project, the `RegisterHost` component and the `staticData` by which the menu
 * and the bar find the route. The records in force on a date (`at`) are read by
 * the browser: that read may take seconds, and the page would wait for it. The
 * server HTML waits for the rows, a second at most; in the browser the screen
 * opens at once and takes the read that is already on its way. Use it as
 * `createFileRoute("/registers/stock")(registerRoute(Stock))`.
 */
export function registerRoute(register: RegisterDescriptor) {
  // Дескриптор звіряється на рівні модуля: хибний маршрут падає на імпорті.
  const { entry, catalog, timezone } = registerOf(register)
  const isOver = (state: object, router: AnyRouter) =>
    registerRecordOver(state, entry, pageLoadOf(router)) !== undefined
  return {
    // Лише бере своє: хибне судить `RegisterHost`, бо людина має про нього дізнатись.
    validateSearch: (search: Record<string, unknown>): RegisterSearch =>
      registerSearch(search),
    loaderDeps: ({ search }: { search: RegisterSearch }): RegisterSearch =>
      registerSearch(search),
    loader: {
      handler: async ({
        context,
        deps,
      }: {
        context: SimetraRouterContext
        deps: RegisterSearch
      }): Promise<{ today: string }> => {
        // День читається тут, а не під час рендера: сервер і перший кадр
        // браузера по різні боки півночі дали б різний.
        const today = dayInZone(new Date().toISOString(), timezone)
        const runtime = context.data?.current()
        if (runtime === undefined) return { today }
        const { selectedScope } = context
        const rows = registerQuery(entry, catalog, {
          ...{ search: deps, timezone, today, selectedScope },
        })
        // Зріз буває повільним, а пакет один: чекали б і вибір колонок, і
        // права, тобто вся сторінка.
        const first =
          typeof rows.source === "string" ? runtime.preload(rows) : undefined
        const page = Promise.all([
          // У браузері перехід рядків не чекає: екран стає одразу, а хост бере
          // читання, що вже летить. Розмітка сервера без них була б порожня.
          typeof window === "undefined" ? first : undefined,
          preloadRegisterColumns(runtime, entry, catalog),
        ])
        await noLongerThan(page, ROWS_WAIT_MS)
        return { today }
      },
      staleReloadMode: "blocking" as const,
    },
    component: function RegisterPage(): ReactElement {
      const { here, search, onSearch } = usePageSearch(registerSearch, isOver)
      const record = useRegisterRecordOver(entry, here)
      const { today } = useLoaderData({ strict: false }) as { today: string }
      return createElement(RegisterHost, {
        ...{
          register: register.ref,
          page: true,
          today,
          search,
          onSearch,
          record,
        },
      })
    },
    ssr: true as const,
    staticData: { simetraRegister: register.id, simetraObject: register.ref },
  }
}
