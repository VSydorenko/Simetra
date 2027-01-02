import { Combobox as BaseCombobox } from "@base-ui/react/combobox"
import { Check, ChevronDown } from "lucide-react"
import {
  createContext,
  createElement,
  Fragment,
  useContext,
  useRef,
  type ReactElement,
  type ReactNode,
  type Ref,
} from "react"
import { labelIdOf, type FieldControl } from "./field"

/**
 * An item of the list that is no value: the arrows and `Enter` reach it as they
 * reach the matches, and the choice stays. Compared by identity: a constant.
 */
export interface ComboboxAction {
  readonly action: string
}

export interface ComboboxProps extends FieldControl {
  /** The chosen value; `null` — nothing is chosen. */
  value: string | null
  /** What the input shows: the typed text or the label of the choice. */
  text: string
  /**
   * Words that stand for a choice without a text: they look like a text, for the
   * field is filled, and are never typed over.
   * `Backspace` and `Delete` then erase the choice, as no text is there to erase.
   */
  placeholder?: string | undefined
  /** What an empty field asks for; unlike {@link placeholder}, it is no choice. */
  hint?: string | undefined
  open: boolean
  /**
   * `by` — how the list closed: `"leave"` — the user went elsewhere, and what
   * was typed is still in the input; `"done"` — by a choice or by `Escape`.
   */
  onOpenChange(open: boolean, by: "leave" | "done"): void
  /** The text the user typed. */
  onType(text: string): void
  /**
   * The user chose an item (its value) or erased the text (`null`). `false`
   * refuses: the value stays and the list stays as it is.
   */
  onChoose(value: string | null): boolean
  /**
   * The user chose an action. The text, the value and the list stay as they
   * are: the caller closes the list.
   */
  onAction?(action: ComboboxAction): void
  /**
   * `Enter` with no highlighted item. `true` — the caller used the key, so a
   * surrounding form is not submitted.
   */
  onIdleEnter?(): boolean
  /**
   * With a closed list `Escape` still has something to give back: a typed text
   * that is no choice. The key then goes no further, so a dialog around the
   * field stays open.
   */
  revertible?: boolean
  /**
   * `Escape` closes the list as `"leave"`: what is typed stays. With a closed
   * list the key belongs to what stands around.
   */
  keepsTyped?: boolean | undefined
  /** The text input, for a caller that gives the focus back to it. */
  inputRef?: Ref<HTMLInputElement>
  name?: string
  disabled?: boolean
  "data-field"?: string
  /** The content of the popup; mounted only while the popup is. */
  children?: ReactNode
}

/** Id підпису поля: ним названо перелік збігів. */
const ListName = createContext<string | undefined>(undefined)

// Відступ списку від поля, px: рушій позиції приймає лише число.
const OFFSET = 4

/**
 * A text input with a list of matches in a portal of `body`. The matches are
 * the caller's children ({@link ComboboxList}); the primitive filters nothing.
 */
