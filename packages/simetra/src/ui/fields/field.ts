import {
  createElement,
  type ChangeEvent,
  type ReactElement,
  type ReactNode,
} from "react"
import type { RowView } from "simetra/data/react"
import {
  encodeItemValue,
  encodeWrittenValue,
  violatedBound,
  fieldKind,
  pickableTarget,
  type CatalogEntry,
  type CatalogEntryAttribute,
  type CatalogIndex,
  type CommandError,
  type FieldKind,
} from "simetra/model"
import {
  numberText,
  resolveText,
  valueText,
  type MessageKey,
  type TextOptions,
} from "simetra/ui/model"
import { useCatalogIndex, useKnownCatalog, useTimeZone } from "../catalog"
import { useTextOptions, useTexts } from "../messages"
import type { FieldControl, RequiredFor } from "../primitives/field"
import { Mark } from "../primitives/mark"
import { useRefTitle, useTitleWords } from "../record-title"
import { Skeleton } from "../primitives/skeleton"
import { Select } from "../primitives/select"
import { Switch } from "../primitives/switch"
import { DateField, DateTimeField } from "./date-time"
import { INPUT_REASONS, inputRefusal, type InputReason } from "./input-refusal"
import { NumberInput } from "./number"
import { RefField, useRefLabel } from "./ref-field"
import { neverEmpty } from "../folder"
import { givenTarget, useTargetTitle, type HostTarget } from "./ref-label"
import type { EditedRecord, RowScope } from "./ref-search"
import { TextEditor } from "./text"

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
   * A row without a name shows «Untitled», a missing or removed one (`null` or
   * its state) «no access», a hidden one nothing. The key is never shown: without
   * `target` nobody has read the name, and the view says so; «Untitled» then is an
   * object that has no main attribute, «no access» — one out of the client catalog.
   */
  target?: { row: RowView | null; entry: CatalogEntry }
}

// Стан цілі, яку читає хост, знає лише він: публічний контракт `FieldView` його
// не несе.
type HostViewProps = Omit<FieldViewProps, "target"> & {
  target?: { row: HostTarget; entry: CatalogEntry }
}

/**
 * Shows a value by the logical type of its attribute, without styling. A
 * `DateTime` is shown in the time zone of the project and needs
 * `CatalogProvider` above it.
 */
export const FieldView: (props: FieldViewProps) => ReactElement = HostFieldView

const isFilled = (value: unknown) =>
  value !== null && value !== undefined && value !== ""

type ValueProps = Pick<FieldViewProps, "attribute" | "value" | "unknown">

/** Чому в посилання немає назви, коли цілі тут ніхто не читав. */
function untold(
  catalog: CatalogIndex | null,
  { ref }: CatalogEntryAttribute
): MessageKey {
  if (catalog === null) return "record.unreadable"
  const target = catalog.byId.get(ref?.object ?? "")
  if (target === undefined) return "value.missing.unavailable"
  return target.presentation === undefined
    ? "card.unnamed"
    : "record.unreadable"
}

/** Порожнє в списку й картці — порожнє місце, решта — слова платформи. */
function wordsOf(
  { attribute, value, unknown }: ValueProps,
  options: TextOptions & { timezone: string },
  catalog: CatalogIndex | null
): string {
  const shown = valueText(attribute, value, { ...options, unknown })
  switch (shown.type) {
    case "text":
      // Носій скоупу, чий корінь — чужа таблиця: це теж ключ поза каталогом.
      return attribute.service === true && attribute.type === "UUID"
        ? resolveText("value.missing.unavailable", options)
        : shown.text
    case "empty":
      return ""
    case "object":
      if (shown.key === "") return ""
      // Ключ людині нічого не каже.
      return resolveText(untold(catalog, attribute), options)
    case "unknown":
    case "notInSlice":
      return resolveText(`value.${shown.type}`, options)
  }
}

function ValueText(props: ValueProps & { timezone?: string }): string {
  const { timezone = "UTC" } = props
  const options = useTextOptions()
  return wordsOf(props, { ...options, timezone }, useKnownCatalog())
}

// Окремо: пояс потребує `CatalogProvider`, і без нього падає й поле, у якому
// значення ще немає, а решта типів провайдера не потребує.
const ZonedValueText = (props: ValueProps) =>
  createElement(ValueText, { ...props, timezone: useTimeZone() })

