import {
  useHydrated,
  useRouter,
  useRouterState,
  type RouterEvents,
} from "@tanstack/react-router"
import {
  Fragment,
  createElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type ReactElement,
  type ReactNode,
} from "react"
import type {
  CatalogEntryRegister,
  CatalogInterfaceObject,
} from "simetra/model"
import {
  CardWindow,
  NavigationProvider,
  useNavigation,
  type NavigationAdapter,
  type RegisterRecord,
  type RegisterRecordPlace,
  type ReportSettingsPlace,
} from "simetra/ui"
import { entryOf, type EntityDescriptor } from "./app"
import {
  isSamePath,
  openedFrom,
  pageLoadOf,
  recordOver,
  registerRecordOver,
  reportSettingsOver,
  type RecordOver,
} from "./navigation"

/** The open panel of a record: not modal, so it holds no conversation. */
export const RECORD_PANEL = '[data-view="panel"]'

/** Where the press of a list row opens the record. */
export function openModeOf(press: {
  /** The gesture asks for the page. */
  page: boolean
  /** Whether the screen is at least so wide; asked only when the answer depends on it. */
  fits(width: number): boolean
  /** `openMode` of the object in the catalog. */
  declared: CatalogInterfaceObject["openMode"]
}): "page" | "window" | "panel" {
  const { page, declared } = press
  if (page || declared === undefined || declared === "page") return "page"
  return press.fits(LEAST_WIDTH[declared]) ? declared : "page"
}

/**
 * Вікно — та сама межа, за якою стилі розтягують його на весь екран. Панель:
 * поруч із нею (560) і меню (252) списку лишається 388 — пошук, «Відбір» і
 * колонка назви.
 */
const LEAST_WIDTH = { window: 620, panel: 1200 }

const fits = (width: number) =>
  !window.matchMedia(`(max-width: ${width - 0.02}px)`).matches

/**
 * The record open over the page `here`, in the state of its history entry: the
 * address stays that of the page and «Back» closes the record. `read` — the
 * record in a state, as a text: equal texts are the same record.
 */
function useRecordOver(
  here: string,
  read: (state: object) => string | undefined
) {
  const router = useRouter()
  useStillPage(read)
  const opened = useRouterState({
    select: ({ location, resolvedLocation }) => {
      // Доки наступна сторінка вантажиться, на екрані ще ця, з вікном.
      const shown = isSamePath(location.pathname, here)
        ? location
        : resolvedLocation
      return shown && read(shown.state)
    },
  }) as string | undefined
  const open = useCallback(
    (text: string, record: NonNullable<RecordOver["simetraRecord"]>) => {
      const { state, publicHref } = router.latestLocation
      const current = read(state)
      if (current === text) return
      const from = current === undefined ? publicHref : openedFrom(state)
      void router.navigate({
        to: ".",
        search: true,
        hash: true,
        // Інший запис на місці відкритого: один «Назад» закриває його, скільки
        // б записів людина не переглянула.
        replace: current !== undefined,
        state: {
          simetraRecord: {
            ...record,
            ...(typeof from === "string" ? { from } : {}),
          },
        } satisfies RecordOver,
      } as never)
    },
    [router, read]
  )
  // Історія відходить не одразу: друге закриття того самого запису історії
  // пішло б із самої сторінки.
  const closed = useRef<string | null | undefined>(null)
  useEffect(() => {
    // «Вперед» вертає той самий запис історії, і закрити його треба знову.
    if (opened === undefined) closed.current = null
  }, [opened])
  // Мікрозадачею: перехід, який чекав збереження цього запису, сторожі
  // відпускають у тому самому такті, і крок назад скасував би його.
  const close = () => queueMicrotask(closeNow)
  const closeNow = () => {
    const { pathname, state, publicHref } = router.latestLocation
    // Перехід уже почався, і вікно забере він: крок назад скасував би його.
    if (
      opened === undefined ||
      !isSamePath(pathname, here) ||
      read(state) !== opened
    )
      return
    const { __TSR_key: at } = state
    if (closed.current === at) return
    closed.current = at
    const from = openedFrom(state)
    if (from === undefined || from === publicHref)
      return router.history.go(-1, { ignoreBlocker: true })
    // Сторінку шукали чи відбирали поруч із записом: крок назад забрав би це.
    void router.navigate({
      to: ".",
      search: true,
      hash: true,
      state: {},
      replace: true,
      ignoreBlocker: true,
    } as never)
  }
  return { opened, open, close }
}

/**
 * The record of a register open over its page `here`, for the `record` of
 * `RegisterHost`. A page load opens none, so the server HTML and the first
 * frame agree.
 */
export function useRegisterRecordOver(
  register: CatalogEntryRegister,
  here: string
): RegisterRecordPlace {
  const router = useRouter()
  const page = pageLoadOf(router)
  const read = useCallback(
    (state: object) => registerRecordOver(state, register, page),
    [register, page]
  )
  const { opened, open, close } = useRecordOver(here, read)
  return {
    opened: useMemo(
      () =>
        opened === undefined
          ? undefined
          : (JSON.parse(opened) as RegisterRecord),
      [opened]
    ),
    onOpen(record) {
      const object = `${register.kind}.${register.name}`
      const simetraRecord = { object, record, page }
      const text = read({ simetraRecord })
      // Людина вже йде на іншу сторінку: формі нема над чим стояти.
      if (
        text !== undefined &&
        isSamePath(router.latestLocation.pathname, here)
      )
        open(text, simetraRecord)
    },
    onClose: close,
  }
}

