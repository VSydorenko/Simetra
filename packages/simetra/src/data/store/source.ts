import {
  BATCH_MAX,
  CommandFailure,
  FILTER_IN_MAX,
  LIMIT_REASONS,
  READ_BATCH_MAX,
  READ_LIMIT_MAX,
  WireDecodeError,
  changesFromWire,
  decodeRow,
  errorFromWire,
  foreignFields,
  operationToWire,
  readPartToWire,
  readResultFromWire,
  rightsValueSchema,
  versionValueSchema,
  wireRunResultFor,
  type CatalogEntry,
  type CatalogIndex,
  type Change,
  type CommandError,
  type KnownMarker,
  type KnownVersions,
  type MetadataRef,
  type ReadQuery,
  type OrderBy,
  type ReadCells,
  type ReadRows,
  type RegisterReadQuery,
  type RequestOptions,
  type RightsValue,
  type RunOperationResult,
  type SourceAdapter,
  type VersionValue,
  type WireOperation,
  type WireQueryPart,
  type WireReadPart,
  type WireReadParts,
  frozenValues,
  scopeFieldOf,
} from "simetra/model"
import type { CommandPackage } from "./command-package"
import { effectiveEpoch } from "./epoch"
import {
  recordOf,
  type Flight,
  type Gate,
  type ReadRecord,
} from "./sync/flight"
import type { Key, KnownSnapshot, ObjectName, ServerRow } from "./types"
import { notSent } from "./write-fate"

// Причини `command.unavailable` частини, яку сервер не виконав
// (`docs/architecture/data-read.md` «Транзакція й пакет»,
// «Конверт і обробник»).
const BATCH_ABORTED = "batch-aborted"
const BATCH_BUDGET = "batch-budget"

/** A logical read the core sends: every form but the counts and the groups. */
export type RowsQuery = Exclude<
  ReadQuery,
  { count: true } | { groupBy: unknown }
>

/** A page of a register source: a register read form but the count and groups. */
export type RegisterPageQuery = Exclude<
  RegisterReadQuery,
  { count: true } | { groupBy: unknown }
>

/**
 * The refusal of a read of a closed session: the read was queued in the limiter
 * or asked for after {@link ReadLimiter.close}, or it was sent and the close
 * aborted its request ({@link CoreSource.close}). The core ignores it — its
 * session is already closed.
 */
export class ReadLimiterClosed extends Error {
  constructor() {
    super("read limiter is closed")
    this.name = "ReadLimiterClosed"
  }
}

/**
 * Bounds the reads in flight (`docs/architecture/client-data.md` «Швидкодія», «Пакет читань»): at most `parallel` tasks run
 * at once, the rest wait in FIFO order; a settled task — resolved or
 * rejected — frees its slot.
 */
export interface ReadLimiter {
  /**
   * Runs `task` when a slot is free. Not reentrant: a task must not await
   * another `run` of the same limiter, or a full limiter deadlocks.
   */
  run<T>(task: () => Promise<T>): Promise<T>
  /**
   * Closes the limiter (session close, `dispose()`): queued tasks never
   * start and reject with {@link ReadLimiterClosed}, as does every later
   * `run`. The limiter does not stop a task in flight: the source aborts its
   * request itself ({@link CoreSource.close}).
   */
  close(): void
}

/** Creates a {@link ReadLimiter} of `parallel` slots shared by every read. */
export function createReadLimiter(parallel: number): ReadLimiter {
  if (!Number.isSafeInteger(parallel) || parallel < 1) {
    throw new Error("unreachable: readParallel is validated by limitsOf")
  }
  let active = 0
  let closed = false
  const queue: { start: () => void; refuse: () => void }[] = []
  const release = () => {
    active--
    queue.shift()?.start()
  }
  return {
    close() {
      closed = true
      // Після закриття жодного нового запиту: черга відмовляє, не стартуючи.
      for (const waiting of queue.splice(0)) waiting.refuse()
    },
    run<T>(task: () => Promise<T>): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        if (closed) {
          reject(new ReadLimiterClosed())
          return
        }
        const start = () => {
          active++
          // Синхронний кидок задачі — теж відмова: слот звільняється так само.
          let promise: Promise<T>
          try {
            promise = task()
          } catch (error) {
            promise = Promise.reject(error)
          }
          promise.then(resolve, reject).finally(release)
        }
        if (active < parallel) start()
        else
          queue.push({ start, refuse: () => reject(new ReadLimiterClosed()) })
      })
    },
  }
}

/**
 * A part of a core read (`docs/architecture/client-data.md` «Швидкодія»): a rows query, with the rows the
 * core already holds (`known`), the catalog `version` or the rights snapshot
 * (`known` — the `rightsVersion` the core holds); or a register page
 * (`result`), which writes no rows to the store, so it carries no `known`.
 * The service parts (`version`, `rights`) go first in their request.
 */
export type CorePart =
  | { type: "query"; query: RowsQuery; known?: KnownVersions }
  | { type: "result"; query: RegisterPageQuery }
  | { type: "version" }
  | { type: "rights"; known?: string }

/**
 * Кого читає частина: об'єкт чи регістр; службова частина — нікого. Одна на
 * джерело, збирач і ядро: пізня відмова (`stale-client`) називає саме його.
 */
export const partTarget = (part: CorePart): MetadataRef | undefined => {
  switch (part.type) {
    case "query":
      return part.query.object
    case "result":
      return part.query.register
    default:
      return undefined
  }
}

/**
 * Whether the order or the condition of a part names a field through references:
 * the database joins and sorts every row under the condition for it, and the
 * server takes at most `READ_BATCH_FOREIGN_MAX` of them in one request. Judged by
 * the query itself, whoever asks.
 */
export const isForeignRead = (part: CorePart): boolean => {
  if (part.type !== "query") return false
  const { query } = part
  return (
    foreignFields(
      {
        ...("orderBy" in query && query.orderBy !== undefined
          ? { orderBy: query.orderBy }
          : {}),
        ...("where" in query && query.where !== undefined
          ? { where: query.where }
          : {}),
      },
      // Ім'я реквізиту крапки не має: крапка — завжди шлях.
      (name) => name.includes(".")
    ).size > 0
  )
}

/** The outcome of one read part, in the order of the parts asked for. */
export type CoreReadItem =
  | CoreRowsItem
  | { ok: true; type: "version"; version: VersionValue }
  | { ok: true; type: "rights"; value: RightsValue }

