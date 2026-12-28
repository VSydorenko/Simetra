import {
  catalogIndex,
  changesToWire,
  isPlainObject,
  CommandFailure,
  dataRequestSchema,
  thrownFate,
  encodeRow,
  errorToWire,
  issueRowSchemaOf,
  isRowlessOperation,
  LIMIT_REASONS,
  operationFromWire,
  readPartFromWire,
  readResultToWire,
  sessionClaimsSchema,
  wireReadPartSchema,
  wireRunResultFor,
  COMMAND_ERROR_OUTCOME,
  causeOf,
  PROVIDER_IDENTITY_SOURCES,
  type CallContext,
  type CatalogEntry,
  type CatalogIndex,
  type CommandError,
  type DiagnosticRecord,
  type DiagnosticSink,
  type OperatorCause,
  type DataRequest,
  type DataResponse,
  type Mapped,
  type Operation,
  type ServerReadPart,
  type ServerReadQuery,
  type ReadPartValue,
  type SessionClaims,
  type VersionValue,
  type WireCommandError,
  type WireMappedError,
  type WireOperation,
  type WireWriteError,
  type WriteFate,
} from "simetra/model"
import { z } from "zod"
import {
  addOptional,
  diagnosticActorOf,
  diagnosticEventBase,
  emitDiagnostic,
} from "./call-scope"
import { checkCompatibility } from "./compatibility"
import { defaultSink } from "./default-sink"
import { fillFromWire, fillToWire } from "./fill-wire"
import { originRefused, type RequestOrigin } from "./origin"
import { decidingIssue, issueReason, operationRefusalPath } from "./read"
import {
  fitParts,
  fitRunResult,
  fitsWhole,
  type ReadSlot,
  type WireReadItem,
} from "./response-budget"
import { callContextOf, parsedRequest, type CommandRuntime } from "./runtime"
import { strictWireError } from "./wire-failure"
import { isWriteEnvelope, refusedBeforeCall } from "./write-fate"

/**
 * Обробник конверта передачі (`docs/architecture/data-read.md`
 * «Конверт і обробник»): кроки 0–6 між T4 і рантаймом. Обробник безстановий:
 * індекс каталогу будується раз при створенні, а все про запит — лише в
 * аргументах виклику.
 */

type Request = DataRequest["request"]
type RunRequest = Extract<Request, { type: "run" }>
type ReadRequest = Extract<Request, { type: "read" }>
type FillWireRequest = Extract<Request, { type: "fill" }>
type ReportWireRequest = Extract<Request, { type: "report" }>

/**
 * Етап запиту запису для долі помилки (спека журналу «Сервер» §5.3): до
 * виклику методу — `not_applied`; метод відмовив — доля його помилки; метод
 * повернув значення — `applied`. Читання поля не має.
 */
interface Stage {
  fate?: WriteFate
}

/**
 * Дефект сервера (`unknown` мапінгу після звірки): назовні — лише
 * `command.internal`, а в журнал іде те, що мапінг не впізнав.
 */
class Defect extends Error {
  constructor(readonly detail: unknown) {
    super("data handler defect")
    this.name = "Defect"
  }
}

const FORBIDDEN: WireCommandError = {
  code: "command.forbidden",
  reason: LIMIT_REASONS.origin,
}

const guid = z.guid()

/** Типи запиту, які сервер знає; `read` судиться ще й за формою. */
const KNOWN_TYPES: ReadonlySet<string> = new Set<Request["type"]>([
  "run",
  "report",
  "fill",
])

// Ключ ТЧ логічного рядка (`encodeRow`).
const SECTIONS = "tabularSections"

/**
 * Запит старого розгортання: тип, якого сервер не знає (окремий `version`,
 * якого більше немає), чи `read` без `items` (одиночний `query`). Стара вкладка має
 * дізнатися про нове розгортання (`stale-client`), а не отримати `invalid`.
 */
