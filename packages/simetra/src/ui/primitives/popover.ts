import { Popover as BasePopover } from "@base-ui/react/popover"
import {
  createElement,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react"

export interface PopoverProps {
  /** What the button that opens it shows. */
  trigger: ReactNode
  /**
   * `button` — an action of a screen; `plain` — the text of a label; `field` —
   * the value of a field that stands in its frame.
   */
  look?: "button" | "plain" | "field"
  /** The accessible name of the content. */
  label: string
  /**
   * The content; mounted only while it is open, see {@link keepsContent}.
   * `close` returns the focus.
   */
  children(close: () => void): ReactNode
  /** The content stays mounted after the first opening, with what is typed in it. */
  keepsContent?: boolean
  /** Hears every opening and closing. */
  onOpen?(open: boolean): void
  /** The content starts at its first input and not at its first button. */
  startsAtInput?: boolean
  "aria-describedby"?: string | undefined
  /** A marker on the button. */
  "data-action"?: string
}

// Відступ від кнопки, px: рушій позиції приймає лише число.
const OFFSET = 4

// Збоку вміст поля накрив би сусідні поля: краще нижчий, але під полем чи над ним.
const OVER_OR_UNDER = { fallbackAxisSide: "none" } as const

const LOOKS = {
  button: "simetra-button",
  plain: "simetra-popover__text",
  field: "simetra-screen-field__value",
} as const

const INPUT =
  ":is(input:not([aria-hidden=true]), [role=combobox], [role=listbox])"

/**
 * A button with content in a portal of `body`. `Esc` and a press outside close
 * it; the focus returns to the button.
 */
export function Popover(props: PopoverProps): ReactElement {
  const { trigger, look = "button", label, children } = props
  const { keepsContent = false, startsAtInput = false, onOpen } = props
  const [open, setOpen] = useState(false)
  // До першого відкриття вмісту немає: п'ять полів не малюють п'ять переліків.
  const [wasOpen, setWasOpen] = useState(false)
  const popup = useRef<HTMLDivElement | null>(null)
  const turn = (next: boolean) => {
    setOpen(next)
    if (next) setWasOpen(true)
    onOpen?.(next)
  }
  return createElement(
    BasePopover.Root,
    { open, onOpenChange: (next) => turn(next) },
    createElement(
      BasePopover.Trigger,
      {
        ...{
          "data-variant": "secondary",
          "data-action": props["data-action"],
          "aria-describedby": props["aria-describedby"],
        },
        className: LOOKS[look],
      },
      trigger
    ),
    createElement(
      BasePopover.Portal,
      { keepMounted: keepsContent && wasOpen },
      createElement(
        BasePopover.Positioner,
        {
          className: "simetra-select__positioner",
          align: "start",
          sideOffset: OFFSET,
          ...(look === "field" && { collisionAvoidance: OVER_OR_UNDER }),
        },
        createElement(
          BasePopover.Popup,
          {
            ref: popup,
            className: "simetra-popover",
            "aria-label": label,
            ...(startsAtInput && {
              // Дотик клавіатури не просив: вона сховала б половину вмісту.
              initialFocus: (by: string | null) =>
                by === "touch"
                  ? popup.current
                  : (popup.current?.querySelector<HTMLElement>(INPUT) ?? true),
            }),
          },
          children(() => turn(false))
        )
      )
    )
  )
}
