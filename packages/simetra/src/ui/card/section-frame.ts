import {
  createElement,
  useImperativeHandle,
  useMemo,
  useRef,
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
} from "react"
import { isUnknownValue } from "simetra/data"
import type { CatalogEntrySection } from "simetra/model"
import {
  lineTotals,
  numberText,
  type FormSection,
  type LinesSide,
  type MessageKey,
} from "simetra/ui/model"
import { useCatalogEntry } from "../catalog"
import {
  RefView,
  isNumeric,
  type FieldColumn,
  type HostTarget,
  type RowScope,
} from "../fields"
import { ColumnHandle } from "../list/column-handle"
import { columnVariable, columnVariables } from "../list/column-width"
import { PART_ROWS_EMPTY } from "../list/geometry"
import type { ColumnWidths, SaveTime } from "../list/list-choice"
import {
  MARKS_MOVED,
  PINNED,
  firstWidth,
  lookAttributes,
} from "../list/table-look"
import { useTextOptions, useTexts } from "../messages"
import { RequiredMark } from "../primitives/field"
import { Skeleton } from "../primitives/skeleton"
import { useDocumentFields } from "../settings/settings-documents"
import { ChoiceNotice } from "../table-settings/choice-notice"
import { TableSettingsButton } from "../table-settings/settings-button"
import { MarkText, type LineMark } from "./line-marks"
import type { SectionColumns } from "./section-columns"
import { holdFarLines } from "./section-drag"
import { fitSectionColumn } from "./section-fit"

/*
 * Спільне двох таблиць ТЧ: рядків запису (`card-host.ts::Section`) і рядків,
 * які вводять (`lines-table.ts`).
 */

/** The heading of a side: alone, and after the title of one of many sections. */
const SIDES = {
  mine: ["lines.yours", "lines.sideMine"],
  server: ["lines.onServer", "lines.sideServer"],
} as const satisfies Record<LinesSide, readonly [MessageKey, MessageKey]>

/** Where the card tells that the choice of columns does not act; one for all sections. */
export interface ChoiceProblemPlace {
  /** The id of the words: the button «Settings…» is described by them. */
  readonly id: string
  /** The first section with a table on the open tab. */
  readonly section: string | undefined
}

/** The heading of a section with its place in the card. */
export function SectionBox(props: {
  object: string
  section: CatalogEntrySection
  /** The id of the heading: it names the table. */
  headingId: string
  /** Whose lines the table shows, when two tables show the section. */
  side?: LinesSide
  /** The tab says the title of the section: the heading is for a reader only. */
  alone?: boolean | undefined
  /** The choice of the columns: its problem and, at the title, «Settings…». */
  choice?: SectionColumns
  /** Where the problem of the choice is told; without it the box has no choice. */
  problemAt?: ChoiceProblemPlace
  /** Gets the element of the section. */
  place?: Ref<HTMLDivElement>
  onFocus?(event: FocusEvent): void
  onBlur?(event: FocusEvent): void
  onKeyDown?(event: KeyboardEvent): void
  children?: ReactNode
}): ReactElement {
  const { object, section, headingId, place } = props
  const { onFocus, onBlur, onKeyDown, choice, problemAt } = props
  const store = useDocumentFields()?.object
  const { message, title } = useTexts()
  // Єдиної ТЧ не називаємо: «Рядки: ваші рядки» було б повтором.
  const single = useCatalogEntry(object).tabularSections.length === 1
  const name = title(
    `catalog.${object}.${section.name}`,
    section.title,
    section.name
  )
  return createElement(
    "div",
    {
      ...{ ref: place, className: "simetra-card__section" },
      ...{ onFocus, onBlur, onKeyDown },
    },
    store !== undefined && problemAt?.section === section.name
      ? createElement(ChoiceNotice, {
          ...{ store, problem: choice?.problem, id: problemAt.id },
        })
      : null,
    createElement(
      "div",
      { className: "simetra-card__section-head" },
      createElement(
        "h2",
        {
          id: headingId,
          className:
            props.alone === true && props.side === undefined
              ? "simetra-hidden-text"
              : "simetra-card__section-title",
        },
        props.side === undefined
          ? name
          : single
            ? message(SIDES[props.side][0])
            : `${name}: ${message(SIDES[props.side][1])}`
      ),
      store === undefined || choice === undefined || problemAt === undefined
        ? null
        : createElement(SectionSettings, {
            ...{ object, section, store, choice, name },
            reasonId: problemAt.id,
          })
    ),
    props.children
  )
}

