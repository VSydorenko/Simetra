import { ArrowDown, ArrowUp, Columns3 } from "lucide-react"
import {
  createElement,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactElement,
} from "react"
import { useCan } from "simetra/data/react"
import type { MessageKey } from "simetra/ui/model"
import type { FieldColumn } from "../fields"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import { Notice } from "../primitives/notice"
import { Popover } from "../primitives/popover"
import { moved, useRowFocus } from "../primitives/row-focus"
import { Switch } from "../primitives/switch"
import { RefusalText } from "../refusal"
import { UnreadableText } from "../settings/unreadable-text"
import type { ChoiceProblem, ListChoice } from "./list-choice"

export interface ColumnsButtonProps {
  /** The object that keeps the choice: the right is asked for it. */
  store: string
  /** Every column a person may show. */
  available: readonly FieldColumn[]
  shown: readonly FieldColumn[]
  titleOf(column: FieldColumn): string
  /** `undefined` — nothing keeps the choice now: {@link ChoiceNotice} says why. */
  edit: ListChoice["edit"]
  /** The id of the text that says why the button is disabled. */
  reasonId: string
  /** Why the person cannot hide the column; `undefined` — they can. */
  lockOf?(column: FieldColumn): string | undefined
  /**
   * What a narrow table without a header shows of the columns; `undefined` — the
   * table has its header, so its widths act.
   */
  narrowHint(): MessageKey | undefined
  /** Fits every shown column to what the loaded rows say. */
  onFit(): void
}

/** «Columns» of a list; absent when the person may not keep a choice. */
export function ColumnsButton(props: ColumnsButtonProps): ReactElement | null {
  const { store, edit } = props
  const { message } = useTexts()
  if (useCan("create", store) === "denied") return null
  const face = [
    createElement(Columns3, { key: "glyph", size: "1em", "aria-hidden": true }),
    message("action.columns"),
  ]
  return edit === undefined
    ? createElement(
        Button,
        {
          variant: "ghost",
          disabled: true,
          "aria-describedby": props.reasonId,
          "data-action": "columns",
        },
        face
      )
    : createElement(Popover, {
        look: "ghost",
        trigger: face,
        "data-action": "columns",
        label: message("action.columns"),
        children: (close) =>
          createElement(ColumnsForm, { ...props, edit, close }),
      })
}

