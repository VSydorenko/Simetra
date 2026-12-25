import {
  createElement,
  type ChangeEvent,
  type ReactElement,
  type ReactNode,
} from "react"
import type { RowView } from "simetra/data/react"
import {
  encodeItemValue,
  type CatalogEntry,
  type CatalogEntryAttribute,
  type CatalogIndex,
  type CommandError,
} from "simetra/model"
import { useCatalogIndex } from "../catalog"
import { useTexts } from "../messages"
import type { FieldControl } from "../primitives/field"
import { TextArea, TextInput } from "../primitives/input"
import { Skeleton } from "../primitives/skeleton"
import { Select } from "../primitives/select"
import { Switch } from "../primitives/switch"
import {
  DateField,
  DateTimeField,
  DateTimeText,
  type DateReason,
} from "./date-time"
import { RefField, useRefLabel } from "./ref-field"
import { refLabel, type HostTarget } from "./ref-label"
import { pickableTarget, type RowScope } from "./ref-search"

/** How a logical type is shown and edited in the slice (P4-D spec §5.3). */
type FieldKind =
  | "text"
  | "longText"
  | "integer"
  | "decimal"
  | "boolean"
  | "date"
  | "dateTime"
  | "enum"
  | "object"
  | "uuid"
  | "unsupported"

function fieldKind(a: CatalogEntryAttribute): FieldKind {
  // Масив і пара — до типу: масив `String` не текстове поле.
  if (a.array === true || a.pair !== undefined) return "unsupported"
  switch (a.type) {
    case "String":
      return "text"
    case "Text":
      return "longText"
    case "Integer":
    case "SmallInt":
      return "integer"
    case "BigInt":
    case "Numeric":
      return "decimal"
    case "Boolean":
      return "boolean"
    case "Date":
      return "date"
    case "DateTime":
      return "dateTime"
    case "Ref":
      return a.enumValues === undefined ? "object" : "enum"
    case "UUID":
      return "uuid"
    default:
      return "unsupported"
  }
}

/** Число стоїть праворуч: у полі вводу й у колонці списку. */
export function isNumeric(attribute: CatalogEntryAttribute): boolean {
  const kind = fieldKind(attribute)
  return kind === "integer" || kind === "decimal"
}

/** Багаторядковий текст займає всю ширину картки. */
export function isLongText(attribute: CatalogEntryAttribute): boolean {
  return fieldKind(attribute) === "longText"
}

// Чи редагує зріз сам тип; чи вибирають ціль посилання, видно лише з каталогу.
function editableType(attribute: CatalogEntryAttribute): boolean {
  const kind = fieldKind(attribute)
  if (kind === "object") return attribute.ref !== undefined
  return kind !== "uuid" && kind !== "unsupported"
}

/**
 * Whether the attribute has an editor in the slice: its type is editable, and
 * the target of a reference can be picked in `catalog`. The rest is read-only.
 */
export function isEditableType(
  attribute: CatalogEntryAttribute,
  catalog: CatalogIndex
): boolean {
  return (
    editableType(attribute) &&
    (fieldKind(attribute) !== "object" ||
      pickableTarget(attribute, catalog) !== undefined)
  )
}

/**
 * How a label names the editor of the attribute: the list of an enumeration
 * opens on a press, so its label only names it.
 */
export function labelBy(attribute: CatalogEntryAttribute): "for" | "id" {
  return fieldKind(attribute) === "enum" ? "id" : "for"
}

export interface FieldViewProps {
  attribute: CatalogEntryAttribute
  /** A logical value of the row, as the store holds it. */
  value: unknown
  /**
   * The client catalog does not know the value (`isUnknownValue` of
   * `simetra/data` over the values of the row): a text says so instead of the
   * value. Without it `undefined` shows as empty, because the value alone does
   * not tell a field the row does not have.
   */
  unknown?: boolean
  /**
   * The target of a `Ref` to an object: its row (from `refs`) and catalog entry.
   * A missing, hidden or removed row (`null` or its state) shows the key.
   */
  target?: { row: RowView | null; entry: CatalogEntry }
}

