import { afterEach, beforeEach, vi } from "vitest"

/** Рядок журналу процесу на stdout, розібраний (модель даних логів OpenTelemetry). */
export interface JournalLine {
  EventName: string
  SeverityText: string
  TraceId?: string
  SpanId?: string
  Attributes: Record<string, unknown>
}

// Змінні, що змінюють вивід журналу: тест місця шаблону не має залежати від оточення
const JOURNAL_ENV = [
  "SIMETRA_JOURNAL_LEVEL",
  "SIMETRA_JOURNAL_FULL",
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
  "OTEL_SERVICE_NAME",
] as const

/**
 * Тест місця шаблону бачить журнал процесу: `journal()` пише в
 * `process.stdout.write`, тож шпигун читає саме ті рядки, що побачив би збирач
 * логів. Окремий екземпляр `createJournal` нічого не довів би про проводку
 * місця. Виклик — на верхньому рівні файлу тесту; модуль місця імпортується
 * після нього (`vi.resetModules` + динамічний `import`), бо екземпляр
 * журналу читає оточення при створенні. Класи моделі (`CommandFailure`)
 * тоді теж беруться динамічним `import` після скидання, інакше `instanceof`
 * бачить дві копії.
 */
export function useJournalCapture(
  env: Record<string, string> = {},
  { reset = true }: { reset?: boolean } = {}
) {
  const lines: JournalLine[] = []
  let baseline: Function[] = []

  beforeEach(() => {
    lines.length = 0
    for (const key of JOURNAL_ENV) vi.stubEnv(key, undefined)
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value)
    baseline = process.stdout.listeners("error")
    const original = process.stdout.write.bind(process.stdout)
    vi.spyOn(process.stdout, "write").mockImplementation(((
      chunk: string | Uint8Array,
      ...rest: unknown[]
    ) => {
      if (typeof chunk === "string") {
        try {
          const parsed = JSON.parse(chunk) as JournalLine
          if (typeof parsed.EventName === "string") {
            lines.push(parsed)
            return true
          }
        } catch {
          // не рядок журналу — вивід Vitest іде як є
        }
      }
      return (original as (...args: unknown[]) => boolean)(chunk, ...rest)
    }) as typeof process.stdout.write)
    // Файл, що імпортує місце статично, лишає один екземпляр журналу на файл:
    // оточення в нього стале, а шпигун читається при кожному записі
    if (reset) vi.resetModules()
  })

  afterEach(() => {
    // Слухач помилки потоку журнал вішає на модуль; зайві з-під resetModules
    // дали б MaxListenersExceededWarning
    vi.unstubAllEnvs()
    for (const listener of process.stdout.listeners("error")) {
      if (!baseline.includes(listener))
        process.stdout.off("error", listener as () => void)
    }
  })

  return {
    lines,
    /** Рядки однієї події. */
    named: (name: string) => lines.filter((line) => line.EventName === name),
  }
}
