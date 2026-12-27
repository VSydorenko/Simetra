import { Check } from "lucide-react"
import {
  createElement,
  Fragment,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
} from "react"
import {
  useReport,
  type ReportChoice,
  type UseReportResult,
} from "simetra/data/react"
import {
  momentToZonedTime,
  periodDates,
  reportName,
  reportRef,
  reportVariantSettings,
  type CatalogEntryReport,
  type CommandError,
  type Filter,
  type MetadataRef,
  type ReportApplied,
} from "simetra/model"
import type { MessageKey } from "simetra/ui/model"
import {
  PageTitle,
  useCatalogIndex,
  useCatalogReport,
  useTimeZone,
} from "../catalog"
import { useTextOptions, useTexts } from "../messages"
import { Button } from "../primitives/button"
import { MenuButton, MenuList, useMenuHandle } from "../primitives/menu"
import { Notice } from "../primitives/notice"
import { Select } from "../primitives/select"
import { RefusalText } from "../refusal"
import { PeriodPicker, usePeriodText } from "../result/period-picker"
import { FilterText } from "./filter-text"
import { ReportSheet, type ReportSheetProps } from "./report-sheet"
import { filterAttribute, ScopeNames, scopeRoot } from "./record-names"
import { FormedAt } from "./formed-at"
import { QuickFilters } from "./quick-filters"
import { isChanged } from "./screen-filters"
import { sheetPart, type SheetContext } from "./sheet-part"
import type { SheetPlace } from "./types"

export interface ReportHostProps {
  /** The logical name of the report, `"Report.<name>"`. */
  report: string
  /** The host is the page: it names the browser tab too (`PageTitle`). */
  page?: boolean
  /**
   * Which one of the open ones it is: each has its own settings and numbers, and
   * they outlive the host. Default one for the report. `null` — the page does not
   * know it yet: the report shows its first variant and cannot be formed.
   */
  instance?: string | null
  /** What a new instance starts with; without it, the first variant. */
  initial?: ReportChoice | undefined
  /** What is chosen on the screen, at once and after every change. */
  onChoice?(choice: ReportChoice): void
  /** Offers «Open once more»: it gets what is chosen on the screen. */
  onOpenAgain?(choice: ReportChoice): void
}

const ONLY_ONE = "main"
/** Рядок «Змінений» переліку варіантів; `id` варіанта — UUID. */
const CHANGED = "changed"

type Variant = CatalogEntryReport["variants"][number]

/**
 * The screen of a report: the variants of the developer, the period, the filters
 * the developer brought to the screen and the sheet with the numbers. Only a
 * press of «Form» and a choice of a variant form the report; a changed period or
 * filter leaves the numbers under a band that says so.
 * Needs `CatalogProvider`, `DataRuntimeProvider`, `NavigationProvider`, and a
 * column of a known height around it: the sheet scrolls inside.
 */
