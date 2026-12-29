import { createElement, Fragment, useMemo, type ReactElement } from "react"
import type { UseReportResult } from "simetra/data/react"
import {
  LIMIT_REASONS,
  momentToZonedTime,
  reportName,
  reportRef,
  type CommandError,
  type Filter,
  type MetadataRef,
  type ReportApplied,
} from "simetra/model"
import type { MessageKey } from "simetra/ui/model"
import { useCatalogIndex, useCatalogReport, useTimeZone } from "../catalog"
import { useTextOptions, useTexts } from "../messages"
import { Button } from "../primitives/button"
import { Notice } from "../primitives/notice"
import { RefusalText } from "../refusal"
import { usePeriodText } from "../result/period-picker"
import { useCellMenu } from "./cell-menu"
import { computedRefusal } from "./computed-refusal"
import { FilterText } from "./filter-text"
import { FormedAt } from "./formed-at"
import {
  filterMember,
  ScopeNames,
  scopeRoot,
  useReportRecordName,
} from "./record-names"
import { ReportSheet, type ReportSheetProps } from "./report-sheet"
import {
  isByMeasure,
  partNames,
  partsOf,
  sheetParts,
  type SheetContext,
} from "./sheet-part"
import type { SheetPart, SheetPlace } from "./types"
import { ReportNotes } from "./report-notes"
import type { ReportScreen } from "./use-report-screen"

const REFUSALS: Readonly<Record<string, MessageKey | undefined>> = {
  "command.timeout": "report.timeout",
  "command.forbidden": "report.forbidden",
}
/** Причини `command.invalid`, що мають свої слова. */
const REASONS: ReadonlyMap<unknown, MessageKey> = new Map([
  [LIMIT_REASONS.tooManyGroups, "report.tooMuch"],
  [LIMIT_REASONS.responseTooLarge, "report.tooMuch"],
  [LIMIT_REASONS.reportBlocksBalance, "report.blocksBalance"],
  [LIMIT_REASONS.reportCrossings, "report.tooManyBranches"],
  [LIMIT_REASONS.reportPath, "report.pathGone"],
  [LIMIT_REASONS.reportSameField, "report.sameField"],
])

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
  (code === "command.invalid" ? REASONS.get(reason) : undefined) ??
  REFUSALS[code]

/** Чому звіт не сформовано й що зробити. */
function Refusal(props: {
  screen: ReportScreen
  context: Omit<SheetContext, "format" | "view" | "filters">
}): ReactElement {
  const { report, entry, name } = props.screen
  const { error, result } = report
  const { message, title } = useTexts()
  const options = useTextOptions()
  const catalog = useCatalogIndex()
  /** Слова про поле з коду; без самого поля лишається загальний текст. */
  const aboutField = ({ reason, path = "" }: CommandError) =>
    computedRefusal(
      { report: entry, catalog },
      {
        ...{ reason, path: path.split(".") },
        body: { settings: report.settings },
      },
      message,
      options
    )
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
  const field = error && aboutField(error)
  // Котра з кількох таблиць завелика: єдину називає сам звіт.
  const part =
    big === undefined || report.settings.parts.length < 2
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
            field !== undefined
              ? field
              : key === undefined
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
  const { report, entry, name, resultLook, stoppedBy } = props.screen
  const { status, result, resultSettings } = report
  const { message, title } = useTexts()
  const options = useTextOptions()
  const timezone = useTimeZone()
  const catalog = useCatalogIndex()
  const { collator } = useCatalogReport(reportName(entry))
  const applied = result?.applied
  const { format, view } = resultLook
  const recordName = useReportRecordName()
  const context = useMemo(
    (): Omit<SheetContext, "format" | "view" | "filters"> => ({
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
      result === undefined || resultSettings === undefined
        ? undefined
        : sheetParts(partsOf(resultSettings), result.parts, {
            ...context,
            ...{ format, view },
          }),
    [result, resultSettings, format, view, context]
  )
  const about = useAbout(applied, context)

  const hasSheet = parts !== undefined
  const [heading, hint] = hasSheet
    ? [] // Поки рішення за людиною, порада «Сформувати» нічого не дала б.
    : stoppedBy !== undefined
      ? (["report.idle"] as const)
      : (WORDS[status] ?? [])
  const { menuOf, window } = useCellMenu(
    ...([applied, resultSettings, context] as const),
    ...([report.resultLook, props.screen.fixed] as const),
    {
      shared: format,
      toggle: props.screen.toggleRule,
      ask: (rule, at) => props.screen.settings.open({ rule, at }),
    }
  )
  return createElement(
    "div",
    { className: "simetra-report__out" },
    createElement(ReportNotes, { screen: props.screen }),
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
          ...{ about, parts, view, menuOf },
          aboutPart: ({ filters, fields }) =>
            filters.length + fields.length === 0
              ? null
              : createElement(Filters, { filters, fields, context }),
          onForm: stoppedBy === undefined ? props.screen.form : undefined,
          place: report.kept() as SheetPlace | undefined,
          onPlace: report.keep,
          state: SHEET_STATE[status],
        })
      : null,
    hasSheet ? window : null
  )
}

/**
 * Відбори словами: усього звіту — над числами, частини та її полів — біля її назви;
 * відбір поля починає назва поля.
 */
function Filters(props: {
  filters: SheetPart["filters"]
  fields?: SheetPart["fields"]
  context: Pick<SheetContext, "report" | "catalog" | "options">
}): ReactElement {
  const { filters, fields = [], context } = props
  const { message } = useTexts()
  const places = [
    ...(filters.length === 0 ? [] : [{ title: undefined, filters }]),
    ...fields,
  ]
  return createElement(
    Fragment,
    null,
    places.map(({ title, filters: list }, i) => {
      const trees = list.map(({ where }) => where as Filter)
      return createElement(
        Fragment,
        { key: i },
        i === 0 ? null : "; ",
        title === undefined ? null : `${title}: `,
        createElement(FilterText, {
          filter: trees.length === 1 ? trees[0]! : { and: trees },
          fieldOf: (id) => filterMember(context, id, context.options),
        })
      )
    }),
    // Рядків менше, а підсумок сталий: без цього він читався б як їх сума.
    fields.length > 0 || isByMeasure(context.report, filters)
      ? `. ${message("report.totalsAll")}`
      : null
  )
}

/** З чим сформовано числа: період, момент, відбори, охоплені скоупи. */
function useAbout(
  applied: ReportApplied | undefined,
  context: Pick<SheetContext, "report" | "catalog" | "options">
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
  // Спільні: відбори самої частини стоять біля її назви.
  const { filters = [] } = applied.settings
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
    ...(filters.length === 0
      ? []
      : [
          {
            id: "filter",
            label: message("report.filter"),
            value: createElement(Filters, { filters, context }),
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
