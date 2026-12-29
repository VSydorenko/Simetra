import {
  CommandFailure,
  canonicalReportChoice,
  canonicalReportSettings,
  fittingReportChoice,
  reportRequestSettings,
  reportStartSettings,
  type CatalogEntryReport,
  type CommandError,
  type FittingReportChoice,
  type ReportColumns,
  type ReportLook,
  type ReportOwnVariant,
  type ReportRequestSettings,
  type ReportResult,
  type ReportSettings,
} from "simetra/model"
import type { CoreSession } from "./core"

/*
 * Результати звітів одного рантайму (спека звітів §5.6): останній на екземпляр
 * звіту, бо той самий звіт відкривають кілька разів з різними налаштуваннями. Він
 * живе тут, а не в екрані, щоб «Назад» повертало числа; тому й втрату права
 * слухає сховище, а не екран: поки людина на іншій сторінці, екрана немає, а
 * числа вже чужі. Окремого рядка в підсумку не сховати, тож результат
 * прибирається цілком (`rights-loss.ts`), і перечитує його лише людина.
 */

/**
 * - `idle` — nothing was formed;
 * - `running` — a request is in flight; `result` is the one before it;
 * - `ready` — `result` was formed with `settings`;
 * - `settings-changed` — `result` was formed with other settings;
 * - `failed` — the last forming was refused, see `error`; `result` is the one
 *   before it, and there is none when the refusal says it may not be shown;
 * - `cleared` — the rights changed or the session ended, `result` is gone;
 * - `released` — `result` is gone to free the memory: newer reports took its place.
 */
export type ReportStatus =
  | "idle"
  | "running"
  | "ready"
  | "settings-changed"
  | "failed"
  | "cleared"
  | "released"

type ReportFilters = NonNullable<ReportSettings["filters"]>

/** What the person chose in one open report. */
export interface ReportChoice {
  /** What the next forming asks for; the first declared variant at the start. */
  readonly settings: ReportSettings
  /**
   * The filters that are switched off: kept so that a switch gives them back, and
   * never sent. None of them stands in `settings` too.
   */
  readonly off?: ReportFilters | undefined
  /**
   * The parts of the look the person changed, the whole look with `own`; never
   * sent.
   */
  readonly look?: ReportLook | undefined
  /**
   * The saved variant of the person the choice stands on, until another one is
   * chosen. `base` came with the body the person saw: the saving takes it, and a
   * change made elsewhere since is a conflict.
   */
  readonly own?: ReportOwnVariant | undefined
}

/** What a new open report starts with. */
export interface ReportStart {
  /**
   * The first variant without it. What the report no longer has falls away and
   * is named in `gone`.
   */
  readonly initial?: ReportChoice | undefined
  /**
   * The filters of the place the report stands in, such as the record of a card.
   * Every request carries them beside the chosen ones; the person cannot take
   * them off. Not a boundary of rights: the server judges those.
   */
  readonly fixed?: ReportFilters | undefined
}

export interface ReportSnapshot
  extends
    ReportChoice,
    // Чому `form` нічого не робить: рішення за людиною.
    Pick<FittingReportChoice, "stuck" | "stuckAt" | "isEmpty"> {
  /** The ids of what the report no longer had when it was opened. */
  readonly gone: readonly string[]
  readonly status: ReportStatus
  readonly result: ReportResult | undefined
  /**
   * What `result` was formed with, the fixed filters among them: as in its
   * `applied.settings`, and with what no request carries — `title` of the parts,
   * `off` and `format` of the parts and of the fields. A report made from these
   * numbers starts with it.
   */
  readonly resultSettings: ReportSettings | undefined
  /**
   * What the person changed in the look of `result`. A look chosen for the
   * settings of `result` is seen at once, one for other settings waits for them.
   */
  readonly resultLook: ReportLook | undefined
  /** The `id` of the saved variant `result` was formed on. */
  readonly resultOwn: string | undefined
  /**
   * No forming has ended yet, with numbers or with a refusal: only such a report
   * may form itself. A cancelled one does not count.
   */
  readonly isNew: boolean
  /** Only with `failed`. */
  readonly error: CommandError | undefined
}

