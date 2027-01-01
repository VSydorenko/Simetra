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
import {
  RefView,
  useLineTargets,
  type FieldColumn,
  type RowScope,
} from "../fields"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import { lineMarks } from "./line-marks"
import { useSectionColumns, type EnteredColumns } from "./section-columns"
import {
  ReadLine,
  SectionBox,
  SectionTable,
  useColumnTitles,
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
  /** «Transfer my changes», once every section has its side. */
  transfer: (() => boolean) | undefined
}): ReactElement {
  const { object, section, choice, dropped, transfer } = props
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
    side("server", "lines.takeServer"),
    // Та сама дія, що вгорі картки: на телефоні між ними вся шапка.
    createElement(
      Button,
      {
        "data-do": "transfer",
        disabled: transfer === undefined,
        onClick: () => void transfer?.(),
      },
      message("action.transfer")
    )
  )
}

/** Доки вибір колонок читається. */
const NO_COLUMNS: readonly FieldColumn[] = []

/** The server lines of a section, for display only, with what differs. */
export function ServerLinesTable(props: {
  object: string
  section: CatalogEntrySection
  server: ServerLines
  /** The columns the form names; without them — every one. */
  columns?: readonly string[] | undefined
  /** As the table of the entered lines above: both show the same columns. */
  entered: EnteredColumns
  rowScope: RowScope | null | undefined
}): ReactElement {
  const { object, section, server, rowScope, columns: names } = props
  const headingId = useId()
  const { message, title } = useTexts()
  const choice = useSectionColumns(object, section, names, props.entered)
  const columns = choice.shown ?? NO_COLUMNS
  const titles = useColumnTitles(object, section, choice.offered)
  const lines = server.read ? server.lines : []
  const targetOf = useLineTargets(columns, lines)
  const box = { object, section, headingId, side: "server" as const }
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
      { object, section, headingId, choice, entry: true, marked: true },
      ...lines.map((line, index) =>
        createElement(ReadLine, {
          key: line.key,
          ...{ columns, line, rowScope, titles },
          target: targetOf,
          place: index + 1,
          mark: marks.get(line.key),
        })
      )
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
            )}. ${message("lines.sideMine")}: `,
            value(name, entered),
            `; ${message("lines.sideServer")}: `,
            value(name, stored)
          )
        )
    })
  )
}
