import { ArrowDown, ArrowUp, X } from "lucide-react"
import {
  createElement,
  Fragment,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react"
import {
  REPORT_LEAVES_MAX,
  REPORT_PARTS_MAX,
  REPORT_PERIOD_STEPS,
  reportGroupKey,
  reportStandardFieldOf,
  type CatalogEntryReport,
  type ReportDrillGroup,
} from "simetra/model"
import { useCatalogIndex } from "../../catalog"
import { useTexts } from "../../messages"
import { Button } from "../../primitives/button"
import { moved, useRowFocus } from "../../primitives/row-focus"
import { actionColumns } from "../report-fields"
import { MeasureRows } from "./measure-rows"
import { RowButton, SettingRows } from "./setting-rows"
import {
  addGroup,
  blocksOf,
  freeGroups,
  setBlocks,
  setGroups,
  setOwnMeasures,
  setParts,
  withGroups,
  type Block,
  type BlockPlace,
  type PartSide,
  type SettingsDraft,
} from "./settings-draft"
import type { SettingsTabProps } from "./settings-tabs"
import { Add, Note, Refusals, useGroupTitles, useTableNames } from "./tab-parts"

/** Усі групи, які звіт може дати: поля, кроки періоду, документ. */
function useAllGroups(entry: CatalogEntryReport): ReportDrillGroup[] {
  const catalog = useCatalogIndex()
  return [...actionColumns({ report: entry, catalog }).declared.keys()].flatMap(
    (field): ReportDrillGroup[] =>
      reportStandardFieldOf(field) === "period"
        ? [...REPORT_PERIOD_STEPS].reverse().map((step) => ({ field, step }))
        : [{ field }]
  )
}

/** Блок, як його показано: порожнього в дереві немає, доки в ньому немає поля. */
interface ShownBlock {
  readonly key: string
  readonly groups: Block
}

/**
 * Ключі таблиць і блоків: `id` вони не мають, а дві однакові таблиці за місцем
 * обмінялися б фокусом, щойно одну пересунуто.
 */
interface TableKeys extends Readonly<Record<PartSide, readonly ShownBlock[]>> {
  readonly key: string
}

const SIDES = {
  rows: { title: "report.rowsSide", add: "report.addRowsBlock" },
  cols: { title: "report.colsSide", add: "report.addColsBlock" },
} as const

const without = <T>(list: readonly T[], at: number) =>
  list.filter((_, i) => i !== at)

/** The tables of the report, one under another: the groups of their rows and columns. */
export function StructureTab(
  props: SettingsTabProps & {
    /** The table a refusal has led to: it takes the focus once. */
    sought: number | undefined
    onSought(this: void): void
  }
): ReactElement {
  const { screen, draft, refusals, onChange, sought, onSought } = props
  const { message } = useTexts()
  const titleOf = useGroupTitles(screen)
  const names = useTableNames(screen, draft)
  const all = useAllGroups(screen.entry)
  const { parts } = draft.settings

  const last = useRef(0)
  const newKey = () => `${(last.current += 1)}`
  const shown = (part: (typeof parts)[number], side: PartSide) =>
    blocksOf(part, side).map((groups) => ({ key: newKey(), groups }))
  const [keys, setKeys] = useState<readonly TableKeys[]>(() =>
    parts.map((part) => ({
      key: newKey(),
      rows: shown(part, "rows"),
      cols: shown(part, "cols"),
    }))
  )
  const change = (next: SettingsDraft, nextKeys = keys) => {
    onChange(next)
    setKeys(nextKeys)
  }
  const changeKeys = (
    at: number,
    side: PartSide,
    next: readonly ShownBlock[]
  ) => keys.map((one, i) => (i === at ? { ...one, [side]: next } : one))

  const root = useRef<HTMLDivElement>(null)
  const keepFocus = useRowFocus(root, "arranged")
  /** Таблиця, що візьме фокус: натиснутої кнопки по цій дії вже немає. */
  const wanted = useRef<string>(undefined)
  const focusOn = (key: string | undefined) => {
    if (key === undefined) return
    root.current
      ?.querySelector<HTMLElement>(`[data-arranged="${key}"]`)
      ?.focus()
  }
  useLayoutEffect(() => {
    focusOn(wanted.current)
    wanted.current = undefined
  })
  useLayoutEffect(() => {
    if (sought === undefined) return
    focusOn(keys[sought]?.key)
    onSought()
  }, [sought])

  /** Кнопки того, що пересувають цілим: таблиці чи блока. */
  const arrange = <T, K>(
    of: { key: string; title: string; table: string | undefined; at: number },
    [list, listKeys]: readonly [readonly T[], readonly K[]],
    set: (list: readonly T[], listKeys: readonly K[]) => void
  ): ReactNode => {
    const { key, title, at } = of
    const step = (part: string, by: -1 | 1) =>
      at + by < 0 || at + by >= list.length
        ? undefined
        : () => {
            keepFocus(key, `[data-part="${part}"]`)
            set(moved(list, at, by), moved(listKeys, at, by))
          }
    return createElement(
      Fragment,
      null,
      createElement(RowButton, {
        ...{ part: "up", words: message("columns.up"), glyph: ArrowUp },
        ...{ of: title, onClick: step("up", -1) },
      }),
      createElement(RowButton, {
        ...{ part: "down", words: message("columns.down"), glyph: ArrowDown },
        ...{ of: title, onClick: step("down", 1) },
      }),
      createElement(RowButton, {
        ...{ part: "remove", words: message("action.remove"), glyph: X },
        of: title,
        onClick: () => {
          wanted.current = of.table
          set(without(list, at), without(listKeys, at))
        },
      })
    )
  }

  const table = (part: (typeof parts)[number], p: number) => {
    const { key } = keys[p]!
    const isTable = part.cols !== undefined
    const { name, title } = names[p]!

    const groupsIn = (side: PartSide) =>
      keys[p]![side].map(({ groups }) => groups)
    const withBlock = ({ side, block }: BlockPlace, groups: Block) =>
      changeKeys(
        p,
        side,
        keys[p]![side].map((one, i) => (i === block ? { ...one, groups } : one))
      )
    const regroup = (place: BlockPlace, groups: Block) =>
      change(
        setGroups(draft, place, groups, groupsIn(place.side)),
        withBlock(place, groups)
      )
    const free = (place: BlockPlace) =>
      freeGroups(part, place, all, groupsIn(place.side))
    const add = (place: BlockPlace, chosen: string) => {
      const { free: groups } = free(place)
      const group = groups.find((one) => reportGroupKey(one) === chosen)
      if (group === undefined) return
      const blocks = groupsIn(place.side)
      const grown = [...blocks[place.block]!, group]
      const next = addGroup(draft, place, group, blocks)
      const left = freeGroups(
        next.settings.parts[p]!,
        ...([place, all] as const),
        withGroups(blocks, place.block, grown)
      )
      // Вибору, з якого додано, вже немає.
      if (left.free.length === 0) wanted.current = key
      change(next, withBlock(place, grown))
    }
    const adding = (place: BlockPlace) => {
      const { free: groups, isFull } = free(place)
      return isFull
        ? createElement(Note, null, message("report.groupsLimit"))
        : createElement(Add, {
            label: message("report.addGroup"),
            onAdd: (chosen) => add(place, chosen),
            options: groups.map((one) => ({
              ...{ value: reportGroupKey(one), label: titleOf(one) },
            })),
          })
    }

    /** Групу в колонки бере й список: він стає таблицею. */
    const addingColumns = () => {
      const place = { part: p, side: "cols", block: 0 } as const
      const { free: groups } = free(place)
      return createElement(Add, {
        label: message("report.addColumnGroup"),
        options: groups.map((one) => ({
          ...{ value: reportGroupKey(one), label: titleOf(one) },
        })),
        onAdd: (chosen) => {
          const group = groups.find((one) => reportGroupKey(one) === chosen)
          if (group === undefined) return
          wanted.current = key
          change(
            addGroup(setBlocks(draft, place, [[]]), place, group),
            changeKeys(p, "cols", [{ key: newKey(), groups: [group] }])
          )
        },
      })
    }

    const side = (which: PartSide) => {
      const blocks = keys[p]![which]
      const words = message(SIDES[which].title)
      const setAll = (next: readonly ShownBlock[]) =>
        change(
          setBlocks(
            ...([draft, { part: p, side: which }] as const),
            next.map(({ groups }) => groups)
          ),
          changeKeys(p, which, next)
        )
      const beside = createElement(
        Fragment,
        null,
        blocks.length >= REPORT_LEAVES_MAX
          ? null
          : createElement(
              Button,
              {
                ...{ variant: "ghost", "data-action": `add-${which}` },
                onClick: () => {
                  const added = newKey()
                  // Кнопка переїздить у новий блок, а четвертий її забирає.
                  if (blocks.length + 1 === REPORT_LEAVES_MAX)
                    wanted.current = key
                  else keepFocus(added, `[data-action="add-${which}"]`)
                  setAll([...blocks, { key: added, groups: [] }])
                },
              },
              message(SIDES[which].add)
            ),
        // Останнім: поруч із «+ Група…» «+ Блок рядків» читався б як про колонки.
        isTable ? null : addingColumns()
      )
      const block = ({ key: blockKey, groups }: ShownBlock, b: number) => {
        const place = { part: p, side: which, block: b }
        const blockTitle = `${message("report.block")} ${b + 1}`
        const isOne = blocks.length === 1
        const step = (at: number, by: -1 | 1) =>
          at + by < 0 || at + by >= groups.length
            ? undefined
            : () => regroup(place, moved(groups, at, by))
        return createElement(
          "div",
          { key: blockKey, "data-arranged": blockKey },
          isOne
            ? null
            : createElement(
                "div",
                { className: "simetra-settings__caption" },
                createElement("span", null, blockTitle),
                arrange(
                  {
                    ...{ key: blockKey, table: key, at: b },
                    title: `${words}, ${blockTitle}`,
                  },
                  [blocks, blocks],
                  setAll
                )
              ),
          createElement(SettingRows, {
            label: `${words}: ${name ?? title}${isOne ? "" : `, ${blockTitle}`}`,
            empty: message(
              which === "cols" ? "report.colsEmpty" : "report.noGroups"
            ),
            rows: groups.map((group, at) => ({
              ...{ key: reportGroupKey(group), title: titleOf(group) },
              ...{ level: at, onUp: step(at, -1), onDown: step(at, 1) },
              onRemove: () => regroup(place, without(groups, at)),
            })),
            children: createElement(
              "div",
              { className: "simetra-settings__adds" },
              adding(place),
              // Решта додає поруч, а не всередину, тож стоїть за останнім блоком.
              b < blocks.length - 1 ? null : beside
            ),
          })
        )
      }
      return createElement(
        "div",
        { key: which, "data-side": which },
        isTable
          ? createElement(
              "div",
              { className: "simetra-settings__caption" },
              createElement("strong", null, words),
              which === "rows"
                ? null
                : createElement(RowButton, {
                    ...{ part: "side", words: message("action.remove") },
                    ...{ of: words, glyph: X },
                    onClick: () => {
                      wanted.current = key
                      setAll([])
                    },
                  })
            )
          : null,
        blocks.map(block)
      )
    }

    const own = part.measures
    return createElement(
      "div",
      {
        ...{ key, role: "group", "aria-label": title, tabIndex: -1 },
        ...{ "data-arranged": key, className: "simetra-settings__table" },
      },
      parts.length === 1
        ? null
        : createElement(
            "div",
            { className: "simetra-settings__caption" },
            createElement("h3", null, title),
            arrange(
              {
                ...{ key, title, at: p },
                table: (keys[p + 1] ?? keys[p - 1])?.key,
              },
              [parts, keys],
              (next, nextKeys) => change(setParts(draft, next), nextKeys)
            )
          ),
      createElement(Refusals, {
        refusals: refusals.filter(
          ({ path, isInPlace }) => path[1] === p && isInPlace !== true
        ),
        of: "parts",
      }),
      side("rows"),
      isTable ? side("cols") : null,
      // Єдиній таблиці власні показники нічого не дали б.
      parts.length === 1 && own === undefined
        ? null
        : createElement(
            "div",
            { className: "simetra-settings__own" },
            createElement(
              "label",
              { className: "simetra-settings__check" },
              createElement("input", {
                ...{ type: "checkbox", checked: own !== undefined },
                "data-action": "own-measures",
                onChange: () => {
                  // У єдиної таблиці знята позначка зникає.
                  if (parts.length === 1) wanted.current = key
                  change(
                    setOwnMeasures(
                      draft,
                      p,
                      own === undefined ? draft.settings.measures : undefined
                    )
                  )
                },
              }),
              message("report.ownMeasures")
            ),
            own === undefined
              ? null
              : createElement(MeasureRows, {
                  ...{ screen, shown: own },
                  label: `${message("report.measures")}: ${name ?? title}`,
                  onChange: (next) => change(setOwnMeasures(draft, p, next)),
                })
          )
    )
  }

  const addTable = (part: (typeof parts)[number]) => () => {
    const key = newKey()
    wanted.current = key
    change(setParts(draft, [...parts, part]), [
      ...keys,
      {
        key,
        rows: shown(part, "rows"),
        cols: shown(part, "cols"),
      },
    ])
  }
  return createElement(
    "div",
    { ref: root },
    createElement(Note, null, message("report.structureNote")),
    // Відмова всього переліку: котра таблиця винна, вона не каже.
    createElement(Refusals, {
      refusals: refusals.filter(({ path }) => path.length === 1),
      of: "parts",
    }),
    parts.map(table),
    parts.length >= REPORT_PARTS_MAX
      ? createElement(Note, null, message("report.tablesLimit"))
      : createElement(
          "div",
          { className: "simetra-settings__tables" },
          createElement(
            Button,
            {
              "data-action": "add-list",
              onClick: addTable({ rows: [] }),
            },
            message("report.addList")
          ),
          createElement(
            Button,
            {
              "data-action": "add-table",
              onClick: addTable({ rows: [], cols: [] }),
            },
            message("report.addTable")
          )
        )
  )
}
