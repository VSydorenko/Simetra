import {
  useLoaderData,
  useMatch,
  useNavigate,
  useParams,
  useRouter,
  useRouterState,
  useSearch,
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
  recordOver,
  type NewRecordSearch,
} from "./navigation"
import { RecordsOver } from "./record-window"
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
      await Promise.all([
        runtime.preload({
          kind: runtime.residencyOf(entity.ref),
          object: entity.ref,
          // Той самий `listQuery`, що в `ListHost`, тож loader гріє саме той
          // вигляд, на який підпишеться хост. Будується тут: вибраний скоуп
          // змінюється під час роботи.
          ...listQuery(entry, catalog, {
            ...options,
            selectedScope: context.selectedScope,
            address: { search: deps, timezone },
          }),
        }),
        preloadListColumns(runtime, entry, catalog),
      ])
    },
    component: function EntityList(): ReactElement {
      const search = useSearch({ strict: false }) as ListSearch
      const navigate = useNavigate()
      const router = useRouter()
      const here = useMatch({ strict: false }).pathname
      const onSearch = useCallback(
        async (
          change: (latest: ListSearch) => ListSearch,
          { replace }: { replace: boolean }
        ): Promise<ListSearch> => {
          const settled = () =>
            listSearch(router.latestLocation.search as ListSearch)
          // Людина вже йде на іншу сторінку, а ця ще на екрані, доки та
          // вантажиться: пауза пошуку дописала б `q` у чужу адресу.
          if (!isSamePath(router.latestLocation.pathname, here))
            return settled()
          const isOver =
            recordOver(router.latestLocation.state, entity.ref) !== undefined
          await navigate({
            to: ".",
            search: (all: ListSearch) => ({
              // Параметри застосунку лишаються; `undefined` з адреси зникає.
              ...all,
              sort: undefined,
              filter: undefined,
              q: undefined,
              ...change(listSearch(all)),
            }),
            // Поруч із відкритим записом список живий: нова адреса без стану
            // закрила б його. Запис лишається, тож це не вихід, і сторож картки
            // не питає; а новий запис історії «Назад» проходив би, не
            // закриваючи запису.
            state: true,
            ignoreBlocker: isOver,
            replace: replace || isOver,
          } as never)
          return settled()
        },
        [navigate, router, here]
      )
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
 * parameter and the form code of the object, the `CardHost` component,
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
 * means nothing. The loader reads the day a new document opens with and loads
 * the form code of the object.
 */
export function entityNewRoute(entity: EntityDescriptor) {
  const { timezone, loadForm, catalog } = entryOf(entity)
  const object = entity.ref
  const hasSources = [...catalog.byRef.values()].some((one) =>
    one.basisOf?.includes(entity.id)
  )
  return {
    // День читається тут, а не під час рендера: сервер і перший кадр браузера
    // по різні боки півночі дали б різний.
    loader: {
      handler: async (): Promise<{ today: string }> => {
        // Про збій каже картка, як і для наявного запису.
        if (loadForm !== undefined)
          await loadObjectForm(object, loadForm).catch(() => {})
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
      const search = useSearch({ strict: false }) as RegisterSearch
      const { today } = useLoaderData({ strict: false }) as { today: string }
      const router = useRouter()
      const navigate = useNavigate()
      const here = useMatch({ strict: false }).pathname
      const onSearch = useCallback(
        async (
          change: (latest: RegisterSearch) => RegisterSearch,
          { replace }: { replace: boolean }
        ): Promise<RegisterSearch> => {
          const settled = () =>
            registerSearch(router.latestLocation.search as RegisterSearch)
          // Людина вже йде на іншу сторінку: її адреса — не цього регістра.
          if (!isSamePath(router.latestLocation.pathname, here))
            return settled()
          await navigate({
            to: ".",
            search: (all: RegisterSearch) => ({
              // Параметри застосунку лишаються; `undefined` з адреси зникає.
              ...all,
              ...{ sort: undefined, filter: undefined, at: undefined },
              ...change(registerSearch(all)),
            }),
            replace,
          } as never)
          return settled()
        },
        [navigate, router, here]
      )
      return createElement(RegisterHost, {
        ...{ register: register.ref, page: true, today, search, onSearch },
      })
    },
    ssr: true as const,
    staticData: { simetraRegister: register.id, simetraObject: register.ref },
  }
}
