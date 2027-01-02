import { ChevronDown, X } from "lucide-react"
import {
  createElement,
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  type FocusEvent,
  type PointerEvent,
  type ReactElement,
} from "react"
import type { FieldColumn } from "../fields"
import { isEnter } from "../fields/enter-key"
import type { RowScope } from "../fields/ref-search"
import { useTexts } from "../messages"
import { Popover } from "../primitives/popover"
import {
  conditionAt,
  editorOf,
  editorsKey,
  isFilled,
  type ConditionLine,
  type LiveConditions,
} from "../table-settings/live-conditions"
import {
  ConditionValue,
  hasItems,
  isDay,
  isTypedIn,
  KIND_LABELS,
} from "./condition-draft"
import { ConditionList } from "./condition-list"
import { ConditionText } from "./condition-text"

interface FieldProps {
  column: FieldColumn
  title: string
  line: ConditionLine
  live: LiveConditions
  rowScope: RowScope | null
  /** The content beside the field is open. */
  isOpen: boolean
  /** A stable function. */
  onOpen(this: void, name: string, open: boolean): void
}

/**
 * Hears the person come into the field from outside and go away from it. What the
 * field opens beside itself is the field too: the events of React come from a
 * portal by the tree of components.
 */
// Не `blur`: закрита частина поля віддає фокус через `body`, і це ще не вихід.
// Поле покинуто, коли фокус чи натиск дістав хтось інший.
function useVisit(on: { enter(): void; leave(): void }) {
  const isInside = useRef(false)
  const own = useRef<Event>(undefined)
  const latest = useRef(on)
  useLayoutEffect(() => {
    latest.current = on
  })
  useEffect(() => {
    // React чує подію раніше за `document`.
    const onEvent = (event: Event) => {
      if (!isInside.current || own.current === event) return
      isInside.current = false
      latest.current.leave()
    }
    document.addEventListener("focusin", onEvent)
    document.addEventListener("pointerdown", onEvent)
    return () => {
      document.removeEventListener("focusin", onEvent)
      document.removeEventListener("pointerdown", onEvent)
    }
  }, [])
  const come = ({ nativeEvent }: FocusEvent | PointerEvent) => {
    own.current = nativeEvent
    if (isInside.current) return
    isInside.current = true
    latest.current.enter()
  }
  return { onFocusCapture: come, onPointerDownCapture: come }
}

/**
 * A field over the table: the condition of its column is filled in right here.
 * With `onCard` the window of the table is open: the field shows the value, and a
 * press leads to the card of the condition there.
 */
export function ScreenFieldView(
  props: FieldProps & {
    onCard: ((this: void, field: HTMLElement) => void) | undefined
  }
): ReactElement {
  const { column, title, line, live, onCard } = props
  const { name, kind } = line
  const { message } = useTexts()
  const root = useRef<HTMLDivElement | null>(null)
  const visit = useVisit({
    enter: () => live.enter(name),
    leave: () => live.leave(name),
  })
  const isTyped = isTypedIn(column, kind) && onCard === undefined
  /** Контрол самого поля: відкрите ним стоїть деінде. */
  const control = () => root.current?.querySelector<HTMLElement>(FIELD_CONTROL)
  return createElement(
    "div",
    {
      ref: root,
      "data-screen-field": name,
      "data-filled": isFilled(line) ? "" : undefined,
      "data-refused": reasonOf(line) === undefined ? undefined : "",
      className: "simetra-screen-field",
      // У вікні триває його захід: натиск поля лише веде до картки.
      ...(onCard === undefined && {
        ...visit,
        onBlur: () => {
          live.send(name)
          live.tell(name)
        },
        onKeyDown(event) {
          if (!isEnter(event)) return
          live.send(name)
          live.tell(name)
        },
      }),
    },
    onCard === undefined
      ? createElement(isTyped ? TypedField : PressedField, props)
      : createElement(
          "button",
          {
            type: "button",
            className: "simetra-screen-field__value",
            "data-action": "to-condition",
            onClick: () => onCard(root.current!),
          },
          createElement(FieldWords, props)
        ),
    isFilled(line)
      ? createElement(
          "button",
          {
            type: "button",
            className: "simetra-chip__remove",
            "aria-label": `${message("filter.remove")}: ${title}`,
            onClick() {
              // Кнопка зникає разом зі значенням, а людина лишається в полі.
              control()?.focus()
              if (onCard === undefined) return live.remove(name)
              // Вікно стоїть поруч, а «×» тут — окрема дія, як у мітки.
              live.enter()
              live.remove(name)
              live.enter()
            },
          },
          createElement(X, { size: "1em", "aria-hidden": true })
        )
      : null
  )
}

/** What takes the focus in a field. */
export const FIELD_CONTROL = "input:not([aria-hidden=true]), button"

