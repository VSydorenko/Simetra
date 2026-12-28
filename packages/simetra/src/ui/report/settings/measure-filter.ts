import {
  createElement,
  useState,
  type FormEvent,
  type ReactElement,
} from "react"
import {
  reportCellAttribute,
  type CommandError,
  type Filter,
  type FilterCondition,
} from "simetra/model"
import type { MessageKey } from "simetra/ui/model"
import { HostFieldEditor, labelBy } from "../../fields"
import { inputRefusalText } from "../../fields/input-refusal"
import { useTexts } from "../../messages"
import { Button } from "../../primitives/button"
import { Field, type FieldControl } from "../../primitives/field"
import type { ReportFilter } from "../screen-filters"

/*
 * Відбір за показником: порівняння з числом. Він діє після згортання, тож форми
 * умов списку тут мало: «більше» й «не менше» для підсумку — різні питання.
 */

/** How a measure is compared; the words are those of the rules of look. */
export const MEASURE_KINDS = {
  gt: "report.gt",
  lt: "report.lt",
  gte: "report.gte",
  lte: "report.lte",
  eq: "filter.eq",
  range: "filter.range",
} as const satisfies Record<string, MessageKey>
export type MeasureKind = keyof typeof MEASURE_KINDS
export const MEASURE_KIND_NAMES = Object.keys(MEASURE_KINDS) as MeasureKind[]

/** A comparison with its number, or with both bounds of a range. */
export interface MeasureCondition {
  readonly kind: MeasureKind
  readonly numbers: readonly string[]
}

const leaf = (
  attribute: string,
  op: Exclude<MeasureKind, "range">,
  value: string
): FilterCondition => ({ attribute, op, value })

/** `undefined` — a number is missing. */
export function measureFilter(
  attribute: string,
  { kind, numbers }: MeasureCondition
): ReportFilter | undefined {
  const [first, second] = numbers
  if (first === undefined || first === "") return undefined
  if (kind !== "range") return { where: leaf(attribute, kind, first) }
  return second === undefined || second === ""
    ? undefined
    : {
        where: {
          and: [leaf(attribute, "gte", first), leaf(attribute, "lte", second)],
        },
      }
}

/** The comparison a filter says; `undefined` — it says another thing. */
export function measureCondition({
  where,
}: ReportFilter): MeasureCondition | undefined {
  const node = where as Filter
  if ("attribute" in node) {
    const { op, value } = node
    const kind = MEASURE_KIND_NAMES.find((one) => one === op)
    return kind === undefined || typeof value !== "string"
      ? undefined
      : { kind, numbers: [value] }
  }
  if (!("and" in node) || node.and.length !== 2) return undefined
  const [from, to] = node.and
  return from !== undefined &&
    to !== undefined &&
    "attribute" in from &&
    "attribute" in to &&
    from.op === "gte" &&
    to.op === "lte" &&
    typeof from.value === "string" &&
    typeof to.value === "string"
    ? { kind: "range", numbers: [from.value, to.value] }
    : undefined
}

/** The same number under another comparison; a range needs one more. */
export const asKind = (
  { kind, numbers }: MeasureCondition,
  next: MeasureKind
): MeasureCondition | undefined =>
  next === "range" && kind !== "range"
    ? undefined
    : { kind: next, numbers: next === "range" ? numbers : numbers.slice(0, 1) }

/** The number of a comparison, or both bounds of a range. */
export function MeasureForm(props: {
  measure: string
  title: string
  kind: MeasureKind
  numbers: readonly string[]
  onApply(this: void, numbers: readonly string[]): void
}): ReactElement {
  const { measure, title, kind, onApply } = props
  const { message } = useTexts()
  const attribute = { ...reportCellAttribute(measure), name: "number" }
  const [numbers, setNumbers] = useState<readonly unknown[]>(props.numbers)
  // Недописане число — не значення: із ним застосовувати нічого.
  const [refused, setRefused] = useState<readonly (CommandError | undefined)[]>(
    []
  )
  const [refusal, setRefusal] = useState<MessageKey>()
  const labels =
    kind === "range"
      ? [message("period.start"), message("period.end")]
      : [title]
  const put = <T>(list: readonly T[], at: number, one: T): T[] =>
    labels.map((_, i) => (i === at ? one : list[i]!))
  const submit = (event: FormEvent) => {
    event.preventDefault()
    // Портал: подія React дійшла б до форми довкола вікна.
    event.stopPropagation()
    const error = refused.find((one) => one !== undefined)
    if (error !== undefined)
      return setRefusal(inputRefusalText(error) ?? "filter.refused")
    const given = labels.map((_, i) => numbers[i])
    if (!given.every((one) => typeof one === "string" && one !== ""))
      return setRefusal("filter.noValue")
    onApply(given as string[])
  }
  return createElement(
    "form",
    {
      ...{ method: "post", noValidate: true, className: "simetra-condition" },
      onSubmit: submit,
    },
    createElement(
      "div",
      { className: kind === "range" ? "simetra-condition__range" : undefined },
      labels.map((label, at) =>
        createElement(Field, {
          ...{ key: at, label, labelBy: labelBy(attribute) },
          children: (control: FieldControl) =>
            createElement(HostFieldEditor, {
              ...control,
              ...{ attribute, value: numbers[at] ?? null, rowScope: null },
              condition: true,
              "aria-invalid": refused[at] !== undefined || undefined,
              onChange: (value, error) => {
                setRefusal(undefined)
                setNumbers((now) => put(now, at, value))
                setRefused((now) => put(now, at, error))
              },
            }),
        })
      )
    ),
    createElement(
      "div",
      { role: "status", className: "simetra-field__error" },
      refusal === undefined ? null : message(refusal)
    ),
    createElement(
      Button,
      { type: "submit", variant: "primary" },
      message("action.apply")
    )
  )
}
