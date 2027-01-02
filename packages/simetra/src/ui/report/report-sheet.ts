import { Copy, Minus, Plus } from "lucide-react"
import {
  createElement,
  Fragment,
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
} from "react"
import { reportKeyLevels } from "simetra/model"
import { withoutGroups } from "simetra/ui/model"
import { useTextOptions, useTexts } from "../messages"
import { useSheetScroll } from "../list/sheet-place"
import { useSheetWindow } from "../list/sheet-window"
import { useNavigation } from "../navigation"
import { Button } from "../primitives/button"
import { MenuAt } from "../primitives/menu"
import { useReturnFocus } from "../return-focus"
import { useCellText } from "../result/result-cell"
import type { ResultTarget } from "../result/types"
import type {
  SheetCell,
  SheetMenuItem,
  SheetPart,
  SheetPlace,
  SheetPress,
  SheetRow,
  SheetView,
} from "./types"

/*
 * Аркуш звіту: частини одна під одною в одній прокрутці. Рядків і чисел ніде не
 * запам'ятовує: хост, що втратив право, прибирає їх тим самим рендером. Пам'ятає
 * лише ключі — згорнуті групи й поточну клітинку.
 */

export interface ReportSheetProps {
  /** The accessible name: the title of the report. */
  readonly label: string
  /** What the numbers were formed with: the period, the filters. */
  readonly about: readonly {
    readonly id: string
    readonly label: string
    readonly value: ReactNode
  }[]
  readonly parts: readonly SheetPart[]
  readonly view: SheetView
  /**
   * `previous` — the settings have changed since; `running` — the next result
   * is on the way. The numbers stay in both.
   */
  readonly state: "ready" | "previous" | "running"
  /** What narrows the numbers of one part alone; stands by its name. */
  aboutPart?(this: void, part: SheetPart): ReactNode
  /** Where the sheet opens: what `onPlace` gave the last time for these numbers. */
  readonly place?: SheetPlace | undefined
  /** The person collapsed a group or scrolled; called often, so render nothing. */
  onPlace?(place: SheetPlace): void
  /**
   * Forms the report from the band over the previous numbers. Without it the
   * report cannot be formed now, and the band only says whose numbers they are.
   */
  readonly onForm?: (() => void) | undefined
  /**
   * The actions with a cell, asked when its menu opens; «Copy» stands under them.
   * A press on a number opens the menu, a second one at once runs the first
   * action. Without it a press on a number does nothing.
   */
  menuOf?(press: SheetPress): readonly SheetMenuItem[]
}

/** Місце клітинки: ключі, а не номери, тож нові рядки його не зсувають. */
interface Place {
  readonly part: string
  readonly row: string
  readonly column: number
}

/** Що сказало відкриття меню. */
interface CellMenu {
  readonly place: Place
  readonly items: readonly SheetMenuItem[]
  readonly label: string
}

/** The measure of a column with the names over it: «January · Quantity». */
export const columnTitle = ({ over, title }: SheetPart["columns"][number]) =>
  over === "" ? title : `${over} · ${title}`

/** Поза HTTPS буфера немає; `Ctrl+C` там діє й далі. */
const clipboardOf = () => navigator.clipboard as Clipboard | undefined

const collapseKey = (part: string, row: string) => `${part} ${row}`

/** Рядки поза згорнутими групами. */
function shownRows(
  part: SheetPart,
  closed: ReadonlySet<string>
): readonly SheetRow[] {
  const shown: SheetRow[] = []
  // Рівень згорнутого рядка: усе глибше за нього — його нащадки.
  let level = Infinity
  for (const row of part.rows) {
    // Підсумок частини нащадком не є, хоч і стоїть після останньої групи.
    if (row.level > level) continue
    level =
      row.level > 0 && closed.has(collapseKey(part.key, row.key))
        ? row.level
        : Infinity
    shown.push(row)
  }
  return shown
}

/**
 * The result of a report: every part a table of its own, one under another in
 * one scroll area. It reads, sorts and sums nothing. A group collapses on the
 * client, `1 2 3` over a part opens its levels, and the arrow keys walk the
 * cells. Needs `simetra/ui/styles.css` and, when a group opens a record, a
 * `NavigationProvider`.
 */