export function ReportHost(props: ReportHostProps): ReactElement {
  const { entry } = useCatalogReport(props.report)
  const { message, title } = useTexts()
  const timezone = useTimeZone()
  const { instance = ONLY_ONE, onChoice, onOpenAgain } = props
  const report = useReport(entry, instance ?? undefined, props.initial)
  const { settings, off, status } = report
  const choice = useMemo(() => ({ settings, off }), [settings, off])
  const isKnown = instance !== null
  useEffect(() => {
    if (isKnown) onChoice?.(choice)
  }, [isKnown, onChoice, choice])
  const headingId = useId()
  const variantLabel = useId()
  const name = title(`catalog.${reportName(entry)}`, entry.title, entry.name)
  // Набрана, а ще не віддана дата: звіт пішов би зі старим періодом.
  const ready = useRef(true)
  const [choices, setChoices] = useState(0)
  const form = () => {
    if (ready.current) report.form()
  }
  const choose = (variant: Variant) => {
    // Дата, набрана для попереднього варіанта, у полі не лишається: з рівним
    // періодом пікер сам її не скинув би.
    setChoices((times) => times + 1)
    report.choose({ settings: reportVariantSettings(variant) })
    report.form()
  }
  const variantTitle = (variant: Variant) =>
    title(
      `catalog.${reportName(entry)}.${variant.name}`,
      variant.title,
      variant.name
    )
  const chosen = entry.variants.find(({ id }) => id === settings.variant)!
  const changed = isChanged(chosen, settings)
  const variants = [
    ...(changed
      ? [{ value: CHANGED, label: message("report.changedVariant") }]
      : []),
    ...entry.variants.map((variant) => ({
      value: variant.id,
      label: variantTitle(variant),
    })),
  ]
  const current = changed ? CHANGED : chosen.id
  const chooseId = (id: string | null) => {
    if (id === current) return
    const found = entry.variants.find((one) => one.id === id)
    if (found === undefined) return
    if (found !== chosen) return choose(found)
    // Той самий варіант вертає лише свої відбори: змінений період — вибір
    // людини, і варіанта він не змінював.
    const { period } = settings
    report.choose({ settings: { ...reportVariantSettings(found), period } })
    form()
  }

  return createElement(
    "section",
    {
      className: "simetra-report",
      "data-region": "report",
      "data-status": status,
      "data-quick": entry.quickSettings,
      "aria-labelledby": headingId,
    },
    props.page ? createElement(PageTitle, null, name) : null,
    createElement(
      "header",
      { className: "simetra-report__top" },
      createElement(
        "h1",
        { id: headingId, className: "simetra-report__title" },
        name
      ),
      createElement(
        "div",
        { className: "simetra-report__variant" },
        createElement(
          "span",
          { id: variantLabel, className: "simetra-hidden-text" },
          message("report.variant")
        ),
        createElement(Select, {
          "aria-labelledby": variantLabel,
          options: variants,
          value: current,
          onChange: chooseId,
        })
      ),
      createElement(
        Button,
        {
          variant: "primary",
          "data-action": "form",
          onClick: form,
        },
        message("report.form")
      ),
      onOpenAgain === undefined
        ? null
        : createElement(More, { onOpenAgain: () => onOpenAgain(choice) })
    ),
    createElement(
      "div",
      { className: "simetra-report__main" },
      createElement(
        "div",
        { className: "simetra-report__quick", "data-region": "quick-settings" },
        createElement(VariantList, {
          variants,
          current,
          onChoose: chooseId,
        }),
        createElement(PeriodPicker, {
          key: choices,
          label: message("report.period"),
          value: settings.period,
          resolved: periodDates(
            settings.period,
            timezone,
            new Date().toISOString()
          ),
          onChange: (period) =>
            report.choose({ settings: { ...settings, period }, off }),
          onReady: (is) => {
            ready.current = is
          },
        }),
        createElement(QuickFilters, {
          ...{ entry, variant: chosen, choice, onChoice: report.choose },
          titleOf: (field) =>
            title(
              `catalog.${reportName(entry)}.${field.name}`,
              field.title,
              field.name
            ),
        })
      ),
      createElement(
        "div",
        { className: "simetra-report__out" },
        createElement(Refusal, { report, entry, name }),
        createElement(Numbers, { report, entry, name, onForm: form })
      )
    )
  )
}

function More(props: { onOpenAgain(): void }): ReactElement {
  const { message } = useTexts()
  const handle = useMenuHandle()
  return createElement(MenuList, {
    handle,
    itemsOf: () => [
      {
        id: "openAgain",
        label: message("report.openAgain"),
        onSelect: props.onOpenAgain,
      },
    ],
    button: createElement(MenuButton, {
      ...{ of: "report", label: message("report.more") },
    }),
  })
}

