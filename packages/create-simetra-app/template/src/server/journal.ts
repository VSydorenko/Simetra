// Приймач журналу шаблону (спека «Хост» §5.5, Р-Ж4-1…Р-Ж4-5): без змінних
// експортера — JSON-рядок на подію в stdout за моделлю даних логів
// OpenTelemetry; зі змінною експортера — OTLP/HTTP JSON через `fetch`
// пакетами з обмеженої черги, без SDK. Подія вже без значень, тож приймач
// пише її поля як є; причина для оператора йде лише в повному режимі.
import {
  causeOf,
  diagnosticEventSchema,
  type DiagnosticEvent,
  type DiagnosticRecord,
  type DiagnosticSink,
  type OperatorCause,
} from "simetra/model"
import { diagnosticEventBase, emitDiagnostic } from "simetra/server"
import { requestFieldsOf } from "./request-context"

export interface JournalOptions {
  /** Типово — `process.env`. */
  env?: Record<string, string | undefined>
  /** Транспорт OTLP; типово — глобальний `fetch`. */
  fetch?: typeof fetch
  /** Рядок stdout; типово — `process.stdout`. */
  write?: (line: string) => void
}

type Severity = DiagnosticEvent["severity"]
type Source = DiagnosticEvent["source"]

/**
 * Поля події `host.*`, які дозволяє таблиця імен, крім основи запису; поля
 * запиту (`requestId`, `traceId`, `spanId`) `host()` виводить із `request`.
 */
export type HostFields = Pick<DiagnosticEvent, "http" | "code" | "attributes">

export interface Journal {
  sink: DiagnosticSink
  /**
   * Подія простору `host.`; `cause` — кинуте значення, причину будує `causeOf`;
   * `request` — запит події: з нього йдуть `requestId`, `traceId`, `spanId`.
   */
  host(
    name: string,
    severity: Severity,
    fields?: HostFields,
    cause?: unknown,
    request?: Request
  ): void
  /** Лічильник утрат: одна `journal.dropped` на пару за хвилину. */
  dropped(source: Source, kind: "queue" | "intake"): void
}

const SCOPE = "simetra"
const SEVERITY: Record<Severity, { text: string; number: number }> = {
  debug: { text: "DEBUG", number: 5 },
  info: { text: "INFO", number: 9 },
  warn: { text: "WARN", number: 13 },
  error: { text: "ERROR", number: 17 },
}
const LEVELS: readonly Severity[] = ["debug", "info", "warn", "error"]
// Збій експорту не має тримати проміси без кінця, коли колектор завис
const EXPORT_TIMEOUT_MS = 10_000
const EXPORT_DELAY_MS = 1_000
const QUEUE_MAX = 1024
const BROWSER_QUEUE_MAX = 256
const BATCH_MAX = 256
const WINDOW_MS = 60_000

/**
 * Закритий перелік імен помилок, які журнал пише в `attributes.error`
 * (Р-Ж4-14): `Error.name` — текст винятку, і секрет міг би пройти схему.
 */
const ERROR_NAMES: ReadonlySet<string> = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "AggregateError",
  "AbortError",
  "TimeoutError",
  "NetworkError",
  "CommandFailure",
  "SignalTokenError",
  "BodyTooLarge",
])

/** Ім'я помилки з закритого переліку; усе інше — `Error`. */
export function journalErrorName(value: unknown): string {
  try {
    if (!(value instanceof Error)) return "Error"
    return ERROR_NAMES.has(value.name) ? value.name : "Error"
  } catch {
    // читання імені кинуло (Proxy, геттер) — це теж «інше»
    return "Error"
  }
}

type Scalar = string | number | boolean
type AttributeValue = Scalar | Scalar[]

/** Запис за моделлю даних логів: спільний для stdout і OTLP. */
interface LogRecord {
  time: string
  observed: string
  severity: Severity
  name: string
  traceId?: string
  spanId?: string
  attributes: [string, AttributeValue][]
}

// Поля самого запису не дублюються в `Attributes`
const RECORD_FIELDS: ReadonlySet<string> = new Set([
  "time",
  "name",
  "severity",
  "traceId",
  "spanId",
  "schema",
])

