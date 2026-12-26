import {
  useHydrated,
  useRouter,
  useRouterState,
  type RouterEvents,
} from "@tanstack/react-router"
import {
  Fragment,
  createElement,
  useEffect,
  useMemo,
  useRef,
  type ReactElement,
  type ReactNode,
} from "react"
import type { CatalogInterfaceObject } from "simetra/model"
import {
  CardWindow,
  NavigationProvider,
  useNavigation,
  type NavigationAdapter,
} from "simetra/ui"
import { entryOf, type EntityDescriptor } from "./app"
import {
  isSamePath,
  openedFrom,
  recordOver,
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
  useStillPage(entity.ref)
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
        const { state, publicHref } = router.latestLocation
        const open = recordOver(state, object)
        if (open === key) return
        const from = open === undefined ? publicHref : openedFrom(state)
        void router.navigate({
          to: ".",
          search: true,
          hash: true,
          // Інший рядок поруч із панеллю: один «Назад» закриває її, скільки б
          // записів людина не переглянула.
          replace: open !== undefined,
          state: {
            simetraRecord: {
              object,
              key,
              ...(typeof from === "string" ? { from } : {}),
            },
          } satisfies RecordOver,
        } as never)
      },
    }),
    [entity, here, outer, router, declared]
  )
  // Сервер стану історії не знає: перший кадр сторінки має бути його розміткою.
  const isHydrated = useHydrated()
  const opened = useRouterState({
    select: ({ location, resolvedLocation }) => {
      // Доки наступна сторінка вантажиться, на екрані ще ця, з вікном.
      const shown = isSamePath(location.pathname, here)
        ? location
        : resolvedLocation
      return shown && recordOver(shown.state, entity.ref)
    },
  }) as string | undefined
  const key = isHydrated ? opened : undefined
  return createElement(
    Fragment,
    null,
    createElement(NavigationProvider, { adapter: list }, props.list(key)),
    key === undefined
      ? null
      : createElement(RecordWindow, {
          entity,
          here,
          id: key,
          view: declared === "panel" ? "panel" : "window",
        })
  )
}

function RecordWindow(props: {
  entity: EntityDescriptor
  here: string
  id: string
  view: "window" | "panel"
}): ReactElement {
  const { entity, here, id, view } = props
  const object = entity.ref
  const router = useRouter()
  const outer = useNavigation()
  // Історія відходить не одразу: друге закриття того самого запису історії
  // пішло б із самого списку.
  const closed = useRef<string | null | undefined>(null)
  return createElement(CardWindow, {
    object,
    id,
    view,
    onClose() {
      const { pathname, state, publicHref } = router.latestLocation
      // Перехід уже почався, і вікно забере він: крок назад скасував би його.
      if (!isSamePath(pathname, here) || recordOver(state, object) !== id)
        return
      const { __TSR_key: at } = state
      if (closed.current === at) return
      closed.current = at
      const from = openedFrom(state)
      if (from === undefined || from === publicHref)
        return router.history.go(-1, { ignoreBlocker: true })
      // Список шукали чи відбирали поруч із записом: крок назад забрав би це.
      void router.navigate({
        to: ".",
        search: true,
        hash: true,
        state: {},
        replace: true,
        ignoreBlocker: true,
      } as never)
    },
    onOpenPage: () => outer.openCard(object, id, { replace: true }),
    finalFocus: () => placeInList(object, id),
  })
}

/**
 * Keeps the page where it is when only the record over the list comes or goes:
 * the router takes the page to the top after every transition, and «Back» and
 * «Forward» cannot tell it not to.
 */
function useStillPage(object: string): void {
  const router = useRouter()
  useEffect(() => {
    let place = { left: 0, top: 0 }
    const isRecordOnly = ({ fromLocation: from, toLocation: to }: Move) =>
      from?.href === to.href &&
      recordOver(from.state, object) !== recordOver(to.state, object)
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
  }, [router, object])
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
