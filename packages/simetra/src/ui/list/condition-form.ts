import { X } from "lucide-react"
import {
  createElement,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from "react"
import {
  periodDates,
  type CommandError,
  type PeriodSelection,
} from "simetra/model"
import type { MessageKey } from "simetra/ui/model"
import { useCatalogIndex, useTimeZone } from "../catalog"
import {
  HostFieldEditor,
  RefView,
  isObjectRef,
  labelBy,
  type FieldColumn,
} from "../fields"
import { dateRefusalText } from "../fields/date-time"
import { fieldKind } from "../fields/kind"
import { pickableTarget, type RowScope } from "../fields/ref-search"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import { Field, labelIdOf, type FieldControl } from "../primitives/field"
import { TextInput } from "../primitives/input"
import { Select } from "../primitives/select"
import { PeriodPicker } from "../result/period-picker"
import {
  conditionKind,
  conditionKinds,
  readListAddress,
  type ConditionKind,
  type ListCondition,
} from "./list-address"

const KIND_LABELS = {
  contains: "filter.contains",
  starts: "filter.starts",
  eq: "filter.eq",
  in: "filter.in",
  range: "filter.range",
  empty: "filter.empty",
} as const satisfies Record<ConditionKind, MessageKey>

/** Набране в формі: кожен вид тримає своє, тож зміна виду нічого не стирає. */
interface Draft {
  readonly text: string
  readonly value: unknown
  readonly items: readonly unknown[]
  readonly from: unknown
  readonly to: unknown
  readonly period: PeriodSelection
}

function draftOf(condition: ListCondition | undefined): Draft {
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
    items: condition !== undefined && "in" in condition ? condition.in : [],
    from,
    to,
    period: { from: day(from), to: day(to) },
  }
}

const isDay = ({ attribute }: FieldColumn) =>
  ["date", "dateTime"].includes(fieldKind(attribute))
const isText = ({ attribute }: FieldColumn) =>
  ["text", "longText"].includes(fieldKind(attribute))

/** Текст поля вибору набором; `undefined` — елемент не таке поле. */
const pickerText = (element: EventTarget | null): string | undefined =>
  element instanceof HTMLInputElement &&
  element.getAttribute("role") === "combobox"
    ? element.value
    : undefined

