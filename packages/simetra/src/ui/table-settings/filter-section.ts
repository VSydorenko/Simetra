import { X } from "lucide-react"
import {
  createElement,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  type ReactElement,
} from "react"
import type { FieldColumn } from "../fields"
import { isEnter } from "../fields/enter-key"
import {
  ConditionValue,
  hasItems,
  KIND_LABELS,
  useEditableKinds,
} from "../list/condition-draft"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import { useRowFocus } from "../primitives/row-focus"
import { Select } from "../primitives/select"
import { FieldList } from "./field-list"
import type {
  ConditionLine,
  FilterOfTable,
  LiveConditions,
} from "./live-conditions"
import { beforeSettingsClose } from "./open-settings"
import { useTableCover } from "./table-cover"

/** The card of a condition in the window, or nothing. */
const cardOf = (root: HTMLElement | null, name: string) =>
  [...(root?.querySelectorAll<HTMLElement>("[data-condition]") ?? [])].find(
    (one) => one.dataset.condition === name
  )

/**
 * Where a person goes on with a condition: its value, else its kind; without
 * `isTyping` — its card, as an input would open the keyboard of a phone.
 */
export function conditionFocus(
  root: HTMLElement | null,
  name: string,
  isTyping: boolean
): HTMLElement | null {
  const card = cardOf(root, name)
  if (card === undefined || !isTyping) return card ?? null
  return (
    card.querySelector<HTMLElement>(
      ".simetra-filter-card__value :is(input:not([aria-hidden=true]), [role=combobox])"
    ) ??
    card.querySelector<HTMLElement>("[role=combobox]") ??
    card
  )
}

/** The section «Filter»: the fields and, beside them, a card for each condition. */
export function FilterSection(
  props: Omit<FilterOfTable, "filter" | "judge" | "onFilter" | "entry"> & {
    live: LiveConditions
    /** The element that scrolls the columns sideways; `null` — there is none now. */
    area(this: void): HTMLElement | null
    /** The table has its header, so its columns scroll sideways. */
    hasHeader: boolean
  }
): ReactElement {
  const { columns, known, titleOf, rowScope, live } = props
  const { message } = useTexts()
  const kindsOf = useEditableKinds()
  const id = useId()
  const root = useRef<HTMLDivElement | null>(null)
  const pane = useRef<HTMLElement | null>(null)
  const keepFocus = useRowFocus(pane, "condition", "h3")
  // Вікно буває й без розділу «Колонки», а таблицю накриває так само.
  useTableCover(props.area, root, props.hasHeader)
  const added = useRef<string>(undefined)
  useLayoutEffect(() => {
    const name = added.current
    if (name === undefined) return
    added.current = undefined
    cardOf(root.current, name)?.scrollIntoView?.({ block: "nearest" })
  })
  const { send } = live
  const finish = useRef(send)
  useLayoutEffect(() => {
    finish.current = () => {
      // Дату періоду поле віддає на виході: `Esc` у ній закінчує й правку.
      const { activeElement } = document
      if (
        activeElement instanceof HTMLElement &&
        pane.current?.contains(activeElement) === true
      )
        activeElement.blur()
      send()
    }
  })
  useEffect(() => beforeSettingsClose(() => finish.current()), [])

  const card = (line: ConditionLine, column: FieldColumn) => {
    const { name, kind, draft, refused, refusal } = line
    const title = titleOf(column)
    // Адреса називає й вид, якого форма не пропонує.
    const kinds = [...new Set([...kindsOf(column), kind])]
    const titleId = `${id}-${name}`
    return createElement(
      "li",
      {
        key: name,
        "data-condition": name,
        className: "simetra-filter-card",
        tabIndex: -1,
        "aria-labelledby": titleId,
        onBlur: () => live.tell(name),
        onKeyDown(event) {
          if (!isEnter(event)) return
          live.send()
          live.tell(name)
        },
      },
      createElement(
        "div",
        { className: "simetra-filter-card__head" },
        createElement(
          "span",
          { id: titleId, className: "simetra-table-settings__name" },
          title
        ),
        kinds.length === 1
          ? null
          : createElement(
              "span",
              { className: "simetra-filter-card__kind" },
              createElement(
                "span",
                { id: `${titleId}-kind`, className: "simetra-hidden-text" },
                `${message("filter.kind")}: ${title}`
              ),
              createElement(Select, {
                "aria-labelledby": `${titleId}-kind`,
                options: kinds.map((one) => ({
                  value: one,
                  label: message(KIND_LABELS[one]),
                })),
                value: kind,
                onChange(next) {
                  const chosen = kinds.find((one) => one === next)
                  if (chosen !== undefined) live.setKind(name, chosen)
                },
              })
            ),
        createElement(
          Button,
          {
            ...{ variant: "ghost", "data-part": "remove" },
            "aria-label": `${message("filter.remove")}: ${title}`,
            title: message("filter.remove"),
            onClick() {
              keepFocus(name, '[data-part="remove"]')
              live.remove(name)
            },
          },
          createElement(X, { size: "1em", "aria-hidden": true })
        )
      ),
      kind === "empty"
        ? null
        : createElement(
            "div",
            {
              className: "simetra-filter-card__value",
            },
            createElement(ConditionValue, {
              // «Одне з» і «крім» — ті самі поля: набране в пошуку лишається.
              key: hasItems(kind) ? "items" : kind,
              ...{ column, title, kind, draft, refused, rowScope },
              hinted: true,
              reason:
                refusal === undefined ? undefined : { id: `${titleId}-reason` },
              change: (part) => live.change(name, part),
              onRefused: (editor, error) => live.onRefused(name, editor, error),
              onReady: (ready) => live.onReady(name, ready),
            })
          ),
      createElement(
        "div",
        {
          ...{ id: `${titleId}-reason`, role: "status" },
          className: "simetra-field__error",
        },
        refusal === undefined ? null : message(refusal)
      )
    )
  }

  return createElement(
    "div",
    {
      ref: root,
      className: "simetra-table-settings__columns",
      "data-region": "table-filter",
    },
    createElement(FieldList, {
      region: "filter-fields",
      fields: columns
        .filter((column) => kindsOf(column).length > 0)
        .map((column) => ({
          name: column.name,
          title: titleOf(column),
          isShown: live.lines.some(({ name }) => name === column.name),
        })),
      onShow(name, isOn) {
        if (!isOn) return live.remove(name)
        added.current = name
        live.add(columns.find((one) => one.name === name)!)
      },
    }),
    createElement(
      "section",
      {
        ref: pane,
        className: "simetra-table-settings__pane",
        "data-region": "conditions",
      },
      // Фокус останньої прибраної умови: далі в частині нічого немає.
      createElement("h3", { id, tabIndex: -1 }, message("filter.conditions")),
      createElement(
        "div",
        { className: "simetra-table-settings__list" },
        createElement(
          "ul",
          { "aria-labelledby": id },
          live.lines.map((line) => {
            const column = known.find(({ name }) => name === line.name)
            return column === undefined ? null : card(line, column)
          })
        ),
        live.lines.length === 0
          ? createElement(
              "p",
              { className: "simetra-table-settings__none" },
              message("filter.conditionsNone")
            )
          : null
      )
    )
  )
}
