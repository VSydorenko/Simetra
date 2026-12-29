import { Plus } from "lucide-react"
import { createElement, Fragment, useId, type ReactElement } from "react"
import { REPORT_TITLE_MAX, type LocalizedString } from "simetra/model"
import { localizedText } from "simetra/ui/model"
import { useTextOptions, useTexts } from "../../messages"
import { Button } from "../../primitives/button"
import { TextInput } from "../../primitives/input"
import { Tabs } from "../../primitives/tabs"
import { MeasureRows } from "./measure-rows"
import { setOwnMeasures, setTitle } from "./settings-draft"
import type { SettingsTabProps } from "./settings-tabs"
import type { StructureItem } from "./structure"
import { Note, Refusals } from "./tab-parts"

/*
 * Нижня частина вікна: налаштування того, що вибрано в дереві. Чого не задано, те
 * діє від вищого, і про це сказано словами.
 */

type Part = Extract<StructureItem, { kind: "part" }>

/** The title of a list or a table and what it has of its own. */
export function PartPane(
  props: SettingsTabProps & {
    item: Part
    /** How the part is called while it has no title of its own. */
    name: string
    tab: string
    onTab(this: void, tab: string): void
    /** The titles of the developer the person has changed, by the key of the part. */
    titles: Map<string, LocalizedString>
    /** Own measures switched off while the window is open, by the key of the part. */
    aside: Map<string, readonly string[]>
  }
): ReactElement {
  const { screen, draft, refusals, onChange } = props
  const { item, name, tab, onTab, aside, titles } = props
  const { message } = useTexts()
  const id = useId()
  const { at, part } = item
  const own = part.measures
  const options = useTextOptions()
  const shown =
    typeof part.title === "string"
      ? part.title
      : localizedText(part.title, options)
  const inPlace = refusals.filter(
    ({ path }) =>
      path[0] === "parts" && path[1] === at && path[2] === "measures"
  )
  const kind = message(part.cols === undefined ? "report.list" : "report.table")
  const measures = createElement(
    Fragment,
    null,
    createElement(
      "label",
      { className: "simetra-settings__check" },
      createElement("input", {
        ...{ type: "checkbox", checked: own !== undefined },
        "data-action": "own-measures",
        onChange: () => {
          if (own !== undefined) aside.set(item.key, own)
          onChange(
            setOwnMeasures(
              draft,
              at,
              own === undefined
                ? (aside.get(item.key) ?? draft.settings.measures)
                : undefined
            )
          )
        },
      }),
      message("report.ownMeasures")
    ),
    createElement(Refusals, { refusals: inPlace, of: "parts" }),
    own === undefined
      ? createElement(
          Note,
          null,
          `${message("report.asReport")} ${draft.settings.measures
            .map((one) => {
              const measure = screen.entry.measures.find(({ id }) => id === one)
              return measure === undefined
                ? message("report.goneAccess")
                : screen.titleOf(measure)
            })
            .join(", ")}.`
        )
      : createElement(MeasureRows, {
          ...{ screen, shown: own },
          label: `${message("report.measures")}: ${name}`,
          onChange: (next) => onChange(setOwnMeasures(draft, at, next)),
        })
  )
  return createElement(
    Fragment,
    null,
    createElement(
      "div",
      { className: "simetra-settings__head" },
      createElement(
        "h3",
        null,
        createElement("label", { htmlFor: `${id}-title` }, kind)
      ),
      createElement(TextInput, {
        id: `${id}-title`,
        value: shown ?? "",
        placeholder: name,
        maxLength: REPORT_TITLE_MAX,
        onChange: ({ target: { value } }) => {
          if (part.title !== undefined && typeof part.title !== "string")
            titles.set(item.key, part.title)
          // Та сама назва розробника лишається назвою всіма мовами.
          const declared = titles.get(item.key)
          const isSame =
            declared !== undefined &&
            value !== "" &&
            localizedText(declared, options) === value
          onChange(setTitle(draft, at, isSame ? declared : value))
        },
      })
    ),
    createElement(Tabs, {
      label: kind,
      value: tab,
      onChange: onTab,
      items: [
        {
          id: "measures",
          title: message("report.measures"),
          content: measures,
          mark: inPlace[0]?.text,
        },
      ],
    })
  )
}

/** A field, or «Rows» and «Columns» of a table: what it is and what to do next. */
export function PlacePane(props: {
  item: Exclude<StructureItem, { kind: "report" | "part" }>
  name: string
  refusal: string | undefined
  /** Chooses another field, or a field for this side. */
  onInsert(this: void): void
}): ReactElement {
  const { item, name, refusal, onInsert } = props
  const { message } = useTexts()
  const isField = item.kind === "field"
  return createElement(
    Fragment,
    null,
    createElement(
      "div",
      { className: "simetra-settings__head" },
      createElement(
        "h3",
        null,
        isField ? `${message("report.fieldOf")}: ${name}` : name
      ),
      isField
        ? createElement(
            Button,
            { variant: "ghost", "data-action": "replace", onClick: onInsert },
            message("report.replaceMore")
          )
        : null
    ),
    refusal === undefined
      ? null
      : createElement(
          "ul",
          { className: "simetra-settings__refusals" },
          createElement("li", null, refusal)
        ),
    createElement(
      Note,
      null,
      message(
        isField
          ? "report.fieldNote"
          : item.side === "cols"
            ? "report.colsNote"
            : "report.rowsNote"
      )
    ),
    isField
      ? null
      : createElement(
          Button,
          { "data-action": "fill", onClick: onInsert },
          createElement(Plus, { size: 14, "aria-hidden": true }),
          message("report.addField")
        )
  )
}