function ColumnsForm({
  available,
  shown,
  titleOf,
  edit,
  lockOf,
  narrowHint,
  onFit,
  close,
}: ColumnsButtonProps & {
  edit: NonNullable<ListChoice["edit"]>
  close(): void
}): ReactElement {
  const { message } = useTexts()
  const titleId = useId()
  // Форма зникла (її закрили чи пішли зі сторінки) — чекати паузи нічого.
  useEffect(() => edit.save, [edit.save])

  const isShown = (column: FieldColumn) =>
    shown.some(({ name }) => name === column.name)
  const rows = [...shown, ...available.filter((column) => !isShown(column))]
  const list = useRef<HTMLUListElement | null>(null)
  const keepFocus = useRowFocus(list, "column")
  // Форма стоїть у порталі, і запит контейнера списку її не бачить: ширину
  // питаємо в самого списку, коли форму відкрито.
  const [narrow] = useState(narrowHint)
  // Дія на всю таблицю — остання: далі дивляться на таблицю. Пише зникнення форми.
  const last = (action: () => void) => () => {
    action()
    close()
  }
  const move = (at: number, by: number) => {
    keepFocus(shown[at]!.name, `[data-move="${by < 0 ? "up" : "down"}"]`)
    edit.show(moved(shown, at, by))
  }

  return createElement(
    "div",
    { className: "simetra-columns" },
    createElement(
      "ul",
      { ref: list, className: "simetra-columns__list" },
      rows.map((column, at) => {
        const title = titleOf(column)
        const on = at < shown.length
        const id = `${titleId}-${column.name}`
        const lock = on ? lockOf?.(column) : undefined
        const step = (by: number, glyph: typeof ArrowUp, label: string) =>
          createElement(
            Button,
            {
              variant: "ghost",
              "data-move": by < 0 ? "up" : "down",
              disabled: at + by < 0 || at + by >= shown.length,
              onClick: () => move(at, by),
            },
            createElement(glyph, { size: "1em", "aria-hidden": true }),
            createElement(
              "span",
              { className: "simetra-hidden-text" },
              `${label}: ${title}`
            )
          )
        return createElement(
          "li",
          {
            key: column.name,
            "data-column": column.name,
            className: "simetra-columns__row",
          },
          createElement(Switch, {
            id,
            checked: on,
            // Порожній список себе не пояснює: остання колонка лишається.
            disabled: lock !== undefined || (on && shown.length === 1),
            "aria-describedby": lock === undefined ? undefined : `${id}-lock`,
            onChange: () => {
              keepFocus(column.name, "input")
              edit.show(
                on
                  ? shown.filter(({ name }) => name !== column.name)
                  : [...shown, column]
              )
            },
          }),
          createElement(
            "label",
            { htmlFor: id, className: "simetra-columns__title" },
            title
          ),
          lock === undefined
            ? null
            : createElement(
                "span",
                { id: `${id}-lock`, className: "simetra-columns__hint" },
                lock
              ),
          on ? step(-1, ArrowUp, message("columns.up")) : null,
          on ? step(1, ArrowDown, message("columns.down")) : null
        )
      })
    ),
    narrow === undefined
      ? null
      : createElement(
          "p",
          { className: "simetra-columns__hint" },
          message(narrow)
        ),
    createElement(
      "div",
      { className: "simetra-columns__foot" },
      // Вузький рядок ширин колонок не має: підбирати нічого.
      narrow === undefined
        ? createElement(
            Button,
            { variant: "ghost", onClick: last(onFit) },
            message("columns.fit")
          )
        : null,
      createElement(
        Button,
        { variant: "ghost", onClick: last(edit.reset) },
        message("columns.usual")
      )
    )
  )
}

/** Why the choice of columns is not in force or not saved. */
export function ChoiceNotice({
  store,
  problem,
  id,
}: {
  /** As {@link ColumnsButtonProps.store}. */
  store: string
  problem: ChoiceProblem | undefined
  id: string
}): ReactElement | null {
  const { message } = useTexts()
  // Гість публічного списку вибору не має, і база відмовляє йому в читанні: це
  // не збій, про який треба казати. Доки права невідомі, теж мовчимо.
  const can = useCan("create", store)
  if (problem === undefined || can === "denied" || can === "awaiting-snapshot")
    return null
  const action = (label: string, onClick: () => void) =>
    createElement(Button, { onClick }, label)
  const retry = (run: (() => void) | undefined) =>
    run === undefined ? null : action(message("action.retry"), run)
  const [text, actions] = (() => {
    switch (problem.kind) {
      case "damaged":
        return [
          createElement(UnreadableText, { reason: "damaged" }),
          action(message("columns.usual"), problem.reset),
        ]
      case "format-unknown":
        return [
          createElement(UnreadableText, { reason: "format-unknown" }),
          action(message("action.reloadPage"), () => window.location.reload()),
        ]
      case "not-read":
        return [
          createElement(RefusalText, { error: problem.error }),
          retry(problem.retry),
        ]
      case "not-saved":
        return [
          [
            message("columns.notSaved"),
            " ",
            createElement(RefusalText, { key: "why", error: problem.error }),
          ],
          retry(problem.retry),
        ]
    }
  })()
  return createElement(
    "div",
    { "data-region": "columns-problem", className: "simetra-list__problem" },
    createElement(
      Notice,
      { tone: "warning", actions },
      createElement("span", { id, role: "status" }, text)
    )
  )
}
