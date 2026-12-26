import {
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
import { isSamePath, recordOver, type RecordOver } from "./navigation"

/** Where the press of a list row opens the record. */
export function openModeOf(press: {
  /** The gesture asks for the page. */
  page: boolean
  /** The screen is a phone's; asked only when the answer depends on it. */
  narrow(): boolean
  /** `openMode` of the object in the catalog. */
  declared: CatalogInterfaceObject["openMode"]
}): "page" | "window" {
  // `panel` ще не малюється, тож відкриває сторінку.
  return !press.page && press.declared === "window" && !press.narrow()
    ? "window"
    : "page"
}

// Та сама межа, за якою стилі розтягують вікно на весь екран.
const isNarrow = () => window.matchMedia("(max-width: 619.98px)").matches

/**
 * The list of a route (`children`) and the record open in a window over it. The
 * record stands in the state of the history entry, so the address stays that of
 * the list.
 */
export function RecordsOver(props: {
  entity: EntityDescriptor
  /** The path of the list route. */
  here: string
  children?: ReactNode
}): ReactElement {
  const { entity, here, children } = props
  const router = useRouter()
  const outer = useNavigation()
  useStillPage(entity.ref)
  const list = useMemo<NavigationAdapter>(() => {
    const { entry, catalog } = entryOf(entity)
    const declared = catalog.presentationById.get(entry.id)?.openMode
    return {
      ...outer,
      openCard(object, key, options) {
        const page = options?.page === true
        if (
          object !== entity.ref ||
          openModeOf({ page, narrow: isNarrow, declared }) === "page" ||
          // Людина вже йде на іншу сторінку: вікну нема над чим стояти.
          !isSamePath(router.latestLocation.pathname, here)
        )
          return outer.openCard(object, key, options)
        void router.navigate({
          to: ".",
          search: true,
          hash: true,
          state: { simetraRecord: { object, key } } satisfies RecordOver,
        } as never)
      },
    }
  }, [entity, here, outer, router])
  const key = useRouterState({
    select: ({ location, resolvedLocation }) => {
      // Доки наступна сторінка вантажиться, на екрані ще ця, з вікном.
      const shown = isSamePath(location.pathname, here)
        ? location
        : resolvedLocation
      return shown && recordOver(shown.state, entity.ref)
    },
  }) as string | undefined
  return createElement(
    Fragment,
    null,
    createElement(NavigationProvider, { adapter: list }, children),
    // Сервер стану історії не знає: розмітки це не розводить, бо вікно
    // відкриває ефект, уже після гідратації.
    key === undefined
      ? null
      : createElement(RecordWindow, { key, entity, here, id: key })
  )
}

function RecordWindow(props: {
  entity: EntityDescriptor
  here: string
  id: string
}): ReactElement {
  const { entity, here, id } = props
  const object = entity.ref
  const router = useRouter()
  const outer = useNavigation()
  // Історія відходить не одразу: друге закриття того самого запису історії
  // пішло б із самого списку.
  const closed = useRef<string | null | undefined>(null)
  return createElement(CardWindow, {
    object,
    id,
    onClose() {
      const { pathname, state } = router.latestLocation
      // Перехід уже почався, і вікно забере він: крок назад скасував би його.
      if (!isSamePath(pathname, here) || recordOver(state, object) !== id)
        return
      const { __TSR_key: at } = state
      if (closed.current === at) return
      closed.current = at
      router.history.go(-1, { ignoreBlocker: true })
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