/** A value of an enumeration: its word, with a dot when the value has a tone. */
export function EnumText(props: ValueProps): ReactElement {
  const { attribute, value, unknown } = props
  const tone =
    unknown === true
      ? undefined
      : attribute.enumValues?.find((one) => one.name === value)?.tone
  const text = createElement(ValueText, { attribute, value, unknown })
  return tone === undefined ? text : createElement(Mark, { tone }, text)
}

/** Назва цілі, яку прочитав хост; `undefined` — показ від цілі не залежить. */
function useTargetText(): (props: HostViewProps) => string | undefined {
  const titleOf = useTargetTitle()
  const words = useTitleWords()
  return ({ attribute, value, unknown, target }) =>
    fieldKind(attribute) === "object" &&
    target !== undefined &&
    isFilled(value) &&
    !unknown
      ? words(titleOf(target.row, target.entry))
      : undefined
}

/**
 * The text {@link HostFieldView} shows, for a host that measures its cells.
 * Needs `CatalogProvider`.
 */
export function useFieldText(): (props: HostViewProps) => string {
  const targetText = useTargetText()
  const options = { ...useTextOptions(), timezone: useTimeZone() }
  const catalog = useKnownCatalog()
  return (props) => targetText(props) ?? wordsOf(props, options, catalog)
}

/** {@link FieldView} for a host that reads the targets with its rows. */
export function HostFieldView(props: HostViewProps): ReactElement {
  const { attribute, value, unknown } = props
  const kind = fieldKind(attribute)
  const text: ReactNode =
    useTargetText()(props) ??
    createElement(
      kind === "enum"
        ? EnumText
        : kind === "dateTime" && unknown !== true
          ? ZonedValueText
          : ValueText,
      {
        attribute,
        value,
        unknown,
      }
    )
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
  /** The value is a condition, never written: no bounds and no hint of a write. */
  condition?: boolean
  /** What an empty input says; a date keeps the hint of its form. */
  hint?: string | undefined
  /** `Esc` in the search of a reference leaves what is typed. */
  keepsTyped?: boolean | undefined
}

/**
 * {@link FieldView} inside a host with `CatalogProvider` and
 * `DataRuntimeProvider`: a reference to one object reads its target and shows the
 * presentation.
 */
export function RefView(props: RefViewProps): ReactElement {
  const { attribute, value, unknown } = props
  const catalog = useCatalogIndex()
  const entry =
    fieldKind(attribute) === "object" && attribute.ref !== undefined
      ? catalog.byId.get(attribute.ref.object)
      : undefined
  if (
    entry?.presentation === undefined ||
    typeof value !== "string" ||
    value === ""
  )
    return createElement(FieldView, { attribute, value, unknown })
  // Ціль уже дав хост: підпис той самий, а підписок на право й на рядок
  // не треба. У документі на сотні рядків їх було б стільки ж.
  const target = givenTarget(props.target, value)
  return target === undefined
    ? createElement(RefLabel, { ...props, entry })
    : createElement(TargetView, { ...{ attribute, value, entry }, row: target })
}

function RefLabel({
  entry,
  attribute,
  value,
  rowScope,
  target,
}: RefViewProps & { entry: CatalogEntry }): ReactElement {
  const title = useRefTitle()
  const read = useRefLabel(entry, attribute, value, rowScope, target, title)
  return createElement(TargetView, {
    ...{ attribute, value, entry },
    row: read.title ?? null,
  })
}

