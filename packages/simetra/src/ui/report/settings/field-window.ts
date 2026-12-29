import { CalendarDays, FileText } from "lucide-react"
import {
  createElement,
  useDeferredValue,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from "react"
import { NUMERIC_TYPES } from "simetra/model"
import { useTexts } from "../../messages"
import { Button } from "../../primitives/button"
import { Dialog } from "../../primitives/dialog"
import { TextInput } from "../../primitives/input"
import { Tree, type TreeItem } from "../../primitives/tree"
import {
  searchFields,
  type FieldChoice,
  type FieldChoices,
} from "./field-choice"
import { FieldSteps } from "./setting-glyphs"

const NUMBERS: readonly string[] = NUMERIC_TYPES
const DATES: readonly string[] = ["Date", "DateTime"]

/** The sign of what stands behind a field: the period, a reference, a value. */
export function fieldSign({
  attribute,
  standard,
}: Pick<FieldChoice, "attribute" | "standard">): ReactNode {
  if (standard === "recorder")
    return createElement(FileText, { size: 15, "aria-hidden": true })
  if (attribute === undefined || DATES.includes(attribute.type))
    return createElement(CalendarDays, { size: 15, "aria-hidden": true })
  if (attribute.ref !== undefined || attribute.pair !== undefined)
    return createElement(FieldSteps, { size: 15 })
  return createElement(
    "span",
    { className: "simetra-fields__type", "aria-hidden": true },
    NUMBERS.includes(attribute.type) ? "12" : "Аа"
  )
}

/** The way as over the sheet: «Client.Country». */
export const wayText = ({ way }: Pick<FieldChoice, "way">) => way.join(".")

/**
 * The choice of one field: a tree that opens a reference to the attributes behind
 * it, and a search through the whole depth.
 */
export function FieldWindow(props: {
  title: string
  choices: FieldChoices
  /** Why the field cannot be taken here, in words; `undefined` — it can. */
  refusalOf(this: void, choice: FieldChoice): string | undefined
  onTake(this: void, choice: FieldChoice): void
  onClose(this: void): void
}): ReactElement {
  const { title, choices, onTake, onClose } = props
  // Дерево питає кожен рядок на кожен крок стрілки, а відповідь та сама, доки те
  // саме питання.
  const refusalOf = useMemo(() => {
    const known = new Map<string, string | undefined>()
    return (choice: FieldChoice) => {
      if (!known.has(choice.key)) known.set(choice.key, props.refusalOf(choice))
      return known.get(choice.key)
    }
  }, [props.refusalOf])
  const { message } = useTexts()
  const [text, setText] = useState("")
  // Обхід глибини не затримує набору: перелік наздоганяє його.
  const asked = useDeferredValue(text)
  const search = useMemo(() => searchFields(choices, asked), [choices, asked])
  const isSearch = asked.trim() !== ""
  const body = useRef<HTMLDivElement>(null)

  /** Показані рядки за ключем: дерево просить їх лише для розгорнутого. */
  const { roots, childrenOf, at } = useMemo(() => {
    const at = new Map<string, FieldChoice>()
    const keysOf = (list: readonly FieldChoice[]) =>
      list.map((one) => {
        at.set(one.key, one)
        return one.key
      })
    const opened = new Map<string, readonly string[]>()
    return {
      ...{ at, roots: keysOf(isSearch ? search.found : choices.roots) },
      childrenOf: (key: string): readonly string[] => {
        const known = opened.get(key)
        if (known !== undefined) return known
        const keys = isSearch ? [] : keysOf(choices.childrenOf(at.get(key)!))
        opened.set(key, keys)
        return keys
      },
    }
  }, [choices, isSearch, search])
  const [selected, setSelected] = useState<string>()
  const chosen = selected === undefined ? undefined : at.get(selected)
  const refusal = chosen?.field === undefined ? undefined : refusalOf(chosen)
  const canTake = chosen?.field !== undefined && refusal === undefined
  const take = (choice: FieldChoice | undefined) => {
    if (choice?.field !== undefined && refusalOf(choice) === undefined)
      onTake(choice)
  }

  const itemOf = (key: string): TreeItem => {
    const one = at.get(key)!
    const words = isSearch ? wayText(one) : one.title
    const why = one.field === undefined ? undefined : refusalOf(one)
    const mark = one.isComputed ? message("report.addedByDeveloper") : undefined
    const title = createElement(
      "span",
      { key: "name", className: "simetra-tree__name" },
      words
    )
    return {
      // Позначку й причину чути разом із назвою: вимкнений рядок теж дістає фокус.
      name: [words, mark, why].filter((one) => one !== undefined).join(". "),
      content: [
        createElement(
          "span",
          { key: "sign", className: "simetra-fields__sign" },
          fieldSign(one)
        ),
        mark === undefined
          ? title
          : createElement(
              "span",
              { key: "words", className: "simetra-fields__words" },
              title,
              createElement("span", { className: "simetra-fields__mark" }, mark)
            ),
      ],
      isOpenable: !isSearch && one.isOpenable,
      isDisabled: why !== undefined,
    }
  }
  const stop = isSearch ? search.stop : undefined
  const found = isSearch ? search.found.length : undefined
  const note =
    stop?.by === "found"
      ? message("report.fieldsMore", { count: String(found) })
      : stop?.by === "depth"
        ? message(
            found === 0 ? "report.fieldsDepthNone" : "report.fieldsDepth",
            {
              levels: String(stop.levels),
            }
          )
        : found === 0
          ? message("report.fieldsNone")
          : undefined
  const intoTree = (event: KeyboardEvent) => {
    if (event.key === "Enter") {
      event.preventDefault()
      return take(chosen)
    }
    if (event.key !== "ArrowDown") return
    event.preventDefault()
    body.current
      ?.querySelector<HTMLElement>('[role="treeitem"][tabindex="0"]')
      ?.focus()
  }
  return createElement(
    Dialog,
    { label: title, onClose, startsWithInput: true },
    createElement(
      "div",
      {
        ref: body,
        ...{ className: "simetra-fields", "data-region": "report-fields" },
      },
      createElement("h2", { className: "simetra-settings__name" }, title),
      createElement(
        "div",
        { className: "simetra-fields__search" },
        createElement(TextInput, {
          type: "search",
          "aria-label": message("report.findField"),
          placeholder: message("report.findField"),
          value: text,
          onChange: (event) => {
            setText(event.target.value)
            setSelected(undefined)
          },
          onKeyDown: intoTree,
        })
      ),
      createElement(
        "div",
        { className: "simetra-fields__list" },
        createElement(Tree, {
          // Перелік знайденого — інше дерево: розгорнуте в першому не переходить.
          key: isSearch ? "found" : "all",
          ...{ label: title, roots, childrenOf, itemOf, selected },
          // Кроки періоду беруть найчастіше: вони видні одразу.
          opened: choices.roots.flatMap(({ key, standard }) =>
            standard === "period" ? key : []
          ),
          onSelect: setSelected,
          onTake: (key) => take(at.get(key)),
        }),
        createElement(
          "p",
          { role: "status", className: "simetra-settings__note" },
          note
        )
      ),
      createElement(
        "footer",
        { className: "simetra-settings__actions" },
        createElement(
          "span",
          { className: "simetra-settings__note" },
          refusal ?? (chosen?.field === undefined ? undefined : wayText(chosen))
        ),
        createElement(Button, { onClick: onClose }, message("action.cancel")),
        createElement(
          Button,
          {
            ...{ variant: "primary", "data-action": "take" },
            disabled: !canTake,
            onClick: () => take(chosen),
          },
          message("report.takeField")
        )
      )
    )
  )
}
