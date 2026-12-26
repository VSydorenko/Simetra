import { Menu as BaseMenu } from "@base-ui/react/menu"
import { Ellipsis } from "lucide-react"
import {
  createElement,
  useEffect,
  useRef,
  useState,
  type ReactElement,
} from "react"

export interface MenuItem {
  readonly id: string
  readonly label: string
  readonly disabled?: boolean
  /** Runs when the menu is closed and the focus is back on its button. */
  readonly onSelect: (this: void) => void
}

export interface MenuProps {
  /** The accessible name of the button «…». */
  label: string
  /** Without items there is no button. */
  items: readonly MenuItem[]
  /** The action in flight belongs to the menu. */
  busy?: boolean
}

// Відступ від кнопки, px: рушій позиції приймає лише число.
const OFFSET = 4

/**
 * The button «…» with the actions a person needs rarely. `Esc` and a press
 * outside close the menu; the focus returns to the button. Not exported from
 * `simetra/ui`.
 */
export function Menu(props: MenuProps): ReactElement | null {
  const { label, items, busy = false } = props
  const chosen = useRef<MenuItem["onSelect"]>(undefined)
  const [closed, setClosed] = useState(0)
  // Дія — коли фокус уже на кнопці: питання, яке вона відкриє, вертає його туди,
  // де він був, а пункту меню тоді вже немає. Base UI вертає фокус мікрозадачею
  // того самого коміту, що прибрав меню, тож наша стає за нею.
  useEffect(() => {
    const run = chosen.current
    chosen.current = undefined
    if (run !== undefined) queueMicrotask(run)
  }, [closed])
  if (items.length === 0) return null
  return createElement(
    BaseMenu.Root,
    {
      modal: false,
      onOpenChangeComplete: (open) => {
        if (!open) setClosed((times) => times + 1)
      },
    },
    createElement(
      BaseMenu.Trigger,
      {
        ...{ "data-variant": "ghost", "data-action": "more" },
        className: "simetra-button simetra-menu__button",
        "aria-label": label,
        "aria-busy": busy || undefined,
      },
      createElement(Ellipsis, { size: "1.25em", "aria-hidden": true })
    ),
    createElement(
      BaseMenu.Portal,
      null,
      createElement(
        BaseMenu.Positioner,
        {
          className: "simetra-select__positioner",
          align: "end",
          sideOffset: OFFSET,
        },
        createElement(
          BaseMenu.Popup,
          { className: "simetra-select__popup" },
          items.map(({ id, label: text, disabled = false, onSelect }) =>
            createElement(
              BaseMenu.Item,
              {
                key: id,
                ...{ "data-do": id },
                className: "simetra-select__item simetra-menu__item",
                disabled,
                onClick: () => {
                  chosen.current = onSelect
                },
              },
              text
            )
          )
        )
      )
    )
  )
}
