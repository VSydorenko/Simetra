import {
  useRouter,
  useRouterState,
  type AnyRouter,
} from "@tanstack/react-router"
import type { LucideIcon } from "lucide-react"
import { useEffect, useMemo, useRef } from "react"
import { useDataRuntime } from "simetra/data/react"
import {
  useCardTitle,
  useDeviceSetting,
  useNavigation,
  useRecordTitles,
  useSingularTitles,
  useUnsaved,
  type RecordTitle,
} from "simetra/ui"
import { findRoute, recordOver } from "../navigation"
import type { Frame } from "./define"
import { hrefOf, usePage } from "./hooks"
import {
  isSame,
  neighbour,
  opened,
  shownPages,
  visited,
  without,
  type RecordRef,
} from "./record-lists"

/** A record of the open or the recent ones, for a list of your own. */
export interface RecordItem {
  /** The logical name, `"<Kind>.<Name>"`. */
  readonly object: string
  readonly key: string
  /** The object in the singular. */
  readonly objectTitle: string
  readonly icon: LucideIcon | undefined
  /** The name of the record, or why there is none. */
  readonly title: RecordTitle
  /** The address of the card page. */
  readonly href: string
  /** Opens the card page. */
  readonly open: () => void
  /** Takes the record off this list; the record itself stays. */
  readonly remove: () => void
}

export interface OpenPageItem extends RecordItem {
  /** The page on the screen, or the one the user is going to. */
  readonly active: boolean
  /** Leaving the page now would lose edits; only the page on the screen has any. */
  readonly unsaved: boolean
}

const RECENT_SHOWN = 6

const idOf = ({ object, key }: RecordRef) => `${object} ${key}`

/** Адреса картки; `undefined` — застосунок такої сторінки вже не має. */
function cardAddress(router: AnyRouter, { object, key }: RecordRef) {
  const route = findRoute(router, "simetraCard", object)
  return route === undefined
    ? undefined
    : ({ to: route.fullPath, params: { id: key } } as const)
}

/** Записи пристрою, які застосунок ще має, і назви обох переліків одним читанням. */
function useRecords(frame: Frame) {
  const router = useRouter()
  const navigation = useNavigation()
  const singular = useSingularTitles()
  const [openPages, setOpenPages] = useDeviceSetting("openPages")
  const [recent, setRecent] = useDeviceSetting("recentRecords")
  // Збережене могло пережити об'єкт чи його маршрут.
  const known = useMemo(() => {
    const has = (record: RecordRef) =>
      frame.objects.has(record.object) &&
      cardAddress(router, record) !== undefined
    return { open: openPages.filter(has), recent: recent.filter(has) }
  }, [frame, router, openPages, recent])
  // Один набір на обидва переліки: різні дали б по два вигляди на об'єкт.
  const input = useMemo(() => {
    const keys = new Map<string, Set<string>>()
    for (const { object, key } of [...known.open, ...known.recent]) {
      const of = keys.get(object) ?? new Set()
      keys.set(object, of.add(key))
    }
    return [...keys].map(([object, of]) => ({ object, keys: [...of] }))
  }, [known])
  const titleOf = useRecordTitles(input)
  const itemOf = (record: RecordRef) => {
    const { object, key } = record
    const address = cardAddress(router, record)!
    const entry = frame.objects.get(object)!
    return {
      object,
      key,
      objectTitle: singular(entry),
      icon: frame.icons.get(object),
      title: titleOf(object, key),
      href: hrefOf(router, address),
      open: () => navigation.openCard(object, key, { page: true }),
    }
  }
  return { router, navigation, known, itemOf, setOpenPages, setRecent }
}

/** Показаний запис: сторінка картки чи вікно над своїм списком. */
function useShownRecord(): (RecordRef & { page: boolean }) | undefined {
  const found = useRouterState({
    select: ({ matches, location, resolvedLocation }) => {
      // Показана сторінка, а не та, куди йдуть: перехід ще можуть скасувати.
      for (const { staticData, params } of [...matches].reverse()) {
        const object = staticData?.simetraObject
        if (object === undefined) continue
        if (staticData.simetraCard !== undefined) {
          const { id } = params as { id?: string }
          return id ? `page ${object} ${id}` : ""
        }
        if (staticData.simetraList === undefined) return ""
        const { state } = resolvedLocation ?? location
        const key = recordOver(state, object)
        return key === undefined ? "" : `window ${object} ${key}`
      }
      return ""
    },
  })
  return useMemo(() => {
    const [kind, object, ...key] = found.split(" ")
    return object === undefined
      ? undefined
      : { object, key: key.join(" "), page: kind === "page" }
  }, [found])
}