// Запит до сервера, яким прийшла відповідь частини: правило першого знімка
// (`docs/architecture/client-data.md` «Сховища, власність рядка й версія», «Втрата доступу») відрізняє частини запиту `rights` від частин інших запитів пакета.
// Окрема мапа, а не поле відповіді: форма відповіді частини не змінюється.
const requestOfItem = new WeakMap<CoreReadItem, number>()

/**
 * The server request (a number per source, in the order of sending) that
 * answered the item; `undefined` — the item was not answered by a request
 * (a refusal of the source, a part the core answered itself).
 */
export const requestOf = (item: CoreReadItem): number | undefined =>
  requestOfItem.get(item)

/**
 * The outcome of a part that reads rows (`query`, `result`): never a version.
 */
export type CoreRowsItem =
  | { ok: true; rows: ReadRows; epoch: string | null }
  | { ok: false; error: CommandError }

/** The outcomes of {@link CoreSource.read}: one item per part. */
export interface CoreReadResult {
  items: CoreReadItem[]
}

/** A command package with the version epoch its `expectedVersion` belongs to. */
export interface RunPart {
  readonly package: CommandPackage
  /** `null` — not known. */
  readonly epoch: string | null
}

/** Тіло запиту `run`: одна операція або пакет в одній транзакції. */
type RunBody =
  | { readonly operation: WireOperation; readonly batch?: never }
  | { readonly operation?: never; readonly batch: WireOperation[] }

/**
 * What the core sends past the source adapters
 * (`docs/architecture/data-read.md` «Адаптер джерела»): a write and the catalog
 * version go only through the data transport, whichever adapter reads the
 * object. Rejects with `CommandFailure` when the whole request is refused.
 */
export interface ServerPort {
  /** Sends one `run` request; resolves with the raw value. */
  run(
    request: RunBody & {
      kernels: Record<string, string>
      /** The row version epoch of the `expectedVersion` of the request; absent — not known. */
      versionEpoch?: string
    },
    options?: RequestOptions
  ): Promise<unknown>
  /**
   * Sends one `read` request through the Server Function: the parts of the
   * objects it serves and the parts without an object. The adapter of those
   * objects is the one whose `read` is this very function (see
   * `serverFunctionAdapter`), so their parts and `version` share a request.
   */
  read(
    items: readonly WireReadPart[],
    options?: RequestOptions
  ): Promise<WireReadParts>
}

/**
 * The outcome of {@link CoreSource.run}: an element per operation, the change
 * set and the row version epoch of the command transaction. The `row` of an
 * element is the confirmed row, `undefined` when the answer carries none
 * (`rowsOmitted`, over the response budget — the key is reread), or `null`
 * when the operation has no row visible to the client (`isRowlessOperation`,
 * principals spec §5.2 — nothing to write back or reread).
 */
export type CoreRunResult =
  | {
      ok: true
      operations: (Omit<RunOperationResult, "row"> & {
        row: ServerRow | null | undefined
      })[]
      changes: Change[]
      epoch: string
    }
  | { ok: false; error: CommandError }

/** What the core passes to every {@link CoreSource.run}. */
export interface RunOptions {
  /** As {@link ReadOptions.sleep}. */
  readonly sleep: ReadOptions["sleep"]
  /**
   * The deadline of the request, counted by `sleep` from its sending
   * (`limits.runTimeoutMs`): past it the request is aborted and the outcome is
   * `command.timeout` with `fate: "unknown"`. Without it (a source called
   * directly by a test) the write waits without a limit.
   */
  readonly runTimeoutMs?: number
}

/** What the core passes to every {@link CoreSource.read}. */
export interface ReadOptions {
  /** `Session.sleep`: wakes at once when the session closes or `signal` aborts. */
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  /**
   * The deadline of one request, counted by `sleep` from its sending
   * (`limits.readTimeoutMs`): past it the request is aborted, its live parts
   * fail with `command.timeout` and its limiter slot is free. Without it (a
   * source called directly by a test) a request waits without a limit.
   */
  readonly readTimeoutMs?: number
  /**
   * Called when a request carrying the `rights` part actually goes out: a
   * read slot was free (the deadline counts from sending, `docs/architecture/client-data.md` «Кеш прав
   * клієнта», «Службові частини звірки»).
   */
  readonly onRightsSent?: () => void
  /**
   * The flight of each part by slot (the length of the `parts` of the call);
   * `undefined` in a slot — a part without a flight, which gives no event.
   * Flights follow the slot, not the identity of the part: the core copies
   * parts (`include` cut, `known` set) and the copy keeps its slot.
   */
  readonly origins?: readonly (Flight | undefined)[]
  /**
   * Called when a read request gets its number, once per live part of the
   * request, before the request goes out (the `watchReads` event).
   */
  readonly onRead?: (event: ReadEvent) => void
  /**
   * Whether a flight belongs to the gate of the session this source serves; an
   * event is made only for such a flight. Without it (a source called
   * directly by a test) every flight with a registry record gives an event.
   */
  readonly ownFlight?: (flight: Flight) => boolean
  /**
   * The late refusal of the gate (`stale-object`,
   * `docs/architecture/client-data.md` «Звірка сумісності й контракт сесії»):
   * asked for each part at the start of its limiter task, after grouping. A
   * part of an object or register it names goes out as `command.stale-client`
   * without a request. Without it (a source called directly by a test) no part is
   * refused.
   */
  readonly staleObject?: (object: ObjectName) => boolean
}

/**
 * The event of one live part of one server request: the origin of the read
 * and the number of the request, the same that {@link requestOf} returns for
 * the answer of the part. The `caller` of the flight does not go into it: it is
 * the core's, not a diagnostic.
 */
export type ReadEvent = ReadRecord & { readonly request: number }

// Причину, ціль і код беремо із запису шлюзу за тотожністю польоту, а не з
// його полів: політ, якого шлюз не видавав, події не дає.
const readEvent = (flight: Flight, request: number): ReadEvent | undefined => {
  const record = recordOf(flight)
  if (record === undefined) return undefined
  return record.reason === "requirement"
    ? {
        reason: record.reason,
        requirement: record.requirement,
        target: record.target,
        site: record.site,
        ...(record.attempt === undefined ? {} : { attempt: record.attempt }),
        request,
      }
    : {
        reason: record.reason,
        target: record.target,
        site: record.site,
        ...(record.attempt === undefined ? {} : { attempt: record.attempt }),
        request,
      }
}

