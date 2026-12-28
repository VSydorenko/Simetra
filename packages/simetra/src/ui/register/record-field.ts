import { createElement, useId, type ReactElement } from "react"
import {
  isPlainObject,
  periodStart,
  zonedDayStart,
  ZonedTimeError,
  type CommandError,
  type RegisterStep,
} from "simetra/model"
import {
  momentPeriodText,
  zonedTimeOf,
  type CardWriteError,
} from "simetra/ui/model"
import { useTimeZone } from "../catalog"
import { ValueBox } from "../card/value-box"
import {
  HostFieldEditor,
  RefView,
  isLongText,
  labelBy,
  requiredFor,
  type FieldColumn,
  type RowScope,
} from "../fields"
import { DateField } from "../fields/date-time"
import { INPUT_REASONS, inputRefusal } from "../fields/input-refusal"
import { useTextOptions, useTexts } from "../messages"
import { Field, type FieldControl } from "../primitives/field"
import { RefusalText } from "../refusal"

type Values = Readonly<Record<string, unknown>>

/** The refusal of an empty value, as the database gives it. */
export const emptyRefusal = (path: string): CommandError => ({
  ...{ code: "command.constraint", kind: "notNull" },
  ...{ path, pathKind: "attribute" },
})

/** The start of the step a moment falls into; `undefined` — the text is no moment. */
export function stepStart(
  moment: string,
  step: RegisterStep,
  timezone: string
): string | undefined {
  try {
    return periodStart(moment, step, timezone)
  } catch (error) {
    if (error instanceof ZonedTimeError) return undefined
    throw error
  }
}

/** One field of the form of a register record. */
export function RecordField(props: {
  /** Logical name of the register. */
  register: string
  column: FieldColumn
  /** What the period is truncated to; only for the period. */
  step: RegisterStep | undefined
  values: Values
  /** `view` — the value is only shown; `closed` — no input is taken now. */
  mode: "edit" | "closed" | "view"
  unknown: boolean
  /** The words of a reference to one of several objects. */
  nameOf(this: void, column: FieldColumn, values: Values): string
  error: CardWriteError | undefined
  /** The re-read record, when this field of it is not what the user entered. */
  server: Values | undefined
  rowScope: RowScope | null | undefined
  onInput(
    this: void,
    name: string,
    value: unknown,
    error?: CommandError,
    done?: boolean
  ): void
  onCommit(this: void): void
}): ReactElement {
  const { register, column, step, values, mode, error, server } = props
  const { name, attribute } = column
  const { message, title } = useTexts()
  const options = useTextOptions()
  const timezone = useTimeZone()
  const hintId = useId()
  const value = values[name]
  const view = mode === "view"
  const box = (content: ReactElement) =>
    createElement(ValueBox, { attribute, view }, content)
  const shown = (from: Values, unknown: boolean) =>
    step !== undefined && typeof from[name] === "string"
      ? createElement(
          "span",
          { "data-field": name },
          momentPeriodText(from[name], step, { ...options, timezone })
        )
      : attribute.pair !== undefined && isPlainObject(from[name])
        ? createElement(
            "span",
            { "data-field": name },
            props.nameOf(column, from)
          )
        : createElement(RefView, {
            ...{ attribute, unknown, value: from[name] },
            rowScope: props.rowScope,
          })
  const start =
    step === undefined || typeof value !== "string"
      ? undefined
      : stepStart(value, step, timezone)
  // Людина вибирає день, а запис ляже на місяць, квартал чи рік.
  const hint =
    view ||
    start === undefined ||
    step === undefined ||
    step === "second" ||
    step === "day"
      ? undefined
      : message("record.writesFor", {
          period: momentPeriodText(start, step, { ...options, timezone }),
        })
  const editor = (control: FieldControl) => {
    const common = {
      ...control,
      "aria-describedby":
        [control["aria-describedby"], hint && hintId]
          .filter((id) => id !== undefined)
          .join(" ") || undefined,
      disabled: mode === "closed",
      onCommit: props.onCommit,
    }
    if (step === undefined || step === "second")
      return createElement(HostFieldEditor, {
        ...common,
        ...{ attribute, value, rowScope: props.rowScope, record: { values } },
        onChange: (next, refusal, done) =>
          props.onInput(
            name,
            next,
            refusal ??
              (step !== undefined && next === null
                ? emptyRefusal(name)
                : undefined),
            done
          ),
      })
    return createElement(DateField, {
      ...common,
      ...{ name, "data-field": name },
      // Недописане й відмовлене лежить текстом: його й видно.
      value: zonedTimeOf(value, timezone)?.local.slice(0, 10) ?? value,
      onChange(next, reason, done) {
        if (reason !== undefined)
          return props.onInput(name, next, inputRefusal(name, reason))
        if (typeof next !== "string" || next === "")
          return props.onInput(name, null, emptyRefusal(name), done)
        const moment = zonedDayStart(next, timezone)
        props.onInput(
          name,
          moment ?? next,
          moment === undefined
            ? inputRefusal(name, INPUT_REASONS.noSuchDate)
            : undefined,
          done
        )
      },
    })
  }
  return createElement(
    "div",
    {
      "data-field-slot": name,
      className: isLongText(attribute)
        ? "simetra-card__field simetra-card__field--wide"
        : "simetra-card__field",
    },
    createElement(Field, {
      label: title(`catalog.${register}.${name}`, attribute.title, name),
      labelBy: step === undefined ? labelBy(attribute) : "for",
      required: requiredFor(attribute),
      error:
        error === undefined
          ? undefined
          : createElement(
              "span",
              { "data-field-error": error.code },
              createElement(RefusalText, { error })
            ),
      children: view
        ? box(shown(values, props.unknown))
        : (control) => box(editor(control) as ReactElement),
    }),
    hint === undefined
      ? null
      : createElement(
          "span",
          { id: hintId, className: "simetra-record__hint" },
          hint
        ),
    server === undefined
      ? null
      : createElement(
          "div",
          { className: "simetra-card__server" },
          createElement(
            "span",
            { className: "simetra-card__server-label" },
            message("state.onServer")
          ),
          " ",
          createElement(
            "span",
            { "data-server": name },
            shown(server, server[name] === undefined)
          )
        )
  )
}
