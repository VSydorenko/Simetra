import {
  useRouter,
  useRouterState,
  type AnyRouter,
} from "@tanstack/react-router"
import { ChartColumn, type LucideIcon } from "lucide-react"
import { useEffect, useMemo, useRef } from "react"
import { useCanEach, useCloseReport, useDataRuntime } from "simetra/data/react"
import {
  useCardTitle,
  useDeviceSetting,
  usePeriodLabel,
  useNavigation,
  useRecordTitles,
  useSingularTitles,
  useTexts,
  useUnsaved,
  type RecordTitle,
} from "simetra/ui"
import { findRoute, listBehind, recordOver } from "../navigation"
import { viewOf } from "../report-page"
import type { Frame } from "./define"
import { hrefOf, titleText, usePage } from "./hooks"
import {
  isSame,
  neighbour,
  opened,
  shownPages,
  visited,
  without,
  type OpenPage,
  type RecordRef,
} from "./record-lists"

/** A record of the open or the recent ones, or an open report, for a list of your own. */
export interface RecordItem {
  /** The logical name, `"<Kind>.<Name>"`. */
  readonly object: string
  readonly key: string
  /** The object in the singular; of a report, the word for a report. */
  readonly objectTitle: string
  readonly icon: LucideIcon | undefined
  /** The name of the record, or why there is none. */
  readonly title: RecordTitle
  /** All of the name, when `title` leaves a part of it out. */
  readonly fullTitle?: string | undefined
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

export type PaletteRecord = Omit<RecordItem, "remove">

const RECENT_SHOWN = 6

const idOf = ({ object, key }: RecordRef) => `${object} ${key}`

/** Адреса картки чи звіту; `undefined` — застосунок такої сторінки вже не має. */
function pageAddress(router: AnyRouter, { object, key }: RecordRef) {
  const report = findRoute(router, "simetraReport", object)
  if (report !== undefined)
    return { to: report.fullPath, search: { view: key } } as const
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
    const has = ({ object, key }: RecordRef) =>
      (frame.objects.has(object) || frame.reports.has(object)) &&
      pageAddress(router, { object, key }) !== undefined
    return { open: openPages.filter(has), recent: recent.filter(has) }
  }, [frame, router, openPages, recent])
  // Один набір на обидва переліки: різні дали б по два вигляди на об'єкт.
  const input = useMemo(() => {
    const keys = new Map<string, Set<string>>()
    for (const { object, key } of [...known.open, ...known.recent]) {
      if (frame.reports.has(object)) continue
      const of = keys.get(object) ?? new Set()
      keys.set(object, of.add(key))
    }
    return [...keys].map(([object, of]) => ({ object, keys: [...of] }))
  }, [frame, known])
  const reportOf = useReportItems(frame, known.open)
  const titleOf = useRecordTitles(input)
  const itemOf = (record: RecordRef) => {
    const { object, key } = record
    const address = pageAddress(router, record)!
    const href = hrefOf(router, address)
    const report = reportOf(record)
    if (report !== undefined)
      return {
        ...{ object, key, href, ...report },
        open: () => void router.navigate(address as never),
      }
    const entry = frame.objects.get(object)!
    return {
      object,
      key,
      objectTitle: singular(entry),
      icon: frame.icons.get(object),
      title: titleOf(object, key),
      href,
      open: () => navigation.openCard(object, key, { page: true }),
    }
  }
  return { router, navigation, known, itemOf, setOpenPages, setRecent }
}

/**
 * Рядок відкритого звіту: назва звіту, а коли його відкрито кілька разів — ще й
 * варіант. Назви — з каталогу, тож читати нічого не треба.
 */
function useReportItems(frame: Frame, open: readonly OpenPage[]) {
  const { title, message } = useTexts()
  const periodOf = usePeriodLabel()
  const objects = [...new Set(open.map(({ object }) => object))].filter((one) =>
    frame.reports.has(one)
  )
  const answers = useCanEach(
    "use",
    objects.map((object) => ({ object }))
  )
  return ({ object, key }: RecordRef) => {
    const entry = frame.reports.get(object)
    if (entry === undefined) return undefined
    const path = `catalog.${object}`
    const name = title(path, entry.title, entry.name)
    const same = open.filter((one) => one.object === object)
    const chosen = same.find((one) => one.key === key)?.settings?.variant
    const variant =
      entry.variants.find(({ id }) => id === chosen) ?? entry.variants[0]
    const chosenOf = ({ settings }: OpenPage) =>
      settings?.variant ?? entry.variants[0]?.id
    const label =
      variant && title(`${path}.${variant.name}`, variant.title, variant.name)
    const period = periodOf(
      same.find((one) => one.key === key)?.settings?.period ??
        variant?.period ?? { from: null, to: null }
    )
    // Першим — те, чим рядки різняться: хвіст вузького меню обрізає.
    const isTwin =
      same.filter((one) => chosenOf(one) === variant?.id).length > 1
    const text =
      same.length < 2 || label === undefined
        ? name
        : isTwin
          ? `${period.short} · ${label}`
          : `${label} · ${name}`
    const denied = answers[objects.indexOf(object)] === "denied"
    return {
      objectTitle: message("report.one"),
      icon: ChartColumn,
      title: (denied
        ? { state: "denied" }
        : { state: "named", text }) as RecordTitle,
      fullTitle:
        denied || text === name || label === undefined
          ? undefined
          : `${name} · ${label} · ${period.full}`,
    }
  }
}

type ShownRecord = RecordRef & { page: boolean }

