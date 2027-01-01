import {
  createElement,
  useState,
  type ReactElement,
  type ReactNode,
} from "react"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import { Dialog, type DialogProps } from "../primitives/dialog"
import { Tabs } from "../primitives/tabs"

/** One part of the settings of a table. */
export interface SettingsSection {
  readonly id: string
  readonly title: string
  readonly content: ReactNode
  /** What its actions do, over them. */
  readonly about: ReactNode
  readonly actions: ReactNode
}

/**
 * The settings of one table beside it. Every change acts at once, so the only
 * answer is «Done». Another table opens a window of its own in this place: the
 * window comes without motion, and nothing jumps.
 */
export function SettingsWindow(
  props: Pick<DialogProps, "onClose" | "finalFocus"> & {
    /** The name of the table. */
    name: string
    sections: readonly SettingsSection[]
    /** What went wrong with the changes. */
    notice: ReactNode
  }
): ReactElement {
  const { sections, notice, onClose, finalFocus } = props
  const { message } = useTexts()
  const [chosen, setChosen] = useState(sections[0]!.id)
  const open = sections.find(({ id }) => id === chosen) ?? sections[0]!
  const label = message("tableSettings.title", { name: props.name })
  return createElement(
    Dialog,
    {
      ...{ label, view: "panel", isWide: true, startsWithInput: true },
      ...{ onClose, finalFocus },
    },
    createElement(
      "div",
      { className: "simetra-table-settings", "data-region": "table-settings" },
      createElement(
        "h2",
        { className: "simetra-table-settings__title" },
        label
      ),
      notice,
      createElement(Tabs, {
        ...{ label, value: open.id, onChange: setChosen, items: sections },
      }),
      createElement(
        "footer",
        { className: "simetra-table-settings__foot" },
        open.about,
        createElement(
          "div",
          { className: "simetra-table-settings__actions" },
          open.actions,
          createElement(
            Button,
            { variant: "primary", "data-action": "done", onClick: onClose },
            message("action.done")
          )
        )
      )
    )
  )
}
