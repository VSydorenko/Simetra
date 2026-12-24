import { Combobox as BaseCombobox } from "@base-ui/react/combobox"
import { Check } from "lucide-react"
import {
  createContext,
  createElement,
  useContext,
  type ReactElement,
  type ReactNode,
} from "react"
import { labelIdOf, type FieldControl } from "./field"

export interface ComboboxProps extends FieldControl {
  /** The chosen value; `null` — nothing is chosen. */
  value: string | null
  /** What the input shows: the typed text or the label of the choice. */
  text: string
  open: boolean
  onOpenChange(open: boolean): void
  /** The text the user typed. */
  onType(text: string): void
  /**
   * The user chose an item (its value) or erased the text (`null`). `false`
   * refuses: the value stays and the list stays as it is.
   */
  onChoose(value: string | null): boolean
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
    open,
    onOpenChange,
    onType,
    onChoose,
    name,
    disabled,
    children,
    ...input
  } = props
  return createElement(
    BaseCombobox.Root<string>,
    {
      id,
      value,
      inputValue: text,
      open,
      onOpenChange,
      name,
      disabled,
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
        if (next !== value && !onChoose(next)) details.cancel()
      },
    },
    createElement(BaseCombobox.Input, {
      ...input,
      id,
      className: "simetra-input",
      // Стирання тексту переліку не відкриває, тож без цих двох відхилене
      // очищення лишило б поле порожнім.
      onBlur: () => {
        if (!open) onOpenChange(false)
      },
      onKeyDown: (event) => {
        if (open) return
        if (event.key === "Escape" || event.key === "Enter") onOpenChange(false)
      },
    }),
    createElement(
      BaseCombobox.Portal,
      null,
      createElement(
        BaseCombobox.Positioner,
        // Вигляд списку — той самий, що у вибору з переліку.
        { className: "simetra-select__positioner", sideOffset: OFFSET },
        createElement(
          BaseCombobox.Popup,
          { className: "simetra-select__popup" },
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
  items: readonly { value: string; label: string }[]
}

/** The matches; the keyboard walks them from the input. */
export function ComboboxList({ items }: ComboboxListProps): ReactElement {
  return createElement(
    BaseCombobox.List,
    { "aria-labelledby": useContext(ListName) },
    items.map((item) =>
      createElement(
        BaseCombobox.Item,
        {
          key: item.value,
          value: item.value,
          className: "simetra-select__item",
        },
        createElement(
          "span",
          { className: "simetra-select__text" },
          item.label
        ),
        createElement(
          BaseCombobox.ItemIndicator,
          { className: "simetra-select__glyph" },
          createElement(Check, { size: "1em", "aria-hidden": true })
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
