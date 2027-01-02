import { X } from "lucide-react"
import {
  createElement,
  useCallback,
  type ChangeEvent,
  type ReactNode,
} from "react"
import {
  periodDates,
  fieldKind,
  pickableTarget,
  conditionKinds,
  type CommandError,
  type PeriodSelection,
  type ConditionKind,
} from "simetra/model"
import type { MessageKey } from "simetra/ui/model"
import { useCatalogIndex, useTimeZone } from "../catalog"
import {
  HostFieldEditor,
  isObjectRef,
  labelBy,
  type FieldColumn,
} from "../fields"
import { inputRefusalText } from "../fields/input-refusal"
import { RecordWords } from "../fields/record-words"
import type { RowScope } from "../fields/ref-search"
import { useTexts } from "../messages"
import { Field, labelIdOf, type FieldControl } from "../primitives/field"
import { TextInput } from "../primitives/input"
import { Select } from "../primitives/select"
import { PeriodPicker } from "../result/period-picker"
import {
  conditionKind,
  readListAddress,
  type ListCondition,
} from "./list-address"

/*
 * Умова, яку вводять: види, набране, його суддя й поля. Форма з «Застосувати»
 * (`condition-form.ts`) і розділ «Відбір», що діє наживо, — обгортки довкола.
 */

/** The words of a kind of condition. */
export const KIND_LABELS = {
  contains: "filter.contains",
  starts: "filter.starts",
  eq: "filter.eq",
  in: "filter.in",
  except: "filter.except",
  range: "filter.range",
  empty: "filter.empty",
} as const satisfies Record<ConditionKind, MessageKey>

/** Набране в умові: кожен вид тримає своє, тож зміна виду нічого не стирає. */
export interface ConditionDraft {
  readonly text: string
  readonly value: unknown
  readonly items: readonly unknown[]
  readonly from: unknown
  readonly to: unknown
  readonly period: PeriodSelection
}

export function draftOf(condition: ListCondition | undefined): ConditionDraft {
  const range =
    condition !== undefined && conditionKind(condition) === "range"
      ? (condition as { from?: unknown; to?: unknown })
      : {}
  const { from = null, to = null } = range
  const day = (bound: unknown) => (typeof bound === "string" ? bound : null)
  const eq = condition !== undefined && "eq" in condition ? condition.eq : null
  return {
    text:
      condition === undefined
        ? ""
        : "contains" in condition
          ? condition.contains
          : "starts" in condition
            ? condition.starts
            : typeof eq === "string"
              ? eq
              : "",
    value: eq,
    items:
      condition === undefined
        ? []
        : "in" in condition
          ? condition.in
          : "except" in condition
            ? condition.except
            : [],
    from,
    to,
    period: { from: day(from), to: day(to) },
  }
}

export const isDay = ({ attribute }: FieldColumn) =>
  ["date", "dateTime"].includes(fieldKind(attribute))
const isText = ({ attribute }: FieldColumn) =>
  ["text", "longText"].includes(fieldKind(attribute))
const isNumber = ({ attribute }: FieldColumn) =>
  ["integer", "decimal"].includes(fieldKind(attribute))

/** The value of the kind is typed straight in an input, with nothing to open. */
export const isTypedIn = (column: FieldColumn, kind: ConditionKind): boolean =>
  !hasItems(kind) && kind !== "empty" && (isText(column) || isNumber(column))

/** The value of the kind is a list of picked ones. */
export const hasItems = (kind: ConditionKind) =>
  kind === "in" || kind === "except"