/** «Settings…» of a section. */
function SectionSettings(props: {
  object: string
  section: CatalogEntrySection
  store: string
  choice: SectionColumns
  /** The title of the section. */
  name: string
  reasonId: string
}): ReactElement {
  const { object, section, store, choice, name, reasonId } = props
  const { offered, chosen, required, edit, look, problem, holder, fit } = choice
  const { message } = useTexts()
  const titles = useColumnTitles(object, section, offered)
  return createElement(TableSettingsButton, {
    ...{ table: holder, name },
    choice: {
      ...{ store, edit, problem, reasonId },
      available: offered,
      // Без показаних лише через відмову: вікно записало б їх у вибір.
      chosen: chosen ?? [],
      titleOf: ({ name }) => titles[name]!,
      lockOf: ({ name }) =>
        required[name] === undefined ? undefined : message("columns.required"),
      onFit: () => fit.current?.(),
      look,
      // Рядок частини від щільності не залежить.
      hasDensity: false,
    },
    area: () =>
      holder.current?.closest<HTMLElement>(".simetra-card__table-box") ?? null,
    // Рядок вузької картки складено: колонок таблиця не має.
    narrowHint: () =>
      holder.current !== null &&
      getComputedStyle(holder.current).display === "none"
        ? "columns.narrowLines"
        : undefined,
  })
}

/** Under a table without lines. */
export function NoLines(): ReactElement {
  const { message } = useTexts()
  return createElement(
    "p",
    { "data-hint": "no-lines", className: "simetra-card__section-note" },
    message("lines.empty")
  )
}

/** The id of the header cell of a column. */
export const columnId = (headingId: string, column: FieldColumn): string =>
  `${headingId}-${column.name}`

/** The id of the words that say why the column has to be filled. */
export const requiredId = (headingId: string, column: FieldColumn): string =>
  `${columnId(headingId, column)}-required`

/** What the header cell and the cells of one column share. */
export const cellProps = ({ name, attribute }: FieldColumn) => ({
  key: name,
  "data-numeric": isNumeric(attribute) ? "" : undefined,
})

/** The cell shows nothing: a narrow card leaves it out of the summary. */
export const isEmptyValue = (
  values: Readonly<Record<string, unknown>>,
  name: string
): boolean => !isUnknownValue(values, name) && (values[name] ?? "") === ""

/**
 * The cells of one column in a line that a narrow card folds into a summary:
 * the first column leads it, the last number stands at its end.
 */
export const lineCellProps = (
  columns: readonly FieldColumn[],
  column: FieldColumn
) => ({
  ...cellProps(column),
  role: "cell",
  "data-summary":
    column === columns[0]
      ? "lead"
      : column ===
          columns.filter(({ attribute }) => isNumeric(attribute)).at(-1)
        ? "total"
        : undefined,
})

/** The titles of the columns by name, as the header says them. */
export type ColumnTitles = Readonly<Record<string, string>>

export function useColumnTitles(
  object: string,
  section: CatalogEntrySection,
  columns: readonly FieldColumn[]
): ColumnTitles {
  const { title } = useTexts()
  return useMemo(
    () =>
      Object.fromEntries(
        columns.map(({ name, attribute }) => [
          name,
          title(
            `catalog.${object}.${section.name}.${name}`,
            attribute.title,
            name
          ),
        ])
      ),
    [object, section, columns, title]
  )
}

/** Номер рядка й дії: без власної ширини вони ділили б вільне місце з кінцем. */
const fixedColumn = (width: string) =>
  createElement("col", { key: width, style: { width: `var(${width})` } })

/**
 * The table of a section in its scrolling frame; while the choice of columns is
 * being read — the place of the table.
 */