/**
 * The source the store modules read through: a {@link CoreSource} whose
 * `read` already carries the session's {@link ReadOptions} (the core binds
 * them in one place).
 */
export interface StoreSource extends Omit<CoreSource, "read"> {
  read(parts: readonly CorePart[], flight: Flight): Promise<CoreReadResult>
  /** The admission gate of the session: every flight of a read comes from it. */
  readonly admit: Gate["admit"]
  /** The settle consequence past the discard limit, asked of the gate. */
  readonly settledPastBound: Gate["settledPastBound"]
}

/**
 * A {@link StoreSource} with one flight bound in: the readers read through
 * it (reads inside a flight continue the flight, so they take the flight of
 * the row that started it, Appendix Б «Спільне», п. 3). A source without a
 * flight is not a `BoundSource`, so a reader cannot be handed one.
 */
export interface BoundSource extends Omit<StoreSource, "read"> {
  read(parts: readonly CorePart[]): Promise<CoreReadResult>
}

/** Binds `flight` into `source`: every read of the result carries it. */
export function bound(source: StoreSource, flight: Flight): BoundSource {
  return {
    close: () => source.close(),
    run: (part) => source.run(part),
    admit: source.admit,
    settledPastBound: source.settledPastBound,
    read: (parts) => source.read(parts, flight),
  }
}

/**
 * The core's source over the per-object source adapters and the server
 * port: maps logical queries and operations to the wire form, groups reads
 * into requests per adapter, reads through the shared limiter and decodes the
 * answers back to logical names.
 */
export interface CoreSource {
  /**
   * Reads parts: a `result` part goes through the Server Function whatever
   * adapters the objects have; parts of one adapter go in requests of at most
   * `READ_BATCH_MAX` parts, a request takes one limiter slot. The epoch is
   * the answer's, per part. A failed part is its own `ok: false` item, as is
   * every part of a request the adapter rejected with `CommandFailure`. A
   * `version` part goes in the request of the Server Function, first; an
   * answer of the wrong form is `command.internal`. The pause between the
   * re-sends sleeps through `options.sleep` — the session's (`docs/architecture/client-data.md` «Життєвий цикл»): the
   * source has no timer of its own, so a closed session leaves none.
   */
  read(
    parts: readonly CorePart[],
    options: ReadOptions
  ): Promise<CoreReadResult>
  /**
   * Runs a package through the server port in one request with the kernel hash
   * of its object, or of its register for `write`, and the version epoch of its `expectedVersion`, outside the
   * read limiter. A package longer than `BATCH_MAX` is `command.invalid`
   * `batch-too-large` and never reaches the port: it is not split. A value the mapping cannot encode is
   * `command.invalid` with its logical `path` and never reaches the port; a
   * name outside the catalog throws a plain `Error`, not a `DataError`
   * (unreachable: the writer has checked the name); the local refusal carries
   * `fate: "not_applied"`. An `ok` answer of the wrong form — the epoch
   * missing or `null` included — is `command.internal` with `fate:
   * "applied"`: the server committed; a refused request is its error.
   */
  run(part: RunPart, options?: RunOptions): Promise<CoreRunResult>
  /**
   * Closes the read limiter of the source (session close): a read still
   * queued never goes out and rejects with {@link ReadLimiterClosed}, as does
   * a sent one, whose request is aborted (the session wakes `options.sleep`).
   */
  close(): void
}

/** The pause before the first re-send of parts a batch aborted. */
export const BATCH_RETRY_PAUSE_MS = 50
/** How many times parts the server did not run are re-sent. */
export const BATCH_RETRY_MAX = 5

const internal = (): { ok: false; error: CommandError } => ({
  ok: false,
  error: { code: "command.internal" },
})

// Відповідь `ok: true` на `run`, яку джерело не розібрало, — дефект сервера
// вже після його `COMMIT`: запис стоїть (`applied`, `docs/architecture/client-write.md` «Помилки»), тож це не
// спільна помилка читання `internal()`.
const unreadRun = (detail?: string): { ok: false; error: CommandError } => ({
  ok: false,
  error: {
    code: "command.internal",
    fate: "applied",
    ...(detail === undefined ? {} : { detail }),
  },
})

/**
 * Відповідь порту: сире значення чи відмова всього запиту. Інший виняток —
 * не відмова сервера, а дефект: він виходить назовні, як і в читанні.
 */
async function answerOf(
  request: () => Promise<unknown>
): Promise<{ ok: true; value: unknown } | { ok: false; error: CommandError }> {
  try {
    return { ok: true, value: await request() }
  } catch (error) {
    if (error instanceof CommandFailure)
      return { ok: false, error: error.error }
    throw error
  }
}

const retryReason = (item: CoreReadItem): string | undefined =>
  !item.ok &&
  item.error.code === "command.unavailable" &&
  (item.error.reason === BATCH_ABORTED || item.error.reason === BATCH_BUDGET)
    ? item.error.reason
    : undefined

// Маркер у логічній формі відрізняє від рядка відсутність ключа (`data-read.md` «Умовне читання й епоха версій»).
const isMarker = (entry: CatalogEntry, row: object) =>
  !Object.hasOwn(row, entry.keyName) && "known" in row

// Імена, які частковий маркер мусить нести: колонки `copy` об'єкта й колонки
// посилань `include` частини.
const carriedNames = (entry: CatalogEntry, query: RowsQuery): string[] => [
  ...entry.attributes.filter((a) => a.copy === true).map((a) => a.name),
  ...("include" in query ? (query.include ?? []) : []),
]

const carries = (row: object, names: readonly string[]) => {
  const copies = (row as { copies?: Record<string, unknown> }).copies
  return names.every(
    (name) => copies !== undefined && Object.hasOwn(copies, name)
  )
}

const inKnown = (row: object, known: KnownVersions) => {
  const at = (row as { known?: unknown }).known
  return (
    Number.isSafeInteger(at) &&
    (at as number) >= 0 &&
    (at as number) < known.keys.length
  )
}