// Стан «ціль ще читається» знає лише хост цього шару: публічний контракт
// `FieldView` його не несе.
type HostViewProps = Omit<FieldViewProps, "target"> & {
  target?: { row: HostTarget; entry: CatalogEntry }
}

/**
 * Shows a value by the logical type of its attribute, without styling. A
 * `DateTime` is shown in the time zone of the project and needs
 * `CatalogProvider` above it.
 */
export const FieldView: (props: FieldViewProps) => ReactElement = HostFieldView

/** {@link FieldView} for a host that reads the targets with its rows. */
export function HostFieldView({
  attribute,
  value,
  unknown,
  target,
}: HostViewProps): ReactElement {
  const { message } = useTexts()
  const kind = fieldKind(attribute)
  let text: ReactNode
  // Першим: «порожньо» чи «не показується» сховали б, що треба оновити сторінку.
  if (unknown === true) text = message("value.unknown")
  else if (kind === "unsupported") text = message("value.notInSlice")
  // До порожнього: без провайдера падає й поле, у якому значення ще немає.
  else if (kind === "dateTime") text = createElement(DateTimeText, { value })
  else if (value === null || value === undefined) text = ""
  else if (kind === "boolean")
    text = message(value === true ? "value.yes" : "value.no")
  else if (kind === "enum") {
    text =
      attribute.enumValues?.find((v) => v.name === value)?.label ??
      String(value)
  } else if (kind === "object") {
    text =
      target === undefined
        ? String(value)
        : refLabel(String(value), target.row, target.entry)
  } else {
    // Рядок з бази як є: `Numeric` і `BigInt` не проходять через `number`.
    text = String(value)
  }
  return createElement(
    "span",
    { "data-field": attribute.name, "data-type": attribute.type },
    text
  )
}

type RefViewProps = Pick<FieldViewProps, "attribute" | "value" | "unknown"> &
  Pick<HostEditorProps, "rowScope" | "target">

// Стан «ціль ще читається» знає лише хост цього шару: публічний контракт
// `FieldEditor` його не несе.
type HostEditorProps = Omit<FieldEditorProps, "target"> & {
  target?: HostTarget
  /** The name of the control; a host of many rows gives each row its own. */
  name?: string
}

/**
 * {@link FieldView} inside a host with `CatalogProvider` and
 * `DataRuntimeProvider`: a reference to one object shows the presentation of
 * its target, not the key.
 */
export function RefView(props: RefViewProps): ReactElement {
  const { attribute, value, unknown } = props
  const catalog = useCatalogIndex()
  const entry =
    fieldKind(attribute) === "object" && attribute.ref !== undefined
      ? catalog.byId.get(attribute.ref.object)
      : undefined
  return entry?.presentation === undefined ||
    typeof value !== "string" ||
    value === ""
    ? createElement(FieldView, { attribute, value, unknown })
    : createElement(RefLabel, { ...props, entry })
}

function RefLabel({
  entry,
  attribute,
  value,
  rowScope,
  target,
}: RefViewProps & { entry: CatalogEntry }): ReactElement {
  const { label } = useRefLabel(entry, attribute, value, rowScope, target)
  return label === ""
    ? createElement(Skeleton, { lines: 1 })
    : createElement(FieldView, { attribute, value: label })
}

/**
 * `id` and the `aria-*` properties go to the control itself. A `<label for>`
 * names it; name an enumeration through `aria-labelledby` instead, because a
 * press on a `for` label opens its list. `name` of an enumeration stands on
 * the hidden input that carries the value into a form.
 */
export interface FieldEditorProps extends FieldControl {
  attribute: CatalogEntryAttribute
  value: unknown
  /**
   * Called with the logical value read from the input. `error` is a refusal
   * (`command.invalid`): of the T0 codec, or of a time the clock of the project
   * skipped (`reason` `time-nonexistent`); the value is then the raw text, so
   * the input keeps what the user typed. A date the user has not finished
   * (`reason` `date-unfinished`) has no text: the value is then the one before
   * it. Keep the refusal and pass `aria-invalid` while it stands: a value with a
   * refusal is not to be saved, and `aria-invalid` gone tells the input that the
   * host dropped the edit.
   */
  onChange(value: unknown, error?: CommandError): void
  disabled?: boolean
  /**
   * For a reference to an object: the scope of the edited row; `null` — its
   * object has no scope. Absent — not known, and a target that must be
   * narrowed by it offers no matches.
   */
  rowScope?: RowScope | null
  /**
   * For a reference to an object: the row of the target read with `include`,
   * which gives the label without a read of its own. A host of many rows
   * passes it always.
   */
  target?: RowView | null
}

