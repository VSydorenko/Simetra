import { createElement, useRef, type ReactElement, type ReactNode } from "react"
import { filterFields, reportWritten, type Filter } from "simetra/model"
import { useCatalogIndex } from "../catalog"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import { Notice } from "../primitives/notice"
import { RefusalText } from "../refusal"
import { UnreadableText } from "../settings/unreadable-text"
import type { OwnVariantLoss } from "./own-variants"
import { reportColumns } from "./report-fields"
import type { ReportScreen } from "./use-report-screen"

const LOSSES = {
  deleted: "report.ownDeleted",
  "default-gone": "report.defaultGone",
  "default-unread": "report.defaultUnread",
} as const satisfies Record<OwnVariantLoss, string>

/**
 * What the person should know of the chosen variant before the numbers: what fell
 * away since it was saved, what waits for their decision, what could not be read.
 */
export function ReportNotes(props: { screen: ReportScreen }): ReactElement {
  const { report, own, nameOf, openingLoss, dropFilter, settings, choice } =
    props.screen
  const { stoppedBy } = props.screen
  const { message } = useTexts()
  const catalog = useCatalogIndex()
  const columns = reportColumns({ report: props.screen.entry, catalog })
  const { opening, error, reading } = own
  const region = useRef<HTMLDivElement>(null)
  // Причину каже перша зі смуг, що зупиняють: на неї вказує «Сформувати».
  const stop = report.stuck.length > 0 ? "stuck 0" : "empty"
  const band = (
    key: string,
    text: ReactNode,
    actions?: ReactNode,
    code?: string
  ) =>
    createElement(
      Notice,
      {
        ...{ key, tone: "warning", actions },
        ...(code === undefined ? {} : { code }),
      },
      createElement(
        "span",
        { "data-note": key, ...(key === stop ? { id: stoppedBy } : {}) },
        text
      )
    )
  const unread = (
    name: string,
    why: NonNullable<typeof own.unread>,
    retry: (() => void) | undefined
  ) =>
    band(
      "failed",
      [
        `«${name}»: `,
        why.state === "unreadable"
          ? createElement(UnreadableText, { key: "why", reason: why.reason })
          : why.state === "absent"
            ? message("report.ownGone")
            : createElement(RefusalText, { key: "why", error: why.error }),
      ],
      why.state === "failed" && retry !== undefined
        ? createElement(Button, { onClick: retry }, message("action.retry"))
        : undefined
    )
  const quoted = (ids: readonly string[]) => {
    const known = [...new Set(ids)].flatMap((id) => nameOf(id) ?? [])
    return known.length === 0
      ? undefined
      : known.map((name) => `«${name}»`).join(", ")
  }
  const written = reportWritten(report.settings)
  /** Котрий відбір, чому він не діє й чому без рішення людини звіт стоїть. */
  const stuckText = (ids: readonly string[], i: number) => {
    const place = report.stuckAt[i]!.slice(0, -2).join(".")
    const field = written.find(({ at }) => at.join(".") === place)?.field
    const name = quoted(ids)
    const which =
      name === undefined
        ? message("report.stuckNameless")
        : `${message("report.stuckNamed")} ${name}`
    const why = !ids.every((id) => columns.has(id))
      ? message("report.stuckField")
      : field !== undefined && !columns.has(field)
        ? message("report.stuckPlace")
        : message("report.stuckMisfit")
    return `${which} ${message("report.stuck")} ${why}. ${message("report.stuckWhy")}`
  }
  const openSettings = createElement(
    Button,
    { onClick: () => settings.open() },
    message("report.openSettings")
  )
  // Збережене каже про втрату щоразу, доки варіант не збережено наново.
  const fallen =
    choice.own !== undefined
      ? (reading?.gone ?? [])
      : own.hasChosen
        ? []
        : report.gone
  // Поле зупиненого відбору вже назвала його смуга.
  const told = new Set(
    report.stuck.flatMap(({ where }) => filterFields(where as Filter))
  )
  const gone = fallen.filter((id) => !told.has(id))
  const moved =
    choice.own === undefined ? [] : [...(reading?.moved ?? new Map())]
  const loss = own.loss ?? openingLoss
  return createElement(
    "div",
    // Регіон стоїть завжди: диктор каже зміну наявного, а не новий.
    {
      ...{ ref: region, role: "status", tabIndex: -1 },
      className: "simetra-report__refusal",
    },
    report.stuck.map((filter, i) =>
      band(
        `stuck ${i}`,
        stuckText(filterFields(filter.where as Filter), i),
        createElement(
          "span",
          { className: "simetra-report__acts" },
          createElement(
            Button,
            {
              "data-action": "drop-filter",
              onClick() {
                dropFilter(filter)
                // Кнопка зникне разом зі смугою, а фокус лишається на місці.
                region.current?.focus()
              },
            },
            message("report.dropFilter")
          ),
          openSettings
        )
      )
    ),
    report.isEmpty
      ? band("empty", message("report.nothingLeft"), openSettings)
      : null,
    gone.length === 0
      ? null
      : band(
          "gone",
          `${message("report.gone")} ${quoted(gone) ?? message("report.goneField")}.`
        ),
    moved.length === 0
      ? null
      : band(
          "moved",
          `${message("report.moved")} ${moved
            .map(
              ([old, now]) =>
                `«${own.names[old as string] ?? ""}» → «${nameOf(now as string) ?? ""}»`
            )
            .join(", ")}.`
        ),
    loss === undefined ? null : band(loss, message(LOSSES[loss])),
    opening === undefined
      ? null
      : opening.failed === undefined
        ? createElement(
            "p",
            { key: "opening", className: "simetra-report__opening" },
            `${message("report.opening")} «${opening.name}»…`
          )
        : unread(opening.name, opening.failed, () =>
            own.open(opening.id, opening.name, opening.isNewer)
          ),
    // Без тіла «Зберегти» немає: людина має знати чому.
    own.unread === undefined || opening !== undefined
      ? null
      : unread(
          choice.own!.name,
          own.unread,
          own.unread.state === "failed" ? own.unread.retry : undefined
        ),
    // Відмова дії без вікна: у вікні її каже саме вікно.
    error === undefined || own.question !== undefined
      ? null
      : band(
          "refused",
          createElement(RefusalText, { error }),
          undefined,
          error.code
        )
  )
}