/**
 * Creates the core read source. A query the mapping refuses never reaches the
 * adapter: an untranslatable value or a name outside the catalog is
 * `CommandFailure` `command.invalid` with its logical `path`. An answer of the wrong form, a count or
 * version value for a rows part, or a marker in a part that sent no `known`
 * is `command.internal` of that part.
 *
 * Parts the server did not run (`batch-aborted` after a failed part,
 * `batch-budget`) go again through the limiter: `batch-aborted` parts in a
 * next request, the first after a pause that doubles every round; a
 * `batch-budget` part in a request of its own, where no other part shares
 * the budget. `response-too-large` is not
 * retried: the caller halves its keys.
 */
export function createCoreSource(
  sourceFor: (object: MetadataRef) => SourceAdapter,
  index: CatalogIndex,
  limiter: ReadLimiter,
  server: ServerPort
): CoreSource {
  const decode = (
    part: CorePart,
    item: WireReadParts["items"][number],
    epoch: string | null
  ): CoreReadItem => {
    if (!item.ok) return { ok: false, error: errorFromWire(index, item.error) }
    if (part.type === "version") {
      const version = versionValueSchema.safeParse(item.value)
      return version.success
        ? { ok: true, type: "version", version: version.data }
        : internal()
    }
    if (part.type === "rights") {
      const rights = rightsValueSchema.safeParse(item.value)
      return rights.success
        ? { ok: true, type: "rights", value: rights.data }
        : internal()
    }
    if (!("rows" in item.value)) return internal()
    try {
      const value = readResultFromWire(index, part.query, item.value)
      if (!("rows" in value)) return internal()
      // Регістр не має ні маркерів, ні форми картки: решта перевірок — лише
      // частини об'єкта.
      if (part.type === "result")
        return { ok: true, rows: value as ReadRows, epoch }
      const { query } = part
      const entry = index.byRef.get(`${query.object.kind}.${query.object.name}`)
      if (entry !== undefined && !("tabularSection" in query)) {
        const markers = value.rows.filter((row) => isMarker(entry, row))
        // Маркер без `known`: ядро його не слало, тож сервер порушив
        // контракт. Рядок ТЧ маркером бути не може.
        if (markers.length > 0 && part.known === undefined) return internal()
        // Маркер — лише в епосі `known`, і його позиція — у межах `known`.
        if (
          part.known !== undefined &&
          markers.length > 0 &&
          (epoch !== part.known.epoch ||
            markers.some((row) => !inKnown(row, part.known!)))
        ) {
          return internal()
        }
        // Маркер несе кожну колонку `copy` і кожну колонку посилання `include`
        // частини: без них клієнт лишив би в тримуваному рядку стару копію чи
        // не знайшов би цілей (`data-read.md` «Умовне читання й епоха версій»).
        const carried = carriedNames(entry, query)
        if (markers.some((row) => !carries(row, carried))) return internal()
      }
      // Форма картки (читання даних «Запит читання»): відповідь несе кожну
      // ліниву колонку, а відсутнє значення — `null`. Рядок без ключа поля не
      // можна записати: ядро вважало б картку неповною й читало б її без кінця
      // (#640).
      if (entry !== undefined && "id" in query) {
        const lazy = entry.attributes
          .filter((a) => a.load === "lazy")
          .map((a) => a.name)
        const missing = lazy.filter((name) =>
          value.rows.some(
            (row) => !isMarker(entry, row) && !Object.hasOwn(row, name)
          )
        )
        if (missing.length > 0) {
          return {
            ok: false,
            error: {
              code: "command.internal",
              object: query.object,
              detail: `card answer of ${query.object.kind}.${query.object.name} lacks lazy field(s): ${missing.join(", ")}`,
            },
          }
        }
      }
      return { ok: true, rows: value as ReadRows, epoch }
    } catch (error) {
      // Сира форма відповіді — дефект джерела, а не вводу ядра: назовні
      // йде код, як у будь-якої відмови сервера.
      if (error instanceof WireDecodeError) return internal()
      throw error
    }
  }

  // Лічильник запитів джерела (`requestOf`).
  let requests = 0

  // Пізня відмова шлюзу (`stale-client`, ядро даних «Звірка сумісності й
  // контракт сесії»): частина, що вже стоїть у черзі обмежувача, не йде на
  // сервер, коли дійде черга. Липкість дає позначка ядра, власної множини
  // джерело не тримає.
  const isRefused = (
    part: CorePart,
    staleObject: ReadOptions["staleObject"]
  ): boolean => {
    const target = partTarget(part)
    return (
      target !== undefined &&
      staleObject?.(`${target.kind}.${target.name}`) === true
    )
  }
  const refusal = (part: CorePart): CoreReadItem => ({
    ok: false,
    error: { code: "command.stale-client", object: partTarget(part)! },
  })

  // Адаптер Server Function приймає й частини без об'єкта; адаптер-
  // перевизначення — лише частини запитів. Групи без адаптера (`null`) —
  // самі частини каталогу, коли жоден об'єкт не читає Server Function.
  const readVia = (
    adapter: SourceAdapter | null,
    wires: readonly WireReadPart[],
    options?: RequestOptions
  ): Promise<WireReadParts> =>
    adapter === null || adapter.read === server.read
      ? server.read(wires, options)
      : adapter.read(
          wires.filter((wire): wire is WireQueryPart => wire.type === "query"),
          options
        )

  let closed = false

  /**
   * Відповідь запиту або кінець чекання: межа часу чи закриття сесії. Кінець
   * чекання скасовує запит причиною `late` чи `onClose` і звільняє місце
   * обмежувача, бо чекає саме його задача. Пізня відповідь нікуди не йде:
   * змагання вже вирішене. Без `onClose` закриття лише знімає межу, а запит
   * летить далі.
   */
  const answered = async <T>(
    request: (options?: RequestOptions) => Promise<T>,
    sleep: ReadOptions["sleep"],
    timeoutMs: number | undefined,
    late: CommandError,
    onClose?: () => Error
  ): Promise<T> => {
    if (timeoutMs === undefined) return request()
    const abort = new AbortController()
    const done = new AbortController()
    try {
      return await Promise.race([
        request({ signal: abort.signal }),
        sleep(timeoutMs, done.signal).then(() => {
          // Сон будить і відповідь (`done`): тоді змагання вже вирішене, і
          // скасовувати нема чого.
          if (!done.signal.aborted) {
            if (closed && onClose === undefined)
              return new Promise<never>(() => {})
            abort.abort(closed ? onClose!() : new CommandFailure(late))
          }
          throw abort.signal.reason
        }),
      ])
    } finally {
      done.abort()
    }
  }

  // Один запит — один слот обмежувача; відмова всього запиту (CommandFailure
  // адаптера: транспорт, `session-changed`) стає відмовою кожної його частини.
  const send = async (
    adapter: SourceAdapter | null,
    queries: readonly CorePart[],
    wires: readonly WireReadPart[],
    origins: readonly (Flight | undefined)[],
    options: ReadOptions
  ): Promise<CoreReadItem[]> => {
    const { onRightsSent, onRead, ownFlight, staleObject } = options
    let answer: WireReadParts | undefined
    // Частини, що справді пішли: добираються на старті задачі, не при постановці.
    let live: number[] = []
    let request = 0
    try {
      answer = await limiter.run(() => {
        live = queries.flatMap((part, i) =>
          isRefused(part, staleObject) ? [] : [i]
        )
        request = ++requests
        // Подія — на кожну живу частину, у мить номера запиту: частину,
        // відмовлену без запиту (`stale-object`, закритий обмежувач), задача
        // сюди не доводить.
        for (const i of live) {
          const flight = origins[i]
          const event =
            flight === undefined || ownFlight?.(flight) === false
              ? undefined
              : readEvent(flight, request)
          if (event !== undefined) onRead?.(event)
        }
        // Строк знімка — від справжньої відправки, а не від черги слотів:
        // інакше знімок після довгої черги приходив би вже простроченим.
        if (live.some((i) => queries[i]!.type === "rights")) onRightsSent?.()
        return live.length === 0
          ? Promise.resolve(undefined)
          : answered(
              (requestOptions) =>
                readVia(
                  adapter,
                  live.map((i) => wires[i]!),
                  requestOptions
                ),
              options.sleep,
              options.readTimeoutMs,
              { code: "command.timeout" },
              () => new ReadLimiterClosed()
            )
      })
    } catch (error) {
      if (!(error instanceof CommandFailure)) throw error
      return numbered(
        queries.map(() => ({ ok: false, error: error.error })),
        live,
        request
      )
    }
    if (answer === undefined) return queries.map(refusal)
    const { epoch, items } = answer
    // Рівно по відповіді на частину: інакше порядок не співставити.
    if (items.length !== live.length)
      return numbered(queries.map(internal), live, request)
    return queries.map((part, i) => {
      const at = live.indexOf(i)
      if (at < 0) return refusal(part)
      const item = decode(part, items[at]!, epoch)
      requestOfItem.set(item, request)
      return item
    })
  }

  // Відмова вже надісланого запиту — теж відповідь цього запиту: подія
  // `watchReads` його живих частин має номер, тож `requestOf` їхніх відмов
  // мусить його дати (значення відмов не змінюються).
  const numbered = (
    items: CoreReadItem[],
    live: readonly number[],
    request: number
  ): CoreReadItem[] => {
    for (const i of live) requestOfItem.set(items[i]!, request)
    return items
  }

  const group = async (
    adapter: SourceAdapter | null,
    slots: readonly number[],
    queries: readonly CorePart[],
    wires: readonly WireReadPart[],
    out: CoreReadItem[],
    options: ReadOptions
  ): Promise<void> => {
    const { sleep, origins } = options
    let pending = slots
    // Частини, що отримали `batch-budget`: наступного разу кожна йде
    // окремим запитом. Сама в запиті частина не ділить бюджет ні з ким і
    // `batch-budget` вже не отримає; той самий склад запиту знову не вмістив
    // би її (резерв невиконаних частин) чи пропускав би по одній за прохід.
    const apart = new Set<number>()
    for (let round = 0; pending.length > 0; round++) {
      const requests: number[][] = []
      const together = pending.filter((slot) => !apart.has(slot))
      for (let i = 0; i < together.length; i += READ_BATCH_MAX) {
        requests.push(together.slice(i, i + READ_BATCH_MAX))
      }
      for (const slot of pending) if (apart.has(slot)) requests.push([slot])
      const again: number[] = []
      let aborted = false
      await Promise.all(
        requests.map(async (request) => {
          const items = await send(
            adapter,
            request.map((slot) => queries[slot]!),
            request.map((slot) => wires[slot]!),
            request.map((slot) => origins?.[slot]),
            options
          )
          request.forEach((slot, i) => {
            out[slot] = items[i]!
            const reason = retryReason(items[i]!)
            if (reason === undefined) return
            again.push(slot)
            if (reason === BATCH_BUDGET) apart.add(slot)
            aborted ||= reason === BATCH_ABORTED
          })
        })
      )
      if (round >= BATCH_RETRY_MAX) return
      pending = again.sort((a, b) => a - b)
      // Збій бази в попередній частині: пауза росте, щоб не бити в неї
      // повторами; `batch-budget` — просто не вмістилось, пауза не потрібна.
      if (aborted && pending.length > 0) {
        await sleep(BATCH_RETRY_PAUSE_MS * 2 ** round)
      }
    }
  }

  /**
   * Результат `run` за операціями. Значення — від сервера: хибна форма
   * рядка, зміни поза каталогом, елементів не стільки, скільки операцій, чи
   * `null` не на позиції операції без рядка — дефект сервера, а не вводу ядра.
   */
  const decodeRun = (
    // `undefined` — пакет регістра: рядка його відповідь не має.
    entry: CatalogEntry | undefined,
    operations: CommandPackage,
    value: unknown
  ): CoreRunResult => {
    const parsed = wireRunResultFor(operations).safeParse(value)
    if (!parsed.success) return unreadRun()
    const answer = parsed.data
    const mapped = changesFromWire(index, answer.changes)
    if (!mapped.ok) return unreadRun()
    const { epoch } = answer
    // Елементів рівно стільки, скільки операцій: це звірив `wireRunResultFor`.
    const ran: Extract<CoreRunResult, { ok: true }>["operations"] = []
    try {
      for (const [at, element] of answer.operations.entries()) {
        const { previousVersion, writtenVersion } = element
        // Відповідь понад бюджет: рядок ядро перечитує за ключем. Операція
        // без рядка, видимого клієнту (спека принципалів §5.2): ні
        // write-back, ні перечитування — читати нема чого.
        const wire = answer.rowsOmitted ? undefined : answer.operations[at]!.row
        const row =
          wire === undefined || wire === null
            ? wire
            : // Рядок `write` — лише `null`: це звірив `wireRunResultFor`.
              serverRow(entry!, decodeRow(entry!, wire), epoch)
        const operation = operations[at]!
        const id = "id" in operation ? operation.id : undefined
        // Рядок чужого ключа write-back записав би не туди: це дефект сервера
        // за будь-якої позиції, тож не пишеться жоден рядок пакета.
        if (
          row &&
          id !== undefined &&
          row.key.toLowerCase() !== id.toLowerCase()
        )
          return unreadRun()
        ran.push({ row, previousVersion, writtenVersion })
      }
      return { ok: true, operations: ran, changes: mapped.value, epoch }
    } catch (error) {
      if (error instanceof CommandFailure) return unreadRun(error.error.detail)
      if (error instanceof WireDecodeError) return unreadRun()
      throw error
    }
  }

  return {
    close() {
      closed = true
      limiter.close()
    },
    async run(part, options) {
      const operations = part.package
      const { action, object } = operations[0]!
      const name = `${object.kind}.${object.name}`
      // Ціль обирає дія, як у мапінгу: `write` — лише регістр, решта — об'єкт.
      const entry = action === "write" ? undefined : index.byRef.get(name)
      const target = action === "write" ? index.registerByRef.get(name) : entry
      if (target?.kernelHash === undefined) {
        throw new Error("unreachable: run: object outside the catalog")
      }
      if (operations.length > BATCH_MAX)
        return {
          ok: false,
          error: notSent({
            code: "command.invalid",
            reason: LIMIT_REASONS.batchTooLarge,
          }),
        }
      const wires: WireOperation[] = []
      for (const operation of operations) {
        const mapped = operationToWire(index, operation)
        if (!mapped.ok) {
          if ("invalid" in mapped)
            return { ok: false, error: notSent(mapped.invalid) }
          throw new Error("unreachable: run: name outside the catalog")
        }
        wires.push(mapped.value)
      }
      // Епоха належить версії викликача: `create` її не несе.
      const versioned = operations.some(
        (operation) =>
          "expectedVersion" in operation &&
          operation.expectedVersion !== undefined
      )
      const { id, kernelHash } = target
      // Хеш ядра лише об'єкта чи регістра пакета: за ним сервер звіряє контракт, з
      // яким клієнт зібрав команду (`client-data.md` «Звірка сумісності й контракт сесії»). Запис не займає слота читання.
      const request = (requestOptions?: RequestOptions) =>
        server.run(
          {
            ...(wires.length === 1
              ? { operation: wires[0]! }
              : { batch: wires }),
            kernels: { [id]: kernelHash },
            ...(versioned && part.epoch !== null
              ? { versionEpoch: part.epoch }
              : {}),
          },
          requestOptions
        )
      // Закриття запису не скасовує: він міг ще не дійти до сервера, а людина
      // вже натиснула «Зберегти».
      const answer = await answerOf(() =>
        options === undefined
          ? request()
          : answered(request, options.sleep, options.runTimeoutMs, {
              code: "command.timeout",
              fate: "unknown",
            })
      )
      return answer.ok ? decodeRun(entry, operations, answer.value) : answer
    },
    async read(requested, options) {
      // Адаптер без `capabilities.include` не віддає `included`: частина йде
      // без `include`, а цілі ядро дочитує само (`client-data.md` «Швидкодія», «`include` тим самим запитом»).
      const parts = requested.map((part): CorePart => {
        if (part.type !== "query" || !("include" in part.query)) return part
        if (sourceFor(part.query.object).capabilities.include) return part
        const query = { ...part.query }
        delete (query as { include?: unknown }).include
        return { ...part, query }
      })
      const wires = parts.map((part): WireReadPart => {
        if (part.type === "version") return { type: "version" }
        if (part.type === "rights") {
          return part.known === undefined
            ? { type: "rights" }
            : { type: "rights", known: part.known }
        }
        const mapped = readPartToWire(
          index,
          part.type === "result" ? { type: "query", query: part.query } : part
        )
        if (!mapped.ok) throw new CommandFailure(mapped.invalid)
        return mapped.value
      })
      // Адаптер обирається на кожну частину: застосунок може дати окреме
      // джерело кожному об'єкту (читання даних «Адаптер джерела»); частини
      // одного адаптера йдуть разом.
      const groups = new Map<SourceAdapter | null, number[]>()
      parts.forEach((part, slot) => {
        if (part.type !== "query") return
        const adapter = sourceFor(part.query.object)
        groups.set(adapter, [...(groups.get(adapter) ?? []), slot])
      })
      // Частини каталогу (службові й сторінки регістрів: адаптера-перевизначення
      // регістр не має) ідуть у запиті Server Function; якщо жоден об'єкт її
      // не читає, вони йдуть самі.
      const catalogue = [...groups.keys()].find(
        (adapter) => adapter?.read === server.read
      )
      parts.forEach((part, slot) => {
        if (part.type === "query") return
        const key = catalogue ?? null
        groups.set(key, [...(groups.get(key) ?? []), slot])
      })
      const items: CoreReadItem[] = []
      await Promise.all(
        [...groups].map(([adapter, slots]) =>
          group(
            adapter,
            // Службові частини першими (`client-data.md` «Швидкодія», «Пакет читань»): помилка бази в частині
            // даних їх не скасовує.
            [...slots].sort(
              (a, b) =>
                Number(partTarget(parts[a]!) !== undefined) -
                  Number(partTarget(parts[b]!) !== undefined) || a - b
            ),
            parts,
            wires,
            items,
            options
          )
        )
      )
      return { items }
    },
  }
}