const INTEGER_INPUT = /^-?\d+$/

// Порожнє поле — `null`: так значення «не задано» пише й команда.
function read(kind: FieldKind, event: ChangeEvent<HTMLInputElement>): unknown {
  const target = event.target
  if (kind === "boolean") return target.checked
  if (target.value === "") return null
  // Лише запис цілого стає числом: `Number` прийняв би й `0x10`, `1e3`; решту
  // кодек відхиляє сам, тож вона лишається текстом.
  if (kind === "integer" && INTEGER_INPUT.test(target.value)) {
    return Number(target.value)
  }
  return target.value
}

/**
 * Edits a value by the logical type; types the slice does not edit render
 * {@link FieldView}. A reference to one object with a text presentation is
 * picked by typing and needs `CatalogProvider` and `DataRuntimeProvider`
 * above it. A `DateTime` is entered in the time zone of the project and needs
 * `CatalogProvider`. Validation is the T0 codec `encodeItemValue`, the same as
 * the core uses.
 */
export const FieldEditor: (props: FieldEditorProps) => ReactNode =
  HostFieldEditor

/** {@link FieldEditor} for a host that reads the targets with its rows. */
export function HostFieldEditor({
  attribute,
  value,
  onChange,
  disabled,
  rowScope,
  target,
  name = attribute.name,
  ...control
}: HostEditorProps): ReactNode {
  const { message } = useTexts()
  const kind = fieldKind(attribute)
  // Посилання без цілі, яку вибирають, показує саме поле посилання: лише йому
  // потрібен `CatalogProvider`.
  if (!editableType(attribute)) {
    return createElement(FieldView, { attribute, value })
  }
  const emit = (next: unknown) => {
    const encoded = encodeItemValue(
      attribute,
      next,
      attribute.name,
      "attribute"
    )
    if ("error" in encoded) onChange(next, encoded.error)
    else onChange(next)
  }
  const common = {
    id: control.id,
    "aria-labelledby": control["aria-labelledby"],
    "aria-describedby": control["aria-describedby"],
    "aria-invalid": control["aria-invalid"],
    name,
    "data-field": attribute.name,
    disabled,
  }
  const text = value === null || value === undefined ? "" : String(value)
  switch (kind) {
    case "object":
      return createElement(RefField, {
        ...control,
        name,
        attribute,
        value,
        onChange: emit,
        disabled,
        rowScope,
        target,
        shown: createElement(FieldView, { attribute, value }),
      })
    case "boolean":
      return createElement(Switch, {
        ...common,
        checked: value === true,
        onChange: (e: ChangeEvent<HTMLInputElement>) => emit(read(kind, e)),
      })
    case "longText":
      return createElement(TextArea, {
        ...common,
        value: text,
        onChange: (e: ChangeEvent<HTMLTextAreaElement>) => emit(e.target.value),
      })
    case "enum":
      return createElement(Select, {
        ...common,
        options: (attribute.enumValues ?? []).map((v) => ({
          value: v.name,
          label: v.label,
        })),
        value: text === "" ? null : text,
        emptyLabel: message("value.notSelected"),
        onChange: emit,
      })
    case "date":
    case "dateTime":
      return createElement(kind === "date" ? DateField : DateTimeField, {
        ...common,
        value,
        onChange: (next: unknown, reason?: DateReason) =>
          reason === undefined
            ? emit(next)
            : onChange(next, {
                code: "command.invalid",
                reason,
                path: attribute.name,
                pathKind: "attribute",
              }),
      })
    default:
      return createElement(TextInput, {
        ...common,
        numeric: isNumeric(attribute),
        type: "text",
        // `maxLength` перевіряє кодек: атрибут input обрізав би вставку мовчки.
        value: text,
        onChange: (e: ChangeEvent<HTMLInputElement>) => emit(read(kind, e)),
      })
  }
}
