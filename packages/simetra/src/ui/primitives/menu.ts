import { Menu as BaseMenu } from "@base-ui/react/menu"
import { Check, Ellipsis, type LucideIcon } from "lucide-react"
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
  type ReactNode,
} from "react"

export interface MenuItem {
  readonly id: string
  readonly label: string
  readonly disabled?: boolean
  readonly icon?: LucideIcon | undefined
  /** Under the label: why the item is disabled. */
  readonly note?: string | undefined
  /**
   * Runs when the menu is closed and the focus is back on its button: the one
   * the item has by then. An item that is gone or disabled by then opens the
   * menu again as it is now.
   */
  readonly onSelect: (this: void) => void
}

/** One of several values, chosen in the menu; the menu stays open. */
export interface MenuChoice {
  readonly id: string
  readonly label: string
  readonly value: string
  readonly options: readonly {
    readonly value: string
    readonly label: string
  }[]
  readonly onChange: (this: void, value: string) => void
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
  /** Absent for the `button` of a {@link MenuList}: it is inside its menu. */
  handle?: MenuHandle
  of: string
  /** The accessible name of the button. */
  label: string
  /** `data-action` of the button; default `more`. */
  action?: string | undefined
  /** What the button shows instead of «…». */
  children?: ReactNode
  /** The button with `children` takes the whole width, without a frame. */
  wide?: boolean | undefined
  /** The action in flight belongs to the menu. */
  busy?: boolean | undefined
}): ReactElement {
  const { handle, of, label, action = "more", children, wide, busy } = props
  const triggerId = useId()
  const payload = useMemo(() => ({ of, triggerId }), [of, triggerId])
  return createElement(
    BaseMenu.Trigger<Opener>,
    {
      ...(handle === undefined ? {} : { handle }),
      ...{ payload, id: triggerId },
      ...{ "data-action": action },
      ...(children === undefined
        ? {
            ...{ "data-variant": "ghost" },
            className: "simetra-button simetra-menu__button",
          }
        : { className: wide ? "simetra-menu__wide" : "simetra-button" }),
      "aria-label": label,
      "aria-busy": busy || undefined,
    },
    children ?? createElement(Ellipsis, { size: "1.25em", "aria-hidden": true })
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
  /** The choices over the items. */
  choices?: readonly MenuChoice[] | undefined
  /** The side of the button the menu keeps to. */
  align?: "start" | "end"
  /** The only button of the menu. */
  button?: ReactElement
}): ReactElement {
  const { handle, itemsOf, choices = [], align = "end", button } = props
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
        Fragment,
        null,
        // Кнопка поза коренем не має `aria-expanded` у HTML сервера, а після
        // гідратації дістає: єдина кнопка стоїть у корені.
        button,
        createElement(
          BaseMenu.Portal,
          null,
          createElement(
            BaseMenu.Positioner,
            {
              className: "simetra-select__positioner",
              align,
              sideOffset: OFFSET,
            },
            createElement(
              BaseMenu.Popup,
              { className: "simetra-select__popup" },
              choices.map((choice) =>
                createElement(Choice, { key: choice.id, choice })
              ),
              payload === undefined
                ? null
                : itemsOf(payload.of).map(
                    ({ id, label: text, disabled = false, icon, note }) =>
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
                        icon &&
                          createElement(icon, {
                            size: 16,
                            "aria-hidden": true,
                          }),
                        note === undefined
                          ? text
                          : createElement(
                              "span",
                              { className: "simetra-menu__noted" },
                              text,
                              createElement(
                                "span",
                                { className: "simetra-menu__note" },
                                note
                              )
                            )
                      )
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
  /** The choices over the items. */
  choices?: readonly MenuChoice[]
  /** `data-action` of the button; default `more`. */
  action?: string
  /** What the button shows instead of «…». */
  children?: ReactNode
  /** The button with `children` takes the whole width, without a frame. */
  wide?: boolean | undefined
  /** The action in flight belongs to the menu. */
  busy?: boolean
}): ReactElement | null {
  const { label, items, choices, action, children, wide, busy } = props
  const handle = useMenuHandle()
  if (items.length === 0) return null
  return createElement(MenuList, {
    ...{ handle, choices },
    itemsOf: () => items,
    align: wide ? "start" : "end",
    button: createElement(
      MenuButton,
      { of: "", label, action, wide, busy },
      children
    ),
  })
}

function Choice({ choice }: { choice: MenuChoice }) {
  const { id, label, value, options, onChange } = choice
  return createElement(
    BaseMenu.RadioGroup,
    {
      ...{ "data-choice": id },
      className: "simetra-menu__choice",
      "aria-label": label,
      value,
      onValueChange: (next: unknown) => onChange(String(next)),
    },
    // Назву групи диктор чує від самої групи.
    createElement(
      "div",
      { className: "simetra-menu__label", "aria-hidden": true },
      label
    ),
    options.map((option) =>
      createElement(
        BaseMenu.RadioItem,
        {
          key: option.value,
          ...{ "data-value": option.value },
          className: "simetra-select__item simetra-menu__item",
          value: option.value,
        },
        createElement(
          "span",
          { className: "simetra-select__text" },
          option.label
        ),
        createElement(
          BaseMenu.RadioItemIndicator,
          { className: "simetra-menu__mark" },
          createElement(Check, { size: 14, "aria-hidden": true })
        )
      )
    )
  )
}
