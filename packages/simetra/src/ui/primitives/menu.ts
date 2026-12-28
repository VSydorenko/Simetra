import { Menu as BaseMenu } from "@base-ui/react/menu"
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Ellipsis,
  type LucideIcon,
} from "lucide-react"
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
import { useTexts } from "../messages"

export interface MenuItem {
  readonly id: string
  readonly label: string
  readonly disabled?: boolean
  readonly icon?: LucideIcon | undefined
  /** Under the label: why the item is disabled. */
  readonly note?: string | undefined
  /** A line stands over the item: another group of actions starts. */
  readonly starts?: boolean | undefined
  /**
   * Runs when the menu is closed and the focus is back on its button: the one
   * the item has by then. An item that is gone or disabled by then opens the
   * menu again as it is now.
   */
  readonly onSelect: (this: void) => void
}

/** An item that opens items of its own; they have none in turn. */
export interface MenuBranch extends Pick<
  MenuItem,
  "id" | "label" | "icon" | "starts"
> {
  readonly items: readonly MenuItem[]
}

export type MenuNode = MenuItem | MenuBranch

/** Пункт за шляхом: той самий `id` у двох підменю — різні пункти. */
function itemAt(
  nodes: readonly MenuNode[],
  [first, ...rest]: readonly string[]
): MenuItem | undefined {
  const node = nodes.find(({ id }) => id === first)
  if (node === undefined) return undefined
  if ("items" in node) return itemAt(node.items, rest)
  return rest.length === 0 ? node : undefined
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
 * Дія вибраного пункту. Вона — коли фокус уже повернувся: питання, яке вона
 * відкриє, вертає його туди, де він був, а пункту меню тоді вже немає. Base UI
 * вертає фокус мікрозадачею того самого коміту, що прибрав меню, тож наша стає за
 * нею.
 */
function useChosen<Of>(
  itemsOf: (of: Of) => readonly MenuNode[],
  reopen: (of: Of) => void
) {
  const chosen = useRef<{ of: Of; path: readonly string[] }>(undefined)
  const [closed, setClosed] = useState(0)
  const now = useRef({ itemsOf, reopen })
  useLayoutEffect(() => {
    now.current = { itemsOf, reopen }
  })
  useEffect(() => {
    const press = chosen.current
    chosen.current = undefined
    if (press === undefined) return
    queueMicrotask(() => {
      // Доки меню зникало, запис могли змінити: діє пункт чинного кадру.
      const items = now.current.itemsOf(press.of)
      const item = itemAt(items, press.path)
      if (item !== undefined && item.disabled !== true) item.onSelect()
      // Вибраного вже немає чи не можна: меню показує, що є тепер.
      else if (items.length > 0) now.current.reopen(press.of)
    })
  }, [closed])
  return {
    choose: (of: Of, path: readonly string[]) => {
      chosen.current = { of, path }
    },
    onClosed: () => setClosed((times) => times + 1),
  }
}

const ITEM = "simetra-select__item simetra-menu__item"

/** Що видно в пункті: знак, назва й причина під нею. */
const lookOf = ({ label, icon, note }: Omit<MenuItem, "onSelect">) => [
  icon && createElement(icon, { key: "icon", size: 16, "aria-hidden": true }),
  note === undefined
    ? createElement(Fragment, { key: "label" }, label)
    : createElement(
        "span",
        { key: "label", className: "simetra-menu__noted" },
        label,
        createElement("span", { className: "simetra-menu__note" }, note)
      ),
]

function Item(props: { item: MenuItem; onPress(): void }): ReactElement {
  const { item, onPress } = props
  return createElement(
    BaseMenu.Item,
    {
      ...{ "data-do": item.id },
      "data-starts": item.starts ? "" : undefined,
      className: ITEM,
      disabled: item.disabled ?? false,
      onClick: onPress,
    } as object,
    lookOf(item)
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
  const { choose, onClosed } = useChosen<Opener>(
    ({ of }) => itemsOf(of),
    ({ triggerId }) => handle.open(triggerId)
  )
  return createElement(BaseMenu.Root<Opener>, {
    handle,
    modal: false,
    onOpenChangeComplete: (shown) => {
      if (!shown) onClosed()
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
                : itemsOf(payload.of).map((item) =>
                    createElement(Item, {
                      key: item.id,
                      item,
                      onPress: () => choose(payload, [item.id]),
                    })
                  )
            )
          )
        )
      ),
  })
}

/** Палець, а не миша: пункти меню стоять унизу екрана, під ним. */
const isTouch = () =>
  typeof window.matchMedia === "function" &&
  window.matchMedia("(pointer: coarse)").matches