/**
 * A view of `source` that records the epoch of every answered part, in the
 * order of arrival: a read applies only after the session accepted every
 * epoch it carries (`docs/architecture/client-data.md` «Сховища, власність рядка й версія», «Епоха версій») — a key absent from an answer has no
 * row to carry it. Its reads carry `flight`.
 */
export function tracked(
  source: StoreSource,
  flight: Flight
): {
  source: BoundSource
  epochs: Set<string | null>
} {
  const epochs = new Set<string | null>()
  const inner = bound(source, flight)
  return {
    epochs,
    source: {
      ...inner,
      async read(parts) {
        const result = await inner.read(parts)
        for (const item of result.items)
          if (item.ok && "epoch" in item) epochs.add(item.epoch)
        return result
      },
    },
  }
}

/**
 * Reads one part and returns its rows; a failed part is `CommandFailure` of
 * its error. For the callers that read one query at a time.
 */
export async function readOne(
  source: BoundSource,
  query: RowsQuery
): Promise<ReadRows & { epoch: string | null }> {
  const [item] = (await source.read([{ type: "query", query }])).items
  if (item === undefined || !item.ok || !("rows" in item)) {
    throw new CommandFailure(
      item !== undefined && !item.ok ? item.error : { code: "command.internal" }
    )
  }
  return { ...item.rows, epoch: item.epoch }
}

