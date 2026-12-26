import { Check } from "lucide-react"
import { createElement, useId, type ReactElement, type ReactNode } from "react"
import { isUnknownValue } from "simetra/data"
import type { CatalogEntrySection } from "simetra/model"
import type {
  Line,
  LinesChoice,
  LinesSide,
  MessageKey,
  ServerLines,
} from "simetra/ui/model"
import { RefView, cardFields, type RowScope } from "../fields"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import { MarkText, lineMarks } from "./line-marks"
import {
  SectionBox,
  SectionTable,
  cellProps,
  useLineTargets,
} from "./section-frame"

/*
 * Серверний бік ТЧ у `conflict`: вибір над таблицею введених рядків і рядки
 * сервера під нею. Вибір нічого не пише.
 */

/** Whose lines to keep, for the whole section, and the price of «mine». */
export function LinesChoiceBar(props: {
  object: string
  section: CatalogEntrySection
  choice: LinesChoice
  /** How many server lines the entered ones do not have. */
  dropped: number
}): ReactElement {
  const { object, section, choice, dropped } = props
  const { message, title } = useTexts()
  const priceId = useId()
  const price = choice.mineBlocked
    ? message("lines.mineBlocked")
    : dropped > 0
      ? `${message("lines.mineDrops")} ${dropped}`
      : undefined
  const side = (of: LinesSide, label: MessageKey, disabled = false) =>
    createElement(
      Button,
      {
        "data-choose": of,
        pressed: choice.chosen === of,
        "aria-describedby":
          of === "mine" && price !== undefined ? priceId : undefined,
        disabled,
        onClick: () => void choice.choose(of),
      },
      choice.chosen === of
        ? createElement(Check, { size: "1em", "aria-hidden": true })
        : null,
      message(label)
    )
  return createElement(
    "div",
    {
      role: "group",
      "aria-label": title(
        `catalog.${object}.${section.name}`,
        section.title,
        section.name
      ),
      className: "simetra-card__section-choice",
    },
    side("mine", "lines.keepMine", choice.mineBlocked),
    price === undefined
      ? null
      : createElement(
          "span",
          { id: priceId, "data-hint": "mine-price" },
          price
        ),
    // Ціна — лише «моїх», тож стоїть одразу за ними.
    side("server", "lines.takeServer")
  )
}

/** The server lines of a section, for display only, with what differs. */
export function ServerLinesTable(props: {
  object: string
  section: CatalogEntrySection
  server: ServerLines
  rowScope: RowScope | null | undefined
}): ReactElement {
  const { object, section, server, rowScope } = props
  const headingId = useId()
  const { message, title } = useTexts()
  const columns = cardFields(section)
  const lines = server.read ? server.lines : []
  const targetOf = useLineTargets(columns, lines)
  const box = { object, section, headingId, side: message("lines.onServer") }
  const note = (props: object, ...children: ReactNode[]) =>
    createElement(
      "p",
      { className: "simetra-card__section-note", ...props },
      ...children
    )
  if (!server.read)
    return createElement(
      SectionBox,
      box,
      note({ "data-server-lines": "reading" }, message("lines.serverReading"))
    )

  const { differences } = server
  const marks = lineMarks(section, differences).server
  const shown = new Set(columns.map(({ name }) => name))
  const value = (name: string, values: Line) =>
    createElement(RefView, {
      attribute: section.attributes.find((a) => a.name === name)!,
      value: values[name],
      unknown: isUnknownValue(values, name),
      rowScope,
    })
  return createElement(
    SectionBox,
    box,
    differences.reordered
      ? note({ "data-mark": "lines.reordered" }, message("lines.reordered"))
      : null,
    createElement(
      SectionTable,
      { object, section, headingId, columns, entry: true },
      ...lines.map((line, index) => {
        const mark = marks.get(line.key)
        return createElement(
          "tr",
          { key: line.key, "data-server-line": line.key },
          createElement(
            "th",
            { scope: "row" },
            index + 1,
            createElement(MarkText, { mark })
          ),
          ...columns.map((column) =>
            createElement(
              "td",
              {
                ...cellProps(column),
                "data-differs": mark?.fields.has(column.name) ? "" : undefined,
              },
              createElement(RefView, {
                attribute: column.attribute,
                value: line.values[column.name],
                unknown: isUnknownValue(line.values, column.name),
                rowScope,
                target: targetOf(column, line.values),
              })
            )
          ),
          createElement("td")
        )
      })
    ),
    // Реквізит без колонки теж різниться: вибір наосліп затер би його.
    ...differences.changed.flatMap(({ entered, server: stored, fields }) => {
      const key = stored[section.keyName]
      const place = lines.findIndex((line) => line.key === key) + 1
      return fields
        .filter(({ name }) => !shown.has(name))
        .map(({ name }) =>
          note(
            { key: `${String(key)}.${name}`, "data-hidden-difference": name },
            `${message("lines.line")} ${place}, ${title(
              `catalog.${object}.${section.name}.${name}`,
              section.attributes.find((a) => a.name === name)?.title,
              name
            )}. ${message("lines.yours")}: `,
            value(name, entered),
            `. ${message("lines.onServer")}: `,
            value(name, stored)
          )
        )
    })
  )
}