export function ReportSheet(props: ReportSheetProps): ReactElement {
  const { parts, view, state, onForm } = props
  const { message } = useTexts()
  const [closed, setClosed] = useState<ReadonlySet<string>>(
    () => props.place?.closed ?? new Set()
  )
  const [active, setActive] = useState<Place | undefined>()
  // Станом, а не лише посиланням: ефекти таблиць ідуть раніше, ніж React ставить
  // посилання на область над ними, і без нового кадру прокрутки не чули б.
  const [area, setArea] = useState<HTMLDivElement | null>(null)
  const shown = useMemo(
    () => parts.map((part) => shownRows(part, closed)),
    [parts, closed]
  )
  // Останнє сказане: згорнута група не скидає прокрутки, а прокрутка — груп.
  const place = useRef<SheetPlace>(props.place ?? { closed, top: 0, left: 0 })
  const { onPlace } = props
  const tell = (part: Partial<SheetPlace>) => {
    place.current = { ...place.current, ...part }
    onPlace?.(place.current)
  }
  useSheetScroll(area, props.place, tell)
  useLayoutEffect(() => {
    if (place.current.closed !== closed) tell({ closed })
  }, [closed])
  const nameColumns = (part: SheetPart) => part.corner.length

  const toggle = (part: SheetPart, row: SheetRow) =>
    setClosed((now) => {
      const next = new Set(now)
      const key = collapseKey(part.key, row.key)
      if (!next.delete(key)) next.add(key)
      return next
    })
  // Сталий: із новим на кожен рендер стрілка малювала б наново всі рядки.
  const onToggle = useCallback((part: SheetPart, row: SheetRow) => {
    toggle(part, row)
    // Після миші стрілки діють далі: фокус — на назві групи.
    const place = { part: part.key, row: row.key, column: 0 }
    setActive(place)
    wanted.current = place
  }, [])
  const openLevels = (part: SheetPart, levels: number) =>
    setClosed((now) => {
      const next = new Set(now)
      for (const row of part.rows) {
        const key = collapseKey(part.key, row.key)
        if (row.level >= levels && !row.isLeaf) next.add(key)
        else next.delete(key)
      }
      return next
    })

  const exists = ({ part, row, column }: Place) => {
    const at = parts.findIndex(({ key }) => key === part)
    return (
      at >= 0 &&
      column <= lastColumn(parts[at]!) &&
      shown[at]!.some(({ key }) => key === row)
    )
  }
  // Рядок, до якого йдуть стрілки, може ще не стояти в DOM: прокрутка його
  // домалює, а фокус переходить тоді.
  const wanted = useRef<Place | undefined>(undefined)
  const scrollers = useRef(new Map<string, (index: number) => void>())
  const cellAt = (place: Place) =>
    [...(area?.querySelectorAll<HTMLElement>("[data-place]") ?? [])].find(
      (cell) => cell.dataset.place === placeKey(place)
    )
  useLayoutEffect(() => {
    if (wanted.current === undefined) return
    // Людина вже деінде, або клітинки більше немає: забирати фокус згодом не можна.
    const on = document.activeElement
    const isHere = on === null || on === document.body || area?.contains(on)
    if (isHere !== true || !exists(wanted.current)) {
      wanted.current = undefined
      return
    }
    const cell = cellAt(wanted.current)
    if (cell === undefined) return
    wanted.current = undefined
    cell.focus()
  })
  const lastColumn = (part: SheetPart) =>
    nameColumns(part) + part.columns.length - 1
  const go = (at: number, index: number, column: number) => {
    const part = parts[at]!
    const place = { part: part.key, row: shown[at]![index]!.key, column }
    setActive(place)
    const cell = cellAt(place)
    if (cell !== undefined) return cell.focus()
    wanted.current = place
    scrollers.current.get(part.key)?.(index)
  }

  const first = parts.findIndex((_, i) => shown[i]!.length > 0)
  // Поточна клітинка могла зникнути зі згорнутою групою чи новим результатом.
  const current = (): { at: number; index: number; column: number } => {
    const at = parts.findIndex(({ key }) => key === active?.part)
    const index = shown[at]?.findIndex(({ key }) => key === active?.row) ?? -1
    return index < 0
      ? { at: first, index: 0, column: 0 }
      : {
          at,
          index,
          column: Math.min(active!.column, lastColumn(parts[at]!)),
        }
  }
  const tabStop = first < 0 ? undefined : current()

  const options = useTextOptions()
  const cellText = useCellText()
  /** Назва рядка: кілька його полів — через кому. */
  const nameText = ({ groups }: SheetRow, places: readonly number[]) =>
    namesText(groups, places, cellText)
  const { menuOf } = props
  /**
   * Клітинка меню; `open: false` — меню ще зникає, і дії його про неї. Пункти й
   * підпис складає відкриття: вони про число, яке людина натиснула.
   */
  const [menu, setMenu] = useState<{
    about: CellMenu
    open: boolean
  }>()
  const pressOf = (place: Place): SheetPress | undefined => {
    const part = parts.find(({ key }) => key === place.part)
    const row = part?.rows.find(({ key }) => key === place.row)
    if (part === undefined || row === undefined) return undefined
    const names = nameColumns(part)
    if (place.column >= names) {
      const column = place.column - names
      const over = part.columns[column]!
      return {
        ...{ part, row, column, path: [...row.path, ...over.path] },
        ...{ cell: row.cells[column], fields: [] },
      }
    }
    const shown = row.names[place.column] ?? []
    const about = { part, row, column: undefined }
    if (row.level === 0)
      return { ...about, path: [], fields: [], cell: undefined }
    // Колонка групи, до якої рядок не дійшов, порожня.
    const [first] = shown
    if (first === undefined) return undefined
    // Назва — цілого рядка: умови беруть з усіх його полів, хоч натиснуто одне.
    let start = 0
    for (const { length } of reportKeyLevels(row.path)) {
      const end = start + length
      if (first < end)
        return {
          ...{ ...about, path: row.path.slice(0, end) },
          fields:
            names === 1 ? Array.from({ length }, (_, i) => start + i) : [first],
          cell: row.groups[first],
        }
      start = end
    }
    return undefined
  }
  /** Число — без роздільників тисяч: інакше таблиця його числом не прочитає. */
  const copyOf = (place: Place, { cell, column, row }: SheetPress): string => {
    if (cell === undefined) return message("result.total")
    if (column === undefined)
      return nameText(row, row.names[place.column] ?? [])
    const text = cellText(cell)
    return cell.type === "text" ? withoutGroups(text, options) : text
  }
  const itemsOf = (place: Place): readonly SheetMenuItem[] => {
    const press = pressOf(place)
    if (menuOf === undefined || press === undefined) return []
    const items = menuOf(press)
    const clipboard = clipboardOf()
    return clipboard === undefined
      ? items
      : [
          ...items,
          {
            ...{ id: "copy", label: message("action.copy"), icon: Copy },
            starts: items.length > 0,
            onSelect: () =>
              void clipboard.writeText(copyOf(place, press)).catch(() => {}),
          },
        ]
  }
  const menuPlace = menu?.about.place
  // Новий результат забирає меню старого: числа, про яке воно, на екрані немає.
  useLayoutEffect(
    () => setMenu((now) => (now?.open ? { ...now, open: false } : now)),
    [parts]
  )
  const labelOf = (place: Place, press: SheetPress): string => {
    const { part, row, column, cell } = press
    if (column === undefined) return copyOf(place, press)
    const text = cell === undefined ? message("result.total") : cellText(cell)
    // Нижній аркуш телефона накриває натиснутий рядок: чиє число, каже підпис.
    const name =
      row.level === 0 ? message("result.total") : nameText(row, row.own)
    return `${name} · ${columnTitle(part.columns[column]!)}: ${text}`
  }
  const openMenu = (place: Place): boolean => {
    const press = pressOf(place)
    const items = itemsOf(place)
    if (press === undefined || items.length === 0) return false
    setActive(place)
    setMenu({
      about: { place, items, label: labelOf(place, press) },
      open: true,
    })
    return true
  }
  // Лише дивиться: меню питає місце на кожен крок прокрутки під ним.
  const menuCell = () => (menuPlace && cellAt(menuPlace)) ?? area
  /** Клітинка, до якої вертається фокус, коли меню віддасть його області. */
  const returning = useRef<Place | undefined>(undefined)
  const afterMenu = () => {
    const cell = menuPlace && cellAt(menuPlace)
    // Клітинку, що поїхала за вікно, домальовує прокрутка, а вона чекає фокусу в
    // аркуші: доки він у меню, людина «деінде».
    if (cell === undefined) returning.current = menuPlace
    return cell ?? area
  }
  const cellOf = (event: { target: EventTarget }) =>
    (event.target as HTMLElement).closest<HTMLElement>("[data-place]")
  const pressedAt = (event: { target: EventTarget }) => {
    const key = cellOf(event)?.dataset.place
    return key === undefined ? undefined : placeOf(key)
  }
  /**
   * Чи відкриє натиск меню. Те саме питає наведення: підкреслення не обіцяє дії,
   * якої немає. Де значення немає, натискати нічого; меню рядка там дають права
   * кнопка й `Enter`.
   */
  const isPressable = (place: Place): boolean => {
    const press = pressOf(place)
    return (
      press !== undefined &&
      press.cell?.type !== "missing" &&
      menuOf !== undefined &&
      // «Копіювати» є в кожному меню, тож пунктів питаємо лише без нього: серед них
      // код застосунку, а він діє на відкриття меню, не на рух миші.
      (clipboardOf() !== undefined || itemsOf(place).length > 0)
    )
  }
  // Позначку ставимо на саму клітинку, а не через стан: наведення не малює рядків,
  // а меню питають лише про клітинку під вказівником.
  const hovered = useRef<HTMLElement | null>(null)
  const mark = (cell: HTMLElement | null) => {
    hovered.current?.removeAttribute("data-pressable")
    hovered.current = cell
    if (cell !== null && isPressable(placeOf(cell.dataset.place!)))
      cell.setAttribute("data-pressable", "")
  }
  const onMouseOver = (event: MouseEvent) => {
    const cell = cellOf(event)
    if (cell !== hovered.current) mark(cell)
  }
  // Новий результат під нерухомим вказівником: клітинка та сама, а меню вже інше.
  useLayoutEffect(() => {
    const cell = hovered.current
    mark(cell?.isConnected === true ? cell : null)
  }, [parts])
  const onClick = (event: MouseEvent) => {
    const place = pressedAt(event)
    // Кнопка в клітинці — назва, що відкриває картку, чи згортання.
    if (
      place === undefined ||
      (event.target as HTMLElement).closest("button") !== null
    )
      return
    if (!isPressable(place)) return
    if (event.detail > 1) {
      if (event.detail > 2) return
      // Перший натиск меню вже відкрив, другий вибирає в ньому перше.
      const [first] = itemsOf(place)
      setMenu((now) => now && { ...now, open: false })
      if (first !== undefined && "onSelect" in first && first.disabled !== true)
        first.onSelect()
      return
    }
    // Людина виділила текст мишею, а не натиснула.
    if (window.getSelection()?.isCollapsed === false) return
    openMenu(place)
  }
  const onContextMenu = (event: MouseEvent) => {
    const place = pressedAt(event)
    if (place !== undefined && openMenu(place)) event.preventDefault()
  }
  const onCopy = (event: ClipboardEvent) => {
    if (window.getSelection()?.isCollapsed === false) return
    const place = pressedAt(event)
    const press = place && pressOf(place)
    if (press === undefined) return
    event.clipboardData.setData("text/plain", copyOf(place!, press))
    event.preventDefault()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const target = event.target as HTMLElement
    const inCell = target.closest("[data-place]") !== null
    if (!inCell && target !== area) return
    if (first < 0 || event.ctrlKey || event.metaKey || event.altKey) return
    const { at, index, column } = current()
    const part = parts[at]!
    const row = shown[at]![index]!
    const names = nameColumns(part)
    const last = lastColumn(part)
    const isOpen = !closed.has(collapseKey(part.key, row.key))
    const isGroup = row.level > 0 && !row.isLeaf && column < names
    const vertical = (step: 1 | -1) => {
      const next = index + step
      if (shown[at]![next] !== undefined) return go(at, next, column)
      // Далі — сусідня частина, у якій є рядки.
      for (let i = at + step; i >= 0 && i < parts.length; i += step) {
        const count = shown[i]!.length
        if (count > 0)
          return go(
            i,
            step > 0 ? 0 : count - 1,
            Math.min(column, lastColumn(parts[i]!))
          )
      }
    }
    const left = () => {
      if (isGroup && isOpen) return toggle(part, row)
      if (column > 0) return go(at, index, column - 1)
      // З листка — до його групи.
      for (let i = index - 1; i >= 0; i--)
        if (row.level > 1 && shown[at]![i]!.level === row.level - 1)
          return go(at, i, 0)
    }
    const right = () => {
      if (isGroup && !isOpen) return toggle(part, row)
      if (column < last) go(at, index, column + 1)
    }
    const act: Record<string, (() => void) | undefined> = {
      ArrowDown: () => vertical(1),
      ArrowUp: () => vertical(-1),
      ArrowLeft: left,
      ArrowRight: right,
      Home: () => go(at, index, 0),
      End: () => go(at, index, last),
      Enter: () => {
        const place = { part: part.key, row: row.key, column }
        const card = cellAt(place)?.querySelector("button")
        if (card) card.click()
        else openMenu(place)
      },
    }
    if (act[event.key] === undefined) return
    event.preventDefault()
    // З самої області фокус спершу стає на клітинку.
    if (inCell) act[event.key]!()
    else go(at, index, column)
  }

  // Рядок із фокусом поїхав за вікно або зник: клавіші діють далі з області.
  const keepFocus = useReturnFocus(() => () => [area])
  const onFocus = (event: FocusEvent) => {
    keepFocus(event)
    const place = returning.current
    if (place === undefined || event.target !== area) return
    returning.current = undefined
    const at = parts.findIndex(({ key }) => key === place.part)
    const index = shown[at]?.findIndex(({ key }) => key === place.row) ?? -1
    if (index >= 0) go(at, index, place.column)
  }

  const isBlank = parts.every(({ isEmpty }) => isEmpty)
  return createElement(
    "div",
    {
      className: "simetra-sheet",
      "data-palette": view.palette,
      "data-state": state,
      "data-region": "report-sheet",
    },
    createElement(
      "div",
      { className: "simetra-sheet__busy", role: "status" },
      state === "running"
        ? createElement(
            "span",
            { className: "simetra-hidden-text" },
            message("report.forming")
          )
        : null
    ),
    createElement(
      "div",
      {
        ref: setArea,
        className: "simetra-sheet__area",
        role: "group",
        "aria-label": props.label,
        "aria-busy": state === "running" || undefined,
        "data-scroll": "sheet",
        tabIndex: 0,
        ...{ onKeyDown, onFocus, onClick, onContextMenu, onCopy },
        ...{ onMouseOver, onMouseLeave: () => mark(null) },
      },
      state !== "previous"
        ? null
        : createElement(
            "div",
            {
              className: "simetra-sheet__band",
              role: "status",
              "data-band": "",
            },
            createElement(
              "span",
              null,
              message(onForm ? "report.changed" : "report.previousHere")
            ),
            onForm &&
              createElement(
                Button,
                { variant: "primary", onClick: () => onForm() },
                message("report.form")
              )
          ),
      createElement(
        "dl",
        { className: "simetra-sheet__about" },
        props.about.map(({ id, label, value }) =>
          createElement(
            "div",
            { key: id, "data-about": id },
            createElement("dt", null, label),
            createElement("dd", null, value)
          )
        )
      ),
      isBlank
        ? createElement(
            "div",
            { className: "simetra-sheet__blank" },
            createElement("h2", null, message("report.empty")),
            createElement("p", null, message("report.emptyHint"))
          )
        : createElement(
            "div",
            { className: "simetra-sheet__parts" },
            parts.map((part, at) =>
              createElement(PartTable, {
                key: part.key,
                part,
                label: part.name ?? props.label,
                about: props.aboutPart?.(part),
                rows: shown[at]!,
                names: nameColumns(part),
                area,
                closed,
                hasStripes: view.palette === "none" && view.stripes !== false,
                tabStop:
                  tabStop?.at === at
                    ? placeKey({
                        part: part.key,
                        row: shown[at]![tabStop.index]!.key,
                        column: tabStop.column,
                      })
                    : undefined,
                onScroller: (scroll) =>
                  void (scroll === undefined
                    ? scrollers.current.delete(part.key)
                    : scrollers.current.set(part.key, scroll)),
                onActive: setActive,
                onToggle,
                onLevels: (levels) => openLevels(part, levels),
              })
            )
          )
    ),
    createElement(MenuAt<CellMenu>, {
      of: menu?.about,
      open: menu?.open === true,
      label: menu?.about.label ?? "",
      itemsOf: ({ items }) => items,
      anchor: menuCell,
      finalFocus: afterMenu,
      onOpenChange: (open) => setMenu((now) => now && { ...now, open }),
    })
  )
}