/**
 * The row a partial marker stands for (`docs/architecture/data-read.md`
 * «Умовне читання й епоха версій»): the held row with the values of the `copy`
 * attributes the marker carries. Only those attributes are taken — key, version
 * and the rest of `copies` are ignored, because a defective server must not
 * move a row's version through a marker.
 */
export function rowFromMarker(
  entry: CatalogEntry,
  held: ServerRow,
  marker: KnownMarker
): ServerRow {
  const values = { ...held.values }
  for (const attribute of entry.attributes) {
    if (
      attribute.copy === true &&
      marker.copies !== undefined &&
      Object.hasOwn(marker.copies, attribute.name)
    ) {
      values[attribute.name] = marker.copies[attribute.name]
    }
  }
  return { ...held, values: frozenValues(values) }
}

/** The most keys one list request by keys may carry. */
const KEYS_PER_REQUEST_MAX = Math.min(READ_LIMIT_MAX, FILTER_IN_MAX)

/**
 * Options of {@link readKeys}: the list form reads keys in chunks of
 * `keysPerRequest` (1 to `READ_LIMIT_MAX`); `form: "card"` reads each key by
 * the card form, lazy columns included.
 */
export type ReadKeysOptions = (
  | { readonly form?: "list"; readonly keysPerRequest: number }
  | { readonly form: "card" }
) & {
  /**
   * The `known` of a read of these keys (`docs/architecture/client-data.md` «Швидкодія»); asked for each
   * request, the halves of a split one included. Without it no part
   * carries `known`.
   */
  readonly known?: (keys: readonly Key[]) => KnownSnapshot | undefined
  /**
   * List form only: the order whose fields through references the server gives
   * as cells, and who takes them, a row after a row. The result keeps no order.
   */
  readonly order?: {
    readonly by: OrderBy
    readonly take: (row: ServerRow, cells: ReadCells, request: number) => void
  }
}

