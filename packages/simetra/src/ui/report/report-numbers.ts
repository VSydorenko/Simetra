import { createElement, useMemo, useState, type ReactElement } from "react"
import type { UseReportResult } from "simetra/data/react"
import {
  momentToZonedTime,
  reportName,
  reportRef,
  type CommandError,
  type Filter,
  type MetadataRef,
  type ReportApplied,
  type ReportSettings,
} from "simetra/model"
import type { MessageKey } from "simetra/ui/model"
import { useCatalogIndex, useCatalogReport, useTimeZone } from "../catalog"
import { useTextOptions, useTexts } from "../messages"
import { Button } from "../primitives/button"
import { Notice } from "../primitives/notice"
import { RefusalText } from "../refusal"
import { usePeriodText } from "../result/period-picker"
import { useCellMenu } from "./cell-menu"
import type { RuleStart } from "./settings/rules-tab"
import { SettingsWindow } from "./settings/settings-window"
import { FilterText } from "./filter-text"
import { FormedAt } from "./formed-at"
import {
  filterAttribute,
  ScopeNames,
  scopeRoot,
  useReportRecordName,
} from "./record-names"
import { fieldTitle } from "./report-fields"
import { ReportSheet, type ReportSheetProps } from "./report-sheet"
import {
  partNames,
  sheetParts,
  type PartSettings,
  type SheetContext,
} from "./sheet-part"
import type { SheetPlace } from "./types"
import type { ReportScreen } from "./use-report-screen"

const REFUSALS: Readonly<Record<string, MessageKey | undefined>> = {
  "command.timeout": "report.timeout",
  "command.forbidden": "report.forbidden",
}
const TOO_MUCH = new Set<unknown>(["too-many-groups", "response-too-large"])

/** Частини з показниками, які вони показують, також коли ті спільні. */
const partsOf = ({ parts, measures }: ReportSettings): PartSettings[] =>
  parts.map((part) => ({ ...part, measures: part.measures ?? measures }))

/** Що завелике, каже шлях відмови: `settings.parts.<i>`, `.rows` чи `.cols`. */
const TOO_BIG = {
  rows: "report.tooManyRows",
  cols: "report.tooManyColumns",
  part: "report.tooBigTable",
} as const satisfies Record<string, MessageKey>

function tooBig({
  code,
  reason,
  path,
}: CommandError): { key: MessageKey; part: number } | undefined {
  const found = /(?:^|\.)parts\.(\d+)(?:\.(rows|cols))?$/.exec(path ?? "")
  return code !== "command.invalid" ||
    reason !== "too-many-groups" ||
    found === null
    ? undefined
    : {
        key: TOO_BIG[(found[2] as "rows" | "cols" | undefined) ?? "part"],
        part: Number(found[1]),
      }
}

const refusalKey = ({ code, reason }: CommandError): MessageKey | undefined =>
  code === "command.invalid" && TOO_MUCH.has(reason)
    ? "report.tooMuch"
    : REFUSALS[code]

/** Чому звіт не сформовано й що зробити. */
function Refusal(props: {
  screen: ReportScreen
  context: Omit<SheetContext, "format" | "view">
}): ReactElement {
  const { report, entry, name } = props.screen
  const { error, result } = report
  const { message, title } = useTexts()
  const catalog = useCatalogIndex()
  /** Звіт чи регістр, на який бракує права. */
  const denied = (object: MetadataRef | undefined): string => {
    if (object === undefined || object.kind === reportRef(entry).kind)
      return name
    const path = `${object.kind}.${object.name}`
    const register = catalog.registerByRef.get(path)
    return title(`catalog.${path}`, register?.title, object.name)
  }
  const big = error && tooBig(error)
  const key = big?.key ?? (error && refusalKey(error))
  const { parts } = report.settings
  // Котра з кількох таблиць завелика: єдину називає сам звіт.
  const part =
    big === undefined || parts.length < 2
      ? undefined
      : partNames(partsOf(report.settings), props.context)[big.part]
  return createElement(
    "div",
    { className: "simetra-report__refusal", role: "alert" },
    error === undefined
      ? null
      : createElement(
          Notice,
          {
            tone: "danger",
            code: error.code,
            actions:
              error.code === "command.stale-client"
                ? createElement(
                    Button,
                    { onClick: () => window.location.reload() },
                    message("action.reloadPage")
                  )
                : null,
          },
          createElement(
            "span",
            { "data-error": error.code },
            part === undefined ? null : `${part}: `,
            key === undefined
              ? createElement(RefusalText, { error })
              : message(key),
            key === "report.forbidden" ? ` «${denied(error.object)}».` : null,
            result === undefined ? null : ` ${message("report.previousKept")}`
          )
        )
  )
}

const SHEET_STATE = {
  idle: "ready",
  ready: "ready",
  running: "running",
  "settings-changed": "previous",
  failed: "ready",
  cleared: "ready",
  released: "ready",
} as const satisfies Record<
  UseReportResult["status"],
  ReportSheetProps["state"]
>

/** Слова на місці чисел; причину відмови сказано над цим місцем. */
const WORDS: Partial<
  Record<UseReportResult["status"], readonly [MessageKey, MessageKey?]>
> = {
  idle: ["report.idle", "report.idleHint"],
  running: ["report.forming"],
  cleared: ["report.cleared", "report.clearedHint"],
  released: ["report.cleared", "report.releasedHint"],
}

