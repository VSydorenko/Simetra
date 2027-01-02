import {
  createElement,
  useRef,
  useState,
  type FormEvent,
  type ReactElement,
} from "react"
import type { CommandError } from "simetra/model"
import { useTimeZone } from "../catalog"
import type { FieldColumn } from "../fields"
import type { RowScope } from "../fields/ref-search"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import { Field, labelIdOf, type FieldControl } from "../primitives/field"
import { Select } from "../primitives/select"
import {
  ConditionValue,
  draftOf,
  isDay,
  judgeDraft,
  KIND_LABELS,
  useEditableKinds,
  withRefusal,
  type ConditionDraft,
} from "./condition-draft"
import {
  conditionKind,
  type ConditionKind,
  type ListCondition,
} from "./list-address"

export interface ConditionFormProps {
  /** The column of the condition. */
  columns: readonly [FieldColumn]
  titleOf(column: FieldColumn): string
  /** The conditions in force: a column that has one opens with its value. */
  filter: ReadonlyMap<string, ListCondition>
  rowScope: RowScope | null
  onApply(name: string, condition: ListCondition): void
  /** The kind is chosen beside the form, which then asks only for its value. */
  kind?: ConditionKind | undefined
}

/** The form of one condition: a kind and a value, in force after «Apply». */
export function ConditionForm(props: ConditionFormProps): ReactElement {
  const { titleOf, filter, rowScope, onApply } = props
  const [column] = props.columns
  const { message } = useTexts()
  const timezone = useTimeZone()
  const inForce = filter.get(column.name)
  const kinds = useEditableKinds()(column)
  const [kind, setKind] = useState(props.kind)
  const [draft, setDraft] = useState(() => draftOf(inForce))
  const [refusal, setRefusal] = useState<string>()
  // Недописана дата віддає набраний текст із відмовою: значенням він не є.
  const [refused, setRefused] = useState<ReadonlyMap<string, CommandError>>(
    new Map()
  )
  // Період віддає дати на виході з поля; доки набране не віддано, застосовувати
  // нічого: причину показує сам період.
  const periodReady = useRef(true)
  const change = (part: Partial<ConditionDraft>) => {
    setRefusal(undefined)
    setDraft((current) => ({ ...current, ...part }))
  }
  const chosen =
    kind ?? (inForce === undefined ? kinds[0] : conditionKind(inForce))

  const submit = (event: FormEvent) => {
    event.preventDefault()
    // Портал: подія React дійшла б до форми довкола списку.
    event.stopPropagation()
    if (chosen === undefined) return
    if (chosen === "range" && isDay(column) && !periodReady.current) return
    const said = judgeDraft(column, chosen, draft, refused, timezone)
    if ("refusal" in said) return setRefusal(message(said.refusal))
    if (said.condition === undefined)
      return setRefusal(message("filter.noValue"))
    onApply(column.name, said.condition)
  }

  return createElement(
    "form",
    {
      method: "post",
      noValidate: true,
      className: "simetra-condition",
      onSubmit: submit,
    },
    chosen === undefined
      ? null
      : [
          kinds.length === 1 || props.kind !== undefined
            ? null
            : createElement(
                "div",
                { key: "kind" },
                createElement(Field, {
                  label: message("filter.kind"),
                  labelBy: "id",
                  children: (control: FieldControl) =>
                    createElement(Select, {
                      ...control,
                      "aria-labelledby": labelIdOf(control.id!),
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
                    }),
                })
              ),
          createElement(ConditionValue, {
            // Інший вид — інші редактори з власним набраним.
            key: chosen,
            column,
            title: titleOf(column),
            kind: chosen,
            draft,
            rowScope,
            change,
            refused,
            onRefused: (editor: string, error?: CommandError) =>
              setRefused((current) => withRefusal(current, editor, error)),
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
      { type: "submit", variant: "primary" },
      message("action.apply")
    )
  )
}