const placeKey = ({ part, row, column }: Place) => `${part} ${column} ${row}`
/** Назад із `placeKey`: у ключі частини пробілів немає, у ключі рядка бувають. */
function placeOf(key: string): Place {
  const [part = "", column = "", ...row] = key.split(" ")
  return { part, row: row.join(" "), column: Number(column) }
}

interface PartTableProps {
  part: SheetPart
  label: string
  about: ReactNode
  rows: readonly SheetRow[]
  names: number
  area: HTMLDivElement | null
  closed: ReadonlySet<string>
  /** The look asks for stripes; a part with groups has none all the same. */
  hasStripes: boolean
  tabStop: string | undefined
  onScroller(scroll: ((index: number) => void) | undefined): void
  onActive(place: Place): void
  onToggle(part: SheetPart, row: SheetRow): void
  onLevels(levels: number): void
}

function PartTable(props: PartTableProps): ReactElement {
  const { part, rows, names, area, closed } = props
  const { message } = useTexts()
  // Прокрутка малює лише цю таблицю, тож фокус рядка, що поїхав за вікно,
  // повертає вона сама, а не аркуш над нею.
  const onFocus = useReturnFocus(() => () => [area])
  const { head, body, items, before, after, scrollTo } = useSheetWindow(
    area,
    rows
  )
  const { onScroller } = props
  useLayoutEffect(() => {
    onScroller(scrollTo)
    return () => onScroller(undefined)
  })
  // У порожній частині згортати нічого, тож і поля немає.
  const gutter = part.depth > 1 && !part.isEmpty
  const width = (gutter ? 1 : 0) + names + part.columns.length
  /** Що стоїть над таблицею: своя назва, показник і відбір, який діє лише тут. */
  const caption: readonly ReactNode[] = [
    part.title && createElement("strong", null, part.title),
    part.onlyMeasure,
    props.about,
  ].filter((one) => one !== undefined && one !== null && one !== "")
  /** Рядок зі словами на місці чисел: під назвами й числами, а не під рівнями. */
  const words = (key: "report.empty" | "report.noRowPasses") =>
    createElement(
      "tr",
      null,
      gutter
        ? createElement("td", { className: "simetra-sheet__gutter" })
        : null,
      createElement(
        "td",
        {
          colSpan: names + part.columns.length,
          className: "simetra-sheet__none",
        },
        message(key)
      )
    )
  const spacer = (height: number, key: string) =>
    height <= 0
      ? null
      : createElement(
          "tr",
          { key, "aria-hidden": true, className: "simetra-sheet__spacer" },
          createElement("td", {
            colSpan: width,
            style: { height },
          })
        )
  const measureRows = Math.max(part.head.length, 1)
  const isStriped = props.hasStripes && part.depth === 1
  // Підсумок згори — не рядок даних: смуги рахують від першого з них.
  const firstRow = rows[0]?.level === 0 ? 1 : 0
  const stop = props.tabStop === undefined ? undefined : placeOf(props.tabStop)
  return createElement(
    "table",
    {
      className: "simetra-sheet__part",
      role: gutter ? "treegrid" : "grid",
      "aria-label": props.label,
      // У DOM лише вікно рядків, тож число каже сама таблиця.
      "aria-rowcount": rows.length + measureRows,
      "data-part": part.key,
      // Відступ глибокої групи назву не вкорочує: колонка ширша на нього.
      style: { "--sheet-steps": names === 1 ? part.depth - 1 : 0 } as object,
      "data-table": part.isTable ? "" : undefined,
      "data-empty": part.isEmpty ? "" : undefined,
      onFocus,
    },
    // Список без своєї назви заголовка не має: його поля називає шапка.
    caption.length === 0
      ? null
      : createElement(
          "caption",
          null,
          createElement(
            "span",
            null,
            caption.map((one, i) =>
              createElement(Fragment, { key: i }, i > 0 ? " · " : null, one)
            )
          )
        ),
    createElement(
      "thead",
      { ref: head },
      Array.from({ length: measureRows }, (_, line) =>
        createElement(
          "tr",
          { key: line },
          line > 0 || !gutter
            ? null
            : createElement(
                "td",
                { className: "simetra-sheet__gutter", rowSpan: measureRows },
                createElement(Levels, {
                  depth: part.depth,
                  onLevels: props.onLevels,
                })
              ),
          line > 0
            ? null
            : part.corner.map((lines, i) =>
                createElement(
                  "th",
                  {
                    key: `corner:${i}`,
                    scope: "col",
                    rowSpan: measureRows,
                    className: "simetra-sheet__name",
                    "data-pinned": i === 0 ? "" : undefined,
                  },
                  lines.map((text) => createElement("div", { key: text }, text))
                )
              ),
          part.head[line]?.map(({ key, text, colSpan, rowSpan, isLeaf }) =>
            createElement(
              "th",
              {
                key,
                scope: isLeaf ? "col" : "colgroup",
                colSpan,
                rowSpan,
                "data-align": isLeaf ? "end" : "center",
              },
              text
            )
          )
        )
      )
    ),
    createElement(
      "tbody",
      { ref: body },
      part.isEmpty ? words("report.empty") : null,
      spacer(before, "@before"),
      items.map((index) => {
        const row = rows[index]
        return row === undefined
          ? null
          : createElement(Row, {
              key: row.key,
              row,
              index: index + measureRows + 1,
              part,
              names,
              isOpen: !closed.has(collapseKey(part.key, row.key)),
              // За місцем у частині, а не у вікні рядків: прокрутка їх не міняє.
              isStripe:
                isStriped && row.level > 0 && (index - firstRow) % 2 === 1,
              stop: stop?.row === row.key ? stop.column : undefined,
              onActive: props.onActive,
              onToggle: props.onToggle,
            })
      }),
      spacer(after, "@after"),
      part.isFiltered ? words("report.noRowPasses") : null,
      createElement(Sizer, { part, names, gutter })
    )
  )
}