function staleRequest(raw: unknown): boolean {
  try {
    const request = (raw as Raw)?.request
    if (!isPlainObject(request)) return false
    const { type } = request
    if (type === "read") return !Object.hasOwn(request, "items")
    return typeof type === "string" && !KNOWN_TYPES.has(type)
  } catch {
    return false
  }
}

/** Значення мапінгу, або його відмова `invalid`; `unknown` — дефект. */
function mappedOrRefused<T>(
  result: Mapped<T>
): { value: T } | { refused: CommandError } {
  if (result.ok) return { value: result.value }
  if ("invalid" in result) return { refused: result.invalid }
  throw new Defect(result.unknown)
}

/** Відмова мапінгу — у форму передачі з `object` операції чи запиту. */
function mappingRefusal(
  index: CatalogIndex,
  object: string,
  error: CommandError
): WireCommandError {
  const entry = index.targetById.get(object)
  return errorToWire(
    index,
    entry === undefined ? error : { ...error, object: entry.ref }
  )
}

/** Сирий об'єкт операції чи запиту: читання — у `try`, лише UUID. */
function rawObject(read: () => unknown): string | undefined {
  try {
    const parsed = guid.safeParse(read())
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

/** Чи сира операція — `write` регістра; читання — у `try`. */
function isRawWrite(read: () => unknown): boolean {
  try {
    return (read() as { action?: unknown } | undefined)?.action === "write"
  } catch {
    return false
  }
}

/**
 * Звіт, чий `readHash` у невдалому запиті не той, що в каталозі: стара вкладка
 * складає налаштування старої форми, і їй треба оновитись, а не читати
 * `invalid`. Хеш судиться, лише коли обидва поля — рядки.
 */
function staleReport(index: CatalogIndex, raw: unknown): string | undefined {
  let sent: { type?: unknown; readHash?: unknown }
  try {
    const { type, readHash } = (raw as Raw)?.request ?? {}
    sent = { type, readHash }
  } catch {
    return undefined
  }
  const report = rawObject(() => (raw as Raw)?.request?.report)
  return sent.type === "report" &&
    typeof sent.readHash === "string" &&
    report !== undefined &&
    index.reportById.get(report)?.readHash !== sent.readHash
    ? report
    : undefined
}

type Raw = { request?: Record<string, unknown> } | null | undefined

/**
 * Відмова схеми конверта (крок 1) чи частини читання у формі передачі.
 * Шлях — від операції чи запиту, як у логічній формі (`schemaRefusal` у
 * `phase.ts`, `readRefusal` у `read.ts`): префікс `request` і `operation` /
 * `batch.<i>` / `items.<i>.query` прибирається, бо T4 мапить шлях записом
 * об'єкта, а не конверта (частину розбирає окрема схема, тож її шлях
 * приходить префіксом `prefix`); шлях
 * операції — без `tabularSections`, перший сегмент — `<id ТЧ>`; без
 * `object` шлях операції пакета зберігає її індекс. ТЧ понад
 * межу — лише `<id ТЧ>`; пакет понад межу — без шляху й об'єкта. Операцію
 * `write` називає `operationIndex`, тож індексу в шляху вона не має: далі
 * рантайму ця відмова не йде, і поставити його більше нікому.
 */
function envelopeRefusal(
  index: CatalogIndex,
  raw: unknown,
  error: z.ZodError,
  prefix: readonly PropertyKey[] = []
): WireMappedError {
  const reason = issueReason(error)
  if (reason === LIMIT_REASONS.batchTooLarge) {
    return { code: "command.invalid", reason }
  }
  let path: readonly PropertyKey[] = [
    ...prefix,
    ...(decidingIssue(error)?.path ?? []),
  ]
  const request = () => (raw as Raw)?.request
  let object: string | undefined
  // Префікс прибирається, лише коли за ним щось лишається: відсутнє поле
  // самого конверта (`request`, `operation`) зберігає свій шлях.
  // Шлях операції — тією самою нормалізацією, що й логічна відмова
  // (`operationRefusalPath`); запит читання її не має: його `tabularSections`
  // — перелік, а не ТЧ.
  let operation = false
  let opIndex: number | undefined
  let write = false
  const [root, field, at] = path
  if (root === "request" && path.length > 1) {
    // Зайвий ключ — відмова самої операції, і шлях на ній закінчується:
    // `write` і тоді називає регістр і номер.
    write =
      (field === "operation" && isRawWrite(() => request()?.[field])) ||
      (field === "batch" &&
        typeof at === "number" &&
        isRawWrite(() => (request()?.batch as unknown[] | undefined)?.[at]))
    if (field === "operation" && (path.length > 2 || write)) {
      object = rawObject(
        () => (request()?.[field] as { object?: unknown } | undefined)?.object
      )
      operation = true
      path = path.slice(2)
    } else if (field === "items" && typeof at === "number") {
      // Частина читання (пакет): шлях — від її запиту, як в одиночного читання
      // раніше; поле самої частини (`type`, `query`) — від частини.
      if (path[3] === "query" && path.length > 4) {
        object = rawObject(
          () =>
            (
              (request()?.items as { query?: { object?: unknown } }[])[at]
                ?.query as { object?: unknown } | undefined
            )?.object
        )
        path = path.slice(4)
      } else {
        path = path.slice(3)
      }
    } else if (
      field === "batch" &&
      typeof at === "number" &&
      (path.length > 3 || write)
    ) {
      object = rawObject(
        () =>
          (request()?.batch as { object?: unknown }[] | undefined)?.[at]?.object
      )
      operation = true
      opIndex = at
      path = path.slice(3)
    } else {
      // Відмову налаштувань називає звіт, а вмісту `fill` — його об'єкт, як і
      // відмова рантайму.
      let fill = false
      object = rawObject(() => {
        const { type, report, object } = request() as Record<string, unknown>
        fill = type === "fill"
        return type === "report" ? report : fill ? object : undefined
      })
      operation = fill && field === "tabularSections"
      path = path.slice(1)
    }
  }
  const segments = operation
    ? operationRefusalPath(path, decidingIssue(error))
    : path.map(String)
  const place = write ? { operationIndex: opIndex ?? 0 } : {}
  if (reason === LIMIT_REASONS.tabularTooLarge) {
    return {
      code: "command.invalid",
      reason,
      path: segments.at(-1) ?? "",
      // `records` і `expected` — голови операції, а не ТЧ об'єкта.
      pathKind: write ? "structural" : "attribute",
      ...place,
      ...(object === undefined ? {} : { object }),
    }
  }
  // Сегмент `id` операції чи картки — ключ запису: шлях відмови називає
  // `keyName` відомого об'єкта (читання даних «Дві форми»). Шлях структурний,
  // тож мапер його не змінить — логічне ім'я стає на дріт одразу.
  const entry = object === undefined ? undefined : index.byId.get(object)
  if (entry !== undefined && segments[0] === "id") {
    segments[0] = entry.keyName
  }
  // Шлях структурний, мапер його не торкнеться: ТЧ на дроті — вже логічне
  // ім'я, як і в логічному шарі (читання даних «Дві форми»: шлях однаковий в
  // обох).
  const section =
    entry !== undefined && operation
      ? entry.tabularSections.find((s) => s.id === segments[0])
      : undefined
  if (section !== undefined) segments[0] = section.name
  // Без `object` операцію пакета називає лише її індекс.
  if (opIndex !== undefined && object === undefined && !write) {
    segments.unshift(String(opIndex))
  }
  return {
    code: "command.invalid",
    ...(reason === undefined ? {} : { reason }),
    ...(segments.length === 0
      ? {}
      : { path: segments.join("."), pathKind: "structural" as const }),
    ...place,
    ...(object === undefined ? {} : { object }),
  }
}

/** Запис об'єкта рядка результату `run`; поза каталогом — дефект сервера. */
function entryOf(
  index: CatalogIndex,
  object: string | undefined
): CatalogEntry {
  const entry = object === undefined ? undefined : index.byId.get(object)
  if (entry === undefined) {
    throw new Error("run result row without a catalog object")
  }
  return entry
}

/**
 * Логічний рядок `run` без того, що відповідь однаково не несе
 * (`docs/architecture/data-read.md` «Конверт і обробник»):
 * ТЧ і лінивих атрибутів. Кодувати їх — зайва робота, а відмова кодека в
 * них зробила б уже закомічену команду `command.internal`. Що несе рядок
 * `run`, визначає `fitRunResult`; тут лише не кодується відкинуте ним.
 */
function runHeader(
  entry: CatalogEntry,
  row: Record<string, unknown>
): Record<string, unknown> {
  const skip = new Set([
    SECTIONS,
    ...entry.attributes.filter((a) => a.load === "lazy").map((a) => a.name),
  ])
  return Object.fromEntries(
    Object.entries(row).filter(([key]) => !skip.has(key))
  )
}

/**
 * Creates the data handler of the transport (`docs/architecture/data-read.md`
 * «Конверт і обробник»): checks the request origin, the envelope, the session
 * and the compatibility with the runtime catalog, maps the wire form to the
 * logical one, calls the runtime and fits the encoded value into the response
 * budget. Every response carries `serverHash` — the catalog's `snapshotHash`. A
 * `CommandFailure` becomes an error value in wire form; any other exception is
 * `command.internal` with no text; its text goes only to the `cause` of the
 * `data.request` record. Every response carries `requestId` and every call
 * ends with one `data.request` event, delivered to `diagnostics` (default: the
 * T3 default sink) outside the runtime frame. `context` is the host's call
 * context: a valid `requestId` stays, otherwise a fresh UUID is made. The
 * handler keeps no state between calls.
 */
export function createDataHandler(
  runtime: CommandRuntime,
  options: { diagnostics?: DiagnosticSink } = {}
): (
  session: SessionClaims,
  request: unknown,
  origin: RequestOrigin,
  context?: CallContext
) => Promise<DataResponse> {
  const { catalog } = runtime
  const serverHash = catalog.snapshotHash
  // Один індекс на життя обробника: звірка, мапінг і бюджет бачать той самий.
  const index = catalogIndex(
    catalog.objects,
    catalog.registers,
    undefined,
    catalog.reports
  )
  // Одне значення на всі відповіді `version`, тож заморожене: викликач у
  // процесі, що змінив би його, інакше змінив би й наступні відповіді.
  const version: VersionValue = Object.freeze({
    snapshotHash: serverHash,
    objects: Object.freeze(
      Object.fromEntries(catalog.objects.map((o) => [o.id, o.kernelHash]))
    ),
    // Хеш форми читання регістра (`docs/architecture/registers.md` «Каталог
    // рантайму»): ним клієнт звіряє регістр, як об'єкт — `kernelHash`.
    ...(catalog.registers === undefined
      ? {}
      : {
          registers: Object.freeze(
            Object.fromEntries(catalog.registers.map((r) => [r.id, r.readHash]))
          ),
        }),
  })
  const sink = options.diagnostics ?? defaultSink
  const { anonymousClaim } = PROVIDER_IDENTITY_SOURCES
  const failure = (error: WireCommandError, stage: Stage): DataResponse => {
    // Сувора схема: поле поза `CommandError` (зокрема текст) не виходить —
    // така помилка стає `command.internal` у зовнішньому `catch`. Помилка
    // запису — зі своєю схемою й долею етапу, читання — без поля.
    return { ok: false, error: strictWireError(error, stage.fate), serverHash }
  }

  const partFailure = (error: WireCommandError): WireReadItem => ({
    ok: false,
    // Та сама сувора схема, що й у відповіді цілком (`failure`).
    error: strictWireError(error, undefined),
  })

  /**
   * Кроки 1, 3, 4 для однієї частини: відмова схеми, звірки чи мапінгу —
   * лише цій частині. Невідомий тип частини — `invalid`, а не `stale-client`:
   * новіший клієнт на старішому сервері не має перезавантажуватись (звірку
   * версій тримає хеш каталогу).
   */
  function slotOf(
    items: readonly unknown[],
    at: number
  ): { slot: ReadSlot; part?: ServerReadPart } {
    let parsed: ReturnType<typeof wireReadPartSchema.safeParse>
    try {
      parsed = wireReadPartSchema.safeParse(items[at])
    } catch {
      return { slot: { item: partFailure({ code: "command.invalid" }) } }
    }
    const refused = (error: WireCommandError) => ({
      slot: { item: partFailure(error) },
    })
    if (!parsed.success) {
      return refused(
        envelopeRefusal(index, { request: { items } }, parsed.error, [
          "request",
          "items",
          at,
        ])
      )
    }
    const wire = parsed.data
    if (wire.type === "version") {
      return { slot: { item: { ok: true, value: version } } }
    }
    // Знімок прав виконує рантайм у транзакції пакета; бюджет міряє його як
    // частину, яку не ріжуть.
    if (wire.type === "rights") {
      return {
        slot: { rights: true },
        part:
          wire.known === undefined
            ? { type: "rights" }
            : { type: "rights", known: wire.known },
      }
    }
    const stale = checkCompatibility(index, wire)
    if (stale !== undefined) return refused(stale)
    const part = mappedOrRefused(readPartFromWire<ServerReadQuery>(index, wire))
    if ("refused" in part) {
      const { query } = wire
      return refused(
        mappingRefusal(
          index,
          "register" in query ? query.register : query.object,
          part.refused
        )
      )
    }
    return { slot: { query: wire.query }, part: part.value }
  }

  async function read(
    runtime: CommandRuntime,
    claims: SessionClaims,
    request: ReadRequest
  ): Promise<DataResponse> {
    const slots: ReadSlot[] = []
    const parts: ServerReadPart[] = []
    request.items.forEach((_, at) => {
      const { slot, part } = slotOf(request.items, at)
      slots.push(slot)
      if (part !== undefined) parts.push(part)
    })
    // Конверт рахував `rights` на сирому вході, а геттер чи `Proxy` міг змінити
    // `type` між читаннями: рішення — на розібраних частинах.
    if (parts.filter((part) => part.type === "rights").length > 1) {
      throw new CommandFailure({ code: "command.invalid" })
    }
    // Крок 6: бюджет міряє кожну частину до наступної (`fit`), тож частина
    // після переповнення бази не бачить.
    const budget = fitParts(index, slots, serverHash)
    const fitted = new Set<number>()
    let defect: { error: unknown } | undefined
    const fit = (part: number, value: ReadPartValue) => {
      if (defect !== undefined) return "overflow"
      fitted.add(part)
      try {
        const source = parts[part]!
        if ("rightsVersion" in value) return budget.fit(part, value)
        if (source.type !== "query") {
          throw new Error("a rights part answered with a query value")
        }
        return budget.fit(part, readResultToWire(index, source.query, value))
      } catch (error) {
        // Кодек відхилив значення рантайму — дефект сервера. Виняток із `fit`
        // рантайм узяв би за збій бази; тут лише зупинка, а відмова — вся
        // відповідь `command.internal` після `readParts`.
        defect = { error }
        return "overflow"
      }
    }
    const result =
      parts.length === 0
        ? { epoch: null, items: [] }
        : await runtime.readParts(claims, parts, { fit })
    const failed = new Map<number, WireCommandError>()
    result.items.forEach((outcome, part) => {
      if (!outcome.ok) {
        failed.set(part, errorToWire(index, outcome.error))
      } else if (!fitted.has(part)) {
        // Рантайм, що не викликав `fit`: бюджет однаково вирішує сам.
        fit(part, outcome.value)
      }
    })
    if (defect !== undefined) throw new Defect(defect.error)
    for (const [part, error] of failed) {
      failed.set(part, strictWireError(error, undefined))
    }
    const value = budget.finish(result.epoch, failed)
    return "code" in value
      ? failure(errorToWire(index, value), {})
      : { ok: true, value, serverHash }
  }

  async function report(
    runtime: CommandRuntime,
    claims: SessionClaims,
    request: ReportWireRequest
  ): Promise<DataResponse> {
    const { report, readHash, settings } = request
    // Налаштування називають `id` каталогу: під іншим хешем вони могли б
    // означати інші числа, тож клієнт спершу оновлює каталог.
    if (index.reportById.get(report)?.readHash !== readHash) {
      return failure({ code: "command.stale-client", object: report }, {})
    }
    const stale = checkCompatibility(index, request)
    if (stale !== undefined) return failure(stale, {})
    const value = await runtime.report(claims, { report, settings })
    return fitsWhole(value, serverHash)
      ? { ok: true, value, serverHash }
      : failure(
          {
            code: "command.invalid",
            reason: LIMIT_REASONS.responseTooLarge,
            object: report,
          },
          {}
        )
  }

  async function fill(
    runtime: CommandRuntime,
    claims: SessionClaims,
    request: FillWireRequest
  ): Promise<DataResponse> {
    const input = mappedOrRefused(fillFromWire(index, request))
    if ("refused" in input)
      return failure(mappingRefusal(index, request.object, input.refused), {})
    const answer = await runtime.fill(claims, input.value)
    const value = mappedOrRefused(fillToWire(index, input.value.object, answer))
    if ("refused" in value) throw new Defect(value.refused)
    return fitsWhole(value.value, serverHash)
      ? { ok: true, value: value.value, serverHash }
      : failure(
          {
            code: "command.invalid",
            reason: LIMIT_REASONS.responseTooLarge,
            object: request.object,
          },
          {}
        )
  }

  async function run(
    runtime: CommandRuntime,
    stage: Stage,
    claims: SessionClaims,
    request: RunRequest
  ): Promise<DataResponse> {
    const operations: readonly WireOperation[] =
      request.batch ??
      (request.operation === undefined ? [] : [request.operation])
    const logical: Operation[] = []
    for (const [i, wire] of operations.entries()) {
      const op = mappedOrRefused(operationFromWire(index, wire))
      if ("refused" in op) {
        const error =
          wire.action === "write"
            ? { ...op.refused, operationIndex: i }
            : op.refused
        return failure(mappingRefusal(index, wire.object, error), stage)
      }
      logical.push(op.value)
    }
    // Одна операція йде як є, а не пакетом з однієї: так межі й шляхи
    // відмови T3 — ті самі, що в запиті клієнта.
    let result: Awaited<ReturnType<CommandRuntime["run"]>>
    // Запит передано методу: відтепер без доказу — `unknown`, навіть якщо
    // розбір його відмови сам кине.
    stage.fate = "unknown"
    try {
      result = await runtime.run(
        claims,
        request.batch === undefined ? logical[0]! : logical,
        {
          fullTabularArrays: true,
          ...(request.versionEpoch === undefined
            ? {}
            : { versionEpoch: request.versionEpoch }),
        }
      )
    } catch (error) {
      // Відмова методу — з долею, яку поставила межа рантайму; без поля
      // (чужий рантайм) доказу немає.
      stage.fate = thrownFate(error)
      throw error
    }
    // Метод повернув значення: запис стоїть, тож будь-який виняток далі
    // (кодування рядків, бюджет, перевірка форми) — `applied`, не повтор.
    stage.fate = "applied"
    const encoded = (row: Record<string, unknown> | null, i: number) => {
      // Позиція без рядка (спека принципалів §5.2) — лише в операції без
      // рядка; деінде `null` — дефект сервера, а не порожній рядок клієнту.
      const op = operations[i]
      if (op !== undefined && isRowlessOperation(op)) {
        if (row !== null) throw new Defect(`${op.action} returned a row`)
        return null
      }
      if (row === null)
        throw new Defect("a null row of an operation with a row")
      // Рядок видачі — не рядок каталогу (спека запрошень §4, спека ключів
      // §5.3): секрет чи ключ іде як є, без кодека. У дефект — лише дія:
      // рядок несе секрет.
      const issue = op === undefined ? undefined : issueRowSchemaOf(op.action)
      if (issue !== undefined) {
        if (!issue.safeParse(row).success) {
          throw new Defect(`${op!.action} row of a wrong shape`)
        }
        return row
      }
      const entry = entryOf(index, operations[i]?.object)
      return encodeRow(entry, runHeader(entry, row))
    }
    const written = result.operations.map((item, i) => ({
      ...item,
      row: encoded(item.row, i),
    }))
    const changes = mappedOrRefused(changesToWire(index, result.changes))
    if ("refused" in changes) throw new Defect(changes.refused)
    const value = fitRunResult(
      index,
      operations,
      {
        operations: written,
        changes: changes.value,
        epoch: result.epoch,
      },
      serverHash
    )
    // Рядок видачі й позиція без рядка — на позиціях своїх операцій: клієнт
    // розбирає результат тією самою схемою. Версії елемента — теж за своєю
    // операцією, тож перевірка безумовна.
    if (!wireRunResultFor(operations).safeParse(value).success) {
      throw new Defect("run result does not match its operations")
    }
    return { ok: true, value, serverHash }
  }

  async function handle(
    runtime: CommandRuntime,
    stage: Stage,
    seen: { claims?: SessionClaims },
    session: SessionClaims,
    raw: unknown,
    origin: RequestOrigin
  ): Promise<DataResponse> {
    // Крок 0 — до будь-якого розбору: відмова походження на невалідному
    // конверті — `forbidden`, а не `invalid`. Тип для долі читається після
    // кроку 0, а не перед ним: геттер, що міняє тип між читаннями, інакше
    // «витратив» би на долю те читання, яке мав побачити крок 0.
    const refusedOrigin = originRefused(origin, raw)
    // Конверт запису — `not_applied`, доки метод не викликано: відмови до
    // розбору знають тип лише з сирого входу.
    if (isWriteEnvelope(raw)) stage.fate = "not_applied"
    if (refusedOrigin) return failure(FORBIDDEN, stage)
    // Крок 1.
    let parsed: ReturnType<typeof dataRequestSchema.safeParse>
    try {
      parsed = dataRequestSchema.safeParse(raw)
    } catch {
      // Геттер, що кидає, чи відкликаний `Proxy` у вході.
      return failure({ code: "command.invalid" }, stage)
    }
    if (!parsed.success) {
      const report = staleReport(index, raw)
      return failure(
        report !== undefined
          ? { code: "command.stale-client", object: report }
          : staleRequest(raw)
            ? { code: "command.stale-client" }
            : envelopeRefusal(index, raw, parsed.error),
        stage
      )
    }
    // Повторна звірка типу: крок 0 читав сирий вхід, а розбір читає його
    // вдруге, тож геттер чи `Proxy` міг підмінити `read` на `run`. Розібране
    // значення — звичайні дані, і рішення приймається на ньому.
    if (originRefused(origin, parsed.data)) return failure(FORBIDDEN, stage)
    const { subject, request } = parsed.data
    // Далі тип — з розібраного значення, а не з сирого входу.
    stage.fate = request.type === "run" ? "not_applied" : undefined
    // Крок 2: далі йдуть розібрані claims, а не сирий об'єкт викликача.
    let claims: SessionClaims
    try {
      const checked = sessionClaimsSchema.safeParse(session)
      if (!checked.success)
        return failure({ code: "command.unauthenticated" }, stage)
      claims = checked.data
      // Актор події — лише з claims, що пройшли цей крок, не з `subject`.
      seen.claims = claims
    } catch {
      return failure({ code: "command.unauthenticated" }, stage)
    }
    if (subject !== claims.sub) {
      return failure(
        {
          code: "command.unauthenticated",
          reason: LIMIT_REASONS.sessionChanged,
        },
        stage
      )
    }
    // Крок 3: помилка звірки — уже форми передачі, з UUID із запиту. Частини
    // читання звіряються кожна окремо (`slotOf`).
    if (request.type === "run" || request.type === "fill") {
      const stale = checkCompatibility(index, request)
      if (stale !== undefined) return failure(stale, stage)
    }
    // Кроки 4–6.
    try {
      switch (request.type) {
        case "read":
          return await read(runtime, claims, request)
        case "report":
          return await report(runtime, claims, request)
        case "fill":
          return await fill(runtime, claims, request)
        case "run":
          return await run(runtime, stage, claims, request)
      }
    } catch (error) {
      if (error instanceof CommandFailure) {
        return failure(errorToWire(index, error.error), stage)
      }
      throw error
    }
  }

  /**
   * Подія `data.request` (Р-Ж3-3) з готової відповіді: без значень, текст
   * дефекту — лише в `cause`. Не кидає: подія не змінює відповіді.
   */
  function recordOf(
    context: CallContext,
    response: DataResponse,
    started: number,
    claims: SessionClaims | undefined,
    cause: OperatorCause | undefined
  ): DiagnosticRecord | undefined {
    const request = parsedRequest(context)
    if (request === undefined) return undefined
    const code = response.ok ? undefined : response.error.code
    const outcome = response.ok
      ? "ok"
      : cause !== undefined
        ? "failed"
        : (COMMAND_ERROR_OUTCOME[code as keyof typeof COMMAND_ERROR_OUTCOME] ??
          "failed")
    const event = {
      ...diagnosticEventBase(request),
      name: "data.request",
      severity: outcome === "failed" ? "error" : "info",
      outcome,
      durationMs: Math.max(0, Math.floor(performance.now() - started)),
    } as DiagnosticRecord["event"]
    if (!response.ok) {
      addOptional(event, () => ({ code: response.error.code }))
      addOptional(event, () => ({ reason: response.error.reason }))
    }
    if (claims !== undefined) {
      addOptional(event, () => ({
        actor: diagnosticActorOf(claims, anonymousClaim),
      }))
    }
    return cause === undefined ? { event } : { event, cause }
  }

  return async (session, request, origin, context) => {
    const started = performance.now()
    const call = callContextOf(context)
    const seen: { claims?: SessionClaims } = {}
    // Доля етапу ставить `handle`; виняток до нього (`withRequest`) — до
    // виклику методу, тож конверт запису отримує `not_applied` у `catch`.
    const stage: Stage = {}
    let cause: OperatorCause | undefined
    let response: DataResponse
    try {
      response = await handle(
        runtime.withRequest(call),
        stage,
        seen,
        session,
        request,
        origin
      )
    } catch (error) {
      try {
        cause = causeOf(error instanceof Defect ? error.detail : error)
      } catch {
        cause = { kind: "exception", name: "Error", message: "" }
      }
      // Доля — етапу, на якому стався виняток: після значення методу —
      // `applied`, після його відмови — її доля. Етапу немає — виняток до
      // `handle` чи на читанні: метод запису не викликано, тож конверт запису —
      // `not_applied`. Сирий вхід читається лише тут, щоб не випередити
      // читання кроку 0.
      const internal: WireWriteError | WireCommandError =
        stage.fate === undefined
          ? refusedBeforeCall(request, { code: "command.internal" })
          : { code: "command.internal", fate: stage.fate }
      response = { ok: false, error: internal, serverHash }
    }
    response = { ...response, requestId: call.requestId }
    try {
      const record = recordOf(call, response, started, seen.claims, cause)
      if (record !== undefined) emitDiagnostic(sink, record)
    } catch {
      // журнал недоступний — відповідь однаково йде назовні
    }
    return response
  }
}