function flatten(
  prefix: string,
  value: unknown,
  out: [string, AttributeValue][]
): void {
  if (value === undefined) return
  if (Array.isArray(value)) out.push([prefix, value as Scalar[]])
  else if (typeof value === "object" && value !== null) {
    for (const [key, inner] of Object.entries(value))
      flatten(`${prefix}.${key}`, inner, out)
  } else out.push([prefix, value as Scalar])
}

// Час моделі даних — наносекунди Unix рядком: число втратило б точність
const unixNano = (iso: string): string =>
  (BigInt(Date.parse(iso)) * 1_000_000n).toString()

function logRecord(record: DiagnosticRecord, full: boolean): LogRecord {
  const { event, cause } = record
  const attributes: [string, AttributeValue][] = []
  for (const [key, value] of Object.entries(event)) {
    if (!RECORD_FIELDS.has(key)) flatten(key, value, attributes)
  }
  // Причина для оператора — лише в повному режимі (ADR-0173, І1)
  if (full && cause !== undefined) {
    for (const [key, value] of Object.entries(cause as OperatorCause))
      flatten(`cause.${key}`, value, attributes)
  }
  return {
    time: event.time,
    observed: new Date().toISOString(),
    severity: event.severity,
    name: event.name,
    ...(event.traceId === undefined ? {} : { traceId: event.traceId }),
    ...(event.spanId === undefined ? {} : { spanId: event.spanId }),
    attributes,
  }
}

/** Кінцева точка логів OTLP/HTTP за змінними OpenTelemetry; без них — `undefined`. */
export function otlpLogsEndpoint(
  env: Record<string, string | undefined>
): string | undefined {
  const logs = env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT?.trim()
  if (logs) return logs
  const base = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim()
  if (base) return `${base.replace(/\/+$/, "")}/v1/logs`
  return undefined
}

function stdoutLine(log: LogRecord, service: string): string {
  return JSON.stringify({
    Timestamp: unixNano(log.time),
    ObservedTimestamp: unixNano(log.observed),
    SeverityText: SEVERITY[log.severity].text,
    SeverityNumber: SEVERITY[log.severity].number,
    EventName: log.name,
    ...(log.traceId === undefined ? {} : { TraceId: log.traceId }),
    ...(log.spanId === undefined ? {} : { SpanId: log.spanId }),
    Resource: { "service.name": service },
    InstrumentationScope: { Name: SCOPE },
    Attributes: Object.fromEntries(log.attributes),
  })
}

function otlpValue(value: AttributeValue): unknown {
  if (Array.isArray(value))
    return { arrayValue: { values: value.map(otlpValue) } }
  if (typeof value === "boolean") return { boolValue: value }
  // Цілі числа OTLP JSON — рядком (int64 у відображенні protobuf на JSON)
  if (typeof value === "number")
    return Number.isInteger(value)
      ? { intValue: String(value) }
      : { doubleValue: value }
  return { stringValue: value }
}

function otlpBody(logs: readonly LogRecord[], service: string): string {
  return JSON.stringify({
    resourceLogs: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: service } },
          ],
        },
        scopeLogs: [
          {
            scope: { name: SCOPE },
            logRecords: logs.map((log) => ({
              timeUnixNano: unixNano(log.time),
              observedTimeUnixNano: unixNano(log.observed),
              severityNumber: SEVERITY[log.severity].number,
              severityText: SEVERITY[log.severity].text,
              eventName: log.name,
              ...(log.traceId === undefined ? {} : { traceId: log.traceId }),
              ...(log.spanId === undefined ? {} : { spanId: log.spanId }),
              attributes: log.attributes.map(([key, value]) => ({
                key,
                value: otlpValue(value),
              })),
            })),
          },
        ],
      },
    ],
  })
}

function levelOf(env: Record<string, string | undefined>): Severity {
  const raw = env.SIMETRA_JOURNAL_LEVEL?.trim()
  if (raw === undefined || raw === "") return "info"
  const level = LEVELS.find((candidate) => candidate === raw)
  if (level === undefined) {
    throw new Error(
      "SIMETRA_JOURNAL_LEVEL is not a journal level: it must be one of debug, info, warn, error. " +
        "Set SIMETRA_JOURNAL_LEVEL to one of them, or unset it for info. (journal.level-invalid)"
    )
  }
  return level
}