function Levels(props: { depth: number; onLevels(levels: number): void }) {
  const { message } = useTexts()
  return createElement(
    "span",
    { className: "simetra-sheet__levels" },
    Array.from({ length: props.depth }, (_, i) =>
      createElement(
        "button",
        {
          key: i,
          type: "button",
          title: `${message("report.levels")}: ${i + 1}`,
          onClick: () => props.onLevels(i + 1),
        },
        i + 1
      )
    )
  )
}

/** Поле згортання: кнопка на своєму рівні, лінії — від груп над рядком. */
function Gutter(props: {
  row: SheetRow
  depth: number
  isOpen: boolean
  name: string
  onToggle(): void
}) {
  const { row, isOpen } = props
  const { message } = useTexts()
  return createElement(
    "span",
    { className: "simetra-sheet__steps" },
    Array.from({ length: props.depth - 1 }, (_, i) =>
      i + 1 === row.level && !row.isLeaf
        ? createElement(
            "button",
            {
              key: i,
              type: "button",
              // Клавіші згортають із клітинки: `←` і `→`.
              tabIndex: -1,
              "aria-expanded": isOpen,
              "aria-label": `${message(isOpen ? "result.collapse" : "result.expand")}: ${props.name}`,
              onClick: props.onToggle,
            },
            createElement(isOpen ? Minus : Plus, {
              size: 9,
              "aria-hidden": true,
            })
          )
        : createElement("i", {
            key: i,
            "data-line": i + 1 < row.level ? "" : undefined,
          })
    )
  )
}