export interface ReportHandle {
  getSnapshot(): ReportSnapshot
  /** The last unsubscribe cancels the request in flight; the result stays. */
  subscribe(listener: () => void): () => void
  /** Changes what is chosen and sends nothing. */
  choose(choice: ReportChoice): void
  /**
   * Changes the look of the numbers there are, whatever is chosen now. `settings` —
   * `resultSettings` with other rules of a table or of a field: other settings would
   * not be those of the numbers.
   */
  restyle(look: ReportLook | undefined, settings?: ReportSettings): void
  /**
   * Forms the report with the current settings; cancels the previous request.
   * Nothing happens while `stuck` or `isEmpty` waits for the person.
   */
  form(): void
  /**
   * What the screen keeps beside the numbers, such as its collapsed groups. It
   * goes with them: the keys of the groups are keys of records.
   */
  readonly kept: unknown
  /** Keeps it; nobody is told. Without numbers there is nothing to keep. */
  keep(value: unknown): void
}

/** Sends one request; rejects with a `CommandFailure`. */
export type ReportPort = (
  report: CatalogEntryReport,
  settings: ReportRequestSettings,
  options: { readonly signal: AbortSignal }
) => Promise<ReportResult>

export interface ReportStoreDeps {
  readonly core: Pick<
    CoreSession,
    "rightsLosses" | "readEpoch" | "preloadRights"
  >
  readonly port: ReportPort
  /** The logical names of the registers the report reads. */
  registersOf(report: CatalogEntryReport): readonly string[]
  /** The columns behind the fields of the report, of `reportFields`. */
  columnsOf(report: CatalogEntryReport): ReportColumns
  readonly timeoutMs: number
}

export interface ReportStore {
  /**
   * The open `instance` of the report: its settings, request and result are its
   * own. The same report, `instance` and `fixed` give the same handle: a name made
   * up in an address never meets the report of a card. `initial` is only for a new
   * one.
   */
  report(
    entry: CatalogEntryReport,
    instance: string,
    start?: ReportStart
  ): ReportHandle
  /** Whether that instance is open already, with what the person chose in it. */
  has(report: string, instance: string, fixed?: ReportFilters): boolean
  /** The user closed the instance without `fixed`: its request is cancelled and its numbers are gone. */
  close(report: string, instance: string): void
}

const NOTHING: readonly string[] = []

/** Скільки екземплярів тримають числа: у кожному може бути десять тисяч рядків. */
const RESULTS_KEPT = 5

/** Екземпляр очима сховища. */
interface Instance {
  readonly handle: ReportHandle
  /** Є що прибирати, і ніхто на нього не дивиться. */
  isIdleHolder(): boolean
  holds(): boolean
  release(): void
  close(): void
}

/**
 * Відмови, після яких не можна показувати й старі числа: сервер каже, що права
 * чи сесії вже немає, раніше за новий знімок прав, або форма результату інша.
 */
const VOIDS_RESULT: ReadonlySet<string> = new Set([
  "command.forbidden",
  "command.unauthenticated",
  "command.stale-client",
])

interface Formed {
  readonly value: ReportResult
  /** З чим сформовано, текстом: стан `settings-changed` — це порівняння. */
  readonly settings: string
  /** З чим сформовано, разом із тим, що в запит не йде. */
  readonly asked: ReportSettings
  readonly start: number
  readonly look: ReportLook | undefined
  readonly own: string | undefined
}

export function createReportStore(deps: ReportStoreDeps): ReportStore {
  // За чергою використання: щойно показаний чи сформований — останній.
  const instances = new Map<string, Instance>()
  // Закріплений відбір — частина тотожності: інакше екземпляр без нього, названий
  // так само, дав би картці числа всіх записів.
  const keyOf = (report: string, instance: string, fixed: ReportFilters = []) =>
    JSON.stringify([report, instance, fixed])
  const used = (key: string) => {
    const instance = instances.get(key)
    if (instance === undefined) return
    instances.delete(key)
    instances.set(key, instance)
    let extra =
      [...instances.values()].filter((one) => one.holds()).length - RESULTS_KEPT
    for (const one of [...instances.values()]) {
      if (extra <= 0) return
      if (!one.isIdleHolder()) continue
      one.release()
      extra--
    }
  }
  return {
    report(entry, instance, start = {}) {
      const key = keyOf(entry.id, instance, start.fixed)
      let found = instances.get(key)
      if (found === undefined) {
        found = createInstance(entry, start, deps, () => used(key))
        instances.set(key, found)
      }
      return found.handle
    },
    has: (report, instance, fixed) =>
      instances.has(keyOf(report, instance, fixed)),
    close(report, instance) {
      const key = keyOf(report, instance)
      const found = instances.get(key)
      instances.delete(key)
      found?.close()
    },
  }
}

