import {
  hotkeysCoreFeature,
  syncDataLoaderFeature,
  type CustomHotkeysConfig,
  type HotkeysConfig,
  type TreeInstance,
} from "@headless-tree/core"
import { useTree } from "@headless-tree/react"
import { Minus, Plus } from "lucide-react"
import {
  createElement,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from "react"

/** What a tree shows of one item. */
export interface TreeItem {
  /** The whole name, also what a mark beside it means: a reader hears only it. */
  readonly name: string
  readonly content: ReactNode
  readonly isOpenable?: boolean | undefined
  /** The item stands in the tree and takes the focus, but not the choice. */
  readonly isDisabled?: boolean | undefined
}

export interface TreeProps {
  /** The accessible name of the tree. */
  label: string
  roots: readonly string[]
  /** Asked only about an open item: the depth costs nothing until it is opened. */
  childrenOf(this: void, key: string): readonly string[]
  itemOf(this: void, key: string): TreeItem
  /** The choice follows the focus. */
  selected: string | undefined
  onSelect(this: void, key: string): void
  /** Another item to keep in sight with the selected one, when both fit. */
  alsoShown?: string | undefined
  /** Everything is open and stays so: without it a person opens the items. */
  isWhole?: boolean | undefined
  /** What is open at the start; a person opens the rest. */
  opened?: readonly string[] | undefined
  /** `Enter` and a double press. */
  onTake?: ((this: void, key: string) => void) | undefined
  /** Answers whether anything has changed: only then the focus has to be brought back. */
  onDelete?: ((this: void, key: string) => boolean) | undefined
  "data-region"?: string | undefined
}

const ROOT = "\u0000root"
const EMPTY: readonly string[] = []

/** Усі ключі, в яких щось є, від кореня. */
function openKeys(
  roots: readonly string[],
  childrenOf: TreeProps["childrenOf"]
): string[] {
  return roots.flatMap((key) => {
    const children = childrenOf(key)
    return children.length === 0 ? [] : [key, ...openKeys(children, childrenOf)]
  })
}

/**
 * A tree a person walks with the arrows: one stop of `Tab`, and the choice goes
 * with the focus. The selected item is always in sight. `roots` and `childrenOf`
 * must be stable while the tree stays the same.
 */
export function Tree(props: TreeProps): ReactElement {
  const { roots, childrenOf, itemOf, selected, isWhole = false } = props
  const [opened, setOpened] = useState(props.opened ?? EMPTY)
  const whole = useMemo(
    () => (isWhole ? openKeys(roots, childrenOf) : undefined),
    [isWhole, roots, childrenOf]
  )
  // Новий масив на кожен рендер бібліотека приймає за нове дерево й малює без кінця.
  const expandedItems = (whole ?? opened) as string[]
  /** Після клавіші, яка прибрала рядок із фокусом, фокус вертається в дерево. */
  const isFocusDue = useRef(false)
  const box = useRef<HTMLDivElement>(null)
  const live = useRef(props)
  live.current = props

  const isOpenable = (key: string) =>
    key === ROOT ||
    (itemOf(key).isOpenable ?? (isWhole && childrenOf(key).length > 0))
  const act = (
    hotkey: string,
    handler: (key: string, tree: TreeInstance<string>) => void
  ) => ({
    ...{ hotkey, preventDefault: true },
    handler: (_: KeyboardEvent, tree: TreeInstance<string>) =>
      handler(tree.getFocusedItem().getId(), tree),
  })
  const hotkeys: CustomHotkeysConfig<string> = {
    customTake: act("Enter", (key) => live.current.onTake?.(key)),
    customDelete: act("Delete", (key) => {
      isFocusDue.current = live.current.onDelete?.(key) === true
    }),
    // Завжди розгорнуте дерево згортати нічим: ← веде до вищого рядка.
    ...(isWhole
      ? {
          collapseOrUp: {
            ...act("ArrowLeft", (_, tree) => {
              const parent = tree.getFocusedItem().getParent()
              if (parent === undefined || parent.getId() === ROOT) return
              parent.setFocused()
              tree.updateDomFocus()
            }),
            canRepeat: true,
          },
          // → веде лише всередину: з листка наступний рядок був би чужим.
          expandOrDown: {
            ...act("ArrowRight", (key, tree) => {
              if (live.current.childrenOf(key).length === 0) return
              tree.focusNextItem()
              tree.updateDomFocus()
            }),
            canRepeat: true,
          },
        }
      : {}),
  }
  const tree = useTree<string>({
    rootItemId: ROOT,
    state: { focusedItem: selected ?? null, expandedItems },
    setFocusedItem: (next) => {
      const key = typeof next === "function" ? next(selected ?? null) : next
      if (key !== null && key !== selected) live.current.onSelect(key)
    },
    setExpandedItems: (next) =>
      setOpened((now) =>
        typeof next === "function" ? next(now as string[]) : next
      ),
    getItemName: (item) => itemOf(item.getId()).name,
    isItemFolder: (item) => isOpenable(item.getId()),
    dataLoader: {
      getItem: (key) => key,
      getChildren: (key) => [...(key === ROOT ? roots : childrenOf(key))],
    },
    // Тип налаштувань не знає власних клавіш, хоч бібліотека їх приймає.
    hotkeys: hotkeys as Partial<HotkeysConfig<string>>,
    features: [syncDataLoaderFeature, hotkeysCoreFeature],
  })
  // Ще в цьому рендері, а не ефектом: інакше один кадр малював би рядки, яких уже
  // немає.
  const shape = useRef<readonly unknown[]>([roots, childrenOf])
  if (shape.current[0] !== roots || shape.current[1] !== childrenOf) {
    shape.current = [roots, childrenOf]
    tree.scheduleRebuildTree()
  }

  // Гортає лише нове вибране чи нове дерево: інакше кожен рендер вертав би людину,
  // яка дивиться інший кінець. Першого кадру рядків ще немає, тож борг чекає на них.
  const { alsoShown } = props
  const isShowDue = useRef(true)
  useLayoutEffect(() => {
    isShowDue.current = true
  }, [selected, roots, childrenOf, alsoShown])
  useLayoutEffect(() => {
    const row = box.current?.querySelector<HTMLElement>(
      '[aria-selected="true"]'
    )
    if (row == null) return
    if (isShowDue.current) {
      isShowDue.current = false
      const near = { block: "nearest", inline: "nearest" } as const
      // Вибраний — останнім: коли обидва не вміщаються, видно його.
      if (alsoShown !== undefined)
        box.current
          ?.querySelector(`[data-key="${CSS.escape(alsoShown)}"]`)
          ?.scrollIntoView?.(near)
      row.scrollIntoView?.(near)
    }
    if (!isFocusDue.current) return
    isFocusDue.current = false
    row.focus()
  })

  const { ref: register, ...container } = tree.getContainerProps(props.label)
  return createElement(
    "div",
    {
      ...container,
      ...{ className: "simetra-tree", "data-region": props["data-region"] },
      ref: (node: HTMLDivElement | null) => {
        box.current = node
        ;(register as (node: HTMLDivElement | null) => void)(node)
      },
    },
    tree.getItems().map((one) => {
      const key = one.getId()
      const { content, isDisabled } = itemOf(key)
      const isOpen = one.isFolder() && one.isExpanded()
      return createElement(
        "div",
        {
          ...one.getProps(),
          key,
          className: "simetra-tree__row",
          "aria-selected": key === selected,
          "aria-disabled": isDisabled === true ? true : undefined,
          "data-key": key,
          style: { "--tree-level": one.getItemMeta().level } as CSSProperties,
          // Натиск вибирає; розгортає лише знак ліворуч і стрілка.
          onClick: () => one.setFocused(),
          // Перший фокус буває й не від стрілки: `Tab` чи ↓ з пошуку. Коли щось уже
          // вибрано, фокус його не міняє: вікно, що закрилось, вертає його на рядок,
          // з якого відкрито, а вибраним уже є інший.
          onFocus: () => {
            if (selected === undefined) props.onSelect(key)
          },
          onDoubleClick: () => props.onTake?.(key),
        },
        isWhole
          ? null
          : createElement(
              "span",
              {
                ...{ className: "simetra-tree__sign", "aria-hidden": true },
                "data-open": one.isFolder() ? String(isOpen) : undefined,
                onClick: () => {
                  if (!one.isFolder()) return
                  if (isOpen) one.collapse()
                  else one.expand()
                },
                onDoubleClick: (event: { stopPropagation(): void }) =>
                  event.stopPropagation(),
              },
              one.isFolder()
                ? createElement(isOpen ? Minus : Plus, { size: 11 })
                : null
            ),
        content
      )
    })
  )
}