/** Перелік варіантів у панелі: поточний позначено. */
function VariantList(props: {
  variants: readonly { readonly value: string; readonly label: string }[]
  current: string
  onChoose(id: string): void
}): ReactElement {
  const { variants, current, onChoose } = props
  const { message } = useTexts()
  const labelId = useId()
  const list = useRef<HTMLDivElement>(null)
  // Стрілки ведуть фокус, а вибирає натиск: вибір варіанта формує звіт.
  const onKeyDown = (event: KeyboardEvent) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key]
    if (step === undefined) return
    event.preventDefault()
    const buttons = [...(list.current?.querySelectorAll("button") ?? [])]
    const at = buttons.findIndex((one) => one === document.activeElement)
    buttons[at + step]?.focus()
  }
  return createElement(
    "div",
    {
      ref: list,
      role: "group",
      "aria-labelledby": labelId,
      className: "simetra-report__variants",
      onKeyDown,
    },
    createElement(
      "h2",
      { id: labelId, className: "simetra-report__label" },
      message("report.variant")
    ),
    variants.map(({ value, label }) =>
      createElement(
        "button",
        {
          key: value,
          type: "button",
          className: "simetra-report__choice",
          "aria-pressed": value === current,
          "data-variant-id": value,
          onClick: () => onChoose(value),
        },
        createElement("span", null, label),
        value === current
          ? createElement(Check, { size: "1em", "aria-hidden": true })
          : null
      )
    )
  )
}

const REFUSALS: Readonly<Record<string, MessageKey | undefined>> = {
  "command.timeout": "report.timeout",
  "command.forbidden": "report.forbidden",
}
const TOO_MUCH = new Set<unknown>(["too-many-groups", "response-too-large"])

const refusalKey = ({ code, reason }: CommandError): MessageKey | undefined =>
  code === "command.invalid" && TOO_MUCH.has(reason)
    ? "report.tooMuch"
    : REFUSALS[code]

/** Чому звіт не сформовано й що зробити. */
function Refusal(props: {
  report: UseReportResult
  entry: CatalogEntryReport
  name: string
}): ReactElement {
  const { report, entry, name } = props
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
  const key = error && refusalKey(error)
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

/** Аркуш із числами або слова, чому чисел немає. */
function Numbers(props: {
  report: UseReportResult
  entry: CatalogEntryReport
  name: string
  onForm(): void
}): ReactElement {
  const { report, entry, name, onForm } = props
  const { status, result } = report
  const { message, title } = useTexts()
  const options = useTextOptions()
  const timezone = useTimeZone()
  const catalog = useCatalogIndex()
  const { collator } = useCatalogReport(reportName(entry))
  // Вигляд — того варіанта, з якого числа сформовано, а не вибраного зараз:
  // інакше під старими числами стояла б чужа шапка.
  const applied = result?.applied
  const variant = entry.variants.find(
    ({ id }) => id === applied?.settings.variant
  )
  const context = useMemo(
    (): Omit<SheetContext, "format" | "view"> => ({
      ...{ report: entry, catalog, collator },
      options: { ...options, timezone },
      title: (one) =>
        title(`catalog.${reportName(entry)}.${one.name}`, one.title, one.name),
    }),
    [entry, catalog, collator, options, timezone, title]
  )
  // Рядків може бути десять тисяч, а період міняють по дню: рахуємо раз на
  // результат. Прибраний результат міняє залежність, і чисел тут не лишається.
  const parts = useMemo(
    () =>
      result === undefined || variant === undefined
        ? undefined
        : result.parts.map((part, i) => {
            const { settings } = result.applied
            const own = settings.parts[i]!
            return sheetPart(
              String(i),
              { ...own, measures: own.measures ?? settings.measures },
              part,
              { ...context, format: variant.format, view: variant.view }
            )
          }),
    [result, variant, context]
  )
  const about = useAbout(applied, context)

  const hasSheet = parts !== undefined && variant !== undefined
  const [heading, hint] = hasSheet ? [] : (WORDS[status] ?? [])
  return createElement(
    Fragment,
    null,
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
          ...{ about, parts, view: variant.view, onForm },
          place: report.kept() as SheetPlace | undefined,
          onPlace: report.keep,
          state: SHEET_STATE[status],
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
  const fieldOf = (id: string) => {
    const field = report.fields.find((one) => one.id === id)
    if (field === undefined) return { title: id, attribute: undefined }
    return {
      title: context.title(field),
      attribute: filterAttribute(context, field),
    }
  }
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
