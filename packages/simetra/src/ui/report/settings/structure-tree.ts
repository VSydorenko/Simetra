import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowUpDown,
  ChartColumn,
  Columns3,
  FileText,
  Funnel,
  Palette,
  Pencil,
  Plus,
  Rows3,
  TriangleAlert,
  X,
} from "lucide-react"
import {
  createElement,
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactElement,
  type ReactNode,
  type SyntheticEvent,
} from "react"
import {
  REPORT_DEPTH_MAX,
  REPORT_LEAVES_MAX,
  REPORT_PARTS_MAX,
  reportNodeFields,
  type ReportSettings,
  type ReportStandardField,
} from "simetra/model"
import type { MessageKey } from "simetra/ui/model"
import { useTexts } from "../../messages"
import { Button } from "../../primitives/button"
import { MenuButton, MenuList, useMenuHandle } from "../../primitives/menu"
import { Tree, type TreeItem } from "../../primitives/tree"
import { AddAbove, SwapDown, SwapUp } from "./setting-glyphs"
import {
  fieldsInside,
  REPORT_KEY,
  structureAfter,
  structureOf,
  structureRefusal,
  type StructureAct,
  type StructureChange,
  type StructureInsert,
  type StructureItem,
  type StructureRefusal,
} from "./structure"

/** What the tree says of one item beside its name. */
export interface StructureFace {
  readonly name: string
  readonly sign?: ReactNode
  /** Why the item is refused: a mark, and the words for a reader. */
  readonly refusal?: string | undefined
  /** The titles of the fields of one row, the first one first; none for other items. */
  readonly fields?: readonly string[]
}

type Press =
  StructureAct | Exclude<StructureInsert, "inside" | "beside"> | "add"

const WORDS = {
  add: "report.addField",
  above: "report.addAbove",
  instead: "report.replaceField",
  remove: "report.removeField",
  up: "report.moveUp",
  down: "report.moveDown",
  out: "report.moveOut",
  in: "report.moveIn",
  swapUp: "report.swapUp",
  swapDown: "report.swapDown",
  newList: "report.newList",
  newTable: "report.newTable",
} as const satisfies Record<Press, MessageKey>

type Glyph = ComponentType<{ size?: number | string }>
/** Кнопки за парами макета: між парами — риска. */
const GROUPS: readonly (readonly (readonly [Press, Glyph])[])[] = [
  [
    ["above", AddAbove],
    ["instead", Pencil],
    ["remove", X],
  ],
  [
    ["up", ArrowUp],
    ["down", ArrowDown],
  ],
  [
    ["out", ArrowLeft],
    ["in", ArrowRight],
  ],
  [
    ["swapUp", SwapUp],
    ["swapDown", SwapDown],
  ],
]
const INSERTS: readonly Press[] = [
  "add",
  "above",
  "instead",
  "newList",
  "newTable",
]
const isInsert = (press: Press) => INSERTS.includes(press)

/** The limit of the tree in words: how deep, or how many side by side. */
export const limitText = (
  by: "depth" | "leaves" | "crossings",
  message: ReturnType<typeof useTexts>["message"]
) =>
  by === "crossings"
    ? message("report.tooManyBranches")
    : by === "depth"
      ? message("report.fieldsLimit", { fields: String(REPORT_DEPTH_MAX) })
      : message("report.leavesLimit", { fields: String(REPORT_LEAVES_MAX) })

/** Why a standard field does not stand so among several fields of one row. */
export const PAIR_WORDS = {
  period: "report.pairPeriod",
  recorder: "report.pairDocument",
} as const satisfies Record<ReportStandardField, MessageKey>

/** Свої налаштування місця: знак у рядку й слова для диктора. */
const MARKS = [
  ["measures", ChartColumn, "report.markMeasures"],
  ["filters", Funnel, "report.markFilters"],
  ["order", ArrowUpDown, "report.markOrder"],
  ["format", Palette, "report.markFormat"],
] as const satisfies readonly (readonly [string, Glyph, MessageKey])[]

const ownOf = (item: StructureItem): Readonly<Record<string, unknown>> =>
  item.kind === "part"
    ? { ...item.part }
    : item.kind === "field"
      ? { ...item.field }
      : {}
const isOwn = (value: unknown) =>
  value !== undefined && !(Array.isArray(value) && value.length === 0)