/** What the draft says; `undefined` — nothing is entered yet. */
function conditionOf(
  column: FieldColumn,
  kind: ConditionKind,
  draft: ConditionDraft,
  timezone: string
): ListCondition | undefined {
  const { text, value, items } = draft
  switch (kind) {
    case "empty":
      return { empty: true }
    case "contains":
      return text === "" ? undefined : { contains: text }
    case "starts":
      return text === "" ? undefined : { starts: text }
    case "in":
      return items.length === 0 ? undefined : { in: items }
    case "except":
      return items.length === 0 ? undefined : { except: items }
    case "eq":
      if (isText(column)) return text === "" ? undefined : { eq: text }
      return value === null || value === "" ? undefined : { eq: value }
    case "range": {
      // Назва періоду стає датами тут: посилання показує ті самі рядки й завтра.
      const { from, to } = isDay(column)
        ? periodDates(draft.period, timezone, new Date().toISOString())
        : draft
      const given = (bound: unknown) => bound !== null && bound !== ""
      if (!given(from) && !given(to)) return undefined
      return {
        ...(given(from) ? { from } : {}),
        ...(given(to) ? { to } : {}),
      }
    }
  }
}

/**
 * What a draft stands for: a condition, `undefined` — no value yet, or words
 * why it is no condition. `refused` — what the editors have refused themselves.
 */
export function judgeDraft(
  column: FieldColumn,
  kind: ConditionKind,
  draft: ConditionDraft,
  refused: ReadonlyMap<string, CommandError>,
  timezone: string
): { condition: ListCondition | undefined } | { refusal: MessageKey } {
  const [error] = refused.values()
  if (error !== undefined)
    return { refusal: inputRefusalText(error) ?? "filter.refused" }
  const condition = conditionOf(column, kind, draft, timezone)
  if (condition === undefined) return { condition }
  // Той самий суддя, що й адреси: застосоване не відпаде.
  const { dropped } = readListAddress(
    [column],
    { filter: { [column.name]: condition } },
    { timezone }
  )
  return dropped.length > 0 ? { refusal: "filter.refused" } : { condition }
}

/** What the editors have refused after one of them has given `error` or none. */
export function withRefusal(
  refused: ReadonlyMap<string, CommandError>,
  editor: string,
  error: CommandError | undefined
): ReadonlyMap<string, CommandError> {
  const next = new Map(refused)
  if (error === undefined) next.delete(editor)
  else next.set(editor, error)
  return next
}

/**
 * The kinds of condition the form can enter a value for; the function is the
 * same while the catalog is.
 */
export function useEditableKinds(): (column: FieldColumn) => ConditionKind[] {
  const catalog = useCatalogIndex()
  return useCallback(
    ({ attribute }) =>
      conditionKinds(attribute).filter(
        (kind) =>
          !hasItems(kind) ||
          !isObjectRef(attribute) ||
          // Ціль без представлення набором не вибрати.
          pickableTarget(attribute, catalog) !== undefined
      ),
    [catalog]
  )
}

