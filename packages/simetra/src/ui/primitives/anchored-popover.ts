import { Popover as BasePopover } from "@base-ui/react/popover"
import {
  createElement,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react"

// Відступ від поля, px: рушій позиції приймає лише число.
const OFFSET = 4

/**
 * Content in a portal of `body` beside a field that opened it, open while it is
 * rendered. The content takes the focus itself; `Esc` and a press outside ask
 * the owner to close, and the focus returns to the field.
 */
export function AnchoredPopover(props: {
  /** The accessible name of the content. */
  label: string
  anchor: RefObject<HTMLElement | null>
  /** The button that opens and closes it: its press is not one outside. */
  opener: RefObject<HTMLElement | null>
  onClose(this: void): void
  children: ReactNode
}): ReactElement {
  const { label, anchor, opener, onClose, children } = props
  return createElement(
    BasePopover.Root,
    {
      open: true,
      onOpenChange: (next, details) => {
        if (next) return
        const { target } = details.event
        if (target instanceof Node && opener.current?.contains(target))
          details.cancel()
        else onClose()
      },
    },
    createElement(
      BasePopover.Portal,
      null,
      createElement(
        BasePopover.Positioner,
        {
          className: "simetra-select__positioner",
          anchor,
          align: "start",
          sideOffset: OFFSET,
        },
        createElement(
          BasePopover.Popup,
          {
            className: "simetra-popover simetra-popover--content",
            "aria-label": label,
            initialFocus: false,
            finalFocus: anchor,
          },
          children
        )
      )
    )
  )
}