export function SectionTable(props: {
  object: string
  section: CatalogEntrySection
  headingId: string
  choice: SectionColumns
  /** The lines are entered: a cell before and a cell after the columns. */
  entry?: boolean
  /** The numbers of the lines stand with a word of difference. */
  marked?: boolean
  /** Every column is reached through the controls: the frame is no stop of Tab. */
  controls?: boolean
  /** What stands in the frame under the lines and does not scroll with them. */
  foot?: readonly ReactNode[]
  /** The id of the words about the whole section, for the frame of the table. */
  describedBy?: string | undefined
  /** The rows of the body. */
  children?: ReactNode
}): ReactElement {
  const { object, section, headingId, choice, entry, controls } = props
  const { foot = [] } = props
  const { offered, shown, widths, setWidths, editable, required } = choice
  const { holder } = choice
  const titles = useColumnTitles(object, section, offered)
  const table = useRef<HTMLTableElement>(null)
  const fit = (some: readonly FieldColumn[], when: SaveTime) => {
    const next: ColumnWidths = Object.assign(
      {},
      ...some.map(
        (column) =>
          table.current &&
          fitSectionColumn(
            table.current,
            column,
            shown!.indexOf(column) + (entry === true ? 1 : 0),
            titles[column.name]!
          )
      )
    )
    // Затиснутий `Enter` підбирає те саме: писати нема чого.
    if (Object.entries(next).some(([id, width]) => widths[id] !== width))
      setWidths(next, when)
  }
  useImperativeHandle(choice.fit, () => () => fit(shown ?? [], "after-pause"))
  // Типові колонки перескочили б, коли вибір прочитано.
  if (shown === undefined)
    return createElement(
      "div",
      { className: "simetra-card__table-frame" },
      createElement(
        "div",
        { "data-loading": "section", className: "simetra-card__table-loading" },
        createElement(Skeleton, { lines: PART_ROWS_EMPTY })
      )
    )
  // Перша колонка форми, хоч куди її пересунули: порядок ширини не міняє.
  const lead = shown.includes(offered[0]!) ? offered[0] : shown[0]
  const variables = columnVariables(shown, widths, lead, {
    edited: editable,
    leadWidth: "var(--spacing-column-lead-section)",
    numberWidth: "var(--spacing-column-number-section)",
  })
  const numbers =
    props.marked === true
      ? "--spacing-column-line-marked"
      : "--spacing-column-line"
  const edge = [
    "var(--spacing-table-number)",
    ...(entry === true ? ["var(--spacing-column-actions)"] : []),
  ]
  // Широка таблиця прокручується у своїй рамці, а не разом зі сторінкою.
  // WebKit сам не дає такій рамці фокуса, тож клавіатура дістала б лише
  // видимі колонки. Контрол же прокручує рамку до себе сам, і зупинка на ній
  // була б зайвою; фокус рамка приймає й тоді.
  const box = createElement(
    "div",
    {
      role: "region",
      "aria-labelledby": headingId,
      "aria-describedby": props.describedBy,
      tabIndex: controls === true ? -1 : 0,
      className: "simetra-card__table-box",
      // Скільки закриває закріплене: рамка колонок не знає, їхні змінні стоять
      // на `colgroup`. Тут — ширина з вибору, і рух межі рамки не чіпає.
      style: {
        [PINNED]:
          shown[0] &&
          firstWidth(variables[columnVariable(shown[0].name)]!, edge, "always"),
        "--spacing-table-number":
          entry === true ? `var(${numbers})` : undefined,
      } as CSSProperties,
      ...MARKS_MOVED,
    },
    createElement(
      "table",
      {
        ref: table,
        // Ролі явні: на вузькому екрані рядок стає блоком, і без них диктор
        // таблиці не почув би.
        role: "table",
        "data-section": section.name,
        "aria-labelledby": headingId,
        className:
          entry === true
            ? "simetra-card__table simetra-card__table--entry"
            : "simetra-card__table",
        ...lookAttributes(choice.look),
      },
      // Змінні — на `colgroup`, а не на таблиці: рух межі не перераховує
      // стилів кожної клітинки.
      createElement(
        "colgroup",
        {
          ref: holder,
          style: variables as CSSProperties,
        },
        entry === true ? fixedColumn(numbers) : null,
        shown.map(({ name }, at) => {
          const width = `var(${columnVariable(name)})`
          return createElement("col", {
            key: `column:${name}`,
            style: { width: at === 0 ? firstWidth(width, edge) : width },
          })
        }),
        entry === true ? fixedColumn("--spacing-column-actions") : null,
        // Вільне місце рамки: колонки не розтягуються.
        createElement("col", { key: "end" })
      ),
      createElement(
        "thead",
        { role: "rowgroup" },
        createElement(
          "tr",
          { role: "row" },
          entry === true ? createElement("td", { role: "cell" }) : null,
          ...shown.map((column) => {
            const { name, attribute } = column
            const { id } = attribute
            const isRequired = required[name] !== undefined
            return createElement(
              "th",
              {
                ...cellProps(column),
                role: "columnheader",
                scope: "col",
                "data-column": name,
                // Інакше назва клітинки зібрала б і підпис ручки.
                "aria-labelledby": isRequired
                  ? `${columnId(headingId, column)} ${requiredId(headingId, column)}`
                  : columnId(headingId, column),
              },
              createElement(
                "div",
                { className: "simetra-card__column" },
                // Ім'я поля в рядку — назва колонки без позначки.
                createElement(
                  "span",
                  {
                    id: columnId(headingId, column),
                    className: "simetra-card__column-title",
                  },
                  titles[name]
                ),
                isRequired
                  ? createElement(RequiredMark, {
                      id: requiredId(headingId, column),
                      required: required[name]!,
                    })
                  : null
              ),
              // Ширину тримають за id: без нього її нікуди записати.
              id === undefined
                ? null
                : createElement(ColumnHandle, {
                    title: titles[name]!,
                    name,
                    holder,
                    width: widths[id],
                    onDrag: () => holdFarLines(table.current!),
                    onRelease: (width) => setWidths({ [id]: width }, "now"),
                    onStep: (width) =>
                      setWidths({ [id]: width }, "after-pause"),
                    onFit: () => fit([column], "now"),
                  })
            )
          }),
          entry === true
            ? createElement("td", { role: "cell", colSpan: WITH_END })
            : END_CELL
        )
      ),
      createElement("tbody", { role: "rowgroup" }, props.children)
    )
  )
  return createElement(
    "div",
    { className: "simetra-card__table-frame" },
    box,
    foot.length === 0
      ? null
      : createElement("div", { className: "simetra-card__table-foot" }, foot)
  )
}

