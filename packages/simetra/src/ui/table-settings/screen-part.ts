import { ArrowDown, ArrowUp } from "lucide-react"
import { createElement, Fragment, useState, type ReactElement } from "react"
import { REPORT_TITLE_MAX } from "simetra/model"
import type { MessageKey } from "simetra/ui/model"
import { isEnter } from "../fields/enter-key"
import { titleLine } from "../list/screen-choice"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import { TextInput } from "../primitives/input"

/** Where a field stands among the others over the table. */
export interface PlaceOnScreen {
  isFirst: boolean
  isLast: boolean
  /** The title the person gave it; `""` — none. */
  title: string
}

/**
 * The part of a condition card about its field over the table: whether it is
 * there, and while it is — its place and its title.
 */
export function ScreenPart(props: {
  /** What the column is called. */
  name: string
  /** `undefined` — the column has no field. */
  place: PlaceOnScreen | undefined
  onToggle(this: void): void
  /** `part` — the `data-part` of the button that was pressed. */
  onMove(this: void, by: -1 | 1, part: string): void
  /** Gets every change of what is typed. */
  onTitle(this: void, title: string): void
  /** The person has finished the title. */
  onSave(this: void): void
}): ReactElement {
  const { name, place, onMove } = props
  const { message } = useTexts()
  const move = (
    part: string,
    glyph: typeof ArrowUp,
    label: MessageKey,
    by: -1 | 1,
    disabled: boolean
  ) =>
    createElement(
      Button,
      {
        ...{ variant: "ghost", "data-part": part, disabled },
        "aria-label": `${message(label)}: ${name}`,
        title: message(label),
        onClick: () => onMove(by, part),
      },
      createElement(glyph, { size: "1em", "aria-hidden": true })
    )
  return createElement(
    "div",
    { className: "simetra-filter-card__screen" },
    createElement(
      "div",
      { className: "simetra-filter-card__place" },
      createElement(
        "label",
        { className: "simetra-settings__check" },
        createElement("input", {
          ...{ type: "checkbox", "data-part": "on-screen" },
          checked: place !== undefined,
          onChange: props.onToggle,
        }),
        createElement(
          "span",
          null,
          message("report.onScreen"),
          createElement(
            "span",
            { className: "simetra-hidden-text" },
            `: ${name}`
          )
        )
      ),
      place === undefined
        ? null
        : createElement(
            Fragment,
            null,
            move("left", ArrowUp, "filter.moveLeft", -1, place.isFirst),
            move("right", ArrowDown, "filter.moveRight", 1, place.isLast)
          )
    ),
    place === undefined
      ? null
      : createElement(TitleInput, {
          ...{ title: place.title, onTitle: props.onTitle },
          onSave: props.onSave,
          label: message("filter.screenTitle", { name }),
        })
  )
}

function TitleInput(props: {
  label: string
  title: string
  onTitle(this: void, title: string): void
  onSave(this: void): void
}): ReactElement {
  const { label, title, onTitle, onSave } = props
  // Вибір тримає назву без крайніх пробілів: пробіл між словами зник би з-під
  // руки, якби поле показувало її.
  const [typed, setTyped] = useState(title)
  return createElement(TextInput, {
    ...{ "data-part": "title", "aria-label": label },
    placeholder: label,
    maxLength: REPORT_TITLE_MAX,
    value: titleLine(typed) === title ? typed : title,
    onChange({ target: { value } }) {
      setTyped(value)
      onTitle(value)
    },
    onBlur() {
      setTyped(title)
      onSave()
    },
    onKeyDown(event) {
      if (isEnter(event)) onSave()
    },
  })
}
