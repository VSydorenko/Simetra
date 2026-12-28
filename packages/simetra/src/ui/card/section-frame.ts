import {
  createElement,
  useMemo,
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
import { useTextOptions, useTexts } from "../messages"
import { RequiredMark, type RequiredFor } from "../primitives/field"
import { MarkText, type LineMark } from "./line-marks"

/*
 * Спільне двох таблиць ТЧ: рядків запису (`card-host.ts::Section`) і рядків,
 * які вводять (`lines-table.ts`).
 */

/** The heading of a side: alone, and after the title of one of many sections. */
const SIDES = {
  mine: ["lines.yours", "lines.sideMine"],
  server: ["lines.onServer", "lines.sideServer"],
} as const satisfies Record<LinesSide, readonly [MessageKey, MessageKey]>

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
  /** Gets the element of the section. */
  place?: Ref<HTMLDivElement>
  onFocus?(event: FocusEvent): void
  onBlur?(event: FocusEvent): void
  onKeyDown?(event: KeyboardEvent): void
  children?: ReactNode
}): ReactElement {
  const { object, section, headingId, place } = props
  const { onFocus, onBlur, onKeyDown } = props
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
    props.children
  )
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

export type RequiredColumns = Readonly<Record<string, RequiredFor | undefined>>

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

/** The table of a section in its scrolling frame. */
export function SectionTable(props: {
  object: string
  section: CatalogEntrySection
  headingId: string
  columns: readonly FieldColumn[]
  /** The lines are entered: a cell before and a cell after the columns. */
  entry?: boolean
  /** Every column is reached through the controls: the frame is no stop of Tab. */
  controls?: boolean
  /** The columns a person has to fill, marked before any refusal. */
  required?: RequiredColumns
  /** What stands in the frame under the lines and does not scroll with them. */
  foot?: readonly ReactNode[]
  /** The id of the words about the whole section, for the frame of the table. */
  describedBy?: string | undefined
  /** The rows of the body. */
  children?: ReactNode
}): ReactElement {
  const { object, section, headingId, columns, entry, controls } = props
  const { foot = [] } = props
  const { required = {} } = props
  const titles = useColumnTitles(object, section, columns)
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
    },
    createElement(
      "table",
      {
        // Ролі явні: на вузькому екрані рядок стає блоком, і без них диктор
        // таблиці не почув би.
        role: "table",
        "data-section": section.name,
        "aria-labelledby": headingId,
        className:
          entry === true
            ? "simetra-card__table simetra-card__table--entry"
            : "simetra-card__table",
      },
      createElement(
        "thead",
        { role: "rowgroup" },
        createElement(
          "tr",
          { role: "row" },
          entry === true ? createElement("td", { role: "cell" }) : null,
          ...columns.map((column) =>
            createElement(
              "th",
              {
                ...cellProps(column),
                role: "columnheader",
                scope: "col",
                // Частка від кількості, а не від вмісту: з першим рядком шапка
                // не стрибає.
                style:
                  entry === true
                    ? { width: `${100 / columns.length}%` }
                    : undefined,
              },
              // Ім'я поля в рядку — назва колонки без позначки.
              createElement(
                "span",
                { id: columnId(headingId, column) },
                titles[column.name]
              ),
              required[column.name] === undefined
                ? null
                : createElement(RequiredMark, {
                    id: requiredId(headingId, column),
                    required: required[column.name]!,
                  })
            )
          ),
          entry === true ? createElement("td", { role: "cell" }) : null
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
    place === undefined ? null : createElement("td", { role: "cell" })
  )
}
