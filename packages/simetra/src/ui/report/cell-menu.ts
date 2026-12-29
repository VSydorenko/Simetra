import {
  ArrowUpDown,
  ChartColumn,
  Filter as FilterIcon,
  Layers,
  Palette,
  SquareArrowOutUpRight,
} from "lucide-react"
import { createElement, useMemo, useState, type ReactElement } from "react"
import { useDataRuntime, useFormCodeLog } from "simetra/data/react"
import {
  REPORT_PERIOD_STEPS,
  REPORT_STYLES,
  filterFields,
  finestPeriodStep,
  refusedReportSettings,
  reportCellSettings,
  reportComputedBeyond,
  reportDrillSettings,
  reportGroupKey,
  reportGroupSettings,
  reportHeldFields,
  reportIndependentKey,
  reportIsComputed,
  reportKeyCondition,
  reportKeyLevels,
  reportMeasureFacts,
  reportName,
  reportNodeFields,
  reportNodePath,
  reportNodes,
  reportPlace,
  reportStandardFieldOf,
  standardElementId,
  type Filter,
  type ReportApplied,
  type ReportDrillGroup,
  type ReportDrillResult,
  type ReportKeyPart,
  type ReportLook,
  type ReportNode,
  type ReportRowPlace,
  type ReportSettings,
} from "simetra/model"
import { useReportItems, useTimeZone } from "../catalog"
import { useTextOptions, useTexts } from "../messages"
import { useNavigation } from "../navigation"
import { Dialog } from "../primitives/dialog"
import { useCellText } from "../result/result-cell"
import { useOpenReport } from "./open-report"
import { useScreenField } from "./quick-filters"
import { actionColumns, fieldTitle } from "./report-fields"
import type { ReportCellInfo, ReportCellKey } from "./report-items"
import type { ReportSheetProps } from "./report-sheet"
import { shownRows } from "./screen-filters"
import { computedLimit, fieldRefusal } from "./settings/field-refusal"
import { OtherField } from "./settings/other-field"
import { STYLE_WORDS, type RuleStart } from "./settings/rules-tab"
import {
  sameRule,
  type LookRule,
  type RulesPlace,
} from "./settings/settings-draft"
import { structureKeyAt, withKeys } from "./settings/structure"
import { groupWords, type SheetContext } from "./sheet-part"
import { columnTitle } from "./report-sheet"
import type { SheetAction, SheetMenuItem, SheetPress } from "./types"

/*
 * Дії з клітинкою звіту. Кожна відкриває той самий звіт ще раз, з іншими
 * налаштуваннями: теперішній лишається у «Відкритих». Числа й відбори бере
 * застосований зліпок, а не вибране зараз: людина натиснула те, що бачить.
 */