export function Combobox(props: ComboboxProps): ReactElement {
  const {
    id,
    value,
    text,
    placeholder,
    hint,
    open,
    onOpenChange,
    onType,
    onChoose,
    onAction,
    onIdleEnter,
    revertible,
    keepsTyped = false,
    inputRef,
    name,
    disabled,
    children,
    ...input
  } = props
  // Base UI тримає підсвітку на місці, а не на пункті: зміна переліку мовчки
  // віддає її сусідові, тож клавіша бере лише те, що підсвітила людина.
  const pointed = useRef<string | ComboboxAction | undefined>(undefined)
  // Підсвітку від стрілки, що відкрила перелік, Base UI називає `none`, хоч
  // її викликала людина.
  const opening = useRef(false)
  return createElement(
    BaseCombobox.Root<string | ComboboxAction>,
    {
      id,
      value,
      inputValue: text,
      open,
      onOpenChange: (next, details) => {
        // Enter без підсвіченого пункту Base UI закриває перелік, і набране
        // пропало б.
        if (
          !next &&
          details.reason === "none" &&
          "key" in details.event &&
          details.event.key === "Enter"
        ) {
          details.cancel()
          if (onIdleEnter?.() === true) details.event.preventDefault()
          return
        }
        opening.current = next && details.reason === "list-navigation"
        onOpenChange(
          next,
          details.reason === "item-press" ||
            (details.reason === "escape-key" && !keepsTyped)
            ? "done"
            : "leave"
        )
      },
      name,
      disabled,
      onItemHighlighted: (item, details) => {
        if (details.reason === "none" && !opening.current) return
        pointed.current = item
        opening.current = false
      },
      onInputValueChange: (next, details) => {
        // Base UI шле сюди й підпис вибраного; набраним є лише набране.
        if (details.reason === "input-change") onType(next)
      },
      onValueChange: (next, details) => {
        // `Escape` на закритому переліку стер би вибір: очищення — лише
        // стертим текстом. Подію пускаємо далі: її чекає, наприклад, діалог.
        if (details.reason === "escape-key") {
          details.cancel()
          details.allowPropagation()
          return
        }
        const slid =
          details.reason === "item-press" &&
          "key" in details.event &&
          next !== pointed.current
        // Об'єкт, а не рядок особливого вигляду: дія не стане значенням, хоч
        // який ключ має ціль.
        if (typeof next === "object" && next !== null) {
          details.cancel()
          if (details.reason === "item-press" && !slid) onAction?.(next)
          return
        }
        if (next !== value && (slid || !onChoose(next))) details.cancel()
      },
    },
    createElement(
      "span",
      { className: "simetra-combobox" },
      createElement(BaseCombobox.Input, {
        ...input,
        ref: inputRef,
        id,
        placeholder: placeholder ?? hint,
        ...{ "data-filled": placeholder === undefined ? undefined : "" },
        className: "simetra-input",
        // Стирання тексту переліку не відкриває, тож без цих двох відхилене
        // очищення лишило б поле порожнім і після виходу з нього.
        onBlur: () => {
          if (!open) onOpenChange(false, "leave")
        },
        onKeyDown: (event) => {
          if (
            placeholder !== undefined &&
            text === "" &&
            (event.key === "Backspace" || event.key === "Delete")
          )
            onChoose(null)
          if (open || keepsTyped || event.key !== "Escape") return
          if (revertible === true) event.stopPropagation()
          onOpenChange(false, "done")
        },
      }),
      // Лише знак: перелік відкриває саме поле.
      createElement(ChevronDown, {
        className: "simetra-combobox__glyph",
        size: "1em",
        "aria-hidden": true,
      })
    ),
    createElement(
      BaseCombobox.Portal,
      null,
      createElement(
        BaseCombobox.Positioner,
        // Вигляд списку — той самий, що у вибору з переліку.
        { className: "simetra-select__positioner", sideOffset: OFFSET },
        createElement(
          BaseCombobox.Popup,
          { className: "simetra-select__popup simetra-combobox__popup" },
          createElement(
            ListName.Provider,
            {
              // Підпис поля з `for` атрибута `aria-labelledby` не дає.
              value:
                input["aria-labelledby"] ??
                (id === undefined ? undefined : labelIdOf(id)),
            },
            children
          )
        )
      )
    )
  )
}

export interface ComboboxListProps {
  /**
   * `index` is the place of an item that does not move while the list is
   * open. The highlight holds a place, so without it a row that leaves or
   * appears above moves the highlight to another item. Give it to every item
   * or to none.
   */
  items: readonly {
    value: string
    label: string
    /** Why the item is here, when the label does not say it. */
    note?: string | undefined
    index?: number
  }[]
  /** What stands after the items: {@link ComboboxActions}. */
  children?: ReactNode
}

/** The matches; the keyboard walks them from the input. */
export function ComboboxList(props: ComboboxListProps): ReactElement {
  const { items, children } = props
  return createElement(
    BaseCombobox.List,
    { "aria-labelledby": useContext(ListName) },
    items.map((item) =>
      createElement(
        BaseCombobox.Item,
        {
          key: item.value,
          value: item.value,
          index: item.index,
          className: "simetra-select__item",
        },
        createElement(
          "span",
          // Довга назва обрізана: ціла — у підказці.
          { className: "simetra-select__text", title: item.label },
          item.label
        ),
        item.note === undefined
          ? null
          : createElement(
              "span",
              { className: "simetra-select__note" },
              item.note
            ),
        createElement(
          BaseCombobox.ItemIndicator,
          { className: "simetra-select__glyph" },
          createElement(Check, { size: "1em", "aria-hidden": true })
        )
      )
    ),
    children
  )
}

/** The actions of a {@link ComboboxList}, after its items; those have `index`. */
export function ComboboxActions(props: {
  /**
   * The place of the first action, right after the places of the items: the
   * arrows stop at every place between, an empty one too.
   */
  from: number
  items: readonly { action: ComboboxAction; label: string }[]
}): ReactElement {
  return createElement(
    Fragment,
    null,
    props.items.map(({ action, label }, i) =>
      createElement(
        BaseCombobox.Item,
        {
          key: action.action,
          value: action,
          index: props.from + i,
          className: "simetra-select__item",
        },
        createElement(
          "span",
          { className: "simetra-select__text", title: label },
          label
        )
      )
    )
  )
}

/**
 * What the list says about itself. Keep it mounted and change its content: a
 * screen reader announces a change of a live region that already exists.
 */
export function ComboboxStatus(props: { children?: ReactNode }): ReactElement {
  return createElement(
    BaseCombobox.Status,
    { className: "simetra-combobox__status" },
    props.children
  )
}