/** A target with its title known, or a place for it while it is being read. */
export function TargetView(
  props: Pick<FieldViewProps, "attribute" | "value"> & {
    entry: CatalogEntry
    row: HostTarget
  }
): ReactElement {
  const { attribute, value, entry, row } = props
  return row?.state === "reading" || row?.state === "hidden"
    ? createElement(Skeleton, { lines: 1 })
    : createElement(HostFieldView, { attribute, value, target: { row, entry } })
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
   * (`command.invalid`): of the T0 codec, or of the input itself, such as a date
   * that is not finished (`reason` `date-unfinished`) or a time the clock of the
   * project skipped (`time-nonexistent`). The value is then the raw text, so
   * nothing typed is lost. Only a text typed into a reference without a choice
   * (`ref-not-chosen`) is no value: the value is the one before it, and the
   * input keeps what was typed. Keep the refusal and pass `aria-invalid` while
   * it stands: a value with a refusal is not to be saved, and `aria-invalid`
   * gone tells the input that the host dropped the edit. `done: true` — the
   * edit is completed at once (a choice, a checkbox, a cleared reference, a day
   * of the calendar), and no {@link onCommit} follows it.
   */
  onChange(value: unknown, error?: CommandError, done?: boolean): void
  /**
   * The person completed what they typed: they left the field, or pressed
   * `Enter` in a field of one line. It comes after the last {@link onChange} and
   * may come again with nothing typed since. A field of a date and a time also
   * calls it when its window closes.
   */
  onCommit?(): void
  disabled?: boolean
  /**
   * For a reference to an object: the scope of the edited row; `null` — its
   * object has no scope. Absent — not known, and a target that must be
   * narrowed by it offers no matches.
   */
  rowScope?: RowScope | null
  /**
   * For a reference to an object: the record the field fills, with its working
   * values (`key` — absent for a new record; `header` — the values of the header
   * for a field of a line). The field then offers only the rows that match the
   * `choice` of the attribute. In a target with folders a reference is offered
   * items and the parent folders; the parent is never the record itself. Absent
   * — none of these conditions. The value given is shown and kept whatever they
   * are. With `record` the list also offers to pick the row in a window with the
   * whole list and to create one, which needs `NavigationProvider` above.
   */
  record?: EditedRecord
  /**
   * For a reference to an object: the row of the target read with `include`,
   * which gives the label without a read of its own. A host of many rows
   * passes it always. A target that is only shown is not read without it: the
   * field says that the name could not be read.
   */
  target?: RowView | null
}

// Той самий текст, що в показі: `title` мовою, а не мітка бази.
function enumText(
  attribute: CatalogEntryAttribute,
  name: string,
  options: TextOptions
): string {
  const shown = valueText(attribute, name, { ...options, timezone: "UTC" })
  return shown.type === "text" ? shown.text : name
}

const INTEGER_INPUT = /^-?\d+$/

// Порожнє поле — `null`: так значення «не задано» пише й команда.
function read(kind: FieldKind, text: string): unknown {
  if (text === "") return null
  // Лише запис цілого стає числом: `Number` прийняв би й `0x10`, `1e3`; решту
  // кодек відхиляє сам, тож вона лишається текстом.
  if (kind === "integer" && INTEGER_INPUT.test(text)) return Number(text)
  return text
}

/**
 * Edits a value by the logical type; types the slice does not edit render
 * {@link FieldView}. The input of a reference whose target has no name to show
 * stays without a text and says why in its placeholder; `Backspace` and `Delete`
 * clear it. A reference to one object with a text presentation is
 * picked by typing and needs `CatalogProvider` and `DataRuntimeProvider`
 * above it, with `record` also `NavigationProvider`. A `DateTime` is entered in the time zone of the project and needs
 * `CatalogProvider`. Validation is the T0 codec `encodeItemValue`, the same as
 * the core uses.
 */
export const FieldEditor: (props: FieldEditorProps) => ReactNode =
  HostFieldEditor

/** The bound a typed number breaks; a text the codec refuses breaks none. */
function brokenBound(attribute: CatalogEntryAttribute, value: unknown) {
  if (typeof value !== "number" && typeof value !== "string") return undefined
  if (value === "") return undefined
  const encoded = encodeItemValue(attribute, value, attribute.name, "attribute")
  return "error" in encoded ? undefined : violatedBound(attribute, value)
}

/**
 * An attribute with a default of its own is not `required`, yet a cleared field
 * is refused. A Boolean cannot be cleared; a value the database fills has no
 * default in the catalog and may stay empty.
 */
const clearedInVain = (attribute: CatalogEntryAttribute): boolean =>
  neverEmpty(attribute) &&
  attribute.defaultValue !== undefined &&
  attribute.type !== "Boolean"

/** What the lack of a value stops, for an attribute a person enters. */
export const requiredFor = (
  attribute: CatalogEntryAttribute
): RequiredFor | undefined =>
  attribute.autonumber === true
    ? undefined
    : attribute.required ||
        attribute.requiredForItem === true ||
        clearedInVain(attribute)
      ? "save"
      : attribute.requiredOnPost === true
        ? "post"
        : undefined