/** Показаний запис: сторінка картки чи вікно над своїм списком. */
function useShownRecord(): ShownRecord | undefined {
  const found = useRouterState({
    select: ({ matches, location, resolvedLocation }) => {
      // Показана сторінка, а не та, куди йдуть: перехід ще можуть скасувати.
      for (const { staticData, params, search } of [...matches].reverse()) {
        const object = staticData?.simetraObject
        if (object === undefined) continue
        if (staticData.simetraCard !== undefined) {
          const { id } = params as { id?: string }
          return id ? `page ${object} ${id}` : ""
        }
        if (staticData.simetraReport !== undefined) {
          const view = viewOf(search)
          return view === undefined ? "" : `page ${object} ${view}`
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
  shown: ShownRecord | undefined,
  { setOpenPages, setRecent }: ReturnType<typeof useRecords>
) {
  const subject = useDataRuntime()?.subject
  const known = shown !== undefined && frame.objects.has(shown.object)
  const title = titleText(
    useCardTitle(
      known ? shown.object : undefined,
      known ? shown.key : undefined
    )
  )
  const last = useRef<string>(undefined)
  useEffect(() => {
    // Звіт пише себе сам, а картку після нього відкрито знову.
    if (shown === undefined || subject === undefined || !known) {
      last.current = undefined
      return
    }
    const visit = `${subject} ${String(shown.page)} ${idOf(shown)}`
    if (title === undefined || last.current === visit) return
    last.current = visit
    setRecent((records) => visited(records, shown))
    if (shown.page) setOpenPages((pages) => opened(pages, shown))
  }, [subject, shown, known, title, setOpenPages, setRecent])
}

/**
 * Звіт, якого в переліку вже немає, закрито — тут, в іншій вкладці чи за межею
 * переліку: його числа й запит далі не живуть. Показаний — доки з нього не пішли.
 */
function useClosedReports(
  frame: Frame,
  open: readonly RecordRef[],
  active: RecordRef | undefined
) {
  const close = useCloseReport()
  const before = useRef<readonly RecordRef[]>([])
  useEffect(() => {
    const now = shownPages(open, active).filter(({ object }) =>
      frame.reports.has(object)
    )
    for (const one of before.current)
      if (!now.some((other) => isSame(one, other)))
        close(frame.reports.get(one.object)!.id, one.key)
    before.current = now
  }, [frame, open, active, close])
}

/** Відкриті сторінки для читання: відвідувань не пише, тож кликати можна будь-де. */
function useOpenRecords(frame: Frame) {
  const records = useRecords(frame)
  const { page, object, key } = usePage()
  const active =
    object !== undefined &&
    key !== undefined &&
    (page === "card" ? frame.objects : frame.reports).has(object)
      ? { object, key }
      : undefined
  return { ...records, active, pages: shownPages(records.known.open, active) }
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
  const records = useOpenRecords(frame)
  const { router, navigation, active, pages, itemOf, setOpenPages } = records
  const shown = useShownRecord()
  useVisits(frame, shown, records)
  useClosedReports(frame, records.known.open, active)
  const unsaved = useUnsaved()
  // Картка читає свій запис сама: у спільному читанні його може ще не бути, а
  // на перезавантаженій сторінці воно приходить пізніше.
  const isCard = active !== undefined && frame.objects.has(active.object)
  const ownTitle = useCardTitle(
    isCard ? active.object : undefined,
    isCard ? active.key : undefined
  )
  // Людина вже пішла зі старої сторінки, а нова ще вантажиться.
  const moving =
    active !== undefined &&
    !(shown?.page === true && isSame(shown, active)) &&
    shown !== undefined
  return pages.map((record) => {
    const isActive = active !== undefined && isSame(record, active)
    const item = itemOf(record)
    const remove = () => setOpenPages((now) => without(now, record))
    const close = () => {
      closeInto(router, record, neighbour(pages, record))
      remove()
    }
    return {
      ...item,
      title:
        isActive && ownTitle !== undefined && item.title.state !== "denied"
          ? ownTitle
          : item.title,
      active: isActive,
      // Правки — на показаній сторінці, а не на тій, куди йдуть.
      unsaved: unsaved && shown?.page === true && isSame(record, shown),
      remove: !isActive
        ? remove
        : // Про сторінку, з якої вже йдуть, людина відповіла: вдруге не питаємо.
          moving
          ? close
          : () => navigation.leave(close),
    }
  })
}

/**
 * Перехід із закритої сторінки: сусідня, список, як його залишено, головна.
 * Сторожі вже відпустили, тож блокувальник повз.
 */
function closeInto(
  router: AnyRouter,
  { object }: RecordRef,
  next: RecordRef | undefined
): void {
  const past = { ignoreBlocker: true }
  const address = next && pageAddress(router, next)
  if (address !== undefined) {
    const state = listBehind(router, next!.object)
    void router.navigate({ ...address, state, ...past } as never)
    return
  }
  const behind = listBehind(router, object).simetraList
  if (behind !== undefined) {
    router.history.push(behind.href, undefined, past)
    return
  }
  const to = findRoute(router, "simetraList", object)?.fullPath ?? "/"
  void router.navigate({ to, ...past } as never)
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

/**
 * Обидва переліки для палітри, без показаної сторінки: спершу останні за
 * використанням. Запис, який є у «Відкритих», серед нещодавніх не повторюється.
 */
export function usePaletteRecords(frame: Frame): {
  readonly openPages: readonly PaletteRecord[]
  readonly recent: readonly PaletteRecord[]
} {
  const { known, active, pages, itemOf } = useOpenRecords(frame)
  return {
    openPages: known.open
      .filter((page) => active === undefined || !isSame(page, active))
      .sort((a, b) => b.used - a.used)
      .map(itemOf),
    recent: known.recent
      .filter((record) => !pages.some((page) => isSame(page, record)))
      .map(itemOf),
  }
}
