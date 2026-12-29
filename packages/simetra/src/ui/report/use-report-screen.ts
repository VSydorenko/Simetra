import {
  createElement,
  Fragment,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react"
import {
  useCan,
  useReport,
  type ReportChoice,
  type ReportStart,
  type UseReportResult,
} from "simetra/data/react"
import {
  canonicalReportChoice,
  canonicalReportSettings,
  reportName,
  fittingReportLook,
  reportLookOf,
  reportStartSettings,
  type CatalogEntryReport,
  type ReportLook,
} from "simetra/model"
import { useCatalogIndex, useCatalogReport } from "../catalog"
import { useTextOptions, useTexts } from "../messages"
import { fieldTitle, reportColumns } from "./report-fields"
import {
  useOpeningVariant,
  useOwnVariants,
  type OwnVariantLoss,
  type OwnVariants,
} from "./own-variants"
import { isChanged, ownLook, withoutFilter } from "./screen-filters"
import {
  sameRule,
  hasSamePlace,
  setRule,
  withRule,
  withRulesIn,
  type RulesPlace,
  type LookRule,
  type SettingsDraft,
} from "./settings/settings-draft"
import type { SettingsStart } from "./settings/settings-window"

type Variant = CatalogEntryReport["variants"][number]
type ReportFilter = NonNullable<ReportStart["fixed"]>[number]

export interface ReportScreenOptions extends ReportStart {
  /** The logical name of the report, `"Report.<name>"`. */
  report: string
  /**
   * Which one of the open ones it is: each has its own settings and numbers, and
   * they outlive the screen. `initial` is only for a new one, and another `fixed`
   * is another report. Give the screen of another instance another React
   * `key`: two of them in one component would share the order of their savings.
   * Default one for the report. `null` — the place does not
   * know it yet: the report shows its first variant and cannot be formed.
   */
  instance?: string | null
  /** Beside each fixed filter: where it comes from, such as «from the card». */
  fixedNote?: string | undefined
  /**
   * The report forms itself once, when it is shown for the first time and the
   * person may use it. Numbers removed with a right or to free the memory do not
   * come back by themselves. A report waiting for the person
   * (`stuck`, `isEmpty` of `useReport`) does not form itself.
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
  /** The place told which report it is, and what it starts with is known. */
  readonly isReady: boolean
  /** The variant the settings started from; a saved one in the same shape. */
  readonly variant: Variant
  /** The rows of the list of variants; «Changed» stands first when there is one. */
  readonly variants: readonly {
    readonly value: string
    readonly label: string
    /** The title of the group: the saved variants of the person stand apart. */
    readonly group?: string | undefined
  }[]
  /** The `value` of the chosen row. */
  readonly current: string
  /** Chooses a variant by its row and forms the report. */
  chooseVariant(value: string | null): void
  /** The saved variants of the person: `ReportMore` offers what they can do. */
  readonly own: OwnVariants
  /** Why the default variant of the person did not open. */
  readonly openingLoss: OwnVariantLoss | undefined
  /** Reads the saved variants while it is drawn; `ReportFrame` draws it. */
  readonly probe: ReactElement
  /** Forms the report; an unfinished date of the period holds it back. */
  form(): void
  /**
   * The report waits for the person (`stuck`, `isEmpty` of `useReport`) and is
   * not formed: the `id` of the text of `ReportNotes` that says why.
   */
  readonly stoppedBy: string | undefined
  /**
   * One more rule for the numbers on the screen, seen at once: the same one again
   * is taken away, another style of the same condition takes its place. The
   * numbers are not formed anew. `at` — the table or the field of the numbers that
   * keeps the rule; `[]` — the whole report.
   */
  toggleRule(rule: LookRule, at: RulesPlace): void
  /** The settings window: `ReportFrame` draws it. */
  readonly settings: {
    readonly isOpen: boolean
    readonly start: SettingsStart | undefined
    /** `start` — what an action on a cell opens it with. */
    open(this: void, start?: SettingsStart): void
    close(this: void): void
  }
  /** Takes what the settings window has made and forms the report. */
  apply(draft: SettingsDraft): ReportChoice
  /**
   * Takes away a filter the report cannot take any more, a member of `stuck` of
   * `useReport`, from the place where it stands, and forms the report.
   */
  dropFilter(filter: ReportFilter): void
  /** The title of a field or a measure by its id, also of one that is gone. */
  nameOf(id: string): string | undefined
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
  const { instance = ONLY_ONE, initial, auto = false } = options
  const { fixedNote } = options
  const { entry } = useCatalogReport(options.report)
  const { message, title } = useTexts()
  const texts = useTextOptions()
  const catalog = useCatalogIndex()
  const columns = useMemo(
    () => reportColumns({ report: entry, catalog }),
    [entry, catalog]
  )
  // Числа приходять з одним іменем поля; відбір місця рівняють із ними текстом.
  const fixed = useMemo(
    () =>
      canonicalReportSettings(entry, {
        ...{ filters: options.fixed, parts: [] },
      }).filters ?? NONE,
    [entry, options.fixed]
  )
  const opening = useOpeningVariant(
    { entry, columns, fixed },
    instance,
    initial === undefined
  )
  const report = useReport(entry, opening.isReady ? instance! : undefined, {
    // Дане місцем — раніше: воно вже чиєсь вибране.
    initial: initial ?? opening.initial,
    fixed,
  })
  const {
    settings,
    off,
    own: ownVariant,
    status,
    isNew,
    form: formNow,
  } = report
  // Збережене на пристрої пережило б поле чи показник, якого звіт уже не має.
  const fit = useMemo(
    () => (look: ReportLook | undefined) =>
      look && fittingReportLook(entry, columns, look),
    [entry, columns]
  )
  const look = useMemo(() => fit(report.look), [fit, report.look])
  const choice = useMemo(
    (): ReportChoice => ({
      ...{ settings, off },
      ...(look === undefined ? {} : { look }),
      ...(ownVariant === undefined ? {} : { own: ownVariant }),
    }),
    [settings, off, look, ownVariant]
  )
  const right = useCan("use", options.report)
  const canForm = right === "allowed" || right === "server-decides"
  const mayForm = auto && opening.isReady && canForm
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
  const [asked, setAsked] = useState<SettingsStart>()
  const place = options.settingsPlace ?? {
    isOpen: isOwnOpen,
    onOpen: () => setOwnOpen(true),
    onClose: () => setOwnOpen(false),
  }
  // Правило з меню несе число: без права на числа не лишається й воно.
  const isStale = asked !== undefined && report.result === undefined
  const isOpen = place.isOpen && !isStale
  useEffect(() => {
    if (place.isOpen && isStale) place.onClose()
  }, [place.isOpen, isStale])
  // «Вперед» відкриває вікно ще раз, але вже без правила з давнього меню.
  useEffect(() => {
    if (!place.isOpen) setAsked(undefined)
  }, [place.isOpen])
  const path = `catalog.${reportName(entry)}`
  const titleOf: ReportScreen["titleOf"] = (one) =>
    title(`${path}.${one.name}`, one.title, one.name)
  const declared = entry.variants.find(({ id }) => id === settings.variant)!
  const nameNow = (id: string): string | undefined => {
    const measure = entry.measures.find((one) => one.id === id)
    if (measure !== undefined) return titleOf(measure)
    return columns.has(id)
      ? fieldTitle({ report: entry, catalog }, { field: id }, texts)
      : undefined
  }
  const { own, variant, probe } = useOwnVariants({
    ...{ instance, entry, columns, choice, declared, nameOf: nameNow },
    isDateReady: () => ready.current,
    take(next, how) {
      // Дата, набрана для попереднього варіанта, у полі не лишається; той самий
      // варіант її не забирає.
      if (how === "opened") setChoices((times) => times + 1)
      report.choose(next)
      if (how === "opened") formNow()
      if (how === "again") form()
    },
    release: () => {
      const left = ownLook(
        entry,
        declared,
        reportLookOf(declared, look),
        choice
      )
      return { settings, off, ...(left && { look: left }) }
    },
  })
  /** Вигляд, який лишити: у свого варіанта — повний, інакше лише змінене. */
  const lookOf = (
    whole: ReportLook,
    of: Pick<ReportChoice, "settings" | "off">
  ) =>
    ownVariant === undefined
      ? ownLook(entry, variant, whole, of)
      : reportLookOf(variant, whole)
  const changed = isChanged(entry, variant, choice)
  // Вигляд — того варіанта, з якого числа сформовано, а не вибраного зараз:
  // інакше під старими числами стояла б чужа шапка.
  const { result, resultLook, resultOwn, resultSettings } = report
  const formed = entry.variants.find(
    ({ id }) => id === result?.applied.settings.variant
  )
  const seen = useMemo(
    () => reportLookOf(formed ?? variant, fit(resultLook)),
    [formed, variant, fit, resultLook]
  )
  /** Числа іншого варіанта: вибраного зараз правило не стосується. */
  const isOfChosen = () =>
    resultOwn === ownVariant?.id &&
    (ownVariant !== undefined || formed === variant)
  const noteId = useId()
  const current = changed ? CHANGED : (ownVariant?.id ?? variant.id)
  return {
    ...{ entry, report, choice, fixed, variant, current, choices, own },
    ...{
      isReady: opening.isReady,
      openingLoss: own.hasChosen ? undefined : opening.loss,
    },
    probe: createElement(Fragment, null, opening.probe, probe),
    stoppedBy: report.stuck.length > 0 || report.isEmpty ? noteId : undefined,
    nameOf: (id) => nameNow(id) ?? own.names[id],
    ...{ form, titleOf, fixedNote, resultLook: seen },
    name: title(path, entry.title, entry.name),
    variants: [
      ...(changed
        ? [{ value: CHANGED, label: message("report.changedVariant") }]
        : []),
      ...entry.variants.map((one) => ({ value: one.id, label: titleOf(one) })),
      ...own.items.map(({ id, name }) => ({
        ...{ value: id, label: name, group: message("report.ownVariants") },
      })),
    ],
    chooseVariant(value) {
      // Натиск на чинний теж останній: відкриття, що в дорозі, вже не потрібне.
      if (value === current) return own.cancelOpening()
      const saved = own.items.find(({ id }) => id === value)
      if (saved !== undefined) return own.open(saved.id, saved.name)
      const found = entry.variants.find(({ id }) => id === value)
      if (found === undefined) return
      own.leave()
      const settled = reportStartSettings(found)
      if (found === variant) {
        // Той самий варіант лишає змінений період: це вибір людини, і варіанта
        // він не змінював.
        report.choose({ settings: { ...settled, period: settings.period } })
        form()
        return
      }
      // Дата, набрана для попереднього варіанта, у полі не лишається: з рівним
      // періодом пікер сам її не скинув би.
      setChoices((times) => times + 1)
      report.choose({ settings: settled })
      formNow()
    },
    settings: {
      ...{ isOpen, start: asked },
      open(next) {
        // Вікно міняє вибране: місця, якого в ньому вже немає, не знайти.
        const isThere =
          next !== undefined &&
          isOfChosen() &&
          resultSettings !== undefined &&
          hasSamePlace(resultSettings, settings, next.at)
        setAsked(next && (isThere ? next : { ...next, at: [] }))
        place.onOpen()
      },
      close: place.onClose,
    },
    toggleRule(rule, at) {
      if (at.length > 0 && resultSettings !== undefined) {
        let isOn = false
        const shown = withRulesIn(resultSettings, at, (rules) => {
          const next = withRule(rules, rule)
          isOn = next.some((one) => sameRule(one, rule))
          return next
        })
        report.restyle(resultLook, shown)
        if (!isOfChosen() || !hasSamePlace(resultSettings, settings, at)) return
        return report.choose({
          ...choice,
          settings: withRulesIn(settings, at, (rules) =>
            setRule(rules, rule, isOn)
          ),
        })
      }
      // Людина оформлює те, що бачить, а не вибране зараз: числа могли бути
      // сформовані інакше.
      const format = withRule(seen.format, rule)
      const isOn = format.some((one) => sameRule(one, rule))
      report.restyle(
        resultOwn === undefined
          ? ownLook(
              entry,
              formed ?? variant,
              { ...fit(resultLook), format },
              { settings: result?.applied.settings ?? settings }
            )
          : { ...seen, format }
      )
      if (!isOfChosen()) return
      const { format: chosen } = reportLookOf(variant, look)
      const next = lookOf(
        { ...look, format: setRule(chosen, rule, isOn) },
        choice
      )
      // `restyle` уже показав його: вибране лише не розходиться з показаним.
      report.choose({ settings, off, look: next, own: ownVariant })
    },
    apply(draft) {
      const {
        settings: next,
        off: aside,
        look: whole,
      } = canonicalReportChoice(entry, draft)
      // Чого людина на екрані не міняла, те й далі каже варіант.
      const kept = lookOf(whole, { settings: next, off: aside })
      // Дата, недописана на екрані, вже не чинна: період каже вікно.
      ready.current = true
      setChoices((times) => times + 1)
      const applied: ReportChoice = {
        ...{ settings: next, off: aside, own: ownVariant },
        ...(kept === undefined ? {} : { look: kept }),
      }
      report.choose(applied)
      formNow()
      return applied
    },
    dropFilter(filter) {
      // Той самий відбір може стояти в кількох місцях, і не в кожному він спиняє
      // звіт, тож знімають його за місцем, а не за змістом.
      const at = report.stuckAt[report.stuck.indexOf(filter)]
      if (at === undefined) return
      report.choose({ ...choice, settings: withoutFilter(settings, at) })
      form()
    },
    periodReady(is) {
      ready.current = is
    },
  }
}
