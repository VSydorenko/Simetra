import { Popover as BasePopover } from "@base-ui/react/popover"
import {
  createElement,
  useState,
  type ReactElement,
  type ReactNode,
} from "react"

export interface PopoverProps {
  /** What the button that opens it shows. */
  trigger: ReactNode
  /**
   * `button` — an action of a screen; `ghost` — the same without a border;
   * `plain` — the text of a label.
   */
  look?: "button" | "ghost" | "plain"
  /** The accessible name of the content. */
  label: string
  /** The content; mounted only while it is open. `close` returns the focus. */
  children(close: () => void): ReactNode
  /** A marker on the button. */
  "data-action"?: string
}

// Відступ від кнопки, px: рушій позиції приймає лише число.
const OFFSET = 4

/**
 * A button with content in a portal of `body`. `Esc` and a press outside close
 * it; the focus returns to the button.
 */
export function Popover(props: PopoverProps): ReactElement {
  const { trigger, look = "button", label, children } = props
  const [open, setOpen] = useState(false)
  return createElement(
    BasePopover.Root,
    { open, onOpenChange: (next) => setOpen(next) },
    createElement(
      BasePopover.Trigger,
      {
        ...{
          "data-variant": look === "ghost" ? "ghost" : "secondary",
          "data-action": props["data-action"],
        },
        className:
          look === "plain" ? "simetra-popover__text" : "simetra-button",
      },
      trigger
    ),
    createElement(
      BasePopover.Portal,
      null,
      createElement(
        BasePopover.Positioner,
        {
          className: "simetra-select__positioner",
          align: "start",
          sideOffset: OFFSET,
        },
        createElement(
          BasePopover.Popup,
          { className: "simetra-popover", "aria-label": label },
          children(() => setOpen(false))
        )
      )
    )
  )
}