/**
 * Пише відкриття: запис — у нещодавні, повну сторінку — ще й у «Відкриті».
 * Лише коли назву прочитано: набрана навмання адреса сліду не лишає. І лише раз
 * на відкриття: інакше закрите в іншій вкладці верталося б, а зміна скоупу під
 * відкритою карткою клала б запис в перелік іншої організації.
 */
function useVisits(
  frame: Frame,
  { setOpenPages, setRecent }: ReturnType<typeof useRecords>
) {
  const subject = useDataRuntime()?.subject
  const shown = useShownRecord()
  const known = shown !== undefined && frame.objects.has(shown.object)
  const title = useCardTitle(
    known ? shown.object : undefined,
    known ? shown.key : undefined
  )
  const last = useRef<string>(undefined)
  useEffect(() => {
    if (shown === undefined || subject === undefined) {
      last.current = undefined
      return
    }
    const visit = `${subject} ${String(shown.page)} ${idOf(shown)}`
    if (title === undefined || last.current === visit) return
    last.current = visit
    setRecent((records) => visited(records, shown))
    if (shown.page) setOpenPages((pages) => opened(pages, shown))
  }, [subject, shown, title, setOpenPages, setRecent])
}

/**
 * The record pages the user keeps open, in the order of opening, for a list of
 * your own; the page on the screen is always there. It also records the visits,
 * for {@link useRecentRecords} too: call it once, in a part of the frame that
 * stays on every page. Only the object and the key are kept, in this browser, for
 * the user and the selected scope; the names are read under the rights of the
 * user.
 */
export function useOpenPages(frame: Frame): readonly OpenPageItem[] {
  const records = useRecords(frame)
  const { router, navigation, known, itemOf, setOpenPages } = records
  useVisits(frame, records)
  const unsaved = useUnsaved()
  const { page, object, key } = usePage()
  const active =
    page === "card" &&
    object !== undefined &&
    key !== undefined &&
    frame.objects.has(object)
      ? { object, key }
      : undefined
  // Назва активної — з вигляду картки: у спільному читанні її ще може не бути.
  const activeTitle = useCardTitle(active?.object, active?.key)
  const pages = shownPages(known.open, active)
  return pages.map((record) => {
    const isActive = active !== undefined && isSame(record, active)
    const item = itemOf(record)
    const remove = () => setOpenPages((now) => without(now, record))
    return {
      ...item,
      title:
        isActive && !known.open.includes(record as never)
          ? activeTitle === undefined
            ? { state: "reading" }
            : { state: "named", text: activeTitle }
          : item.title,
      active: isActive,
      unsaved: isActive && unsaved,
      remove: isActive
        ? () =>
            navigation.leave(() => {
              // Сторожі вже відпустили: вдруге не питаємо.
              void router.navigate({
                ...afterClosing(router, record, neighbour(pages, record)),
                ignoreBlocker: true,
              } as never)
              remove()
            })
        : remove,
    }
  })
}

/** Куди йти з закритої сторінки: сусідня, список об'єкта, головна. */
function afterClosing(
  router: AnyRouter,
  { object }: RecordRef,
  next: RecordRef | undefined
) {
  return (
    (next && cardAddress(router, next)) ?? {
      to: findRoute(router, "simetraList", object)?.fullPath ?? "/",
    }
  )
}

/**
 * The records the user opened last, the latest first, for a list of your own.
 * One that is deleted or may not be read is left out; one whose name could not be
 * read stays and can be removed. The visits are recorded by {@link useOpenPages}.
 */
export function useRecentRecords(frame: Frame): readonly RecordItem[] {
  const { known, itemOf, setRecent } = useRecords(frame)
  return known.recent
    .map((record) => ({
      ...itemOf(record),
      remove: () => setRecent((now) => without(now, record)),
    }))
    .filter(({ title }) => !["denied", "unavailable"].includes(title.state))
    .slice(0, RECENT_SHOWN)
}
