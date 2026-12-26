import { Autocomplete } from "@base-ui/react/autocomplete"
import type { LucideIcon } from "lucide-react"
import {
  createElement,
  useRef,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
} from "react"

/** A line of a {@link CommandBox}: a press runs it. */
export interface CommandLine {
  /** Unique in the box and the same for the same line on every render. */
  readonly id: string
  readonly title: string
  /** A few words at the end of the line. */
  readonly note?: string | undefined
  readonly icon?: LucideIcon | undefined
  /** Why it cannot be pressed now; the arrows reach it, so the reason is heard. */
  readonly disabled?: string | undefined
}

export interface CommandGroup<Line extends CommandLine> {
  readonly id: string
  readonly title: string
  readonly lines: readonly Line[]
}

export interface CommandBoxProps<Line extends CommandLine> {
  /** The accessible name of the input and of the list. */
  label: string
  placeholder: string
  text: string
  onType(this: void, text: string): void
  groups: readonly CommandGroup<Line>[]
  onRun(this: void, line: Line): void
  /** What the list says about itself, read aloud when it changes. */
  status?: ReactNode
  /** Beside the input. */
  aside?: ReactNode
}

/**
 * A text input with groups of lines under it, always open: the arrows walk the
 * lines, `Enter` runs the one highlighted; the first one is highlighted by
 * itself. It filters nothing. Not exported from `simetra/ui`.
 */
export function CommandBox<Line extends CommandLine>(
  props: CommandBoxProps<Line>
): ReactElement {
  const { label, placeholder, text, onType, groups, onRun, status, aside } =
    props
  // Base UI тримає підсвітку на місці, а не на рядку: рядки, що з'явилися вище,
  // мовчки віддали б вибране стрілкою сусідові. Тут — рядок, який людина
  // підсвітила сама; без нього діє перший.
  const pointed = useRef<string>(undefined)
  const press = (line: Line, isKey: boolean) => {
    const slid =
      isKey && pointed.current !== undefined && pointed.current !== line.id
    // Наступний `Enter` діє вже за тим, що людина бачить.
    pointed.current = line.id
    if (!slid && line.disabled === undefined) onRun(line)
  }
  return createElement(
    Autocomplete.Root,
    {
      inline: true,
      open: true,
      mode: "none",
      value: text,
      autoHighlight: "always",
      keepHighlight: true,
      onValueChange: (next, details) => {
        if (details.reason === "input-change") {
          pointed.current = undefined
          onType(next)
          return
        }
        // Натиск рядка не стає текстом, а `Esc` чекає вікно довкола.
        details.cancel()
        details.allowPropagation()
      },
      onItemHighlighted: (id, details) => {
        if (details.reason !== "none")
          pointed.current = id as string | undefined
      },
    },
    createElement(
      "div",
      { className: "simetra-command__head" },
      createElement(Autocomplete.Input, {
        className: "simetra-command__input",
        "aria-label": label,
        placeholder,
      }),
      aside
    ),
    createElement(
      "div",
      { className: "simetra-command__body" },
      createElement(
        Autocomplete.List,
        { "aria-label": label },
        groups.map((group) =>
          group.lines.length === 0
            ? null
            : createElement(
                Autocomplete.Group,
                { key: group.id, ...{ "data-group": group.id } },
                createElement(
                  Autocomplete.GroupLabel,
                  { className: "simetra-command__group" },
                  group.title
                ),
                group.lines.map((line) =>
                  createElement(LineView, {
                    key: line.id,
                    line,
                    // Клавіша тисне рядок без лічби натисків.
                    onPress: (event) => press(line, event.detail === 0),
                  })
                )
              )
        )
      ),
      createElement(
        Autocomplete.Status,
        { className: "simetra-command__status" },
        status
      )
    )
  )
}

function LineView(props: {
  line: CommandLine
  onPress: (event: MouseEvent) => void
}) {
  const { line, onPress } = props
  const { id, title, icon, disabled } = line
  const note = disabled ?? line.note
  return createElement(
    Autocomplete.Item,
    {
      value: id,
      onClick: onPress,
      ...{ "data-line": id },
      className: "simetra-command__line",
      "aria-disabled": disabled === undefined ? undefined : true,
    },
    icon && createElement(icon, { size: 16, "aria-hidden": true }),
    createElement("span", { className: "simetra-command__title" }, title),
    note === undefined
      ? null
      : createElement("span", { className: "simetra-command__note" }, note)
  )
}
