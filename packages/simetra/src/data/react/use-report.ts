import { useCallback, useMemo, useSyncExternalStore } from "react"
import {
  reportVariantSettings,
  type CatalogEntryReport,
  type ReportSettings,
} from "simetra/model"
import { runtimeHandleOf } from "../runtime/handle"
import type { ReportHandle, ReportSnapshot } from "../store/report-store"
import { useDataRuntime } from "./provider"

/** The state of {@link useReport} and its actions. */
export interface UseReportResult extends ReportSnapshot {
  /** Changes what the next forming asks for; sends nothing. */
  setSettings(settings: ReportSettings): void
  /** Forms the report with `settings`; cancels the previous request. */
  form(): void
  /** What the screen kept beside these numbers the last time, see `keep`. */
  kept(): unknown
  /** Keeps something of the screen as long as the numbers; renders nothing. */
  keep(value: unknown): void
}

const noop = () => {}

// Без рантайму формувати нічим і чисел немає: до входу й після виходу.
function withoutRuntime(report: CatalogEntryReport): ReportHandle {
  const snapshot: ReportSnapshot = {
    status: "idle",
    settings: reportVariantSettings(report.variants[0]!),
    result: undefined,
    error: undefined,
  }
  return {
    getSnapshot: () => snapshot,
    subscribe: () => noop,
    ...{ setSettings: noop, form: noop, kept: undefined, keep: noop },
  }
}

/**
 * The open `instance` of a report. It lives in the data runtime, so a screen
 * opened again shows the same numbers; the request lives as long as the hook.
 * Only `form` sends a request, never a change of the settings or of the data. The
 * numbers leave with the right that showed them, whether the screen is open or
 * not (`docs/architecture/client-data.md` «Звіт»). `initial` — the settings a new
 * instance starts with. Without an `instance` the report cannot be formed yet:
 * the page does not know which one it shows.
 */
export function useReport(
  report: CatalogEntryReport,
  instance: string | undefined,
  initial?: ReportSettings
): UseReportResult {
  const runtime = useDataRuntime()
  const handle = useMemo(
    () =>
      runtime === undefined || instance === undefined
        ? withoutRuntime(report)
        : runtimeHandleOf(runtime).reports.report(report, instance, initial),
    // `initial` лише для нового екземпляра: далі налаштування тримає він сам.
    [runtime, report, instance]
  )
  const snapshot = useSyncExternalStore(
    handle.subscribe,
    handle.getSnapshot,
    handle.getSnapshot
  )
  return useMemo(
    () => ({
      ...snapshot,
      ...{ setSettings: handle.setSettings, form: handle.form },
      ...{ kept: () => handle.kept, keep: handle.keep },
    }),
    [snapshot, handle]
  )
}

/**
 * Closes an instance of a report by the `id` of the report: its request is
 * cancelled, its numbers are gone. A page that keeps instances apart calls it when
 * the user closes one.
 */
export function useCloseReport(): (report: string, instance: string) => void {
  const runtime = useDataRuntime()
  return useCallback(
    (report, instance) => {
      if (runtime !== undefined)
        runtimeHandleOf(runtime).reports.close(report, instance)
    },
    [runtime]
  )
}