/**
 * The sheet with the numbers, or the words why there are none. What the numbers
 * were formed with, the fixed filters too, stands over them.
 */
export function ReportNumbers(props: { screen: ReportScreen }): ReactElement {
  const { report, entry, name, form: onForm, resultLook } = props.screen
  const { status, result } = report
  const { message, title } = useTexts()
  const options = useTextOptions()
  const timezone = useTimeZone()
  const catalog = useCatalogIndex()
  const { collator } = useCatalogReport(reportName(entry))
  const applied = result?.applied
  const { format, view } = resultLook
  const recordName = useReportRecordName()
  const context = useMemo(
    (): Omit<SheetContext, "format" | "view"> => ({
      ...{ report: entry, catalog, collator, recordName },
      options: { ...options, timezone },
      title: (one) =>
        title(`catalog.${reportName(entry)}.${one.name}`, one.title, one.name),
    }),
    [entry, catalog, collator, recordName, options, timezone, title]
  )
  // Рядків може бути десять тисяч, а період міняють по дню: рахуємо раз на
  // результат. Прибраний результат міняє залежність, і чисел тут не лишається.
  const parts = useMemo(
    () =>
      result === undefined
        ? undefined
        : sheetParts(partsOf(result.applied.settings), result.parts, {
            ...context,
            ...{ format, view },
          }),
    [result, format, view, context]
  )
  const about = useAbout(applied, context)

  const hasSheet = parts !== undefined
  const [heading, hint] = hasSheet
    ? []
    : status === "idle" && props.screen.isOutdated
      ? (["report.idle", "report.outdated"] as const)
      : (WORDS[status] ?? [])
  const [asked, setAsked] = useState<{ rule: RuleStart; of: unknown }>()
  const askRule = (rule: RuleStart) => setAsked({ rule, of: result })
  const { menuOf, window } = useCellMenu(
    ...([applied, context, report.resultLook] as const),
    { toggle: props.screen.toggleRule, ask: askRule }
  )
  // Вікно з правилом живе разом із числами, про які питали.
  const isAsked = asked !== undefined && asked.of === result
  return createElement(
    "div",
    { className: "simetra-report__out" },
    createElement(Refusal, { screen: props.screen, context }),
    // Регіон стоїть завжди: диктор каже зміну наявного, а не новий.
    createElement(
      "div",
      { className: "simetra-report__state", role: "status" },
      heading === undefined
        ? null
        : createElement("h2", null, message(heading)),
      hint === undefined ? null : createElement("p", null, message(hint))
    ),
    hasSheet
      ? createElement(ReportSheet, {
          label: name,
          ...{ about, parts, view, onForm, menuOf },
          place: report.kept() as SheetPlace | undefined,
          onPlace: report.keep,
          state: SHEET_STATE[status],
        })
      : null,
    hasSheet ? window : null,
    hasSheet && isAsked
      ? createElement(SettingsWindow, {
          ...{ screen: props.screen, start: { rule: asked.rule } },
          onClose: () => setAsked(undefined),
        })
      : null
  )
}

/** З чим сформовано числа: період, момент, відбори, охоплені скоупи. */
function useAbout(
  applied: ReportApplied | undefined,
  context: Pick<SheetContext, "report" | "catalog" | "title">
): ReportSheetProps["about"] {
  const { message, title } = useTexts()
  const timezone = useTimeZone()
  const datesText = usePeriodText()
  if (applied === undefined) return []
  const { report, catalog } = context
  // Межі — моменти, обидві включно; людина вибирала дні проєкту.
  const day = (moment: string | null) =>
    moment === null
      ? null
      : momentToZonedTime(moment, timezone).local.slice(0, 10)
  const trees = (applied.settings.filters ?? []).map(
    ({ where }) => where as Filter
  )
  const fieldOf = (field: string) => ({
    title: fieldTitle(report, { field }, { title: context.title, message }),
    attribute: filterAttribute(context, field),
  })
  const root = scopeRoot(catalog, report.scopeKind)
  const scopes = [...new Set(applied.scopes.flatMap(({ ids }) => ids))]
  return [
    {
      id: "period",
      label: message("report.period"),
      value: datesText({
        from: day(applied.period.from),
        to: day(applied.period.to),
      }),
    },
    {
      id: "formed",
      label: message("report.formedAt"),
      value: createElement(FormedAt, { moment: applied.formedAt }),
    },
    ...(trees.length === 0
      ? []
      : [
          {
            id: "filter",
            label: message("report.filter"),
            value: createElement(FilterText, {
              filter: trees.length === 1 ? trees[0]! : { and: trees },
              fieldOf,
            }),
          },
        ]),
    // Звужене правами число читалось би як повне, тож рядок стоїть і без назв.
    ...(scopes.length === 0
      ? []
      : [
          root === undefined
            ? {
                id: "scope",
                label: message("report.scope"),
                value: `${message("report.scopePart")} (${scopes.length})`,
              }
            : {
                id: "scope",
                label: title(
                  `catalog.${root.kind}.${root.name}`,
                  root.title,
                  root.name
                ),
                value: createElement(ScopeNames, {
                  ...{ root: root.id, ids: scopes },
                }),
              },
        ]),
  ]
}
