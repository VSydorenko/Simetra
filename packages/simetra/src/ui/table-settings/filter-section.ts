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
import type { ScreenEdit } from "../list/list-choice"
import {
  ConditionValue,
  KIND_LABELS,
  useEditableKinds,
} from "../list/condition-draft"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import { useRowFocus } from "../primitives/row-focus"
import { Select } from "../primitives/select"
import { FieldList } from "./field-list"
import {
  editorOf,
  editorsKey,
  isFilled,
  type ConditionLine,
  type FilterOfTable,
  type LiveConditions,
} from "./live-conditions"
import { beforeSettingsClose } from "./open-settings"
import { ScreenPart } from "./screen-part"
import { useTableCover } from "./table-cover"

/** Where the value of a card is entered. */
const VALUE =
  ".simetra-filter-card__value :is(input:not([aria-hidden=true]), [role=combobox])"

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
    card.querySelector<HTMLElement>(VALUE) ??
    card.querySelector<HTMLElement>("[role=combobox]") ??
    card
  )
}

/** The section «Filter»: the fields and, beside them, a card for each condition. */
export function FilterSection(
  props: Omit<FilterOfTable, "filter" | "judge" | "onFilter" | "entry"> & {
    live: LiveConditions
    /** What changes the fields over the table; `undefined` — nothing may now. */
    screen: (ScreenEdit & { save(this: void): void }) | undefined
    /** The element that scrolls the columns sideways; `null` — there is none now. */
    area(this: void): HTMLElement | null
    /** The table has its header, so its columns scroll sideways. */
    hasHeader: boolean
  }
): ReactElement {
  const { columns, known, titleOf, rowScope, live, screen } = props
  const { fields = [], allFields = fields } = props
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

  const placeOf = (name: string) =>
    fields.findIndex(({ column }) => column.name === name)
  // Рядки умов порядку не мають: поле міняє місце, а набране лишається.
  const lines = [
    ...fields.flatMap(
      ({ column }) => live.lines.find(({ name }) => name === column.name) ?? []
    ),
    ...live.lines.filter(({ name }) => placeOf(name) === -1),
  ]
  /** Поле поставив не цей вибір, або його вже не змінити: прибрати нічим. */
  const isHeld = (name: string) => screen === undefined && placeOf(name) !== -1
  const chosen = allFields.map(({ column }) => column)
  /** Прибирає умову, а разом із нею й поле, якщо людині вільно його чіпати. */
  const remove = (name: string) => {
    if (screen === undefined || placeOf(name) === -1) return live.remove(name)
    screen.show(chosen.filter((one) => one.name !== name))
    live.drop(name)
  }

  const screenPart = ({ name, kind }: ConditionLine, column: FieldColumn) => {
    const { id } = column.attribute
    if (
      screen === undefined ||
      id === undefined ||
      // Колонку може називати сама адреса: поля такій вибір не дає.
      !columns.some((one) => one.name === name) ||
      kindsOf(column).length === 0 ||
      props.mayHaveField?.(column) === false
    )
      return null
    const at = placeOf(name)
    const title = fields[at]?.title
    return createElement(ScreenPart, {
      name: titleOf(column),
      place:
        at === -1
          ? undefined
          : {
              ...{ isFirst: at === 0, isLast: at === fields.length - 1 },
              title: typeof title === "string" ? title : "",
            },
      onToggle() {
        // Картка йде до полів чи від них.
        keepFocus(name, '[data-part="on-screen"]')
        if (at !== -1)
          return screen.show(chosen.filter((one) => one.name !== name))
        screen.show([...chosen, column])
        // Порожнє поле питає той вид, який людина бачила в картці.
        if (kindsOf(column).includes(kind)) screen.setKind(id, kind)
      },
      onMove(by, part) {
        const other = fields[at + by]?.column
        if (other === undefined) return
        keepFocus(name, `[data-part="${part}"]`)
        // Між ними може стояти поле, якого тут не видно: міняємо саме ці два.
        screen.show(
          chosen.map((one) =>
            one.name === name ? other : one.name === other.name ? column : one
          )
        )
      },
      onTitle: (text) => screen.setTitle(id, text),
      onSave: screen.save,
    })
  }

  /** «Порожнє» значення не має, тож порожнє поле вмикають позначкою. */
  const emptyMark = ({ name, usual, at }: ConditionLine, title: string) =>
    usual === undefined && at !== ""
      ? null
      : createElement(
          "div",
          { className: "simetra-filter-card__value" },
          createElement(
            "label",
            { className: "simetra-settings__check" },
            createElement("input", {
              ...{ type: "checkbox", "data-part": "empty" },
              checked: at !== "",
              onChange() {
                // Без поля умова діє, доки картка стоїть: позначка вже зайва.
                if (usual !== "empty") keepFocus(name, '[data-part="remove"]')
                if (at === "") live.setKind(name, "empty")
                else live.remove(name)
              },
            }),
            createElement(
              "span",
              null,
              message("filter.empty"),
              createElement(
                "span",
                { className: "simetra-hidden-text" },
                `: ${title}`
              )
            )
          )
        )

  const card = (line: ConditionLine, column: FieldColumn) => {
    const { name, kind, refusal } = line
    const title = titleOf(column)
    // Адреса називає й вид, якого форма не пропонує.
    const kinds = [...new Set([...kindsOf(column), kind])]
    const titleId = `${id}-${name}`
    const held = isHeld(name)
    const removing = message(held ? "filter.clear" : "filter.remove")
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
          live.send(name)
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
                  if (chosen === undefined) return
                  live.setKind(name, chosen)
                  const { id } = column.attribute
                  if (id !== undefined && placeOf(name) !== -1)
                    screen?.setKind(id, chosen)
                },
              })
            ),
        held && !isFilled(line)
          ? null
          : createElement(
              Button,
              {
                ...{ variant: "ghost", "data-part": "remove" },
                "aria-label": `${removing}: ${title}`,
                title: removing,
                onClick() {
                  // Картка поля лишається, а кнопка зникає разом з умовою.
                  keepFocus(name, held ? VALUE : '[data-part="remove"]')
                  remove(name)
                },
              },
              createElement(X, { size: "1em", "aria-hidden": true })
            )
      ),
      kind === "empty"
        ? emptyMark(line, title)
        : createElement(
            "div",
            {
              className: "simetra-filter-card__value",
            },
            createElement(ConditionValue, {
              key: editorsKey(line),
              ...{ column, title, rowScope },
              ...editorOf(live, line),
              hinted: true,
              reason:
                refusal === undefined ? undefined : { id: `${titleId}-reason` },
            })
          ),
      createElement(
        "div",
        {
          ...{ id: `${titleId}-reason`, role: "status" },
          className: "simetra-field__error",
        },
        refusal === undefined ? null : message(refusal)
      ),
      screenPart(line, column)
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
          lock: isHeld(column.name) ? message("filter.fieldHeld") : undefined,
        })),
      onShow(name, isOn) {
        if (!isOn) return remove(name)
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
          lines.map((line) => {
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
