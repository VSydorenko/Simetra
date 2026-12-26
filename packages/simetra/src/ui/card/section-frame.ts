import {
  createElement,
  type FocusEvent,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
} from "react"
import { useTargets, type RowView } from "simetra/data/react"
import type { CatalogEntrySection } from "simetra/model"
import { useCatalogIndex } from "../catalog"
import {
  isNumeric,
  isObjectRef,
  type FieldColumn,
  type HostTarget,
} from "../fields"
import { useTexts } from "../messages"

/*
 * Спільне двох таблиць ТЧ: рядків запису (`card-host.ts::Section`) і рядків,
 * які вводять (`lines-table.ts`).
 */

/** The heading of a section with its place in the card. */
export function SectionBox(props: {
  object: string
  section: CatalogEntrySection
  /** The id of the heading: it names the table. */
  headingId: string
  /** What the heading says after the title, when two tables show the section. */
  side?: string
  /** Gets the element of the section. */
  place?: Ref<HTMLDivElement>
  onFocus?(event: FocusEvent): void
  onBlur?(event: FocusEvent): void
  onKeyDown?(event: KeyboardEvent): void
  children?: ReactNode
}): ReactElement {
  const { object, section, headingId, place } = props
  const { onFocus, onBlur, onKeyDown } = props
  const { title } = useTexts()
  return createElement(
    "div",
    {
      ...{ ref: place, className: "simetra-card__section" },
      ...{ onFocus, onBlur, onKeyDown },
    },
    createElement(
      "h2",
      { id: headingId, className: "simetra-card__section-title" },
      title(`catalog.${object}.${section.name}`, section.title, section.name),
      props.side === undefined ? null : `: ${props.side}`
    ),
    props.children
  )
}

/** The id of the header cell of a column. */
export const columnId = (headingId: string, column: FieldColumn): string =>
  `${headingId}-${column.name}`

/** What the header cell and the cells of one column share. */
export const cellProps = ({ name, attribute }: FieldColumn) => ({
  key: name,
  "data-numeric": isNumeric(attribute) ? "" : undefined,
})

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
  /** The rows of the body. */
  children?: ReactNode
}): ReactElement {
  const { object, section, headingId, columns, entry, controls } = props
  const { title } = useTexts()
  // Широка таблиця прокручується у своїй рамці, а не разом зі сторінкою.
  // WebKit сам не дає такій рамці фокуса, тож клавіатура дістала б лише
  // видимі колонки. Контрол же прокручує рамку до себе сам, і зупинка на ній
  // була б зайвою; фокус рамка приймає й тоді.
  return createElement(
    "div",
    {
      role: "region",
      "aria-labelledby": headingId,
      tabIndex: controls === true ? -1 : 0,
      className: "simetra-card__table-box",
    },
    createElement(
      "table",
      {
        "data-section": section.name,
        "aria-labelledby": headingId,
        className:
          entry === true
            ? "simetra-card__table simetra-card__table--entry"
            : "simetra-card__table",
      },
      createElement(
        "thead",
        null,
        createElement(
          "tr",
          null,
          entry === true ? createElement("td") : null,
          ...columns.map((column) =>
            createElement(
              "th",
              {
                ...cellProps(column),
                id: columnId(headingId, column),
                scope: "col",
              },
              title(
                `catalog.${object}.${section.name}.${column.name}`,
                column.attribute.title,
                column.name
              )
            )
          ),
          entry === true ? createElement("td") : null
        )
      ),
      createElement("tbody", null, props.children)
    )
  )
}

/**
 * The targets of the references in the lines, read by the table: a cell that
 * reads its own would hold a view of the core each, and those are limited.
 */
export function useLineTargets(
  columns: readonly FieldColumn[],
  lines: readonly { readonly values: Readonly<Record<string, unknown>> }[]
): (
  column: FieldColumn,
  values: Readonly<Record<string, unknown>>
) => HostTarget | undefined {
  const catalog = useCatalogIndex()
  /** Об'єкт-ціль; `undefined` — читати нічого: показ від цілі не залежить. */
  const objectOf = ({ attribute }: FieldColumn): string | undefined => {
    if (!isObjectRef(attribute)) return undefined
    const entry = catalog.byId.get(attribute.ref!.object)
    return entry?.presentation === undefined
      ? undefined
      : `${entry.kind}.${entry.name}`
  }
  const keyOf = (value: unknown) =>
    typeof value === "string" && value !== "" ? value : undefined
  const targetOf = useTargets(
    columns.flatMap((column) => {
      const object = objectOf(column)
      return object === undefined
        ? []
        : [
            {
              object,
              keys: lines.flatMap(
                ({ values }) => keyOf(values[column.name]) ?? []
              ),
            },
          ]
    })
  )
  return (column, values) => {
    const object = objectOf(column)
    const key = keyOf(values[column.name])
    if (object === undefined || key === undefined) return undefined
    const row: RowView | null | "reading" = targetOf(object, key)
    // `null` сказав би полю читати ціль самому.
    return row ?? "absent"
  }
}