/** {@link FieldEditor} for a host that reads the targets with its rows. */
export function HostFieldEditor({
  attribute,
  value,
  onChange,
  onCommit,
  disabled,
  rowScope,
  record,
  target,
  name = attribute.name,
  condition = false,
  hint: ownHint,
  keepsTyped,
  ...control
}: HostEditorProps): ReactNode {
  const { message } = useTexts()
  const options = useTextOptions()
  const kind = fieldKind(attribute)
  // Посилання без цілі, яку вибирають, показує саме поле посилання: лише йому
  // потрібен `CatalogProvider`.
  if (!editableType(attribute)) {
    return createElement(FieldView, { attribute, value })
  }
  // В умові відбору день без часу — не момент: там його не беруть.
  const autotime = attribute.autotime === true && !condition
  const emit = (next: unknown, done = false) => {
    // Порожнє в новому записі — «сьогодні», а збережений без дати не лишається:
    // слова ті самі, якими відмовив би сервер.
    if (autotime && next === null && record?.key !== undefined)
      return onChange(next, {
        code: "command.constraint",
        kind: "notNull",
        path: attribute.name,
        pathKind: "attribute",
      })
    // Стертий час лишає день, який приймає лише кодек запису.
    const encoded = (autotime ? encodeWrittenValue : encodeItemValue)(
      attribute,
      next,
      attribute.name,
      "attribute"
    )
    const error = "error" in encoded ? encoded.error : undefined
    if (done) onChange(next, error, true)
    else if (error !== undefined) onChange(next, error)
    else onChange(next)
  }
  /** The value of an input that may refuse what was typed itself. */
  const given = (next: unknown, reason?: InputReason, done?: boolean) =>
    reason === undefined
      ? emit(next, done)
      : onChange(next, inputRefusal(attribute.name, reason))
  const common = {
    id: control.id,
    "aria-labelledby": control["aria-labelledby"],
    "aria-describedby": control["aria-describedby"],
    "aria-invalid": control["aria-invalid"],
    "aria-required": control["aria-required"],
    name,
    "data-field": attribute.name,
    disabled,
  }
  const text = value === null || value === undefined ? "" : String(value)
  const hint =
    attribute.autonumber === true && !condition
      ? message("field.autonumber")
      : ownHint
  switch (kind) {
    case "object":
      return createElement(RefField, {
        ...control,
        name,
        attribute,
        value,
        // Набране без вибору — відмова, а не завершена правка.
        onChange: (next, reason) =>
          reason === undefined ? emit(next, true) : given(next, reason),
        disabled,
        rowScope,
        record,
        target,
        hint,
        keepsTyped,
        // Сама ціль тут не читається: назву знає лише хост, який її дав.
        shown:
          target === undefined || target === null
            ? createElement(FieldView, { attribute, value })
            : createElement(RefView, { attribute, value, rowScope, target }),
      })
    case "boolean":
      return createElement(Switch, {
        ...common,
        checked: value === true,
        onChange: (e: ChangeEvent<HTMLInputElement>) =>
          emit(e.target.checked, true),
      })
    case "longText":
      return createElement(TextEditor, {
        ...common,
        form: "long",
        value: text,
        onText: (next) => emit(next),
        onCommit,
      })
    case "enum":
      return createElement(Select, {
        ...common,
        options: (attribute.enumValues ?? []).map((v) => ({
          value: v.name,
          label: enumText(attribute, v.name, options),
          tone: v.tone,
        })),
        value: text === "" ? null : text,
        emptyLabel: hint ?? message("value.notSelected"),
        onChange: (next) => emit(next, true),
      })
    case "date":
      return createElement(DateField, {
        ...common,
        value,
        onChange: given,
        onCommit,
      })
    case "dateTime":
      return createElement(DateTimeField, {
        ...common,
        value,
        autotime,
        autoday: autotime && record !== undefined && record.key === undefined,
        onChange: given,
        onCommit,
      })
    case "integer":
    case "decimal":
      return createElement(NumberInput, {
        ...common,
        attribute,
        value,
        onChange: (next) => emit(read(kind, next)),
        placeholder: hint,
        onCommit,
        // Судиться значення хоста: набране він міг уже замінити чи скинути.
        onLeave: () => {
          const bound = condition ? undefined : brokenBound(attribute, value)
          if (bound === undefined) return
          const limit =
            bound === "minValue" || bound === "maxValue"
              ? numberText(attribute, attribute[bound], options)
              : undefined
          onChange(
            value,
            inputRefusal(attribute.name, INPUT_REASONS[bound], limit)
          )
        },
      })
    default:
      return createElement(TextEditor, {
        ...common,
        form: condition ? "line" : "byValue",
        value: text,
        placeholder: hint,
        onText: (next) => emit(read(kind, next)),
        onCommit,
      })
  }
}