/** Те, що міняє числа: назва, вимкнене й оформлення нового формування не просять. */
const textOf = (settings: ReportSettings) =>
  JSON.stringify(reportRequestSettings(settings))

const withFixed = (
  settings: ReportSettings,
  fixed: ReportFilters
): ReportSettings =>
  fixed.length === 0
    ? settings
    : { ...settings, filters: [...fixed, ...(settings.filters ?? [])] }

function createInstance(
  entry: CatalogEntryReport,
  start: ReportStart,
  { core, port, registersOf, columnsOf, timeoutMs }: ReportStoreDeps,
  onUse: () => void
): Instance {
  const { rightsLosses } = core
  const registers = registersOf(entry)
  const listeners = new Set<{ readonly hear: () => void }>()
  // Відбори місця — теж налаштування: поле в них зветься так само.
  const { filters: fixed = [] } = canonicalReportSettings(entry, {
    ...{ filters: start.fixed, parts: [] },
  })
  const columns = columnsOf(entry)
  // Збережене на пристрої переживає оголошення, з яким його вибрали.
  const opened =
    start.initial && fittingReportChoice(entry, columns, start.initial)
  let choice: ReportChoice =
    opened === undefined
      ? { settings: reportStartSettings(entry.variants[0]!) }
      : {
          ...{ settings: opened.settings, off: opened.off, look: opened.look },
          own: start.initial?.own,
        }
  const judged = () => fittingReportChoice(entry, columns, choice)
  /**
   * Зникле поле стоїть у дереві, лише доки має відбір, що спиняє звіт: людина його
   * зняла — поле йде, а його діти стають на його місце.
   */
  const settled = (next: ReportChoice): ReportChoice => {
    if (judged().stuck.length === 0) return next
    const { settings, off, look } = fittingReportChoice(entry, columns, next)
    return { ...next, settings, off, look }
  }
  let formed: Formed | undefined
  let kept: unknown
  let closed = false
  let isNew = true
  let run:
    | {
        readonly abort: AbortController
        start?: number
        /** Що запитано, текстом. */
        readonly settings: string
        asked: ReportSettings
        look: ReportLook | undefined
        own: string | undefined
      }
    | undefined
  let last: "none" | "cleared" | "released" | CommandError = "none"
  let unsubscribe: (() => void) | undefined
  let snapshot: ReportSnapshot | undefined

  const status = (): ReportStatus => {
    if (run !== undefined) return "running"
    if (last === "cleared" || last === "released") return last
    if (last !== "none") return "failed"
    if (formed === undefined) return "idle"
    return formed.settings === textOf(choice.settings)
      ? "ready"
      : "settings-changed"
  }

  const lost = (start: number) =>
    registers.some((register) => rightsLosses.lost(register, start))

  const onLoss = () => {
    // Формування, що ще чекає знімка прав, епохи не має: його запит піде вже
    // з новими правами.
    const starts = [formed?.start, run?.start]
    if (!starts.some((start) => start !== undefined && lost(start))) return
    stop()
    forget()
    last = "cleared"
    changed()
  }

  const forget = () => {
    formed = undefined
    kept = undefined
  }

  const changed = () => {
    snapshot = undefined
    // Слухає, лише поки є що прибирати: підписка тримає знімок прав свіжим, а
    // без чисел це були б зайві запити.
    if (formed === undefined && run === undefined) {
      unsubscribe?.()
      unsubscribe = undefined
    } else unsubscribe ??= rightsLosses.subscribe(onLoss)
    for (const { hear } of [...listeners]) hear()
  }

  const stop = () => {
    const stopped = run
    run = undefined
    stopped?.abort.abort()
  }

  const form = async () => {
    // Закритий екземпляр ще може стояти на екрані, доки з нього йдуть.
    if (closed) return
    const { stuck, isEmpty } = judged()
    if (stuck.length > 0 || isEmpty) return
    stop()
    const current: NonNullable<typeof run> = {
      ...{ abort: new AbortController(), look: choice.look },
      own: choice.own?.id,
      settings: textOf(choice.settings),
      asked: withFixed(choice.settings, fixed),
    }
    run = current
    changed()
    const settle = (outcome: Formed | CommandError) => {
      // Скасоване чи замінене формування: відповідь нікому.
      if (run !== current) return
      run = undefined
      isNew = false
      if ("value" in outcome) {
        formed = outcome
        last = "none"
      } else {
        if (VOIDS_RESULT.has(outcome.code)) forget()
        last = outcome
      }
      changed()
      onUse()
    }
    const timer = setTimeout(() => {
      settle({ code: "command.timeout" })
      current.abort.abort()
    }, timeoutMs)
    try {
      // Перший знімок прав теж подія втрати: без нього формування, почате
      // одразу після відкриття, скасував би сам його прихід.
      await core.preloadRights()
      if (run !== current) return
      const start = (current.start = core.readEpoch())
      const value = await port(entry, reportRequestSettings(current.asked), {
        signal: current.abort.signal,
      })
      const { look, own, settings, asked } = current
      settle({ value, settings, asked, start, look, own })
    } catch (error) {
      settle(
        error instanceof CommandFailure
          ? error.error
          : { code: "command.internal" }
      )
    } finally {
      clearTimeout(timer)
    }
  }

  const handle: ReportHandle = {
    getSnapshot() {
      if (snapshot !== undefined) return snapshot
      const { stuck, stuckAt, isEmpty } = judged()
      return (snapshot = {
        status: status(),
        ...{ ...choice, isNew, stuck, stuckAt, isEmpty },
        gone: opened?.gone ?? NOTHING,
        ...{ result: formed?.value, resultSettings: formed?.asked },
        ...{ resultLook: formed?.look, resultOwn: formed?.own },
        error: status() === "failed" ? (last as CommandError) : undefined,
      })
    },
    subscribe(listener) {
      const held = { hear: listener }
      listeners.add(held)
      onUse()
      return () => {
        if (!listeners.delete(held) || listeners.size > 0) return
        if (run === undefined) return
        stop()
        changed()
      }
    },
    choose(chosen) {
      const next = settled(canonicalReportChoice(entry, chosen))
      // Відмова була про попередні налаштування: з новими це просто старі числа.
      const text = textOf(next.settings)
      const isSame = text === textOf(choice.settings)
      if (typeof last === "object" && !isSame) last = "none"
      // Вигляд чисел не міняє, тож формування не чекає; але числам інших
      // налаштувань він чужий.
      const seen = {
        ...{ look: next.look, own: next.own?.id },
        asked: withFixed(next.settings, fixed),
      }
      if (formed?.settings === text) formed = { ...formed, ...seen }
      if (run?.settings === text) {
        run.look = seen.look
        run.own = seen.own
        run.asked = seen.asked
      }
      // Змінився лише варіант, на якому вибране стоїть (збережено як новий чи
      // видалено): числа, хоч би й давніші, стоять на ньому ж.
      const [was, now] = [choice.own?.id, next.own?.id]
      if (was !== now && isSame) {
        if (formed !== undefined && formed.own === was)
          formed = { ...formed, own: now }
        if (run !== undefined && run.own === was) run.own = now
      }
      choice = next
      changed()
    },
    restyle(look, settings = formed?.asked) {
      if (formed === undefined || settings === undefined) return
      formed = { ...formed, look, asked: settings }
      changed()
    },
    form: () => void form(),
    get kept() {
      return kept
    },
    keep(value) {
      if (formed !== undefined) kept = value
    },
  }
  return {
    handle,
    holds: () => formed !== undefined,
    isIdleHolder: () => formed !== undefined && listeners.size === 0,
    release() {
      forget()
      last = "released"
      changed()
    },
    close() {
      closed = true
      stop()
      forget()
      last = "none"
      changed()
    },
  }
}