/** What the draft says; `undefined` — nothing is entered yet. */
function conditionOf(
  column: FieldColumn,
  kind: ConditionKind,
  draft: Draft,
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

export interface ConditionFormProps {
  /** The columns to choose from; one column — its condition is edited. */
  columns: readonly FieldColumn[]
  titleOf(column: FieldColumn): string
  /** The conditions in force: a column that has one opens with its value. */
  filter: ReadonlyMap<string, ListCondition>
  rowScope: RowScope | null
  onApply(name: string, condition: ListCondition): void
}

/** The kinds of condition the form can enter a value for. */
export function useEditableKinds(): (column: FieldColumn) => ConditionKind[] {
  const catalog = useCatalogIndex()
  return ({ attribute }) =>
    conditionKinds(attribute).filter(
      (kind) =>
        kind !== "in" ||
        !isObjectRef(attribute) ||
        // Ціль без представлення набором не вибрати.
        pickableTarget(attribute, catalog) !== undefined
    )
}

/** The form of one condition: a column, a kind and a value. */
export function ConditionForm(props: ConditionFormProps): ReactElement {
  const { columns, titleOf, filter, rowScope, onApply } = props
  const { message } = useTexts()
  const timezone = useTimeZone()
  const kindsOf = useEditableKinds()
  const single = columns.length === 1 ? columns[0] : undefined
  const [column, setColumn] = useState(single)
  const [kind, setKind] = useState<ConditionKind | undefined>()
  const [draft, setDraft] = useState(() =>
    draftOf(single && filter.get(single.name))
  )
  const [refusal, setRefusal] = useState<string>()
  // Недописана дата віддає попереднє значення разом із відмовою: без неї форма
  // мовчки застосувала б старе.
  const [refused, setRefused] = useState<ReadonlyMap<string, CommandError>>(
    new Map()
  )
  // Період віддає дати на виході з поля; доки набране не віддано, застосовувати
  // нічого: причину показує сам період.
  const periodReady = useRef(true)
  // Поле посилання стирає набране, щойно фокус пішов, тож до «Застосувати» його
  // вже не видно: пам'ятає форма.
  const typed = useRef("")
  const change = (part: Partial<Draft>) => {
    setRefusal(undefined)
    setDraft((current) => ({ ...current, ...part }))
  }

  const kinds = column === undefined ? [] : kindsOf(column)
  const inForce = column && filter.get(column.name)
  const chosen =
    kind ?? (inForce === undefined ? kinds[0] : conditionKind(inForce))

  const submit = (event: FormEvent) => {
    event.preventDefault()
    // Портал: подія React дійшла б до форми довкола списку.
    event.stopPropagation()
    if (column === undefined || chosen === undefined) return
    if (chosen === "range" && isDay(column) && !periodReady.current) return
    if (chosen === "in" && typed.current !== "") {
      setRefusal(`${message("filter.notChosen")}: «${typed.current}»`)
      // Стерте полем названо раз; наступне «Застосувати» йде без нього.
      const picker = (event.currentTarget as HTMLFormElement).querySelector(
        "input[role=combobox]"
      )
      typed.current = pickerText(picker) ?? ""
      return
    }
    const [error] = refused.values()
    if (error !== undefined)
      return setRefusal(message(dateRefusalText(error) ?? "filter.refused"))
    const condition = conditionOf(column, chosen, draft, timezone)
    if (condition === undefined) return setRefusal(message("filter.noValue"))
    // Той самий суддя, що й адреси: застосоване не відпаде.
    const { dropped } = readListAddress(
      [column],
      { filter: { [column.name]: condition } },
      { timezone }
    )
    if (dropped.length > 0) return setRefusal(message("filter.refused"))
    onApply(column.name, condition)
  }

  const select = (
    label: string,
    build: (control: FieldControl) => ReactElement
  ) =>
    createElement(Field, {
      label,
      labelBy: "id",
      children: (control: FieldControl) =>
        build({ ...control, "aria-labelledby": labelIdOf(control.id!) }),
    })

  return createElement(
    "form",
    {
      method: "post",
      noValidate: true,
      className: "simetra-condition",
      onSubmit: submit,
    },
    single !== undefined
      ? null
      : select(message("filter.field"), (control) =>
          createElement(Select, {
            ...control,
            options: columns.map((one) => ({
              value: one.name,
              label: titleOf(one),
            })),
            value: column?.name ?? null,
            emptyLabel: message("value.notSelected"),
            onChange: (name) => {
              const next = columns.find((one) => one.name === name)
              setColumn(next)
              setKind(undefined)
              periodReady.current = true
              setRefused(new Map())
              typed.current = ""
              change(draftOf(next && filter.get(next.name)))
            },
          })
        ),
    column === undefined || chosen === undefined
      ? null
      : [
          kinds.length === 1
            ? null
            : createElement(
                "div",
                { key: "kind" },
                select(message("filter.kind"), (control) =>
                  createElement(Select, {
                    ...control,
                    options: kinds.map((one) => ({
                      value: one,
                      label: message(KIND_LABELS[one]),
                    })),
                    value: chosen,
                    onChange: (next) => {
                      setRefusal(undefined)
                      setRefused(new Map())
                      setKind(kinds.find((one) => one === next))
                    },
                  })
                )
              ),
          createElement(ConditionValue, {
            // Інше поле — інші редактори з власним набраним.
            key: `${column.name}:${chosen}`,
            column,
            title: titleOf(column),
            kind: chosen,
            draft,
            rowScope,
            change,
            refused,
            onRefused: (editor: string, error?: CommandError) =>
              setRefused((current) => {
                const next = new Map(current)
                if (error === undefined) next.delete(editor)
                else next.set(editor, error)
                return next
              }),
            onTyped: (text: string) => {
              typed.current = text
            },
            onReady: (ready: boolean) => {
              periodReady.current = ready
            },
          }),
        ],
    createElement(
      "div",
      { role: "status", className: "simetra-field__error" },
      refusal ?? null
    ),
    createElement(
      Button,
      {
        type: "submit",
        variant: "primary",
        disabled: column === undefined,
      },
      message("action.apply")
    )
  )
}

function ConditionValue(props: {
  column: FieldColumn
  title: string
  kind: ConditionKind
  draft: Draft
  rowScope: RowScope | null
  change(part: Partial<Draft>): void
  refused: ReadonlyMap<string, CommandError>
  onRefused(editor: string, error?: CommandError): void
  /** The text typed into a picker and not chosen from. */
  onTyped(text: string): void
  onReady(ready: boolean): void
}): ReactNode {
  const { column, title, kind, draft, rowScope, change } = props
  const { message } = useTexts()
  const timezone = useTimeZone()
  const { attribute } = column
  const editor = (
    label: string,
    value: unknown,
    onChange: (value: unknown) => void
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
          "aria-invalid": props.refused.has(label) || undefined,
          onChange: (next, error) => {
            props.onRefused(label, error)
            onChange(next)
          },
        }),
    })
  if (kind === "empty") return null
  if (kind === "in") {
    return createElement(
      "div",
      {
        className: "simetra-condition__items",
        onInput: (event: FormEvent) => {
          const text = pickerText(event.target)
          if (text !== undefined) props.onTyped(text)
        },
        // `Escape` повертає полю вибране: набраного вже немає.
        onKeyDown: (event: KeyboardEvent) => {
          if (event.key === "Escape") props.onTyped("")
        },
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
                  createElement(RefView, { attribute, value: item, rowScope })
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
      editor(title, null, (item) => {
        props.onTyped("")
        if (item !== null && !draft.items.includes(item))
          change({ items: [...draft.items, item] })
      })
    )
  }
  if (kind === "range") {
    return isDay(column)
      ? createElement(PeriodPicker, {
          label: title,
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
          { className: "simetra-condition__range" },
          editor(message("period.start"), draft.from, (from) =>
            change({ from })
          ),
          editor(message("period.end"), draft.to, (to) => change({ to }))
        )
  }
  if (fieldKind(attribute) === "boolean") {
    return createElement(Field, {
      label: title,
      labelBy: "id",
      children: (control: FieldControl) =>
        createElement(Select, {
          ...control,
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
          value: draft.text,
          onChange: (event: ChangeEvent<HTMLInputElement>) =>
            change({ text: event.target.value }),
        }),
    })
  }
  return editor(title, draft.value, (value) => change({ value }))
}