/** Чому набране не діє; недописаний період каже це сам, доки його видно. */
export const reasonOf = ({ refusal, isReady, unready }: ConditionLine) =>
  refusal ?? (isReady ? undefined : unready)

/** The title of a field and what is in force by it, in words. */
function FieldWords(
  props: Pick<FieldProps, "column" | "title" | "line" | "rowScope">
): ReactElement {
  const { column, title, line, rowScope } = props
  const { kind } = line
  const { message } = useTexts()
  const condition = conditionAt(line)
  return createElement(
    Fragment,
    null,
    createElement("span", { className: "simetra-screen-field__title" }, title),
    createElement("span", { className: "simetra-hidden-text" }, ": "),
    createElement(
      "span",
      {
        className: "simetra-screen-field__words",
        "data-empty": condition === undefined ? "" : undefined,
      },
      condition === undefined
        ? // «Усі» тут обманює: позначене прибере рядки, а не залишить.
          message(
            kind === "except"
              ? "filter.except"
              : isDay(column)
                ? "filter.anyTime"
                : "filter.any"
          )
        : createElement(ConditionText, { column, condition, rowScope })
    ),
    isFilled(line)
      ? null
      : createElement(ChevronDown, {
          className: "simetra-select__glyph",
          size: "1em",
          "aria-hidden": true,
        })
  )
}

/** Слова відмови для диктора: зміна наявного регіону. Оку їх каже смуга. */
const reasonFor = (id: string, words: string | null) =>
  createElement(
    "span",
    { id, role: "status", className: "simetra-hidden-text" },
    words
  )

/** A text or the bounds of a number, typed in the field itself. */
function TypedField(props: FieldProps): ReactElement {
  const { column, title, line, live, rowScope } = props
  const { kind } = line
  const { message } = useTexts()
  const id = useId()
  const root = useRef<HTMLSpanElement | null>(null)
  const reason = reasonOf(line)
  const words = message(KIND_LABELS[kind])
  // Вид з адреси, а не той, про який поле питає: «містить» і «дорівнює» з того
  // самого набраного інакше не відрізнити.
  const name = kind === line.usual ? title : `${title} ${words}`
  return createElement(
    "span",
    { ref: root, className: "simetra-screen-field__typed" },
    createElement(
      "span",
      {
        "aria-hidden": true,
        className: "simetra-screen-field__title",
        onClick: () => root.current?.querySelector("input")?.focus(),
      },
      name
    ),
    createElement(ConditionValue, {
      key: kind,
      ...{ column, rowScope, title: name, hinted: true },
      placeholder: words,
      ...editorOf(live, line),
      reason: reason === undefined ? undefined : { id },
    }),
    reasonFor(id, reason === undefined ? null : message(reason))
  )
}

/** A value that is chosen: a button with its words, and the editors beside it. */
function PressedField(props: FieldProps): ReactElement {
  const { column, title, line, live, rowScope, isOpen, onOpen } = props
  const { name, kind, refusal } = line
  const { message } = useTexts()
  const id = useId()
  // Поле стало кнопкою вікна разом із відкритим вмістом: його вже немає.
  useEffect(() => () => onOpen(name, false), [onOpen, name])
  // «Порожнє» значення не має: натиск і є умовою.
  if (kind === "empty")
    return createElement(
      "button",
      {
        type: "button",
        className: "simetra-screen-field__value",
        "aria-pressed": line.at !== "",
        onClick: () =>
          line.at === "" ? live.setKind(name, "empty") : live.remove(name),
      },
      createElement(FieldWords, props)
    )
  const reason = isOpen ? refusal : reasonOf(line)
  const words = reason === undefined ? null : message(reason)
  return createElement(
    Fragment,
    null,
    createElement(Popover, {
      look: "field",
      label: title,
      trigger: createElement(FieldWords, props),
      "aria-describedby": words === null ? undefined : id,
      keepsContent: true,
      startsAtInput: true,
      onOpen(next) {
        onOpen(name, next)
        if (next) return
        live.send(name)
        live.tell(name)
      },
      children: () =>
        createElement(
          "div",
          { className: "simetra-screen-field__editor" },
          hasItems(kind)
            ? createElement(ConditionList, {
                key: editorsKey(line),
                ...{ column, title, rowScope, isOpen },
                items: line.draft.items,
                change: (items) => live.change(name, { items }),
                reasonId: refusal === undefined ? undefined : id,
              })
            : createElement(ConditionValue, {
                key: editorsKey(line),
                ...{ column, title, rowScope, hinted: true },
                ...editorOf(live, line),
                reason: refusal === undefined ? undefined : { id },
              }),
          isOpen && words !== null
            ? createElement(
                "div",
                { "aria-hidden": true, className: "simetra-field__error" },
                words
              )
            : null
        ),
    }),
    reasonFor(id, words)
  )
}
