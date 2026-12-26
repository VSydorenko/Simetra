import { Plus } from "lucide-react"
import {
  createElement,
  memo,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from "react"
import { isUnknownValue } from "simetra/data"
import {
  sectionLineFields,
  type CatalogEntrySection,
  type CommandError,
} from "simetra/model"
import {
  refusalPlaces,
  type DraftLine,
  type FormChange,
  type FormSection,
  type MessageKey,
} from "simetra/ui/model"
import { useCatalogEntry, useCatalogIndex } from "../catalog"
import {
  HostFieldEditor,
  RefView,
  namedColumns,
  isEditableType,
  requiredFor,
  type FieldColumn,
  useLineTargets,
  type HostTarget,
  type RowScope,
} from "../fields"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import {
  MenuButton,
  MenuList,
  useMenuHandle,
  type MenuHandle,
  type MenuItem,
} from "../primitives/menu"
import { NoticeBand, stateTone } from "../primitives/notice"
import { RefusalText } from "../refusal"
import { useReturnFocus } from "../return-focus"
import { useRefusalPlace } from "./posting"
import { MarkText, lineMarks, type LineMark } from "./line-marks"
import {
  SectionBox,
  SectionTable,
  cellProps,
  columnId,
  requiredId,
  useColumnTitles,
  useTotalsFoot,
  type ColumnTitles,
  type RequiredColumns,
} from "./section-frame"
import { ValueBox } from "./value-box"

/** A control of the table by the line and its marker, never by its place. */
interface Spot {
  /** The key of the line; none — the control stands under the table. */
  readonly rowId?: string | undefined
  /** `field` — the editor of a column, `do` — a button, `action` — the menu. */
  readonly by: "field" | "do" | "action"
  readonly name: string
}

const ADD: Spot = { by: "do", name: "addLine" }
/** The button «…» of a line: its actions stand in the menu, outside the row. */
const menuOf = (rowId: string | undefined): Spot => ({
  rowId,
  by: "action",
  name: "more",
})

const rowKeyOf = (element: Element) =>
  element.closest<HTMLElement>("[data-line-key]")?.dataset.lineKey

function spotOf(element: Element): Spot | undefined {
  const marked = element.closest<HTMLElement>(
    "[data-field], [data-do], [data-action]"
  )
  if (marked === null) return undefined
  const { field, do: act, action } = marked.dataset
  const rowId = rowKeyOf(marked)
  if (field !== undefined) return { rowId, by: "field", name: field }
  return act !== undefined
    ? { rowId, by: "do", name: act }
    : { rowId, by: "action", name: action! }
}

const elementAt = (section: Element | null, { rowId, by, name }: Spot) =>
  [...(section?.querySelectorAll<HTMLElement>(`[data-${by}]`) ?? [])].find(
    (one) => one.dataset[by] === name && rowKeyOf(one) === rowId
  )

/**
 * Whether `Enter` belongs to the table: it was pressed in a one-line input of
 * a cell, and the input has no use of its own for it.
 */
// Перелік дозволеного: кнопка, перемикач, багаторядковий текст і пункт списку
// в порталі, чиї події React веде сюди ж, вживають Enter самі.
function isFreeEnter(event: KeyboardEvent): boolean {
  const { key, target, nativeEvent } = event
  return (
    key === "Enter" &&
    !(event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) &&
    // Затиснута клавіша додавала б рядок за рядком.
    !event.repeat &&
    // Enter, що завершує набір IME, Safari шле вже після нього, з кодом 229.
    !nativeEvent.isComposing &&
    event.keyCode !== 229 &&
    !nativeEvent.defaultPrevented &&
    (target as Element).matches(
      'input[data-field]:not([type="checkbox"], [aria-expanded="true"])'
    )
  )
}

/** What a row of the table asks for; the same object in every frame. */
interface LineActs {
  enter(
    rowId: string,
    attribute: string,
    value: unknown,
    error?: CommandError
  ): void
}

interface LineProps {
  section: string
  headingId: string
  columns: readonly FieldColumn[]
  /** The columns with an editor. */
  editable: ReadonlySet<string>
  line: DraftLine
  /** The place on the screen, from 1; it never goes to the server. */
  place: number
  errors: FormSection["lineErrors"][string] | undefined
  blocked: boolean
  rowScope: RowScope | null | undefined
  /** The values of the header the references of the line are narrowed by. */
  header: Readonly<Record<string, unknown>>
  /** The targets of the references by column. */
  targets: Readonly<Record<string, HostTarget | undefined>>
  acts: LineActs
  /** The menu with the actions of a line, one for the table. */
  menu: MenuHandle
  /** How the line differs from the one on the server, in a conflict. */
  mark: LineMark | undefined
  titles: ColumnTitles
  required: RequiredColumns
}

const NO_TARGETS: LineProps["targets"] = {}

type ByName = Readonly<Record<string, unknown>>

const sameByName = (a: ByName, b: ByName) =>
  Object.keys({ ...a, ...b }).every((name) => a[name] === b[name])

/** Набір в одній клітинці малює один рядок: решта має ті самі властивості. */
const sameLine = (before: LineProps, after: LineProps) =>
  (Object.keys(after) as (keyof LineProps)[]).every((name) =>
    // Ці два складає кожен кадр: порівнюється вміст, а не об'єкт.
    name === "targets" || name === "header"
      ? sameByName(before[name], after[name])
      : Object.is(before[name], after[name])
  )

const Line = memo(function Line(props: LineProps): ReactElement {
  const { section, headingId, columns, editable, line, place, menu } = props
  const { errors, blocked, rowScope, header, targets, acts, mark, titles } =
    props
  const { required } = props
  const { message } = useTexts()
  const id = `${headingId}-${line.key}`
  return createElement(
    "tr",
    { role: "row", "data-line-key": line.key },
    createElement(
      "th",
      { id, role: "rowheader", scope: "row" },
      place,
      createElement(MarkText, { mark })
    ),
    ...columns.map((column) => {
      const { name, attribute } = column
      const error = errors?.[name]
      const errorId = `${id}-${name}-error`
      // Невідоме цій версії значення поле видало б за порожнє; з відмовою воно —
      // недописане людиною.
      const edits =
        !blocked &&
        editable.has(name) &&
        (error !== undefined || !isUnknownValue(line.values, name))
      const value = line.values[name]
      const target = targets[name]
      return createElement(
        "td",
        {
          ...cellProps(column),
          role: "cell",
          "data-label":
            required[name] === undefined ? titles[name] : `${titles[name]} *`,
          "data-differs": mark?.fields.has(name) ? "" : undefined,
          // Недописане й невибране мають відмову: їх порожніми не названо.
          "data-empty":
            edits && error === undefined && (value ?? "") === ""
              ? ""
              : undefined,
        },
        createElement(
          ValueBox,
          { attribute, view: !edits },
          edits
            ? createElement(HostFieldEditor, {
                id: `${id}-${name}`,
                name: `${section}.${line.key}.${name}`,
                "aria-labelledby": `${columnId(headingId, column)} ${id}`,
                "aria-describedby":
                  [
                    ...(error === undefined ? [] : [errorId]),
                    ...(required[name] === undefined
                      ? []
                      : [requiredId(headingId, column)]),
                  ].join(" ") || undefined,
                "aria-required": required[name] === "save" || undefined,
                "aria-invalid": error === undefined ? undefined : true,
                attribute,
                value,
                rowScope,
                record: { values: line.values, header },
                target,
                onChange: (next, refused) =>
                  acts.enter(line.key, name, next, refused),
              })
            : createElement(RefView, {
                attribute,
                value,
                unknown: isUnknownValue(line.values, name),
                rowScope,
                target,
              })
        ),
        error === undefined
          ? null
          : createElement(
              "div",
              { id: errorId, className: "simetra-field__error" },
              createElement(
                "span",
                { "data-field-error": error.code },
                createElement(RefusalText, { error })
              )
            )
      )
    }),
    createElement(
      "td",
      { role: "cell" },
      blocked
        ? null
        : createElement(
            "div",
            { className: "simetra-card__line-actions" },
            createElement(MenuButton, {
              handle: menu,
              of: line.key,
              label: `${message("lines.actions")} ${place}`,
            })
          )
    )
  )
}, sameLine)

/**
 * The lines of a tabular section that are being entered: a view of one
 * {@link FormSection}. It holds no copy of the lines, so they leave the page in
 * the frame the state stops giving them. While the section is `blocked` it only
 * shows them and says why.
 */
export function LinesTable(props: {
  /** Logical object name `"<kind>.<name>"`. */
  object: string
  section: CatalogEntrySection
  shown: FormSection
  /** The columns the form names; without them — every one. */
  columns?: readonly string[] | undefined
  /** The tab says the title of the section: the heading is for a reader only. */
  alone?: boolean
  /** What the user has to decide about the section, under its heading. */
  decision?: ReactNode
  /** What the refusal in `shown` left undone, said before it. */
  refusalLead: MessageKey | undefined
  /** The scope of the record: it narrows the targets of the references. */
  rowScope: RowScope | null | undefined
  /** The working values of the header of the record. */
  header: Readonly<Record<string, unknown>>
  /**
   * `change` of the state on the screen: whether it was taken. The caller tells
   * what was not.
   */
  change(changes: readonly FormChange[]): boolean
}): ReactElement {
  const { object, section, shown, change } = props
  const { lines, blocked, lineErrors, error, server } = shown
  const marks = useMemo(
    () =>
      server?.read === true
        ? lineMarks(section, server.differences).mine
        : undefined,
    [section, server]
  )
  const { message } = useTexts()
  const catalog = useCatalogIndex()
  const headingId = useId()
  const entry = useCatalogEntry(object)
  const place = useRefusalPlace(object, entry, error)
  // Назва самої ТЧ уже стоїть над відмовою.
  const inside = refusalPlaces(error, entry).some(
    (at) => at.section !== undefined && (at.line ?? at.field) !== undefined
  )
  const columns = useMemo(
    () => namedColumns(section, props.columns),
    [section, props.columns]
  )
  // Поля поза цим переліком запис не бере: редактор обіцяв би зайве.
  const editable = useMemo(() => {
    const written = new Set(sectionLineFields(section).map(({ name }) => name))
    return new Set(
      columns
        .filter(
          ({ name, attribute }) =>
            written.has(name) && isEditableType(attribute, catalog)
        )
        .map(({ name }) => name)
    )
  }, [section, columns, catalog])
  // Картка складає скоуп щокадру: інший об'єкт перемалював би всі рядки.
  const { rowScope: given } = props
  const rowScope = useMemo(
    () => given,
    [given === null, given?.kind, given?.value]
  )
  // У рядок — лише значення шапки, за якими звужують його посилання: з усією
  // шапкою набір в іншому її полі перемалював би всі рядки.
  const header = Object.fromEntries(
    columns
      .flatMap(({ attribute }) => attribute.choice ?? [])
      .filter((condition) => condition.header === true)
      .map(({ from }) => [from, props.header[from]])
  )
  const targetOf = useLineTargets(columns, lines)
  const titles = useColumnTitles(object, section, columns)
  const totals = useTotalsFoot(lines, lineErrors, columns, titles)
  const required = useMemo<RequiredColumns>(
    () =>
      Object.fromEntries(
        columns
          .filter(({ name }) => editable.has(name))
          .map(({ name, attribute }) => [name, requiredFor(attribute)])
      ),
    [columns, editable]
  )

  const now = useRef({ change, lines, name: section.name })
  useLayoutEffect(() => {
    now.current = { change, lines, name: section.name }
  })

  const box = useRef<HTMLDivElement>(null)
  /** Куди стане фокус після дії над рядками; `added` — у новий рядок. */
  const next = useRef<Spot | "added">(undefined)
  /** Де стояв фокус, коли контрол зник; фокус тим часом на рамці таблиці. */
  const left = useRef<Spot>(undefined)
  const frame = () => box.current?.querySelector<HTMLElement>('[role="region"]')
  // Перед `useReturnFocus`: фокус іде одразу на місце, а не через рамку.
  useLayoutEffect(() => {
    const goal = next.current
    next.current = undefined
    if (blocked !== undefined) return
    const back = left.current
    left.current = undefined
    if (goal !== undefined) {
      const first = columns.find(({ name }) => editable.has(name))
      const spot =
        goal !== "added"
          ? goal
          : first === undefined
            ? menuOf(lines.at(-1)?.key)
            : {
                rowId: lines.at(-1)?.key,
                by: "field" as const,
                name: first.name,
              }
      elementAt(box.current, spot)?.focus()
      // Хто за час збереження пішов деінде, там і лишається.
    } else if (back !== undefined && document.activeElement === frame())
      elementAt(box.current, back)?.focus()
  })
  const onFocus = useReturnFocus((focused) => {
    const spot = spotOf(focused)
    return () => {
      left.current = spot
      return [frame()]
    }
  })

  // Номер — нове місце рядка; `turn` дає новий вузол: однакове двічі підряд
  // диктор інакше промовчав би.
  const [said, setSaid] = useState<{
    what: MessageKey
    line: number
    turn: number
  }>()

  const acts = useMemo<
    LineActs & {
      add(): void
      /** Moves the line one place up (`-1`) or down (`1`). */
      move(rowId: string, by: -1 | 1): void
      remove(rowId: string): void
    }
  >(() => {
    const edit = (one: LineEditOf) =>
      now.current.change([{ section: now.current.name, ...one }])
    const done = (what: MessageKey, line: number, spot: Spot | "added") => {
      next.current = spot
      setSaid((before) => ({ what, line, turn: (before?.turn ?? 0) + 1 }))
    }
    return {
      add() {
        const { length } = now.current.lines
        if (edit({ type: "add" })) done("lines.added", length + 1, "added")
      },
      enter(rowId, attribute, value, refused) {
        edit({
          type: "cell",
          rowId,
          attribute,
          value,
          ...(refused === undefined ? {} : { error: refused }),
        })
      },
      move(rowId, by) {
        const rowIds = now.current.lines.map(({ key }) => key)
        const from = rowIds.indexOf(rowId)
        rowIds.splice(from, 1)
        rowIds.splice(from + by, 0, rowId)
        if (edit({ type: "order", rowIds }))
          done("lines.moved", from + by + 1, menuOf(rowId))
      },
      remove(rowId) {
        const { lines: before } = now.current
        const at = before.findIndex(({ key }) => key === rowId)
        const neighbour = before[at + 1] ?? before[at - 1]
        if (edit({ type: "remove", rowId }))
          done(
            "lines.removed",
            at + 1,
            neighbour === undefined ? ADD : menuOf(neighbour.key)
          )
      },
    }
  }, [])

  // Людина перейшла в інший контрол: повернення на рамку — вже її вибір.
  const onBlur = ({ relatedTarget }: FocusEvent) => {
    if (relatedTarget !== null) left.current = undefined
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (
      blocked !== undefined ||
      !isFreeEnter(event) ||
      rowKeyOf(event.target as Element) !== lines.at(-1)?.key
    )
      return
    // Рядок додано: форма навколо картки цим Enter не відправляється.
    event.preventDefault()
    acts.add()
  }

  const menu = useMenuHandle()
  const actionsOf = (rowId: string): readonly MenuItem[] => {
    const at = lines.findIndex(({ key }) => key === rowId)
    if (at === -1) return []
    return [
      {
        id: "lineUp",
        label: message("action.lineUp"),
        disabled: at === 0,
        onSelect: () => acts.move(rowId, -1),
      },
      {
        id: "lineDown",
        label: message("action.lineDown"),
        disabled: at === lines.length - 1,
        onSelect: () => acts.move(rowId, 1),
      },
      {
        id: "removeLine",
        label: message("action.removeLine"),
        onSelect: () => acts.remove(rowId),
      },
    ]
  }

  const foot = [
    lines.length > 0
      ? null
      : createElement(
          "p",
          {
            key: "empty",
            "data-hint": "no-lines",
            className: "simetra-card__section-note",
          },
          message("lines.empty")
        ),
    blocked === undefined
      ? createElement(
          Button,
          {
            key: "add",
            variant: "ghost",
            "data-do": ADD.name,
            onClick: acts.add,
          },
          createElement(Plus, { size: "1em", "aria-hidden": true }),
          message("action.addLine")
        )
      : null,
    ...totals,
  ].filter((part) => part !== null)

  return createElement(
    SectionBox,
    {
      ...{ object, section, headingId, place: box },
      alone: props.alone,
      ...{ onFocus, onBlur, onKeyDown },
      ...(server === undefined ? {} : { side: "mine" as const }),
    },
    props.decision ?? null,
    createElement(NoticeBand, {
      tone: error === undefined ? undefined : stateTone("failed"),
      code: error?.code,
      // Регіон стоїть завжди: диктор оголошує зміну наявного.
      children: createElement(
        "div",
        { "aria-live": "assertive" },
        error === undefined
          ? null
          : createElement(
              "span",
              { "data-section-error": error.code },
              props.refusalLead === undefined
                ? null
                : `${message(props.refusalLead)} `,
              inside ? `${place}: ` : null,
              createElement(RefusalText, { error })
            )
      ),
    }),
    createElement(
      "div",
      { "aria-live": "polite", className: "simetra-card__section-note" },
      blocked === undefined
        ? null
        : createElement(
            "span",
            { "data-blocked": blocked },
            message(`lines.${blocked}`)
          )
    ),
    createElement(
      "div",
      { "aria-live": "polite", className: "simetra-hidden-text" },
      said === undefined
        ? null
        : createElement(
            "span",
            { key: said.turn, "data-said": said.what },
            `${message(said.what)} ${said.line}`
          )
    ),
    createElement(
      SectionTable,
      {
        ...{ object, section, headingId, columns, entry: true, required },
        controls:
          blocked === undefined && lines.length > 0 && editable.size > 0,
        foot,
      },
      lines.map((line, index) =>
        createElement(Line, {
          key: line.key,
          section: section.name,
          headingId,
          columns,
          editable,
          line,
          place: index + 1,
          menu,
          errors: lineErrors[line.key],
          mark: marks?.get(line.key),
          titles,
          required,
          blocked: blocked !== undefined,
          rowScope,
          header,
          targets: targetsOf(columns, (column) =>
            targetOf(column, line.values)
          ),
          acts,
        })
      )
    ),
    blocked === undefined
      ? createElement(MenuList, { handle: menu, itemsOf: actionsOf })
      : null
  )
}

type LineEditOf =
  Extract<FormChange, { readonly section: string }> extends infer Change
    ? Change extends unknown
      ? Omit<Change, "section" | "field">
      : never
    : never

function targetsOf(
  columns: readonly FieldColumn[],
  targetOf: (column: FieldColumn) => HostTarget | undefined
): LineProps["targets"] {
  const found = columns.flatMap((column) => {
    const target = targetOf(column)
    return target === undefined ? [] : [[column.name, target] as const]
  })
  return found.length === 0 ? NO_TARGETS : Object.fromEntries(found)
}