const isTooLarge = (error: CommandError): boolean =>
  error.code === "command.invalid" &&
  error.reason === LIMIT_REASONS.responseTooLarge

/**
 * A confirmed row of `entry` from logical values; a row without its key, its
 * version or, for a scoped object, the value of its scope field breaks the
 * source contract and is `CommandFailure` `command.internal`. Every row the store takes from an
 * answer is built here.
 */
export function serverRow(
  entry: CatalogEntry,
  values: Record<string, unknown>,
  versionEpoch: string | null
): ServerRow {
  const key = values[entry.keyName]
  const version = values[entry.versionName]
  if (typeof key !== "string" || typeof version !== "number") {
    throw new CommandFailure({ code: "command.internal" })
  }
  // Без скоупу сховище підняло б версію рядка й лишило б його під старою
  // парою прав, а з порожнім поклало б під пару, якої не буває: `purge` такого
  // рядка не знайшов би. Колонка скоупу об'єкта — `NOT NULL`.
  const scope = scopeFieldOf(entry)
  if (
    scope !== undefined &&
    (typeof values[scope] !== "string" || values[scope] === "")
  ) {
    throw new CommandFailure({
      code: "command.internal",
      detail: `A row of ${entry.kind}.${entry.name} has no value in the scope field "${scope}". Every row of a scoped object carries its key, version and scope. Return the column "${entry.scopeColumn}", never empty, in every row of the answer.`,
    })
  }
  return { key, version, versionEpoch, values: frozenValues(values) }
}

/**
 * The rows of an answer. A marker of a part with `known` becomes the held row
 * it stands for plus its copies, with `marker` set: the store applies it as a
 * confirmation, not as new values (`ObjectStore.applyMarker`). A marker
 * outside `snapshot` is a defect of the source.
 */
export function rowsOf(
  entry: CatalogEntry,
  rows: ReadRows["rows"],
  versionEpoch: string | null,
  snapshot?: KnownSnapshot
): ServerRow[] {
  return rows.map((values) =>
    snapshot === undefined || !isMarker(entry, values)
      ? serverRow(entry, values, versionEpoch)
      : markedRow(entry, snapshot, values, versionEpoch)
  )
}

function markedRow(
  entry: CatalogEntry,
  snapshot: KnownSnapshot,
  marker: object,
  versionEpoch: string | null
): ServerRow {
  const held = snapshot.held[(marker as { known: number }).known]
  if (held === undefined) {
    throw new CommandFailure({ code: "command.internal" })
  }
  const resolved = rowFromMarker(entry, held, marker as KnownMarker)
  return {
    key: resolved.key,
    version: resolved.version,
    versionEpoch: effectiveEpoch(versionEpoch, held.versionEpoch),
    values: resolved.values,
    marker: held,
  }
}

/**
 * Reads one rows part of the object of `entry` and returns its rows in
 * answer order (markers resolved, see {@link rowsOf}); a failed part is
 * `CommandFailure` of its error. `snapshot` is the `known` the part carries.
 */
export async function readRows(
  source: BoundSource,
  entry: CatalogEntry,
  query: RowsQuery,
  snapshot?: KnownSnapshot
): Promise<{
  rows: ServerRow[]
  /** The `cells` of the answer, in the order of `rows`. */
  cells: ReadRows["cells"]
  /** The number of its request ({@link requestOf}). */
  request: number
  /** The raw `included` of the answer, keyed `"<kind>.<name>"`. */
  included: ReadRows["included"]
  more: boolean
  epoch: string | null
}> {
  const [item] = (
    await source.read([
      {
        type: "query",
        query,
        ...(snapshot === undefined ? {} : { known: snapshot.known }),
      },
    ])
  ).items
  if (item === undefined || !item.ok || !("rows" in item)) {
    throw new CommandFailure(
      item !== undefined && !item.ok ? item.error : { code: "command.internal" }
    )
  }
  return {
    rows: rowsOf(entry, item.rows.rows, item.epoch, snapshot),
    cells: item.rows.cells,
    request: requestOf(item) ?? 0,
    included: item.rows.included,
    more: item.rows.more === true,
    epoch: item.epoch,
  }
}