const EMPTY_CELL: SheetCell = { type: "missing", reason: "none" }

/**
 * Рядок таблиці. Прокрутка й стрілки малюють лише змінені: у широкій таблиці
 * рядок — сотня клітинок. Усе, що міняє його вигляд, — у властивостях: новий
 * результат, правило оформлення чи палітра дають нові `row` і `part`.
 */
const Row = memo(function Row(props: {
  row: SheetRow
  index: number
  part: SheetPart
  names: number
  isOpen: boolean
  isStripe: boolean
  /** The column of the only cell the `Tab` stops at, when it is in this row. */
  stop: number | undefined
  onActive(place: Place): void
  onToggle(part: SheetPart, row: SheetRow): void
}) {
  const { row, part, names, isOpen } = props
  const { message } = useTexts()
  const cellText = useCellText()
  const isTotal = row.level === 0
  const depth = row.level - 1
  /** Назва вищої групи: рядок під нею її лише повторює. */
  const isAbove = (i: number) => {
    const [place] = row.names[i] ?? []
    return names > 1 && place !== undefined && place < row.own[0]!
  }
  const place = (column: number) => {
    const at = { part: part.key, row: row.key, column }
    const key = placeKey(at)
    return {
      "data-place": key,
      tabIndex: props.stop === column ? 0 : -1,
      onFocus: () => props.onActive(at),
    }
  }
  const name = (i: number): ReactNode => {
    if (isTotal) return i === 0 ? message("result.total") : null
    const cells = (row.names[i] ?? []).map((at) => row.groups[at]!)
    const [cell] = cells
    if (cell === undefined) return null
    return cells.length === 1
      ? createElement(Content, { cell, plain: isAbove(i) })
      : createElement(Names, { cells })
  }
  const styleOf = (cell: SheetCell | undefined) => cell?.style
  return createElement(
    Fragment,
    null,
    row.startsBlock
      ? createElement(
          "tr",
          { "aria-hidden": true, className: "simetra-sheet__gap" },
          createElement("td", {
            colSpan: names + part.columns.length + (part.depth > 1 ? 1 : 0),
          })
        )
      : null,
    createElement(
      "tr",
      {
        "data-row-key": row.key,
        "data-level": row.level,
        "data-leaf": row.isLeaf && !isTotal ? "" : undefined,
        "data-stripe": props.isStripe ? "" : undefined,
        "aria-rowindex": props.index,
        ...(part.depth > 1
          ? {
              "aria-level": Math.max(1, row.level),
              "aria-expanded": isTotal || row.isLeaf ? undefined : isOpen,
            }
          : {}),
      },
      part.depth > 1
        ? createElement(
            "td",
            { className: "simetra-sheet__gutter" },
            createElement(Gutter, {
              row,
              isOpen,
              depth: part.depth,
              name: isTotal ? "" : namesText(row.groups, row.own, cellText),
              onToggle: () => props.onToggle(part, row),
            })
          )
        : null,
      Array.from({ length: names }, (_, i) =>
        createElement(
          "th",
          {
            key: `name:${i}`,
            scope: "row",
            role: "rowheader",
            className: "simetra-sheet__name",
            "data-pinned": i === 0 ? "" : undefined,
            "data-parent": isAbove(i) ? "" : undefined,
            "data-style": styleOf(row.groups[row.names[i]?.[0] ?? -1]),
            style:
              names === 1 && depth > 0 ? { "--sheet-step": depth } : undefined,
            ...place(i),
          } as object,
          name(i)
        )
      ),
      part.columns.map(({ id }, i) => {
        const cell = row.cells[i] ?? EMPTY_CELL
        return createElement(
          "td",
          {
            key: id,
            role: "gridcell",
            "data-align": "end",
            "data-style": styleOf(cell),
            ...place(names + i),
          },
          createElement(Content, { cell, plain: true })
        )
      })
    )
  )
})

