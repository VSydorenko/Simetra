import { Menu as BaseMenu } from "@base-ui/react/menu"
import { Ellipsis } from "lucide-react"
import {
  createElement,
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react"

export interface MenuItem {
  readonly id: string
  readonly label: string
  readonly disabled?: boolean
  /**
   * Runs when the menu is closed and the focus is back on its button: the one
   * the item has by then. An item that is gone or disabled by then opens the
   * menu again as it is now.
   */
  readonly onSelect: (this: void) => void
}

/** What a button tells the menu it opens. */
interface Opener {
  /** What the menu is about: the key a list of buttons tells apart. */
  readonly of: string
  readonly triggerId: string
}

/** Ties the buttons «…» to the one {@link MenuList} they open. */
export type MenuHandle = ReturnType<typeof BaseMenu.createHandle<Opener>>

export const useMenuHandle = (): MenuHandle =>
  useState(() => BaseMenu.createHandle<Opener>())[0]

// Відступ від кнопки, px: рушій позиції приймає лише число.
const OFFSET = 4

/** The button «…»: opens the menu of its handle about `of`. */
export function MenuButton(props: {
  handle: MenuHandle
  of: string
  /** The accessible name of the button. */
  label: string
  /** The action in flight belongs to the menu. */
  busy?: boolean
}): ReactElement {
  const { handle, of, label, busy = false } = props
  const triggerId = useId()
  const payload = useMemo(() => ({ of, triggerId }), [of, triggerId])
  return createElement(
    BaseMenu.Trigger<Opener>,
    {
      ...{ handle, payload, id: triggerId },
      ...{ "data-variant": "ghost", "data-action": "more" },
      className: "simetra-button simetra-menu__button",
      "aria-label": label,
      "aria-busy": busy || undefined,
    },
    createElement(Ellipsis, { size: "1.25em", "aria-hidden": true })
  )
}

/**
 * The one menu of the buttons of a handle. A table has a button in every line
 * and a single menu: a menu of its own in each would slow down the opening of
 * a long document.
 */
export function MenuList(props: {
  handle: MenuHandle
  itemsOf(this: void, of: string): readonly MenuItem[]
}): ReactElement {
  const { handle, itemsOf } = props
  const chosen = useRef<Opener & { readonly id: string }>(undefined)
  const [closed, setClosed] = useState(0)
  const now = useRef(itemsOf)
  useLayoutEffect(() => {
    now.current = itemsOf
  })
  // Дія — коли фокус уже на кнопці: питання, яке вона відкриє, вертає його туди,
  // де він був, а пункту меню тоді вже немає. Base UI вертає фокус мікрозадачею
  // того самого коміту, що прибрав меню, тож наша стає за нею.
  useEffect(() => {
    const press = chosen.current
    chosen.current = undefined
    if (press === undefined) return
    queueMicrotask(() => {
      // Доки меню зникало, запис могли змінити: діє пункт чинного кадру.
      const items = now.current(press.of)
      const item = items.find((one) => one.id === press.id)
      if (item !== undefined && item.disabled !== true) item.onSelect()
      // Вибраного вже немає чи не можна: меню показує, що є тепер.
      else if (items.length > 0) handle.open(press.triggerId)
    })
  }, [closed, handle])
  return createElement(BaseMenu.Root<Opener>, {
    handle,
    modal: false,
    onOpenChangeComplete: (shown) => {
      if (!shown) setClosed((times) => times + 1)
    },
    children: ({ payload }) =>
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
            payload === undefined
              ? null
              : itemsOf(payload.of).map(
                  ({ id, label: text, disabled = false }) =>
                    createElement(
                      BaseMenu.Item,
                      {
                        key: id,
                        ...{ "data-do": id },
                        className: "simetra-select__item simetra-menu__item",
                        disabled,
                        onClick: () => {
                          chosen.current = { ...payload, id }
                        },
                      },
                      text
                    )
                )
          )
        )
      ),
  })
}

/**
 * The button «…» with the actions a person needs rarely. `Esc` and a press
 * outside close the menu; the focus returns to the button. Not exported from
 * `simetra/ui`.
 */
export function Menu(props: {
  /** The accessible name of the button «…». */
  label: string
  /** Without items there is no button. */
  items: readonly MenuItem[]
  /** The action in flight belongs to the menu. */
  busy?: boolean
}): ReactElement | null {
  const { label, items, busy } = props
  const handle = useMenuHandle()
  if (items.length === 0) return null
  return createElement(
    Fragment,
    null,
    createElement(MenuButton, { handle, of: "", label, busy }),
    createElement(MenuList, { handle, itemsOf: () => items })
  )
}