// Помилка потоку (EPIPE закритого збирача логів) приходить асинхронною
// подією: без слухача вона клала б процес. Слухач один на процес.
let stdoutGuarded = false
function processWrite(line: string): void {
  if (!stdoutGuarded) {
    stdoutGuarded = true
    process.stdout.on("error", () => undefined)
  }
  process.stdout.write(`${line}\n`)
}

/** Приймач журналу шаблону; один екземпляр на процес дає `journal()`. */
export function createJournal(o: JournalOptions = {}): Journal {
  const env = o.env ?? process.env
  const level = levelOf(env)
  const full = env.SIMETRA_JOURNAL_FULL === "1"
  const endpoint = otlpLogsEndpoint(env)
  // Типове ім'я сервісу за специфікацією OpenTelemetry
  const service = env.OTEL_SERVICE_NAME?.trim() || "unknown_service"
  const write = o.write ?? processWrite
  const send = o.fetch ?? fetch

  const rank = (severity: Severity) => LEVELS.indexOf(severity)
  // `journal.full-mode` фільтр рівня оминає: оператор бачить режим завжди
  const passes = (event: DiagnosticEvent) =>
    event.name === "journal.full-mode" || rank(event.severity) >= rank(level)

  // Черга OTLP: окрема частка браузера не дає йому витіснити серверні записи
  const queue: { source: Source; log: LogRecord }[] = []
  let browserQueued = 0
  // Власні події журналу йдуть на початку пакета, поза часткою браузера
  const control: LogRecord[] = []
  let inFlight = false
  let timer: ReturnType<typeof setTimeout> | undefined

  // Вікно «раз на хвилину» на ключ: ключ — пара утрат чи збій експорту
  const lastEmitted = new Map<string, number>()
  const windowOpen = (key: string): boolean => {
    const now = Date.now()
    const last = lastEmitted.get(key)
    if (last !== undefined && now - last < WINDOW_MS) return false
    lastEmitted.set(key, now)
    return true
  }
  const lost = new Map<string, number>()

  const ownEvent = (
    name: string,
    severity: Severity,
    fields: Partial<DiagnosticEvent>,
    request?: Request
  ): DiagnosticEvent | undefined => {
    // Основа події — одна для всіх виробників (Р-Ж4-17)
    const event = {
      ...diagnosticEventBase(
        request === undefined ? undefined : requestFieldsOf(request)
      ),
      name,
      severity,
      ...fields,
    }
    // Подія, що не пройшла схему, — дефект шаблону: не пишемо її
    const parsed = diagnosticEventSchema.safeParse(event)
    return parsed.success ? parsed.data : undefined
  }

  const schedule = () => {
    if (timer !== undefined || inFlight) return
    timer = setTimeout(() => void flush(), EXPORT_DELAY_MS)
    // Таймер експорту не тримає процес
    timer.unref?.()
  }

  const enqueue = (source: Source, log: LogRecord) => {
    if (source === "browser" && browserQueued >= BROWSER_QUEUE_MAX)
      return dropped(source, "queue")
    if (queue.length >= QUEUE_MAX) return dropped(source, "queue")
    queue.push({ source, log })
    if (source === "browser") browserQueued++
    schedule()
  }

  // Хвіст вікна: утрати, накопичені після видачі, не мають лишатися без
  // події, якщо нових не буде — таймер на кінці вікна видає залишок
  const tails = new Set<string>()
  const emitDropped = (source: Source, kind: "queue" | "intake") => {
    const key = `${source}/${kind}`
    const count = lost.get(key) ?? 0
    lost.set(key, 0)
    const event = ownEvent("journal.dropped", "warn", {
      counts: { dropped: count },
      attributes: { source, kind },
    })
    if (event === undefined || !passes(event)) return
    const log = logRecord({ event }, full)
    if (endpoint === undefined) write(stdoutLine(log, service))
    else {
      control.push(log)
      schedule()
    }
  }

  const scheduleTail = (source: Source, kind: "queue" | "intake") => {
    const key = `${source}/${kind}`
    if (tails.has(key)) return
    tails.add(key)
    const remaining = WINDOW_MS - (Date.now() - (lastEmitted.get(key) ?? 0))
    const tail = setTimeout(
      () => {
        tails.delete(key)
        try {
          if ((lost.get(key) ?? 0) === 0) return
          if (windowOpen(key)) emitDropped(source, kind)
          // Таймер спрацював до кінця вікна за годинником — ще раз
          else scheduleTail(source, kind)
        } catch {
          // журнал не ламає процесу
        }
      },
      Math.max(remaining, 0)
    )
    // Таймер хвоста не тримає процес
    tail.unref?.()
  }

  function dropped(source: Source, kind: "queue" | "intake"): void {
    try {
      const key = `${source}/${kind}`
      lost.set(key, (lost.get(key) ?? 0) + 1)
      if (!windowOpen(key)) return scheduleTail(source, kind)
      emitDropped(source, kind)
    } catch {
      // журнал не ламає виклику, що його кличе
    }
  }

  const exportFailed = (fields: Partial<DiagnosticEvent>) => {
    try {
      if (!windowOpen("export-failed")) return
      const event = ownEvent("journal.export-failed", "warn", fields)
      if (event === undefined || !passes(event)) return
      // У stdout, а не в чергу: черга — саме те, що не експортується
      write(stdoutLine(logRecord({ event }, full), service))
    } catch {
      // і запис про збій не має ламати процес
    }
  }

  // Власні записи пакета, що не доїхав, — у stdout (спека «Хост» §5.5):
  // вікно `journal.dropped` уже закрите, нової події хвилину не буде
  const failedOwn = (own: readonly LogRecord[]) => {
    try {
      for (const log of own) write(stdoutLine(log, service))
    } catch {
      // запис про збій не має ламати процес
    }
  }

  async function flush(): Promise<void> {
    timer = undefined
    if (inFlight) return
    const own = control.splice(0, BATCH_MAX)
    const batch: LogRecord[] = [...own]
    for (const entry of queue.splice(0, BATCH_MAX - batch.length)) {
      if (entry.source === "browser") browserQueued--
      batch.push(entry.log)
    }
    if (batch.length === 0) return
    inFlight = true
    try {
      const response = await send(endpoint as string, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: otlpBody(batch, service),
        signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS),
      })
      // Тіло відповіді не потрібне, але має бути прочитане: інакше з'єднання
      // лишається зайнятим
      await response.body?.cancel()
      if (!response.ok) {
        failedOwn(own)
        exportFailed({ http: { status: response.status } })
      }
    } catch (error) {
      // Пакет зі збою не повторюється (ADR-0172: журнал губить), але власні
      // записи журналу (лічильник утрат) не губляться разом із ним
      failedOwn(own)
      exportFailed({ attributes: { error: journalErrorName(error) } })
    } finally {
      inFlight = false
      if (queue.length > 0 || control.length > 0) schedule()
    }
  }

  const sink: DiagnosticSink = (records) => {
    for (const record of records) {
      if (!passes(record.event)) continue
      const log = logRecord(record, full)
      if (endpoint === undefined) write(stdoutLine(log, service))
      else enqueue(record.event.source, log)
    }
  }

  const host: Journal["host"] = (name, severity, fields, cause, request) => {
    const event = ownEvent(name, severity, { ...fields }, request)
    if (event === undefined) return
    // Лише через вихід доставки: усередині області виклику запис іде в її
    // буфер, поза нею — приймач кличеться з поглинанням збою
    emitDiagnostic(
      sink,
      cause === undefined ? { event } : { event, cause: causeOf(cause) }
    )
  }

  const instance: Journal = { sink, host, dropped }
  if (full) {
    const event = ownEvent("journal.full-mode", "warn", {})
    if (event !== undefined) emitDiagnostic(sink, { event })
  }
  return instance
}

let processJournal: Journal | undefined

/** Журнал процесу: один екземпляр з `process.env`, створений при першому виклику. */
export function journal(): Journal {
  return (processJournal ??= createJournal())
}