const keyOf = ({ value }: ReportKeyPart): ReportCellKey => {
  if (value.type !== "ref" && value.type !== "hiddenRef") return value
  const { type, ref, id } = value
  return {
    ...{ type, key: id },
    object: ref === null ? undefined : `${ref.kind}.${ref.name}`,
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** Групи, за якими числа ще можна розкласти. */
function groupsLeft(
  fields: readonly string[],
  used: readonly ReportDrillGroup[],
  held: ReadonlySet<string>
): ReportDrillGroup[] {
  const finest = finestPeriodStep(used)
  return fields.flatMap((field): ReportDrillGroup[] => {
    if (reportStandardFieldOf(field) === "period") {
      const steps =
        finest === undefined
          ? REPORT_PERIOD_STEPS
          : REPORT_PERIOD_STEPS.slice(0, REPORT_PERIOD_STEPS.indexOf(finest))
      return [...steps].reverse().map((step) => ({ field, step }))
    }
    return held.has(field) || used.some((one) => one.field === field)
      ? []
      : [{ field }]
  })
}

/** Чи є що розкладати за цією групою: єдине значення поля нічого не додасть. */
const isLeft = (
  group: ReportDrillGroup,
  used: readonly ReportDrillGroup[],
  held: ReadonlySet<string>
) =>
  groupsLeft([group.field], used, held).some(
    (one) => reportGroupKey(one) === reportGroupKey(group)
  )

/**
 * Порядок стає там, де діє на цей рядок: власний порядок частини спільного не чує,
 * а поля — порядку частини.
 */
function ordered(
  settings: ReportSettings,
  { part, node }: ReportRowPlace,
  order: NonNullable<ReportSettings["order"]>
): ReportSettings {
  const { length } = reportPlace(settings, part, node).at.order
  if (length === 1) return { ...settings, order }
  const inField = (
    nodes: readonly ReportNode[],
    [index, ...rest]: readonly number[]
  ): ReportNode[] =>
    nodes.map((one, i) =>
      i !== index
        ? one
        : rest.length === 0
          ? { ...one, order }
          : { ...one, rows: inField(one.rows!, rest) }
    )
  const parts = settings.parts.map((own, i) =>
    i !== part
      ? own
      : length === 3
        ? { ...own, order }
        : { ...own, rows: inField(own.rows, node) }
  )
  return { ...settings, parts }
}

/** The menu of a cell of the sheet, and the window it opens. */
export function useCellMenu(
  formed: ReportApplied | undefined,
  settings: ReportSettings | undefined,
  context: Pick<
    SheetContext,
    "report" | "catalog" | "options" | "title" | "recordName"
  >,
  look?: ReportLook,
  fixed: NonNullable<ReportSettings["filters"]> = [],
  format?: {
    /** The rules of the whole report behind these numbers. */
    shared: readonly LookRule[]
    /** Adds the rule, or takes the same one away. */
    toggle(this: void, rule: LookRule, at: RulesPlace): void
    /** Opens the settings with a rule about a number. */
    ask(this: void, rule: RuleStart, at: RulesPlace): void
  }
): {
  readonly menuOf: ReportSheetProps["menuOf"]
  readonly window: ReactElement | null
} {
  const { report } = context
  // Новий звіт — із повного дерева чисел: назв частин і вимкнених у них відборів
  // сервер не бачив, і в його зліпку їх немає.
  const applied = useMemo(
    () => formed && settings && { ...formed, settings },
    [formed, settings]
  )
  const name = reportName(report)
  const { message } = useTexts()
  const { locale } = useTextOptions()
  const timezone = useTimeZone()
  const cellText = useCellText()
  const { openReport, openCard } = useNavigation()
  const subject = useDataRuntime()?.subject
  const openByName = useOpenReport()
  const itemsOfApp = useReportItems()?.[report.name]
  const log = useFormCodeLog()
  // Разом із результатом: числа й назви прибраного не вертаються з новим.
  const [asked, setAsked] = useState<{
    press: SheetPress
    applied: typeof applied
    /** Дерево всіх полів: для розшифровки чи для групи. */
    other?: "drill" | "group"
  }>()
  const current = asked?.applied === applied ? asked : undefined
  const drilled = current?.press

  const columns = useMemo(() => actionColumns(context), [context])
  const parts = useMemo(() => {
    const open = openReport(name)
    if (applied === undefined || open === undefined || subject === undefined)
      return undefined
    const start = (settings: ReportSettings) => {
      // Новий звіт виглядає як ці числа. Що стоїть на екрані, каже людина, коли
      // вже вибирала: відбір дії стає поруч, інакше його було б не зняти.
      const held = fixed.map((one) => JSON.stringify(one))
      const had = (applied.settings.filters ?? []).map((one) =>
        JSON.stringify(one)
      )
      const added = (settings.filters ?? [])
        // Закріплене карткою на новій сторінці стає звичайним відбором.
        .filter(
          (one) =>
            !had.includes(JSON.stringify(one)) ||
            held.includes(JSON.stringify(one))
        )
        .flatMap(({ where }) => filterFields(where as Filter))
      const screen = look?.screen && [...new Set([...look.screen, ...added])]
      const seen = screen === undefined ? look : { ...look, screen }
      const choice = { settings, ...(seen === undefined ? {} : { look: seen }) }
      open({ subject, choice, form: true, derived: true })
    }
    return { columns, start }
  }, [applied, columns, fixed, look, name, openReport, subject])

  const fieldOf = useScreenField(report)
  /** Відбори, що їх показують рядки: їх умова клітинки замінює. */
  const shown = useMemo(() => {
    const variant = report.variants.find(
      ({ id }) => id === applied?.settings.variant
    )
    return applied === undefined || variant === undefined
      ? []
      : shownRows(
          report,
          fieldOf,
          variant,
          { settings: applied.settings, look },
          timezone
        ).flatMap(({ isOn, chosen }) => (isOn && chosen ? [chosen.filter] : []))
  }, [applied, look, report, timezone])

  const { nameOf } = groupWords(context)
  const titleOf = (group: ReportDrillGroup) =>
    fieldTitle(context, group, context.options)
  const textOf = (part: ReportKeyPart) => `${titleOf(part)}: ${nameOf(part)}`
  const place = (key: readonly ReportKeyPart[]) => ({
    ...{ applied: applied!, timezone, columns: parts!.columns, key },
    shown,
  })
  /**
   * Місце натиснутого в налаштуваннях: за ним беруть відбори й порядок полів. Назва
   * вищої групи — інший вузол, ніж її рядок, а колонки назва не має.
   */
  const placeAt = ({ part, row, column, path }: SheetPress) => ({
    // Ключ частини — її місце в налаштуваннях.
    ...{ part: Number(part.key), col: part.columns[column ?? -1]?.node ?? [] },
    row:
      column === undefined
        ? row.node.slice(0, reportKeyLevels(path).length)
        : row.node,
  })
  const wayOf = (press: SheetPress) => {
    const { part, row, col } = placeAt(press)
    return [part, row, col] as const
  }
  const heldBy = (press: SheetPress) =>
    reportHeldFields(reportPlace(applied!.settings, ...wayOf(press)).filters)
  const drillBy = (press: SheetPress, group: ReportDrillGroup) =>
    reportDrillSettings({
      ...{ ...place(press.path), ...placeAt(press) },
      measures: report.measures,
      group,
    })
  const drillsOf = (press: SheetPress) =>
    groupsLeft(
      [...parts!.columns.declared.keys()],
      press.path,
      heldBy(press)
    ).filter((group) => {
      const result = drillBy(press, group)
      return "settings" in result && !isBeyondComputed(result.settings)
    })

  const facts = useMemo(() => reportMeasureFacts(report), [report])
  const recorder = standardElementId(report.id, { logicalName: "recorder" })
  /**
   * Чи сервер відмовить цим налаштуванням: той самий суддя, на весь звіт, бо
   * порядок спільний і відмова може стояти в іншій частині.
   */
  const isRefused = (settings: ReportSettings) =>
    isBeyondComputed(settings) ||
    refusedReportSettings(
      settings,
      reportStandardFieldOf,
      columns.has(recorder),
      facts
    ).length > 0
  /** Межу полів із коду судить окрема функція T0, а не та, що вище. */
  const isBeyondComputed = (settings: ReportSettings) =>
    reportComputedBeyond(settings, reportIsComputed(report)).length > 0

  /**
   * Пункт, що відкриває звіт із цими налаштуваннями; без них і з такими, яким
   * сервер відмовить, пункту немає.
   */
  const opening = (
    id: string,
    label: string,
    result: ReportDrillResult
  ): SheetAction[] =>
    "refused" in result || isRefused(result.settings)
      ? []
      : [{ id, label, onSelect: () => parts!.start(result.settings) }]
  const branch = (
    id: string,
    label: string,
    icon: SheetAction["icon"],
    items: SheetAction[]
  ): SheetMenuItem[] =>
    items.length === 0 ? [] : [{ id, label: `${label}`, icon, items }]

  /** Групи, що вже діють у вузлі, у який стане нова. */
  const usedAt = (press: SheetPress) => {
    const { part, row } = placeAt(press)
    const { rows, cols } = applied!.settings.parts[part]!
    const chain =
      reportNodes(rows).find((one) => same(one.node, row))?.chain ?? []
    return [
      ...chain,
      ...reportNodes(cols).map((one) => one.chain.at(-1)!),
    ].flatMap(reportNodeFields)
  }
  /** Поля просто під вузлом: ще одне таке саме нічого не додало б. */
  const insideAt = (press: SheetPress) => {
    const { part, row } = placeAt(press)
    return reportNodes(applied!.settings.parts[part]!.rows)
      .filter(
        (one) =>
          one.node.length === row.length + 1 &&
          same(one.node.slice(0, -1), row) &&
          // Поле разом з іншими — інше групування, ніж воно саме.
          reportNodeFields(one.chain.at(-1)!).length === 1
      )
      .map((one) => reportGroupKey(one.chain.at(-1)!))
  }
  /** Ті самі числа й завтра: період датами, як у розшифровці. */
  const groupBy = (press: SheetPress, group: ReportDrillGroup) => {
    const base = reportCellSettings(place([]))
    const { part, row: node } = placeAt(press)
    return "refused" in base
      ? base
      : reportGroupSettings(
          base.settings,
          group,
          { part, node },
          report.measures
        )
  }

  /** Чому поле з дерева цій дії не підійде; ті самі правила, що в переліку. */
  const otherRefusal = (
    press: SheetPress,
    by: "drill" | "group",
    group: ReportDrillGroup
  ): string | undefined => {
    if (by === "group") {
      const settings = {
        ...applied!.settings,
        parts: withKeys(applied!.settings.parts),
      }
      const { part, row: node } = placeAt(press)
      const key = structureKeyAt(settings.parts, [
        ...["parts", part, "rows"],
        ...reportNodePath(node),
      ])
      const why = fieldRefusal(
        settings,
        key,
        "inside",
        group,
        message,
        context,
        context.options
      )
      if (why !== undefined) return why
      if (insideAt(press).includes(reportGroupKey(group)))
        return message("report.twiceInside")
    }
    const used = by === "drill" ? press.path : usedAt(press)
    if (!isLeft(group, used, heldBy(press))) return message("report.heldField")
    const result = (by === "drill" ? drillBy : groupBy)(press, group)
    if ("refused" in result) return message("report.refused")
    // Відбори клітинки й нова група разом бувають понад межу полів із коду.
    const beyond = computedLimit(
      applied!.settings,
      result.settings,
      group,
      message,
      context,
      context.options
    )
    return (
      beyond ??
      (isRefused(result.settings) ? message("report.refused") : undefined)
    )
  }

  const actionsOf = (press: SheetPress): SheetMenuItem[] => {
    const { path, column, part } = press
    if (parts === undefined || press.cell?.type === "missing") return []
    // Ті самі числа й завтра: період датами, як у розшифровці.
    const base = reportCellSettings(place([]))
    if ("refused" in base) return []
    // Рядок стоїть за всіма своїми полями, тож упорядкувати можна за кожним.
    const orders =
      column === undefined
        ? press.fields.map((i) => ({
            by: path[i]!.field,
            title: titleOf(path[i]!),
          }))
        : [
            {
              by: part.columns[column]!.measure,
              title: part.columns[column]!.title,
            },
          ]
    const { part: own, row: node } = placeAt(press)
    const used = usedAt(press)
    const inside = insideAt(press)
    return [
      ...branch(
        "filter",
        message("report.filterBy"),
        FilterIcon,
        path.flatMap((one, i) => {
          const result = reportCellSettings(place([one]))
          // Та сама умова вже стоїть: новий звіт був би тим самим.
          return "settings" in result && same(result.settings, base.settings)
            ? []
            : opening(`filter:${i}`, textOf(one), result)
        })
      ),
      ...branch(
        "order",
        message("report.orderBy"),
        ArrowUpDown,
        orders.flatMap(({ by, title }, i) =>
          (["desc", "asc"] as const).flatMap((direction) =>
            opening(
              `order:${direction}${i === 0 ? "" : `:${i}`}`,
              `${title} ${message(direction === "asc" ? "report.ascending" : "report.descending")}`,
              {
                settings: ordered(base.settings, { part: own, node }, [
                  { by, direction },
                ]),
              }
            )
          )
        )
      ),
      ...branch("group", message("report.groupBy"), Layers, [
        ...groupsLeft([...parts.columns.declared.keys()], used, heldBy(press))
          .filter((group) => !inside.includes(reportGroupKey(group)))
          .flatMap((group, i) =>
            opening(`group:${i}`, titleOf(group), groupBy(press, group))
          ),
        {
          ...{ id: "group:other", label: message("report.otherField") },
          onSelect: () => setAsked({ press, applied, other: "group" }),
        },
      ]),
    ]
  }

  /** «Оформити»: число — правилом із межею, назва групи — правилом «дорівнює». */
  const stylesOf = (press: SheetPress): SheetMenuItem[] => {
    const { path, column, part, row, fields } = press
    if (
      format === undefined ||
      applied === undefined ||
      press.cell?.type === "missing"
    )
      return []
    const last = path[fields[0] ?? -1]
    const value = column === undefined ? undefined : row.valueAt(column)
    const own = last && columns.get(last.field)
    // Група періоду умови не має: кроку умова не знає.
    const when =
      column !== undefined || own === undefined || last?.step !== undefined
        ? undefined
        : (reportKeyCondition(last!, own) as LookRule["when"] | undefined)
    const here = reportPlace(applied.settings, ...wayOf(press))
    const homes = here.at.format.map((at) => at.slice(0, -2))
    // Діє останнє правило, а своє поля чи таблиці стоїть після спільних: нове стає
    // поруч із ним, інакше натиск нічого не змінив би.
    const nearest: RulesPlace = homes.at(-1) ?? []
    /** Те саме правило знімає натиск там, де воно стоїть, хоч би й у спільних. */
    const homeOf = (rule: LookRule): RulesPlace => {
      const at = here.format
        .map((one) => sameRule(one as LookRule, rule))
        .lastIndexOf(true)
      if (at >= 0) return homes[at]!
      return format.shared.some((one) => sameRule(one, rule)) ? [] : nearest
    }
    return branch(
      "style",
      message("report.styleBy"),
      Palette,
      REPORT_STYLES.flatMap((style) => {
        const onSelect =
          value !== undefined
            ? () =>
                format.ask(
                  { measure: part.columns[column!]!.measure, value, style },
                  nearest
                )
            : when !== undefined
              ? () => format.toggle({ when, style }, homeOf({ when, style }))
              : undefined
        return onSelect === undefined
          ? []
          : [
              {
                ...{ id: `style:${style}`, label: message(STYLE_WORDS[style]) },
                onSelect,
              },
            ]
      })
    )
  }

  /** Пункти застосунку: його помилка не забирає меню платформи. */
  const ownOf = (press: SheetPress): SheetMenuItem[] => {
    if (itemsOfApp === undefined || applied === undefined) return []
    const failed = (error: unknown) =>
      log({ object: name, phase: "report-items", error })
    const { path, column, part, row } = press
    // Лише групи періоду: дні числа не залежать ні від маршруту звіту, ні від
    // того, чи решта ланцюга стає відбором.
    const narrowed = reportCellSettings({
      ...{ applied, timezone, columns },
      key: path.filter(
        ({ field }) => reportStandardFieldOf(field) === "period"
      ),
    })
    const period = (
      "settings" in narrowed ? narrowed.settings : applied.settings
    ).period as ReportCellInfo["period"]
    const measure =
      column === undefined
        ? undefined
        : report.measures.find(({ id }) => id === part.columns[column]!.measure)
    const keys = path.flatMap((one) => {
      const standard = reportStandardFieldOf(one.field)
      if (standard === "period") return []
      const field =
        standard ?? report.fields.find(({ id }) => id === one.field)?.name
      return field === undefined ? [] : [[field, keyOf(one)] as const]
    })
    try {
      const items = itemsOfApp(
        {
          ...{ report: name, measure: measure?.name, period, locale },
          value: column === undefined ? undefined : row.valueAt(column),
          keys: Object.fromEntries(keys),
        },
        { openReport: openByName }
      )
      return items.map(({ id, label, onSelect }, i) => ({
        // З місцем: двоє з одним `id` — різні пункти.
        ...{ id: `app:${i}:${id}`, label },
        onSelect: () => {
          try {
            onSelect()
          } catch (error) {
            failed(error)
          }
        },
      }))
    } catch (error) {
      failed(error)
      return []
    }
  }

  const menuOf = (press: SheetPress): readonly SheetMenuItem[] => {
    const own = ownOf(press)
    const isMissing = press.cell?.type === "missing"
    // Записи, про які клітинка: найглибшого рядка, що його можна відкрити.
    const records = groupWords(context).targetsOf(press.path, press.fields)
    const drills = parts === undefined || isMissing ? [] : drillsOf(press)
    // Кожен пункт розшифровки відмовив би, а чому — людина не знала б.
    const isClosed =
      parts !== undefined &&
      !isMissing &&
      reportIndependentKey(columns, press.path).some(
        ({ value }) => value.type === "noAccess"
      )
    const main: SheetMenuItem[] = [
      ...(isClosed
        ? [
            {
              ...{ id: "drill", label: message("report.drill") },
              ...{ icon: ChartColumn, disabled: true },
              note: message("report.drillNoAccess"),
              onSelect: () => {},
            },
          ]
        : []),
      ...(drills.length === 0
        ? []
        : [
            {
              ...{ id: "drill", label: message("report.drill") },
              icon: ChartColumn,
              onSelect: () => setAsked({ press, applied }),
            },
          ]),
      ...records.map(({ object, key, label }, i) => ({
        id: i === 0 ? "open" : `open:${i}`,
        label: `${message("report.openRecord")}: ${label}`,
        icon: SquareArrowOutUpRight,
        onSelect: () => openCard(object, key),
      })),
    ]
    const groups = [
      own,
      main,
      [...actionsOf(press), ...stylesOf(press)],
    ].filter((items) => items.length > 0)
    return groups.flatMap((items, g) =>
      items.map((item, i) =>
        g > 0 && i === 0 ? { ...item, starts: true } : item
      )
    )
  }

  const window =
    drilled === undefined || parts === undefined
      ? null
      : current?.other !== undefined
        ? createElement(OtherField, {
            entry: report,
            title: message(
              current.other === "drill" ? "report.drillTitle" : "report.groupBy"
            ),
            refusalOf: (group) => otherRefusal(drilled, current.other!, group),
            onTake(group) {
              const by = current.other === "drill" ? drillBy : groupBy
              const result = by(drilled, group)
              setAsked(undefined)
              if ("settings" in result) parts.start(result.settings)
            },
            onClose: () => setAsked(undefined),
          })
        : createElement(DrillWindow, {
            about:
              drilled.column === undefined || drilled.cell === undefined
                ? undefined
                : `${columnTitle(drilled.part.columns[drilled.column]!)}: ${cellText(drilled.cell)}`,
            filters: reportIndependentKey(columns, drilled.path).map(textOf),
            options: drillsOf(drilled).map((group) => ({
              title: titleOf(group),
              open: () => {
                const result = drillBy(drilled, group)
                setAsked(undefined)
                if ("settings" in result) parts.start(result.settings)
              },
            })),
            onOther: () =>
              setAsked({ press: drilled, applied, other: "drill" }),
            onClose: () => setAsked(undefined),
          })
  return { menuOf, window }
}

/** Вибір поля розшифровки: число, відбори, які стануть, і поля. */
function DrillWindow(props: {
  about: string | undefined
  filters: readonly string[]
  options: readonly { readonly title: string; open(): void }[]
  /** Вибір з усіх полів, також через посилання, — останнім рядком. */
  onOther(): void
  onClose(): void
}): ReactElement {
  const { about, filters, options, onOther, onClose } = props
  const { message } = useTexts()
  return createElement(
    Dialog,
    { label: message("report.drillTitle"), onClose },
    createElement(
      "div",
      { className: "simetra-drill", "data-region": "report-drill" },
      createElement("h2", null, message("report.drillTitle")),
      about === undefined ? null : createElement("p", null, about),
      createElement(
        "p",
        null,
        filters.length === 0
          ? message("report.drillNoFilters")
          : `${message("report.drillFilters")} ${filters.join("; ")}`
      ),
      createElement(
        "ul",
        null,
        [
          ...options.map((one) => ({ ...one, key: `field ${one.title}` })),
          {
            ...{ title: message("report.otherField"), key: "other" },
            open: onOther,
          },
        ].map(({ title, key, open }) =>
          createElement(
            "li",
            { key },
            createElement(
              "button",
              {
                ...{ type: "button", onClick: open },
                className: "simetra-select__item simetra-menu__item",
              },
              title
            )
          )
        )
      )
    )
  )
}
