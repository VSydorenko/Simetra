import {
  createElement,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import { Dialog, type DialogProps } from "../primitives/dialog"
import { Tabs, type TabItem } from "../primitives/tabs"
import type { SettingsSectionId } from "./open-settings"

/** One part of the settings of a table. */
export interface SettingsSection extends Pick<
  TabItem,
  "title" | "count" | "content"
> {
  readonly id: SettingsSectionId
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
  props: Pick<DialogProps, "onClose" | "finalFocus" | "startsAt"> & {
    /** The content of the window. */
    root: RefObject<HTMLDivElement | null>
    /** The name of the table. */
    name: string
    sections: readonly SettingsSection[]
    /** The first one is open while it names none of them. */
    section: SettingsSectionId | undefined
    onSection(this: void, section: SettingsSectionId): void
    /** What went wrong with the changes. */
    notice: ReactNode
  }
): ReactElement {
  const { sections, notice, onClose, finalFocus, startsAt } = props
  const { message } = useTexts()
  const open = sections.find(({ id }) => id === props.section) ?? sections[0]!
  const label = message("tableSettings.title", { name: props.name })
  return createElement(
    Dialog,
    {
      ...{ label, view: "panel", isWide: true, startsWithInput: true },
      ...{ onClose, finalFocus, startsAt },
    },
    createElement(
      "div",
      {
        ref: props.root,
        className: "simetra-table-settings",
        "data-region": "table-settings",
      },
      createElement(
        "h2",
        { className: "simetra-table-settings__title" },
        label
      ),
      notice,
      createElement(Tabs, {
        ...{ label, value: open.id, items: sections },
        onChange(next) {
          const section = sections.find(({ id }) => id === next)
          if (section !== undefined) props.onSection(section.id)
        },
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
