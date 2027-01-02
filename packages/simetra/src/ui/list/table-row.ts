import {
  createElement,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from "react"
import type { RowView } from "simetra/data/react"
import { isUnknownValue } from "simetra/data"
import type { CatalogIndex } from "simetra/model"
import { fieldKind } from "simetra/ui/model"
import {
  HostFieldView,
  includedTarget,
  isNumeric,
  isObjectRef,
  type FieldColumn,
  type useLineTargets,
  type useRefsRead,
  useFieldText,
} from "../fields"
import { cellWidth } from "./column-width"

/** What a row of the table is made of: any read that gives rows has it. */
export interface TableRowData {
  readonly key: string
  readonly values: Readonly<Record<string, unknown>>
  /** The targets that came with the row; `null` — empty or not visible. */
  readonly refs?: Readonly<Record<string, RowView | null>> | undefined
}

/** What a host shows in a cell instead of the value of the column. */
export interface OwnCell {
  readonly content: ReactNode
  /** What the eye reads in it: the width of the column is fitted to it. */
  readonly text: string
  /** Nothing in it is for the eye. */
  readonly isBlank: boolean
}

/** What a narrow row shows: the first column, and up to two under it. */
export interface NarrowLines {
  readonly first: FieldColumn | undefined
  readonly visible: readonly FieldColumn[]
  /** The cell that names the row, with the signs of the record. */
  readonly bearer: FieldColumn | undefined
  /** The columns of the second line after a dot that divides it. */
  readonly divided: readonly FieldColumn[]
  /** The number at the end of the first line. */
  readonly value?: FieldColumn | undefined
  /** The enumeration with tones that stands at the end of the row. */
  readonly toned: FieldColumn | undefined
}

/** The enumeration of the column gives a tone to a value of its own. */
const hasTones = ({ attribute }: FieldColumn): boolean =>
  attribute.array !== true &&
  attribute.enumValues?.some(({ tone }) => tone !== undefined) === true

/** The columns a narrow row shows; one choice for its cells and its end. */
export function narrowLines(
  values: TableRowData["values"],
  columns: readonly FieldColumn[],
  options: {
    lead: FieldColumn | undefined
    /** The row ends with a cell for its states. */
    hasEnd: boolean
    /** The end of the row tells the column better than the second line. */
    isAside?(column: FieldColumn): boolean
    cell?(column: FieldColumn): OwnCell | undefined
  }
): NarrowLines {
  // Перелік із тонами — стан запису, тож стоїть праворуч; без кінця рядка йому
  // там нема місця. Єдина колонка лишається: рядок без назви нічого не каже.
  // Знаки запису несе назва рядка, а коли її серед трьох немає — перша:
  // інакше їх не було б видно.
  const toned =
    options.hasEnd && columns.length > 1 ? columns.find(hasTones) : undefined
  const [first, second, ...others] = columns.filter(
    (column) => column !== toned
  )
  const third = others.find((column) => options.isAside?.(column) !== true)
  const visible = [first, second, third].filter((one) => one !== undefined)
  const isShown = (column: FieldColumn) => {
    if (
      isUnknownValue(values, column.name) ||
      // Про такий тип словами каже й порожнє значення.
      fieldKind(column.attribute) === "unsupported"
    )
      return true
    const own = options.cell?.(column)
    return own === undefined ? (values[column.name] ?? "") !== "" : !own.isBlank
  }
  return {
    first,
    visible,
    bearer: visible.find((column) => column === options.lead) ?? visible[0],
    // Без сусіда крапка між значеннями нічого не ділила б.
    divided:
      second !== undefined &&
      third !== undefined &&
      isShown(second) &&
      isShown(third)
        ? [third]
        : [],
    toned,
  }
}

/** Ширина й вигляд клітинки: одні для шапки й рядка. */
export const cellProps = (
  column: FieldColumn,
  isLead: boolean,
  isFirst: boolean
) => ({
  className: "simetra-list__cell",
  "data-numeric": isNumeric(column.attribute) ? "" : undefined,
  "data-lead": isLead ? "" : undefined,
  // Ширину клітинка читає зі змінної сітки: нова ширина рядків не чіпає.
  style: { flexBasis: cellWidth(column, isLead, isFirst) },
})

/** Перший рядок сітки — заголовок, а нумерація — з одиниці. */
export const rowIndexOf = (index: number): number => index + 2

/** What the cells of references need beside the row. */
export interface RowTargets {
  catalog: CatalogIndex
  /** How far the targets of the view are read: see `useRefsRead`. */
  refsRead?: ReturnType<typeof useRefsRead> | undefined
  /** The target of a column the view does not include: see `useLineTargets`. */
  targetOf?: ReturnType<typeof useLineTargets> | undefined
}

/** Значення клітинки з ціллю посилання: одне для показу й для підбору ширини. */
function shownValue(
  { values, refs }: Pick<TableRowData, "values" | "refs">,
  column: FieldColumn,
  { catalog, refsRead, targetOf }: RowTargets
) {
  const { name, attribute } = column
  const { ref } = attribute
  // Колонка поза `include` цілі в рядку не має: її дає окреме читання
  // хоста, а без нього назви тут ніхто не знає.
  const known = refs?.[name]
  const target =
    known === undefined
      ? targetOf?.(column, values)
      : known === null && refsRead === "failed"
        ? ({ state: "unreadable" } as const)
        : includedTarget(known, refsRead === "reading")
  const entry =
    ref !== undefined && isObjectRef(attribute)
      ? catalog.byId.get(ref.object)
      : undefined
  return {
    attribute,
    value: values[name],
    unknown: isUnknownValue(values, name),
    target:
      entry === undefined || target === undefined
        ? undefined
        : { row: target, entry },
  }
}

/** The text a cell of {@link tableRow} shows; `own` — what the host gives it. */
export function useCellText(
  targets: RowTargets
): (
  row: Pick<TableRowData, "values" | "refs">,
  column: FieldColumn,
  own: OwnCell | undefined
) => string {
  const text = useFieldText()
  return (row, column, own) =>
    own?.text ?? text(shownValue(row, column, targets))
}

export interface TableRowOptions extends RowTargets {
  row: TableRowData
  /** Position in the rows of the view, not in the rendered window. */
  index: number
  columns: readonly FieldColumn[]
  /** The column that names the row. */
  lead?: FieldColumn | undefined
  /** {@link narrowLines} of this row. */
  lines: NarrowLines
  selected?: boolean | undefined
  /** The name of the row is struck out. */
  isStruck?: boolean
  /** The signs before the name of the row. */
  signs?: ReactNode
  /** The content of a cell instead of the value of its column. */
  cell?(column: FieldColumn): OwnCell | undefined
  /** The last cell; without it the row ends with its last column. */
  end?: ReactNode
  /**
   * `page` — the gesture asks for the page: `Ctrl` or `Cmd` was held. Without it
   * the row opens nothing and is no Tab stop.
   */
  onOpen?: ((key: string, page: boolean) => void) | undefined
}

/**
 * One row of `ListTable`: the cells of the columns and what the host adds. A
 * function, not a component: a host whose row loses its values draws another
 * `div` in the same place, and the element with the focus stays.
 */
export function tableRow(props: TableRowOptions): ReactElement {
  const { row, lines, onOpen } = props
  const open =
    onOpen &&
    ((event: { ctrlKey: boolean; metaKey: boolean }) =>
      onOpen(row.key, event.ctrlKey || event.metaKey))
  return createElement(
    "div",
    {
      role: "row",
      "aria-rowindex": rowIndexOf(props.index),
      "aria-selected": props.selected,
      tabIndex: open && 0,
      className: "simetra-list__row",
      "data-marked": props.isStruck ? "" : undefined,
      onClick: open,
      "data-still": open === undefined ? "" : undefined,
      onKeyDown:
        open &&
        ((event: KeyboardEvent) => {
          if (event.key === "Enter") open(event)
        }),
    },
    ...props.columns.map((column) => {
      const own = props.cell?.(column)
      const shown = shownValue(row, column, props)
      // Назви цілі немає: слова про це назвою бути не мають і на вигляд.
      const isUntold =
        shown.target !== undefined &&
        !(shown.target.row !== null && "values" in shown.target.row)
      return createElement(
        "span",
        {
          key: column.name,
          role: "gridcell",
          ...cellProps(
            column,
            column === props.lead,
            column === props.columns[0]
          ),
          "data-bearer": column === lines.bearer ? "" : undefined,
          // Лінія вузького рядка; решту колонок він ховає.
          "data-line":
            column === lines.value
              ? "value"
              : lines.visible.includes(column)
                ? column === lines.first
                  ? 1
                  : 2
                : undefined,
          "data-after": lines.divided.includes(column) ? "" : undefined,
        },
        column === lines.bearer ? props.signs : null,
        own === undefined
          ? isUntold
            ? createElement(
                "span",
                { className: "simetra-list__words" },
                createElement(HostFieldView, shown)
              )
            : createElement(HostFieldView, shown)
          : own.content
      )
    }),
    props.end
  )
}
