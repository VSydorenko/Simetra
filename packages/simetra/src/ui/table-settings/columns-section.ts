import { ArrowDown, ArrowUp, X } from "lucide-react"
import {
  createElement,
  Fragment,
  useId,
  useLayoutEffect,
  useRef,
  type ReactElement,
} from "react"
import type { MessageKey } from "simetra/ui/model"
import type { FieldColumn } from "../fields"
import type { ListChoice } from "../list/list-choice"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import { moved, useRowFocus } from "../primitives/row-focus"
import { FieldList } from "./field-list"
import { useTableCover } from "./table-cover"

/** What a table tells of its columns. */
export interface ColumnsOfTable {
  /** Every column a person may show, in the order of the application. */
  available: readonly FieldColumn[]
  /** The columns the person chose, in their order. */
  chosen: readonly FieldColumn[]
  titleOf(this: void, column: FieldColumn): string
  /** Why the person cannot hide the column; `undefined` — they can. */
  lockOf?: ((this: void, column: FieldColumn) => string | undefined) | undefined
  /** The element that scrolls the columns sideways; `null` — there is none now. */
  area(this: void): HTMLElement | null
  /** Fits every shown column to what the loaded rows say. */
  onFit(this: void): void
}

/** The section «Columns»: every field and, beside them, the chosen columns. */
export function ColumnsSection(
  props: ColumnsOfTable & {
    edit: NonNullable<ListChoice["edit"]>
    /** The table has its header, so its columns scroll sideways. */
    hasHeader: boolean
  }
): ReactElement {
  const { available, chosen, titleOf, lockOf, edit } = props
  const { message } = useTexts()
  const id = useId()
  const root = useRef<HTMLDivElement | null>(null)
  const list = useRef<HTMLUListElement | null>(null)
  const keepFocus = useRowFocus(list, "column")
  const bring = useTableCover(props.area, root, props.hasHeader)
  const added = useRef<string>(undefined)
  // Таблиця вже стоїть із новою колонкою: вікно малюється після неї.
  useLayoutEffect(() => {
    const name = added.current
    if (name === undefined) return
    added.current = undefined
    bring(name)
  })

  const isShown = (name: string) => chosen.some((one) => one.name === name)
  /** Why the shown column stays; `undefined` — it can be hidden. */
  const reasonOf = (column: FieldColumn) =>
    lockOf?.(column) ??
    // Порожній список себе не пояснює: остання колонка лишається.
    (chosen.length === 1 ? message("columns.last") : undefined)
  const hide = (name: string) =>
    edit.show(chosen.filter((one) => one.name !== name))

  const row = (column: FieldColumn, at: number) => {
    const { name } = column
    const title = titleOf(column)
    const reason = reasonOf(column)
    const reasonId = `${id}-${name}`
    const action = (
      part: string,
      glyph: typeof ArrowUp,
      label: MessageKey,
      disabled: boolean,
      run: () => void,
      describedBy?: string
    ) =>
      createElement(
        Button,
        {
          ...{ variant: "ghost", "data-part": part, disabled },
          "aria-label": `${message(label)}: ${title}`,
          "aria-describedby": describedBy,
          title: message(label),
          onClick() {
            keepFocus(name, `[data-part="${part}"]`)
            run()
          },
        },
        createElement(glyph, { size: "1em", "aria-hidden": true })
      )
    return createElement(
      "li",
      {
        key: name,
        "data-column": name,
        className: "simetra-table-settings__row",
      },
      createElement(
        "span",
        { className: "simetra-table-settings__name" },
        title
      ),
      action("up", ArrowUp, "columns.up", at === 0, () =>
        edit.show(moved(chosen, at, -1))
      ),
      action("down", ArrowDown, "columns.down", at === chosen.length - 1, () =>
        edit.show(moved(chosen, at, 1))
      ),
      action(
        "remove",
        X,
        "action.remove",
        reason !== undefined,
        () => hide(name),
        reason && reasonId
      ),
      // Окремо від слів ліворуч: пошук може сховати той рядок.
      reason &&
        createElement(
          "span",
          { id: reasonId, className: "simetra-hidden-text" },
          reason
        )
    )
  }

  return createElement(
    "div",
    { ref: root, className: "simetra-table-settings__columns" },
    createElement(FieldList, {
      region: "all-fields",
      fields: available.map((column) => {
        const on = isShown(column.name)
        return {
          name: column.name,
          title: titleOf(column),
          isShown: on,
          lock: on ? reasonOf(column) : undefined,
        }
      }),
      onShow(name, on) {
        if (!on) return hide(name)
        added.current = name
        edit.show([...chosen, available.find((one) => one.name === name)!])
      },
    }),
    createElement(
      "section",
      {
        className: "simetra-table-settings__pane",
        "data-region": "chosen-columns",
      },
      createElement(
        "h3",
        { id },
        message("columns.shown", { count: String(chosen.length) })
      ),
      createElement(
        "div",
        { className: "simetra-table-settings__list" },
        createElement(
          "ul",
          { ref: list, "aria-labelledby": id },
          chosen.map(row)
        )
      )
    )
  )
}

/** The actions of the section; none of them closes the window. */
export function ColumnsActions(props: {
  /** `undefined` — the widths do not act here. */
  onFit: (() => void) | undefined
  onReset(this: void): void
}): ReactElement {
  const { message } = useTexts()
  return createElement(
    Fragment,
    null,
    createElement(
      Button,
      { variant: "ghost", onClick: props.onReset },
      message("columns.usual")
    ),
    props.onFit === undefined
      ? null
      : createElement(
          Button,
          { variant: "ghost", onClick: props.onFit },
          message("columns.fit")
        )
  )
}