const namesText = (
  groups: readonly SheetCell[],
  places: readonly number[],
  textOf: (cell: SheetCell) => string
) => places.map((at) => textOf(groups[at]!)).join(", ")

/**
 * Назва рядка з кількох полів: «Болт М8, шт». Кнопка — лише текст першого, що має
 * картку: у другий підпис на дві літери пальцем не влучити, він — у меню.
 */
function Names(props: { cells: readonly SheetCell[] }) {
  const { cells } = props
  const textOf = useCellText()
  const opens = cells.findIndex(
    (cell) => cell.type === "ref" && cell.target !== null
  )
  return createElement(
    "span",
    {
      className: "simetra-sheet__names",
      title: cells.map((cell) => textOf(cell)).join(", "),
      style: { "--sheet-beside": cells.length - 1 } as object,
    },
    cells.map((cell, i) =>
      createElement(
        Fragment,
        { key: i },
        i === 0 ? null : createElement("span", { "data-and": "" }, ", "),
        createElement(Content, { cell, plain: i !== opens, isPart: true })
      )
    )
  )
}

function Content(props: {
  cell: SheetCell
  plain: boolean
  /** One of several names of a row: the hint says them all, so it has none. */
  isPart?: boolean
}) {
  const { cell, plain, isPart = false } = props
  const text = useCellText()(cell)
  if (cell.type === "ref" && cell.target !== null && !plain)
    return createElement(OpenName, { target: cell.target, text, isPart })
  // Пари рядка й колонки в даних немає: риска, а слова — у підказці.
  const isNone = cell.type === "missing" && cell.reason === "none"
  return createElement(
    "span",
    {
      className: "simetra-sheet__text",
      "data-cell": cell.type,
      ...hintOf(text, isPart),
      "aria-label": isNone ? text : undefined,
      role: isNone ? "img" : undefined,
    },
    isNone ? "–" : text
  )
}

