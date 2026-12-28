import { useEffect, useMemo, useRef, useState } from "react"
import {
  useCan,
  useReport,
  type ReportChoice,
  type ReportStart,
  type UseReportResult,
} from "simetra/data/react"
import {
  reportName,
  fittingReportLook,
  reportLookOf,
  reportSettingsFit,
  reportVariantSettings,
  type CatalogEntryReport,
  type ReportLook,
} from "simetra/model"
import { useCatalogIndex, useCatalogReport } from "../catalog"
import { useTexts } from "../messages"
import { reportColumns } from "./report-fields"
import { isChanged, ownLook, screenOf } from "./screen-filters"
import {
  sameRule,
  setRule,
  withRule,
  type LookRule,
  type SettingsDraft,
} from "./settings/settings-draft"
import type { SettingsStart } from "./settings/settings-window"

type Variant = CatalogEntryReport["variants"][number]

export interface ReportScreenOptions extends ReportStart {
  /** The logical name of the report, `"Report.<name>"`. */
  report: string
  /**
   * Which one of the open ones it is: each has its own settings and numbers, and
   * they outlive the screen. `initial` is only for a new one, and another `fixed`
   * is another report. Default one for the report. `null` — the place does not
   * know it yet: the report shows its first variant and cannot be formed.
   */
  instance?: string | null
  /** Beside each fixed filter: where it comes from, such as «from the card». */
  fixedNote?: string | undefined
  /**
   * The report forms itself once, when it is shown for the first time and the
   * person may use it. Numbers removed with a right or to free the memory do not
   * come back by themselves. A report that has not what `initial` names does not
   * form itself: its first variant is not what was asked for.
   */
  auto?: boolean
  /** Where the settings window stands; without it the screen keeps that itself. */
  settingsPlace?: ReportSettingsPlace | undefined
}

/**
 * The place of the settings window in the history of the page, so that «Back»
 * closes the window and not the report.
 */
export interface ReportSettingsPlace {
  readonly isOpen: boolean
  onOpen(this: void): void
  /** Closes the window at once: it has asked about the changes before. */
  onClose(this: void): void
}

/** One open report on the screen: give it to the parts of `simetra/ui`. */
export interface ReportScreen {
  readonly entry: CatalogEntryReport
  /** The title of the report in the interface language. */
  readonly name: string
  readonly report: UseReportResult
  /** What is chosen: the settings, the filters switched off and the own look. */
  readonly choice: ReportChoice
  /** The whole look of the numbers on the screen. */
  readonly resultLook: Required<ReportLook>
  readonly fixed: NonNullable<ReportStart["fixed"]>
  readonly fixedNote: string | undefined
  /** The report has not what `initial` named and shows its first variant. */
  readonly isOutdated: boolean
  /** The variant the settings started from. */
  readonly variant: Variant
  /** The rows of the list of variants; «Changed» stands first when there is one. */
  readonly variants: readonly {
    readonly value: string
    readonly label: string
  }[]
  /** The `value` of the chosen row. */
  readonly current: string
  /** Chooses a variant by its row and forms the report. */
  chooseVariant(value: string | null): void
  /** Forms the report; an unfinished date of the period holds it back. */
  form(): void
  /**
   * One more rule for the numbers on the screen, seen at once: the same one again
   * is taken away, another style of the same condition takes its place. The
   * numbers are not formed anew.
   */
  toggleRule(rule: LookRule): void
  /** The settings window: `ReportFrame` draws it. */
  readonly settings: {
    readonly isOpen: boolean
    readonly start: SettingsStart | undefined
    /** `start` — what an action on a cell opens it with. */
    open(this: void, start?: SettingsStart): void
    close(this: void): void
  }
  /** Takes what the settings window has made and forms the report. */
  apply(draft: SettingsDraft): void
  /** Tells whether the period on the screen can be used. */
  periodReady(is: boolean): void
  /** Another variant was chosen this many times: an unfinished date is dropped. */
  readonly choices: number
  /** The title of a field, a measure or a variant in the interface language. */
  titleOf(element: Pick<Variant, "name" | "title">): string
}

const ONLY_ONE = "main"
/** Рядок «Змінений» переліку варіантів; `id` варіанта — UUID. */
const CHANGED = "changed"
const NONE: ReportScreen["fixed"] = []

/**
 * An open report for a screen of an application: draw it with `ReportFrame`,
 * `ReportBar`, `ReportMore`, `ReportQuick` and `ReportNumbers`; `ReportHost` is made of the same.
 */
