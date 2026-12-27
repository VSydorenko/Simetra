import {
  CommandFailure,
  type CatalogEntryReport,
  type CommandError,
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
 * - `cleared` — the rights changed or the session ended, `result` is gone.
 */
export type ReportStatus =
  "idle" | "running" | "ready" | "settings-changed" | "failed" | "cleared"

export interface ReportSnapshot {
  readonly status: ReportStatus
  /** What the next forming asks for; the first declared variant at the start. */
  readonly settings: ReportSettings
  readonly result: ReportResult | undefined
  /** Only with `failed`. */
  readonly error: CommandError | undefined
}

export interface ReportHandle {
  getSnapshot(): ReportSnapshot
  /** The last unsubscribe cancels the request in flight; the result stays. */
  subscribe(listener: () => void): () => void
  /** Changes the settings and sends nothing. */
  setSettings(settings: ReportSettings): void
  /** Forms the report with the current settings; cancels the previous request. */
  form(): void
}

/** Sends one request; rejects with a `CommandFailure`. */
export type ReportPort = (
  report: CatalogEntryReport,
  settings: ReportSettings,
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
  readonly timeoutMs: number
}

export interface ReportStore {
  /**
   * The open `instance` of the report: its settings, request and result are its
   * own. The same report and `instance` give the same handle.
   */
  report(entry: CatalogEntryReport, instance: string): ReportHandle
}

/** Повні налаштування варіанта розробника (§5.3): без його `id` і назв. */
export function settingsOf({
  id: variant,
  period,
  rows,
  measures,
  filters,
  order,
}: CatalogEntryReport["variants"][number]): ReportSettings {
  return {
    variant,
    period,
    rows,
    measures,
    ...(filters === undefined ? {} : { filters }),
    ...(order === undefined ? {} : { order }),
  }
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
  readonly start: number
}

export function createReportStore(deps: ReportStoreDeps): ReportStore {
  const handles = new Map<string, ReportHandle>()
  return {
    report(entry, instance) {
      const key = `${entry.id} ${instance}`
      let handle = handles.get(key)
      if (handle === undefined)
        handles.set(key, (handle = createHandle(entry, deps)))
      return handle
    },
  }
}

function createHandle(
  entry: CatalogEntryReport,
  { core, port, registersOf, timeoutMs }: ReportStoreDeps
): ReportHandle {
  const { rightsLosses } = core
  const registers = registersOf(entry)
  const listeners = new Set<{ readonly hear: () => void }>()
  let settings = settingsOf(entry.variants[0]!)
  let formed: Formed | undefined
  let run: { readonly abort: AbortController; start?: number } | undefined
  let last: "none" | "cleared" | CommandError = "none"
  let unsubscribe: (() => void) | undefined
  let snapshot: ReportSnapshot | undefined

  const status = (): ReportStatus => {
    if (run !== undefined) return "running"
    if (last === "cleared") return "cleared"
    if (last !== "none") return "failed"
    if (formed === undefined) return "idle"
    return formed.settings === JSON.stringify(settings)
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
    formed = undefined
    last = "cleared"
    changed()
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
    stop()
    const current: NonNullable<typeof run> = { abort: new AbortController() }
    const asked = settings
    run = current
    changed()
    const settle = (outcome: Formed | CommandError) => {
      // Скасоване чи замінене формування: відповідь нікому.
      if (run !== current) return
      run = undefined
      if ("value" in outcome) {
        formed = outcome
        last = "none"
      } else {
        if (VOIDS_RESULT.has(outcome.code)) formed = undefined
        last = outcome
      }
      changed()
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
      const value = await port(entry, asked, { signal: current.abort.signal })
      settle({ value, settings: JSON.stringify(asked), start })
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

  return {
    getSnapshot: () =>
      (snapshot ??= {
        status: status(),
        settings,
        result: formed?.value,
        error: status() === "failed" ? (last as CommandError) : undefined,
      }),
    subscribe(listener) {
      const held = { hear: listener }
      listeners.add(held)
      return () => {
        if (!listeners.delete(held) || listeners.size > 0) return
        if (run === undefined) return
        stop()
        changed()
      }
    },
    setSettings(next) {
      settings = next
      changed()
    },
    form: () => void form(),
  }
}