const hintOf = (text: string, isPart: boolean) =>
  isPart
    ? { style: { "--sheet-chars": text.length } as object }
    : { title: text }

// Окремий компонент: адаптер навігації потрібен лише там, де є що відкрити.
function OpenName(props: {
  target: ResultTarget
  text: string
  isPart: boolean
}) {
  const { openCard } = useNavigation()
  const { object, key } = props.target
  return createElement(
    "button",
    {
      type: "button",
      className: "simetra-sheet__text",
      // Клавіша та сама, що в клітинки: `Enter`.
      tabIndex: -1,
      ...hintOf(props.text, props.isPart),
      onClick: () => openCard(object, key),
    },
    props.text
  )
}

/** Найдовших значень колонки, які міряє браузер: літери різної ширини. */
const CANDIDATES = 3

/**
 * Невидимий рядок із найдовшими значеннями кожної колонки. У DOM лише вікно
 * рядків, і без нього ширина стрибала б під час гортання.
 */
const Sizer = memo(function Sizer(props: {
  part: SheetPart
  names: number
  gutter: boolean
}) {
  const { part, names } = props
  const { message } = useTexts()
  const cellText = useCellText()
  const total = message("result.total")
  const longest = useMemo(() => {
    const collect = (texts: Iterable<{ text: string; step: number }>) => {
      let kept: { text: string; step: number }[] = []
      const size = (one: { text: string; step: number }) =>
        one.text.length + one.step * 2
      for (const one of texts) {
        if (kept.length === CANDIDATES && size(one) <= size(kept.at(-1)!))
          continue
        if (
          kept.some(({ text, step }) => text === one.text && step >= one.step)
        )
          continue
        kept = [...kept, one]
          .sort((a, b) => size(b) - size(a))
          .slice(0, CANDIDATES)
      }
      return kept
    }
    const nameTexts = function* (i: number) {
      for (const { level, groups, names: shown } of part.rows) {
        const places = shown[i] ?? []
        if (level === 0) yield { text: i === 0 ? total : "", step: 0 }
        else if (places.length > 0)
          yield {
            text: namesText(groups, places, cellText),
            step: names === 1 ? level - 1 : 0,
          }
      }
    }
    const numbers = function* (i: number) {
      for (const { cells } of part.rows) {
        const cell = cells[i]
        if (cell === undefined) continue
        const isNone = cell.type === "missing" && cell.reason === "none"
        yield { text: isNone ? "–" : cellText(cell), step: 0 }
      }
    }
    return [
      ...Array.from({ length: names }, (_, i) => collect(nameTexts(i))),
      ...part.columns.map((_, i) => collect(numbers(i))),
    ]
  }, [part, names, total, message])
  return createElement(
    "tr",
    { "aria-hidden": true, className: "simetra-sheet__sizer" },
    props.gutter ? createElement("td", null) : null,
    longest.map((texts, i) =>
      createElement(
        "td",
        { key: i, className: i < names ? "simetra-sheet__name" : undefined },
        texts.map(({ text, step }) =>
          createElement(
            "div",
            {
              key: `${step}:${text}`,
              style: { "--sheet-step": step },
            } as object,
            text
          )
        )
      )
    )
  )
})