export function useReportScreen(options: ReportScreenOptions): ReportScreen {
  const { instance = ONLY_ONE, initial, fixed = NONE, auto = false } = options
  const { fixedNote } = options
  const { entry } = useCatalogReport(options.report)
  const { message, title } = useTexts()
  const report = useReport(entry, instance ?? undefined, { initial, fixed })
  const { settings, off, status, isNew, form: formNow } = report
  const catalog = useCatalogIndex()
  // Збережене на пристрої пережило б поле чи показник, якого звіт уже не має.
  const fit = useMemo(() => {
    const columns = reportColumns({ report: entry, catalog })
    return (look: ReportLook | undefined) =>
      look && fittingReportLook(entry, columns, look)
  }, [entry, catalog])
  const look = useMemo(() => fit(report.look), [fit, report.look])
  const choice = useMemo(
    (): ReportChoice => ({
      ...{ settings, off },
      ...(look === undefined ? {} : { look }),
    }),
    [settings, off, look]
  )
  const right = useCan("use", options.report)
  const canForm = right === "allowed" || right === "server-decides"
  // За першим кадром екземпляра: далі місце каже вже збережений перший варіант.
  const judged = useRef<{ of: string; isOutdated: boolean }>(undefined)
  if (instance !== null && judged.current?.of !== instance)
    judged.current = {
      of: instance,
      isOutdated:
        initial !== undefined && !reportSettingsFit(entry, initial.settings),
    }
  const isOutdated = judged.current?.isOutdated === true
  const mayForm = auto && !isOutdated && instance !== null && canForm
  useEffect(() => {
    if (mayForm && isNew && status === "idle") formNow()
  }, [mayForm, isNew, status, formNow])

  // Набрана, а ще не віддана дата: звіт пішов би зі старим періодом.
  const ready = useRef(true)
  const [choices, setChoices] = useState(0)
  const form = () => {
    if (ready.current) formNow()
  }
  const [isOwnOpen, setOwnOpen] = useState(false)
  const [asked, setAsked] = useState<{ start: SettingsStart; of: unknown }>()
  const place = options.settingsPlace ?? {
    isOpen: isOwnOpen,
    onOpen: () => setOwnOpen(true),
    onClose: () => setOwnOpen(false),
  }
  // Правило з меню несе число: без права на числа не лишається й воно.
  const isStale = asked !== undefined && asked.of !== report.result
  const isOpen = place.isOpen && !isStale
  useEffect(() => {
    if (place.isOpen && isStale) place.onClose()
  }, [place.isOpen, isStale])
  const path = `catalog.${reportName(entry)}`
  const titleOf: ReportScreen["titleOf"] = (one) =>
    title(`${path}.${one.name}`, one.title, one.name)
  const variant = entry.variants.find(({ id }) => id === settings.variant)!
  const changed = isChanged(variant, choice)
  // Вигляд — того варіанта, з якого числа сформовано, а не вибраного зараз:
  // інакше під старими числами стояла б чужа шапка.
  const { result, resultLook } = report
  const formed = entry.variants.find(
    ({ id }) => id === result?.applied.settings.variant
  )
  const seen = useMemo(
    () => reportLookOf(formed ?? variant, fit(resultLook)),
    [formed, variant, fit, resultLook]
  )
  const current = changed ? CHANGED : variant.id
  return {
    ...{ entry, report, choice, fixed, isOutdated, variant, current, choices },
    ...{ form, titleOf, fixedNote, resultLook: seen },
    name: title(path, entry.title, entry.name),
    variants: [
      ...(changed
        ? [{ value: CHANGED, label: message("report.changedVariant") }]
        : []),
      ...entry.variants.map((one) => ({ value: one.id, label: titleOf(one) })),
    ],
    chooseVariant(value) {
      if (value === current) return
      const found = entry.variants.find(({ id }) => id === value)
      if (found === undefined) return
      const own = reportVariantSettings(found)
      if (found === variant) {
        // Той самий варіант лишає змінений період: це вибір людини, і варіанта
        // він не змінював.
        report.choose({ settings: { ...own, period: settings.period } })
        form()
        return
      }
      // Дата, набрана для попереднього варіанта, у полі не лишається: з рівним
      // періодом пікер сам її не скинув би.
      setChoices((times) => times + 1)
      report.choose({ settings: own })
      formNow()
    },
    settings: {
      ...{ isOpen, start: asked?.start },
      open(next) {
        setAsked(next && { start: next, of: report.result })
        place.onOpen()
      },
      close: place.onClose,
    },
    toggleRule(rule) {
      // Людина оформлює те, що бачить, а не вибране зараз: числа могли бути
      // сформовані інакше.
      const format = withRule(seen.format, rule)
      const isOn = format.some((one) => sameRule(one, rule))
      report.restyle(ownLook(formed ?? variant, { ...fit(resultLook), format }))
      if (formed !== variant) return
      const own = ownLook(variant, {
        ...look,
        format: setRule(reportLookOf(variant, look).format, rule, isOn),
      })
      // `restyle` уже показав його: вибране лише не розходиться з показаним.
      report.choose({ settings, off, ...(own && { look: own }) })
    },
    apply({ settings: next, off: aside, look: whole }) {
      // Чого людина на екрані не міняла, те й далі каже варіант.
      const usual = screenOf(variant, {
        ...{ settings: next, off: aside, look: { ...look, format: [] } },
      })
      const isOwn =
        look?.screen !== undefined ||
        JSON.stringify(usual) !== JSON.stringify(whole.screen)
      const { screen, ...rest } = whole
      const own = ownLook(variant, isOwn ? { ...rest, screen } : rest)
      // Дата, недописана на екрані, вже не чинна: період каже вікно.
      setChoices((times) => times + 1)
      report.choose({
        ...{ settings: next, off: aside },
        ...(own === undefined ? {} : { look: own }),
      })
      formNow()
    },
    periodReady(is) {
      ready.current = is
    },
  }
}
