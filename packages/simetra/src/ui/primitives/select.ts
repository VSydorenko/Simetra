import { Select as BaseSelect } from "@base-ui/react/select"
import { Check, ChevronDown } from "lucide-react"
import { createElement, type ReactElement, type ReactNode } from "react"
import type { FieldControl } from "./field"
import { Mark, type Tone } from "./mark"

export interface SelectOption {
  value: string
  label: string
  /** A dot of the tone before the label, in the list and in the chosen value. */
  tone?: Tone | undefined
  /** The title over the options of a group; they stand next to each other. */
  group?: string | undefined
}

const labelOf = ({ label, tone }: Omit<SelectOption, "value">): ReactNode =>
  tone === undefined ? label : createElement(Mark, { tone }, label)

export interface SelectProps extends FieldControl {
  options: readonly SelectOption[]
  /** `null` — nothing is chosen; a value outside `options` is shown as it is. */
  value: string | null
  /** The label of the empty choice, which gives `null`; without it there is none. */
  emptyLabel?: string
  onChange(value: string | null): void
  name?: string
  disabled?: boolean
  "data-field"?: string
}

type Item = Omit<SelectOption, "value"> & { value: string | null }

/** Пункти однієї групи — під її назвою, решта — як стояли. */
function grouped(
  items: readonly Item[],
  draw: (item: Item) => ReactElement
): ReactNode[] {
  const drawn: ReactNode[] = []
  for (const group of new Set(items.map((item) => item.group))) {
    const own = items.filter((item) => item.group === group).map(draw)
    if (group === undefined) drawn.push(...own)
    else
      drawn.push(
        createElement(
          BaseSelect.Group,
          { key: `group:${group}` },
          createElement(
            BaseSelect.GroupLabel,
            { className: "simetra-select__group" },
            group
          ),
          own
        )
      )
  }
  return drawn
}

// Відступ списку від поля, px: рушій позиції приймає лише число.
const OFFSET = 4

/**
 * The choice of one value from a list. The list opens in a portal of `body`,
 * so it lives exactly as long as this element: unmounting the select removes
 * the list at once, without its exit transition.
 */
export function Select(props: SelectProps): ReactElement {
  const {
    id,
    options,
    value,
    emptyLabel,
    onChange,
    name,
    disabled,
    ...trigger
  } = props
  const items: Item[] = [
    ...(emptyLabel === undefined ? [] : [{ value: null, label: emptyLabel }]),
    ...options,
  ]
  const chosen = items.find((item) => item.value === value)
  return createElement(
    BaseSelect.Root<string>,
    {
      id,
      value,
      // Ім'я лише тут: його дістає прихований input Base UI, тож форма має
      // один елемент зі значенням, як із рідним `<select>`.
      name,
      disabled,
      // Base UI кличе й тоді, коли підтверджено чинний пункт. Рідний
      // `<select>` тут мовчить, а чернетка записала б правку без зміни.
      onValueChange: (next) => {
        if (next !== value) onChange(next)
      },
    },
    createElement(
      BaseSelect.Trigger,
      { ...trigger, className: "simetra-select" },
      // Текст дає наш рендер, а не сховище Base UI: воно дістає значення лише
      // ефектом після коміту, і один коміт показував би старий вибір.
      createElement(
        BaseSelect.Value,
        { className: "simetra-select__value" },
        chosen === undefined ? value : labelOf(chosen)
      ),
      createElement(ChevronDown, {
        className: "simetra-select__glyph",
        size: "1em",
        "aria-hidden": true,
      })
    ),
    createElement(
      BaseSelect.Portal,
      null,
      createElement(
        BaseSelect.Positioner,
        // Список під полем, а не поверх нього: поверх нього руху немає.
        {
          className: "simetra-select__positioner",
          alignItemWithTrigger: false,
          sideOffset: OFFSET,
        },
        createElement(
          BaseSelect.Popup,
          {
            className: "simetra-select__popup",
            "aria-labelledby": trigger["aria-labelledby"],
          },
          grouped(items, (item) =>
            createElement(
              BaseSelect.Item,
              {
                // Префікс: порожній вибір не збігається з жодним значенням.
                key: item.value === null ? "empty" : `value:${item.value}`,
                value: item.value,
                className: "simetra-select__item",
              },
              createElement(
                BaseSelect.ItemText,
                { className: "simetra-select__text" },
                labelOf(item)
              ),
              createElement(
                BaseSelect.ItemIndicator,
                { className: "simetra-select__glyph" },
                createElement(Check, { size: "1em", "aria-hidden": true })
              )
            )
          )
        )
      )
    )
  )
}