/** Клітинка дій тягнеться й на порожній кінець: риска рядка йде до краю. */
export const WITH_END = 2
/** Порожній кінець рядка, що дій не має: диктору його не кажемо. */
const END_CELL = createElement("td", { key: "end", "aria-hidden": true })

/**
 * The totals of the shown lines, for {@link SectionTable} `foot`; empty — no
 * shown column is marked `total`, or there are no lines.
 */
// Не `aria-live`: диктор читав би суму на кожну введену цифру.
export function useTotalsFoot(
  lines: FormSection["lines"],
  lineErrors: FormSection["lineErrors"],
  columns: readonly FieldColumn[],
  titles: ColumnTitles
): readonly ReactElement[] {
  const { message } = useTexts()
  const options = useTextOptions()
  // Набір у шапці документа рядків не міняє, тож і суми не рахує.
  const totals = useMemo(
    () =>
      lineTotals(
        { lines, lineErrors },
        columns.map(({ attribute }) => attribute)
      ),
    [lines, lineErrors, columns]
  )
  if (lines.length === 0 || totals.length === 0) return []
  const item = (
    key: string,
    label: string,
    value: ReactNode,
    hint?: ReactElement
  ) =>
    createElement(
      "span",
      { key, className: "simetra-card__total" },
      `${label} `,
      value,
      hint
    )
  const number = (text: string | number) =>
    createElement("span", { className: "simetra-card__total-value" }, text)
  return [
    createElement(
      "div",
      { key: "totals", className: "simetra-card__totals" },
      item("lines", message("totals.lines"), number(lines.length)),
      totals.map(({ attribute, sum, unknown }) =>
        item(
          attribute.name,
          // Два «Разом» людина не розрізнила б.
          totals.length === 1
            ? message("totals.sum")
            : (titles[attribute.name] ?? attribute.name),
          sum === undefined
            ? createElement(
                "span",
                { "aria-hidden": true, className: "simetra-card__total-value" },
                "—"
              )
            : number(numberText(attribute, sum, options)),
          // Причину видно словами: `title` на дотику не відкрити.
          unknown === undefined
            ? undefined
            : createElement(
                "span",
                { "data-hint": unknown },
                ` ${message(`totals.${unknown}`)}`
              )
        )
      )
    ),
  ]
}

/** One line for display only; with `place` it stands in a table of entry. */
export function ReadLine(props: {
  columns: readonly FieldColumn[]
  line: {
    readonly key: string
    readonly values: Readonly<Record<string, unknown>>
  }
  rowScope: RowScope | null | undefined
  target(
    column: FieldColumn,
    values: Readonly<Record<string, unknown>>
  ): HostTarget | undefined
  titles?: ColumnTitles
  /** The number of the line, from 1. */
  place?: number
  /** How the line differs from the other side, in a conflict. */
  mark?: LineMark | undefined
}): ReactElement {
  const { columns, line, rowScope, target, titles, place, mark } = props
  return createElement(
    "tr",
    {
      role: "row",
      ...(place === undefined
        ? { "data-line-key": line.key }
        : { "data-server-line": line.key }),
    },
    place === undefined
      ? null
      : createElement(
          "th",
          { role: "rowheader", scope: "row" },
          place,
          createElement(MarkText, { mark })
        ),
    ...columns.map((column) =>
      createElement(
        "td",
        {
          ...lineCellProps(columns, column),
          "data-label": titles?.[column.name],
          "data-differs": mark?.fields.has(column.name) ? "" : undefined,
          "data-empty": isEmptyValue(line.values, column.name) ? "" : undefined,
        },
        createElement(RefView, {
          attribute: column.attribute,
          value: line.values[column.name],
          unknown: isUnknownValue(line.values, column.name),
          rowScope,
          target: target(column, line.values),
        })
      )
    ),
    place === undefined
      ? END_CELL
      : createElement("td", { role: "cell", colSpan: WITH_END })
  )
}