/** Нижній край екрана: меню на дотик стоїть на ньому на всю ширину. */
const BOTTOM = {
  getBoundingClientRect: () =>
    DOMRect.fromRect({ y: window.innerHeight, width: window.innerWidth }),
}

/**
 * A menu without a button of its own: it stands at an element, such as a cell of
 * a sheet, where a button in each would be thousands of them. With a finger it
 * stands at the bottom of the screen and the items of a branch take its place;
 * with a mouse they open beside it. Not exported from `simetra/ui`.
 */
export function MenuAt<Of>(props: {
  /** What the menu is about; stays while the menu is going away. */
  of: Of | undefined
  open: boolean
  /** The accessible name and the line over the items. */
  label: string
  itemsOf(this: void, of: Of): readonly MenuNode[]
  /** Where the menu stands: asked again and again while it is open. */
  anchor(this: void): HTMLElement | null
  /** Where the focus goes after it; `anchor` by default. */
  finalFocus?(this: void): HTMLElement | null
  onOpenChange(this: void, open: boolean): void
}): ReactElement {
  const { of, open, label, itemsOf, anchor, onOpenChange } = props
  const { finalFocus = anchor } = props
  const { message } = useTexts()
  const { choose, onClosed } = useChosen<Of>(itemsOf, () => onOpenChange(true))
  /** Підменю, чиї пункти стоять замість меню. */
  const [inside, setInside] = useState<string>()
  const touch = open && isTouch()
  const nodes = of === undefined ? [] : itemsOf(of)
  const branch = nodes.find(
    (node): node is MenuBranch => node.id === inside && "items" in node
  )
  const leaf = (item: MenuItem, path: readonly string[]) =>
    createElement(Item, {
      key: item.id,
      item,
      onPress: () => of !== undefined && choose(of, path),
    })
  const branchOf = (node: MenuBranch) => {
    const look = {
      "data-do": node.id,
      "data-starts": node.starts ? "" : undefined,
      className: ITEM,
    }
    const inner = [
      ...lookOf(node),
      createElement(ChevronRight, {
        ...{ key: "more", size: 16, className: "simetra-menu__more" },
        "aria-hidden": true,
      }),
    ]
    if (touch)
      return createElement(
        BaseMenu.Item,
        {
          ...look,
          key: node.id,
          closeOnClick: false,
          "aria-haspopup": "menu",
          onClick: () => setInside(node.id),
        },
        inner
      )
    return createElement(
      BaseMenu.SubmenuRoot,
      { key: node.id },
      createElement(BaseMenu.SubmenuTrigger, look, inner),
      createElement(
        BaseMenu.Portal,
        null,
        createElement(
          BaseMenu.Positioner,
          { className: "simetra-select__positioner" },
          createElement(
            BaseMenu.Popup,
            { className: "simetra-select__popup" },
            node.items.map((item) => leaf(item, [node.id, item.id]))
          )
        )
      )
    )
  }
  return createElement(
    BaseMenu.Root,
    {
      open,
      modal: false,
      onOpenChange: (shown) => onOpenChange(shown),
      onOpenChangeComplete: (shown) => {
        if (shown) return
        setInside(undefined)
        onClosed()
      },
    },
    createElement(
      BaseMenu.Portal,
      null,
      createElement(
        BaseMenu.Positioner,
        {
          className: "simetra-select__positioner",
          ...(touch
            ? {
                ...{ anchor: BOTTOM, side: "top", align: "start" },
                ...{ positionMethod: "fixed", collisionPadding: 0 },
              }
            : { anchor, align: "start", sideOffset: OFFSET }),
        } as const,
        createElement(
          BaseMenu.Popup,
          {
            ...{ "data-touch": touch ? "" : undefined },
            className: "simetra-select__popup",
            "aria-label": label,
            finalFocus,
          },
          createElement(
            "div",
            { className: "simetra-menu__label", "aria-hidden": true },
            label
          ),
          branch === undefined || !touch
            ? nodes.map((node) =>
                "items" in node ? branchOf(node) : leaf(node, [node.id])
              )
            : [
                createElement(
                  BaseMenu.Item,
                  {
                    ...{ key: "@back", "data-do": "back", className: ITEM },
                    closeOnClick: false,
                    onClick: () => setInside(undefined),
                  },
                  createElement(ChevronLeft, { size: 16, "aria-hidden": true }),
                  message("menu.back")
                ),
                ...branch.items.map((item) => leaf(item, [branch.id, item.id])),
              ]
        )
      )
    )
  )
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
