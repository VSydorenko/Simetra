import { createElement, useId, useState, type ReactElement } from "react"
import { useTexts } from "../messages"
import { TextInput } from "../primitives/input"
import { hasWords, wordsOf } from "../word-match"

/** One field a person may choose. */
export interface FieldLine {
  readonly name: string
  readonly title: string
  readonly isShown: boolean
  /** Why the mark cannot be changed, in words. */
  readonly lock?: string | undefined
}

/** Every field of a table with a mark at the chosen ones, and a search among them. */
export function FieldList(props: {
  /** In the order the application declares. */
  fields: readonly FieldLine[]
  onShow(this: void, name: string, isShown: boolean): void
  /** Which list of the window it is. */
  region: string
}): ReactElement {
  const { fields, onShow } = props
  const { message } = useTexts()
  const id = useId()
  const [text, setText] = useState("")
  const words = wordsOf(text)
  const found = fields.filter(({ title }) => hasWords(title, words))
  return createElement(
    "section",
    { className: "simetra-table-settings__pane", "data-region": props.region },
    createElement("h3", { id }, message("columns.all")),
    createElement(TextInput, {
      type: "search",
      "aria-label": message("report.findField"),
      placeholder: message("report.findField"),
      value: text,
      onChange: (event) => setText(event.target.value),
    }),
    createElement(
      "div",
      { className: "simetra-table-settings__list" },
      createElement(
        "ul",
        { "aria-labelledby": id },
        found.map(({ name, title, isShown, lock }) =>
          createElement(
            "li",
            {
              key: name,
              "data-column": name,
              className: "simetra-table-settings__row",
            },
            createElement(
              "label",
              { className: "simetra-table-settings__field" },
              createElement("input", {
                type: "checkbox",
                checked: isShown,
                disabled: lock !== undefined,
                "aria-describedby":
                  lock === undefined ? undefined : `${id}-${name}`,
                onChange: () => onShow(name, !isShown),
              }),
              createElement("span", null, title)
            ),
            lock === undefined
              ? null
              : createElement(
                  "span",
                  {
                    id: `${id}-${name}`,
                    className: "simetra-table-settings__lock",
                  },
                  lock
                )
          )
        )
      ),
      // Стоїть завжди: порожній живий регіон диктор уже знає, а новий проґавив би.
      createElement(
        "p",
        { role: "status", className: "simetra-table-settings__none" },
        found.length === 0 ? message("report.fieldsNone") : null
      )
    )
  )
}