/** The editors of the value of one kind of condition. */
export function ConditionValue(props: {
  column: FieldColumn
  title: string
  kind: ConditionKind
  draft: ConditionDraft
  rowScope: RowScope | null
  change(part: Partial<ConditionDraft>): void
  refused: ReadonlyMap<string, CommandError>
  onRefused(editor: string, error?: CommandError): void
  /** `false` — dates are typed and not given; `why` — what is wrong with them. */
  onReady(ready: boolean, why?: MessageKey): void
  /** The names of the inputs stand inside them, and the labels are not seen. */
  hinted?: boolean
  /** What an empty text or a single number says inside. */
  placeholder?: string | undefined
  /** `Esc` in the search of a value leaves what is typed. */
  keepsTyped?: boolean | undefined
  /** The words why the condition does not act, which stand beside the inputs. */
  reason?: { readonly id: string } | undefined
}): ReactNode {
  const { column, title, kind, draft, rowScope, change } = props
  const { message } = useTexts()
  const timezone = useTimeZone()
  const { attribute } = column
  const { reason } = props
  const hinted = (hint: MessageKey) =>
    props.hinted ? message(hint) : undefined
  /** Причину каже й диктор. Відмова судді — про всю умову, а не про одне поле. */
  const told = (isRefused: boolean) => ({
    ...(reason === undefined ? {} : { "aria-describedby": reason.id }),
    "aria-invalid":
      isRefused ||
      (reason !== undefined && props.refused.size === 0) ||
      undefined,
  })
  const editor = (
    label: string,
    value: unknown,
    onChange: (value: unknown) => void,
    hint?: string
  ) =>
    createElement(Field, {
      key: label,
      label,
      labelBy: labelBy(attribute),
      children: (control: FieldControl) =>
        createElement(HostFieldEditor, {
          ...control,
          attribute,
          value,
          rowScope,
          condition: true,
          hint,
          keepsTyped: props.keepsTyped,
          ...told(props.refused.has(label)),
          onChange: (next, error) => {
            props.onRefused(label, error)
            onChange(next)
          },
        }),
    })
  if (kind === "empty") return null
  if (hasItems(kind)) {
    return createElement(
      "div",
      {
        className: "simetra-condition__items",
      },
      draft.items.length === 0
        ? null
        : createElement(
            "ul",
            { className: "simetra-condition__chosen", "aria-label": title },
            draft.items.map((item) =>
              createElement(
                "li",
                { key: String(item), className: "simetra-chip" },
                createElement(
                  "span",
                  { className: "simetra-chip__text" },
                  createElement(RecordWords, {
                    attribute,
                    value: item,
                    rowScope,
                  })
                ),
                createElement(
                  "button",
                  {
                    type: "button",
                    className: "simetra-chip__remove",
                    "aria-label": message("action.remove"),
                    onClick: () =>
                      change({ items: draft.items.filter((x) => x !== item) }),
                  },
                  createElement(X, { size: "1em", "aria-hidden": true })
                )
              )
            )
          ),
      editor(
        title,
        null,
        (item) => {
          if (item !== null && !draft.items.includes(item))
            change({ items: [...draft.items, item] })
        },
        hinted("filter.addValue")
      )
    )
  }
  if (kind === "range") {
    return isDay(column)
      ? createElement(PeriodPicker, {
          label: title,
          "aria-describedby": reason?.id,
          value: draft.period,
          resolved: periodDates(
            draft.period,
            timezone,
            new Date().toISOString()
          ),
          onChange: (period: PeriodSelection) => change({ period }),
          onReady: props.onReady,
        })
      : createElement(
          "div",
          {
            ...{ role: "group", "aria-label": title },
            className: "simetra-condition__range",
          },
          editor(
            message("period.start"),
            draft.from,
            (from) => change({ from }),
            hinted("filter.fromHint")
          ),
          editor(
            message("period.end"),
            draft.to,
            (to) => change({ to }),
            hinted("filter.toHint")
          )
        )
  }
  if (fieldKind(attribute) === "boolean") {
    return createElement(Field, {
      label: title,
      labelBy: "id",
      children: (control: FieldControl) =>
        createElement(Select, {
          ...control,
          ...told(false),
          "aria-labelledby": labelIdOf(control.id!),
          options: [
            { value: "true", label: message("value.yes") },
            { value: "false", label: message("value.no") },
          ],
          value: draft.value === null ? null : String(draft.value),
          emptyLabel: message("value.notSelected"),
          onChange: (next) =>
            change({ value: next === null ? null : next === "true" }),
        }),
    })
  }
  if (isText(column)) {
    // Не редактор реквізиту: умова довжини не має, а `Text` в умові — один рядок.
    return createElement(Field, {
      label: title,
      children: (control: FieldControl) =>
        createElement(TextInput, {
          ...control,
          ...told(false),
          value: draft.text,
          placeholder: props.placeholder,
          onChange: (event: ChangeEvent<HTMLInputElement>) =>
            change({ text: event.target.value }),
        }),
    })
  }
  return editor(
    title,
    draft.value,
    (value) => change({ value }),
    props.placeholder
  )
}