/**
 * Reads the lines of a tabular section and the header of its owner (card
 * form) in one call: the batcher sends both parts as one request (row 22,
 * sync kernel spec §5.14). The first failed part, in the order of the parts,
 * is the failure of the read.
 */
export async function readSectionWithHeader(
  source: BoundSource,
  entry: CatalogEntry,
  query: RowsQuery,
  header: RowsQuery,
  snapshot?: KnownSnapshot
): Promise<{
  section: ReadRows & { epoch: string | null }
  header: ServerRow[]
}> {
  const { items } = await source.read([
    { type: "query", query },
    {
      type: "query",
      query: header,
      ...(snapshot === undefined ? {} : { known: snapshot.known }),
    },
  ])
  const rowsPart = (item: (typeof items)[number] | undefined) => {
    if (item === undefined || !item.ok || !("rows" in item)) {
      throw new CommandFailure(
        item !== undefined && !item.ok
          ? item.error
          : { code: "command.internal" }
      )
    }
    return item
  }
  const lines = rowsPart(items[0])
  const head = rowsPart(items[1])
  return {
    section: { ...lines.rows, epoch: lines.epoch },
    header: rowsOf(entry, head.rows.rows, head.epoch, snapshot),
  }
}

/**
 * Reads rows of the object of `entry` by keys (form `keys`, `docs/architecture/client-data.md` «Сховища, власність рядка й версія») — the single
 * path of every re-read by key. The list form goes by `keysPerRequest` keys
 * per request; on `response-too-large` a chunk is halved down to one key,
 * and one key over the budget passes the failure on. A key without a row in
 * the answer is absent from the result.
 */
export async function readKeys(
  source: BoundSource,
  entry: CatalogEntry,
  keys: readonly Key[],
  options: ReadKeysOptions
): Promise<ServerRow[]> {
  // Об'єкт — із запису каталогу: окремий параметр міг би з ним розійтися.
  const object: MetadataRef = { kind: entry.kind, name: entry.name }
  const toRows = (
    item: Extract<CoreRowsItem, { ok: true }>,
    snapshot: KnownSnapshot | undefined
  ) => {
    const rows = rowsOf(entry, item.rows.rows, item.epoch, snapshot)
    for (const [i, cells] of (item.rows.cells ?? []).entries())
      options.order?.take(rows[i]!, cells, requestOf(item) ?? 0)
    return rows
  }
  // Усі частини — одним викликом: запити по `READ_BATCH_MAX` і слот на запит
  // вирішує джерело. Перша відмова за порядком частин — відмова читання.
  const readParts = async (
    queries: readonly RowsQuery[],
    snapshots: readonly (KnownSnapshot | undefined)[]
  ) => {
    const { items } = await source.read(
      queries.map((query, at): CorePart => {
        const snapshot = snapshots[at]
        return {
          type: "query",
          query,
          ...(snapshot === undefined ? {} : { known: snapshot.known }),
        }
      })
    )
    return items.map((item): CoreRowsItem => {
      if (!item.ok) return item
      if (!("rows" in item)) {
        throw new CommandFailure({ code: "command.internal" })
      }
      return item
    })
  }
  const readAll = async (
    queries: readonly RowsQuery[],
    snapshots: readonly (KnownSnapshot | undefined)[]
  ) => {
    const items = await readParts(queries, snapshots)
    const failed = items.find((item) => !item.ok)
    if (failed !== undefined && !failed.ok) {
      throw new CommandFailure(failed.error)
    }
    return items
  }
  if (options.form === "card") {
    // Форма картки читає один ключ: ділити нічого, понад бюджет — відмова.
    const snapshots = keys.map((id) => options.known?.([id]))
    const items = await readAll(
      keys.map((id) => ({ object, id })),
      snapshots
    )
    return items.flatMap((item, at) =>
      item.ok && "rows" in item ? toRows(item, snapshots[at]) : []
    )
  }
  const { keysPerRequest } = options
  if (
    !Number.isSafeInteger(keysPerRequest) ||
    keysPerRequest < 1 ||
    keysPerRequest > KEYS_PER_REQUEST_MAX
  ) {
    throw new Error("unreachable: keysPerRequest is validated by limitsOf")
  }
  const queryOf = (chunk: readonly Key[]): RowsQuery => ({
    object,
    where: { attribute: entry.keyName, op: "in", value: [...chunk] },
    ...(options.order === undefined ? {} : { orderBy: options.order.by }),
    limit: chunk.length,
  })
  // Частини, що не вмістились у бюджет відповіді, діляться навпіл і йдуть
  // наступним викликом; один ключ понад бюджет — відмова назовні. Рядки —
  // по частині, щоб склеїти половини в порядку ключів.
  const readChunks = async (
    chunks: readonly (readonly Key[])[]
  ): Promise<ServerRow[][]> => {
    const snapshots = chunks.map((chunk) => options.known?.(chunk))
    const items = await readParts(chunks.map(queryOf), snapshots)
    const rows: ServerRow[][] = []
    const halves: Key[][] = []
    const halved: number[] = []
    for (const [at, item] of items.entries()) {
      const chunk = chunks[at]!
      if (item.ok && "rows" in item) {
        rows[at] = toRows(item, snapshots[at])
      } else if (isTooLarge(item.error) && chunk.length > 1) {
        const half = Math.ceil(chunk.length / 2)
        halved.push(at)
        halves.push(chunk.slice(0, half), chunk.slice(half))
      } else {
        throw new CommandFailure(item.error)
      }
    }
    if (halves.length > 0) {
      const again = await readChunks(halves)
      halved.forEach((at, i) => {
        rows[at] = [...again[2 * i]!, ...again[2 * i + 1]!]
      })
    }
    return rows
  }
  const chunks: Key[][] = []
  for (let i = 0; i < keys.length; i += keysPerRequest) {
    chunks.push(keys.slice(i, i + keysPerRequest))
  }
  return (await readChunks(chunks)).flat()
}