/**
 * The settings window over the page `here` of the open report `view`, for the
 * `settingsPlace` of `ReportHost`. Like a record of a register, it does not
 * outlive a page load.
 */
export function useReportSettingsOver(
  object: string,
  view: string | undefined,
  here: string
): ReportSettingsPlace {
  const router = useRouter()
  const page = pageLoadOf(router)
  const read = useCallback(
    (state: object) =>
      view === undefined
        ? undefined
        : reportSettingsOver(state, { object, settingsOf: view, page }),
    [object, view, page]
  )
  const { opened, open, close } = useRecordOver(here, read)
  return {
    isOpen: opened !== undefined,
    onOpen() {
      // Людина вже йде на іншу сторінку: вікну нема над чим стояти.
      if (
        view !== undefined &&
        isSamePath(router.latestLocation.pathname, here)
      )
        open(view, { object, settingsOf: view, page })
    },
    onClose: close,
  }
}

/**
 * The list of a route (`list`) and the record open over it or beside it. The
 * record stands in the state of the history entry, so the address stays that of
 * the list.
 */
export function RecordsOver(props: {
  entity: EntityDescriptor
  /** The path of the list route. */
  here: string
  /** The list; `current` — the key of the open record. */
  list(this: void, current: string | undefined): ReactNode
}): ReactElement {
  const { entity, here } = props
  const router = useRouter()
  const outer = useNavigation()
  const read = useCallback(
    (state: object) => recordOver(state, entity.ref),
    [entity]
  )
  const { opened, open, close } = useRecordOver(here, read)
  const declared = useMemo(() => {
    const { entry, catalog } = entryOf(entity)
    return catalog.presentationById.get(entry.id)?.openMode
  }, [entity])
  const list = useMemo<NavigationAdapter>(
    () => ({
      ...outer,
      openCard(object, key, options) {
        const page = options?.page === true
        if (
          object !== entity.ref ||
          openModeOf({ page, fits, declared }) === "page" ||
          // Людина вже йде на іншу сторінку: вікну нема над чим стояти.
          !isSamePath(router.latestLocation.pathname, here)
        )
          return outer.openCard(object, key, options)
        open(key, { object, key })
      },
    }),
    [entity, here, outer, router, declared, open]
  )
  // Сервер стану історії не знає: перший кадр сторінки має бути його розміткою.
  const isHydrated = useHydrated()
  const key = isHydrated ? opened : undefined
  return createElement(
    Fragment,
    null,
    createElement(NavigationProvider, { adapter: list }, props.list(key)),
    key === undefined
      ? null
      : createElement(RecordWindow, {
          entity,
          id: key,
          view: declared === "panel" ? "panel" : "window",
          onClose: close,
        })
  )
}

function RecordWindow(props: {
  entity: EntityDescriptor
  id: string
  view: "window" | "panel"
  onClose(this: void): void
}): ReactElement {
  const { entity, id, view, onClose } = props
  const object = entity.ref
  const outer = useNavigation()
  return createElement(CardWindow, {
    object,
    id,
    view,
    onClose,
    onOpenPage: () => outer.openCard(object, id, { replace: true }),
    finalFocus: () => placeInList(object, id),
  })
}

/**
 * Keeps the page where it is when only the record over it comes or goes:
 * the router takes the page to the top after every transition, and «Back» and
 * «Forward» cannot tell it not to.
 */
function useStillPage(read: (state: object) => string | undefined): void {
  const router = useRouter()
  useEffect(() => {
    let place = { left: 0, top: 0 }
    const isRecordOnly = ({ fromLocation: from, toLocation: to }: Move) =>
      from?.href === to.href && read(from.state) !== read(to.state)
    const stop = [
      router.subscribe("onBeforeLoad", () => {
        place = { left: window.scrollX, top: window.scrollY }
      }),
      // Роутер підписався раніше, тож місце вертається після нього в тому
      // самому такті: стрибка не видно.
      router.subscribe("onRendered", (move) => {
        if (isRecordOnly(move))
          window.scrollTo({ ...place, behavior: "instant" })
      }),
    ]
    return () => {
      for (const off of stop) off()
    }
  }, [router, read])
}

type Move = Pick<RouterEvents["onRendered"], "fromLocation" | "toLocation">

/**
 * The row of the record in its list, else the list. By the key, not by what had
 * the focus: after F5 nothing had it, and a save may have moved the row.
 */
function placeInList(object: string, key: string): HTMLElement | null {
  const within = (root: ParentNode | undefined, selector: string) => [
    ...(root?.querySelectorAll<HTMLElement>(selector) ?? []),
  ]
  const list = within(document, '[data-region="list"]').find(
    (one) => one.dataset.object === object
  )
  // Ключ — зі стану історії, тож порівнюється, а не стає частиною селектора.
  const slot = within(list, "[data-row-key]").find(
    (one) => one.dataset.rowKey === key
  )
  return (
    within(slot, '[role="row"]')[0] ?? within(list, '[role="grid"]')[0] ?? null
  )
}