/**
 * The structure of a report: a tree of lists, tables and fields with the buttons
 * that change it. A press acts on the selected item; a line under the buttons says
 * what a button would do or what it has done.
 */
export function StructureTree(props: {
  settings: ReportSettings
  selected: string
  faceOf(this: void, item: StructureItem): StructureFace
  onSelect(this: void, key: string): void
  onChange(this: void, change: StructureChange): void
  /** The person chooses a field for this place next. */
  onInsert(this: void, insert: StructureInsert): void
}): ReactElement {
  const { settings, selected, faceOf, onSelect, onChange, onInsert } = props
  const { parts } = settings
  const { message } = useTexts()
  const items = useMemo(() => structureOf(parts), [parts])
  const item = items.get(selected) ?? items.get(REPORT_KEY)!
  const nameOf = (key: string | undefined) => {
    const one = key === undefined ? undefined : items.get(key)
    return one === undefined ? "" : faceOf(one).name
  }
  /** Кнопка, на яку навели чи де фокус: рядок під ними каже про неї. */
  const [about, setAbout] = useState<Press>()
  const [done, setDone] = useState("")

  const judged = useMemo(() => {
    const isFull = parts.length >= REPORT_PARTS_MAX
    const field = item.kind === "field"
    const answers = new Map<
      Press,
      { can: boolean; why?: StructureRefusal | "tables" }
    >()
    const after = new Map<Press, StructureChange>()
    for (const [press] of GROUPS.flat()) {
      if (isInsert(press)) {
        answers.set(press, { can: field })
        continue
      }
      const next = structureAfter(parts, item.key, press as StructureAct)
      const why = next && structureRefusal(settings, next.parts)
      answers.set(press, {
        can: next !== undefined && why === undefined,
        ...(why === undefined ? {} : { why }),
      })
      if (next !== undefined && why === undefined) after.set(press, next)
    }
    const table = {
      can: !isFull,
      ...(isFull && { why: "tables" as const }),
    }
    answers.set("newList", table).set("newTable", table)
    answers.set("add", item.kind === "report" ? table : { can: true })
    return { answers, after }
  }, [settings, parts, item])

  const whyOf = (why: StructureRefusal | "tables") =>
    why === "tables"
      ? message("report.tablesLimit", { tables: String(REPORT_PARTS_MAX) })
      : why.by === "duplicate"
        ? message("report.moveTwice", { name: nameOf(why.key) })
        : why.by === "pair"
          ? message(PAIR_WORDS[why.standard])
          : limitText(why.by, message)
  const quoted = (key: string | undefined) => `«${nameOf(key)}»`
  /** Що зробить натиск: із назвами, кого він зачепить. */
  const hintOf = (press: Press): string => {
    const { why } = judged.answers.get(press)!
    if (why !== undefined) return whyOf(why)
    const siblings = items.get(item.parent ?? "")?.children ?? []
    const before = siblings[siblings.indexOf(item.key) - 1]
    switch (press) {
      case "up":
      case "down":
        return siblings.length === 1
          ? message("report.noNeighbour")
          : message(WORDS[press])
      case "add":
        return item.kind === "report"
          ? message("report.hintAddReport")
          : item.kind === "side"
            ? message(
                item.side === "cols"
                  ? "report.hintAddCols"
                  : "report.hintAddRows"
              )
            : item.kind === "field"
              ? message("report.hintAddInside", { name: nameOf(item.key) })
              : message(
                  item.part.cols === undefined
                    ? "report.hintAddList"
                    : "report.hintAddTable"
                )
      case "remove": {
        if (item.kind === "part" && parts.length === 1)
          return message("report.lastPart")
        if (item.kind === "report" || item.kind === "side")
          return message(WORDS.remove)
        const inside =
          item.kind === "field"
            ? fieldsInside(item.field)
            : fieldsInside({ rows: item.part.rows }) +
              fieldsInside({ rows: item.part.cols })
        // Кома в назві не каже, що натиск забере всі поля рядка, а не одне.
        const isRow =
          item.kind === "field" && reportNodeFields(item.field).length > 1
        return inside === 0
          ? message(
              !isRow
                ? "report.hintRemove"
                : item.side === "cols"
                  ? "report.hintRemoveCol"
                  : "report.hintRemoveRow",
              { name: nameOf(item.key) }
            )
          : message("report.hintRemoveAll", {
              ...{ name: nameOf(item.key), count: String(inside) },
            })
      }
      case "in":
        return before === undefined
          ? message(WORDS.in)
          : `${message("report.hintIn")} ${quoted(before)}`
      case "swapUp":
      case "swapDown": {
        const other =
          item.kind !== "field"
            ? undefined
            : press === "swapDown"
              ? item.children[0]
              : items.get(item.parent ?? "")?.kind === "field"
                ? item.parent
                : undefined
        return other === undefined
          ? message(WORDS[press])
          : `${message("report.hintSwap")} ${quoted(other)}`
      }
      case "above":
        return message("report.hintAbove")
      default:
        return message(WORDS[press])
    }
  }

  /** Де поле стоїть тепер, словами. */
  const placed = (
    { parts: now, selected: key }: StructureChange,
    nameIn: (key: string) => string
  ) => {
    const structure = structureOf(now)
    const { parent } = structure.get(key)!
    const siblings = structure.get(parent!)!.children
    return message("report.doneMoved", {
      ...{ name: nameIn(key), parent: nameIn(parent!) },
      place: String(siblings.indexOf(key) + 1),
      count: String(siblings.length),
    })
  }
  // Поле, додане у вікні вибору, стало на місце поза деревом: наслідок кажемо й
  // тоді. Будь-яка інша чужа зміна забирає старі слова.
  const before = useRef({ parts, items, isOwn: false })
  useEffect(() => {
    const { parts: old, items: known, isOwn } = before.current
    before.current = { parts, items, isOwn: false }
    if (isOwn || (old === parts && known === items && known.has(selected)))
      return
    setDone(
      items.get(selected)?.kind === "field" && !known.has(selected)
        ? placed({ parts, selected }, nameOf)
        : ""
    )
  }, [parts, items, selected])

  const press = (one: Press): boolean => {
    if (!judged.answers.get(one)!.can) return false
    if (
      one === "above" ||
      one === "instead" ||
      one === "newList" ||
      one === "newTable" ||
      one === "add"
    ) {
      onInsert(one === "add" ? "inside" : one)
      return false
    }
    const next = judged.after.get(one)!
    before.current.isOwn = true
    onChange(next)
    setAbout(undefined)
    // Назви — ті, які людина бачила, коли натискала.
    setDone(
      one === "remove"
        ? message("report.doneRemoved", { name: nameOf(item.key) })
        : placed(next, nameOf)
    )
    return true
  }
  const choose = (key: string) => {
    before.current.isOwn = false
    setDone("")
    setAbout(undefined)
    onSelect(key)
  }

  const handle = useMenuHandle()
  const pressAt = (event: SyntheticEvent) =>
    (event.target as Element)
      .closest("[data-press]")
      ?.getAttribute("data-press") as Press | undefined
  const labelled = (one: Press, glyph: Glyph, isMain = false) =>
    createElement(
      Button,
      {
        ...{ variant: isMain ? "primary" : "secondary", "data-press": one },
        disabled: !judged.answers.get(one)!.can,
        onClick: () => press(one),
      },
      createElement(glyph, { size: 14 }),
      message(WORDS[one])
    )
  const line = createElement("i", {
    ...{ className: "simetra-structure__line", "aria-hidden": true },
  })
  const itemOf = (key: string): TreeItem => {
    const one = items.get(key)!
    const { name, sign, refusal } = faceOf(one)
    const own = ownOf(one)
    const marks = MARKS.filter(([part]) => isOwn(own[part]))
    const isEmpty =
      one.children.length === 0 && (one.kind === "side" || one.kind === "part")
    return {
      name: [
        name,
        ...marks.map(([, , words]) => message(words)),
        ...(isEmpty ? [message("report.noFields")] : []),
        ...(refusal === undefined ? [] : [refusal]),
      ].join(", "),
      content: createElement(
        Fragment,
        null,
        createElement("span", { className: "simetra-fields__sign" }, sign),
        createElement(
          "span",
          {
            className: "simetra-tree__name",
            "data-side": one.kind === "side" ? "" : undefined,
          },
          name
        ),
        isEmpty
          ? createElement(
              "span",
              { className: "simetra-structure__empty" },
              message("report.noFields")
            )
          : null,
        marks.map(([part, glyph, words]) =>
          createElement(
            "span",
            { key: part, title: message(words), "data-mark": part },
            createElement(glyph, { size: 14 })
          )
        ),
        refusal === undefined
          ? null
          : createElement(
              "span",
              { title: refusal, "data-mark": "refusal" },
              createElement(TriangleAlert, { size: 14 })
            )
      ),
    }
  }
  const table = "at" in item ? parts[item.at] : undefined
  const emptyCols =
    table?.cols?.length === 0
      ? [...items.values()].find(
          (one) =>
            one.kind === "side" &&
            one.side === "cols" &&
            parts[one.at] === table
        )?.key
      : undefined
  const childrenOf = useMemo(
    () => (key: string) => items.get(key)?.children ?? [],
    [items]
  )
  return createElement(
    "div",
    { className: "simetra-structure", "data-region": "report-structure" },
    createElement(
      "div",
      {
        ...{ className: "simetra-structure__bar", role: "group" },
        "aria-label": message("report.structure"),
        onMouseOver: (event: SyntheticEvent) => setAbout(pressAt(event)),
        onMouseLeave: () => setAbout(undefined),
        onFocus: (event: SyntheticEvent) => setAbout(pressAt(event)),
        onBlur: () => setAbout(undefined),
      },
      labelled("add", Plus, true),
      createElement(
        "span",
        { className: "simetra-structure__acts" },
        GROUPS.map((group, i) =>
          createElement(
            Fragment,
            { key: i },
            i === 0 ? null : line,
            group.map(([one, glyph]) =>
              createElement(
                Button,
                {
                  ...{ key: one, variant: "ghost", "data-press": one },
                  "aria-label": hintOf(one),
                  title: hintOf(one),
                  disabled: !judged.answers.get(one)!.can,
                  onClick: () => press(one),
                },
                createElement(glyph, { size: 16 })
              )
            )
          )
        )
      ),
      createElement(
        "span",
        { className: "simetra-structure__new" },
        labelled("newList", Rows3),
        labelled("newTable", Columns3)
      ),
      // На телефоні дев'ять знаків без слів людина розгадувала б натиском.
      createElement(
        "span",
        { className: "simetra-structure__menu" },
        createElement(MenuList, {
          handle,
          itemsOf: () => [
            ...GROUPS.flatMap((group, i) =>
              group.map(([one, glyph], n) => {
                const { can, why } = judged.answers.get(one)!
                return {
                  ...{
                    id: one,
                    label:
                      why === undefined ? hintOf(one) : message(WORDS[one]),
                  },
                  ...{ icon: glyph as never, disabled: !can },
                  ...(why === undefined ? {} : { note: hintOf(one) }),
                  ...(i > 0 && n === 0 ? { starts: true } : {}),
                  onSelect: () => press(one),
                }
              })
            ),
            ...(["newList", "newTable"] as const).map((one, n) => ({
              ...{ id: one, label: message(WORDS[one]) },
              icon: one === "newList" ? Rows3 : Columns3,
              disabled: !judged.answers.get(one)!.can,
              ...(judged.answers.get(one)!.can ? {} : { note: hintOf(one) }),
              ...(n === 0 ? { starts: true } : {}),
              onSelect: () => press(one),
            })),
          ],
          button: createElement(MenuButton, {
            ...{
              of: "structure",
              label: message("report.acts"),
              action: "acts",
            },
            children: message("report.acts"),
          }),
        })
      )
    ),
    createElement(
      "p",
      { className: "simetra-structure__hint" },
      about !== undefined ? hintOf(about) : done === "" ? hintOf("add") : done
    ),
    // Диктор чує лише наслідок: назву кнопки він і так прочитав.
    createElement(
      "span",
      { role: "status", className: "simetra-hidden-text" },
      done
    ),
    createElement(Tree, {
      ...{ label: message("report.structureOf"), isWhole: true },
      ...{ roots: ROOTS, childrenOf, itemOf, selected: item.key },
      // Нова таблиця ще чекає колонок: їх видно, хоч вибрано поле рядків.
      alsoShown: emptyCols,
      onSelect: choose,
      onDelete: () => press("remove"),
    })
  )
}
const ROOTS = [REPORT_KEY]
/** The sign of the whole report, a list and a table. */
export const ITEM_SIGNS = { report: FileText, list: Rows3, table: Columns3 }
