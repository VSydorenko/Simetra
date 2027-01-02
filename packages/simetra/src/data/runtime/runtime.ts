import {
  CommandFailure,
  LIMIT_REASONS,
  PAYLOAD_MAX_BYTES,
  catalogIndex,
  clientCatalogSchema,
  dataResponseSchema,
  errorFromWire,
  jsonBytes,
  reportFields,
  reportName,
  runResponseSchema,
  type CommandError,
  type DataRequest,
  type DataResponse,
  type DataTransport,
  type OrderBy,
  type RequestOptions,
  type RunResponse,
  type SignalTransport,
  type SourceAdapter,
} from "simetra/model"
import {
  reportPort,
  selectSource,
  serverFunctionAdapter,
  serverFunctionPort,
} from "../adapter"
import { createWriter } from "../data-writer"
import { DataError, count, ident, namesOf, what } from "../errors"
import { createCore, limitsOf } from "../store/core"
import { createFillCall } from "../store/fill-call"
import { createReportStore } from "../store/report-store"
import { createCoreSource, createReadLimiter } from "../store/source"
import { notSent } from "../store/write-fate"
import {
  answerOf,
  type CanAnswer,
  type CanOptions,
  type PlannedRead,
} from "../store/rights"
import type {
  CloseReason,
  CoreLimits,
  CoreLogEntry,
  CoreSnapshot,
  PreloadedView,
  ViewSpec,
} from "../store/types"
import type { PreloadedResult, ResultSpec } from "../store/result-view"
import { bindRuntimeHandle, type RuntimeRequest } from "./handle"

/** The data runtime of one user session (`docs/architecture/client-data.md` «Сесія й рантайм»). */
export interface DataRuntime {
  /** The session `sub`; every request of this runtime carries it. */
  readonly subject: string
  /** Closes the runtime; later requests are refused without the transport. */
  dispose(): void
  /**
   * Holds the view `spec` until its first subscription or `ttlMs` (default
   * 5 s) and resolves after its first load: for a router loader
   * (`docs/architecture/client-data.md` «Сесія й рантайм»). The answer is what was read by then: empty
   * `rows` mean «there are none» only with `status` `ready` or `refreshing`. Throws synchronously on a refused spec (a `DataError`: `data.view-spec-invalid`, `data.unknown-object`, …).
   */
  preload(spec: ViewSpec, options?: { ttlMs?: number }): Promise<PreloadedView>
  /**
   * The same for a result of a register. The first subscription shows the rows
   * without a read of its own; a result nobody watches any more is read again.
   */
  preload(
    spec: ResultSpec,
    options?: { ttlMs?: number }
  ): Promise<PreloadedResult>
  /**
   * Reads the rights snapshot for a server loader, so that the server HTML
   * and the first client frame answer {@link DataRuntime.can} from it. Never
   * rejects: resolves on the first outcome of the read — the snapshot, a
   * failure (the answers stay `"awaiting-snapshot"` in the HTML) or the close
   * of the runtime — without waiting for retries. Called in the same tick as
   * {@link DataRuntime.preload}, in either order, it shares the request of the
   * page; it joins a read already in flight. Resolves at once, sending
   * nothing, when the snapshot is held, the catalog has no `rightsSnapshot`,
   * or the runtime is closed.
   */
  preloadRights(): Promise<void>
  /**
   * The list strategy of `object` (`"<kind>.<name>"`): `window` unless the
   * settings name it. Give `orderBy` of the list too: an order by a field through
   * references has only the `window`.
   */
  residencyOf(object: string, orderBy?: OrderBy): "full" | "window"
  readonly disposed: boolean
  /**
   * The snapshot of the ready held views for the client (`docs/architecture/client-data.md` «SSR-гідратація»):
   * `meta` names the subject the rows were read for. Throws
   * `DataError` `data.dehydrate-closed` once the runtime is disposed, and
   * `data.dehydrate-after-write` while a write is in the journal. The server calls it, then `dispose()`.
   */
  dehydrate(): DataSnapshot
  /**
   * Takes a snapshot before the first render: every view of it is held,
   * loaded and ready. Throws a `DataError`, writing nothing: `data.snapshot-invalid` when
   * the `format` is unknown or a value of a row has no full copy (the runtime
   * keeps a copy; the snapshot stays yours), `data.snapshot-subject-mismatch` when
   * `meta.subject` is not this runtime's, `data.hydrate-not-fresh` when the
   * runtime was already hydrated or holds views. Does nothing after `dispose()`. A snapshot of
   * another subject never enters this runtime.
   */
  hydrate(snapshot: DataSnapshot): void
  /**
   * Ends the hydration, once: reconciles with the server (the catalog
   * version, one re-read of every visible view) in one microtask. A repeat
   * does nothing, so StrictMode is safe.
   */
  endHydration(): void
  /** Whether the host shows the application; starts as `options.visible`. */
  readonly visible: boolean
  /**
   * Marks the application hidden; the host calls it on `visibilitychange`
   * to `hidden`. Idempotent, sends nothing, and does nothing after
   * `dispose()`.
   */
  suspend(): void
  /**
   * Marks the application visible again; the host calls it on
   * `visibilitychange` to `visible` and on `focus`. Does nothing after
   * `dispose()`. A call less than a second after the
   * last accepted one only sets `visible`. An accepted call asks for the
   * catalog version and re-reads the visible views last refreshed longer ago
   * than `limits.resumeMinIntervalMs` (or never), in one microtask.
   */
  resume(): void
  /**
   * The rights answer (`docs/architecture/client-data.md`
   * «Кеш прав клієнта» «Обчислювач») for `action` (a vocabulary word or the id
   * of a custom action) on `object` (`"<Kind>.<Name>"`):
   *
   * - `"allowed"` — a grant with the extent `any` acts in `options.scope`;
   *   show the command active.
   * - `"denied"` — for `read`, no read grant acts in the scope; for another
   *   action, the user has no grant row of that action at all; or the scope
   *   is outside the user's scope set. Hide the command.
   * - `"awaiting-snapshot"` — there is no rights snapshot yet, or the scope is
   *   the new root of an own `create` whose snapshot has not come; a `rights`
   *   read is in flight or planned and will decide it. Show the command
   *   disabled ("checking rights").
   * - `"server-decides"` — the answer depends on the row (`own`, a dimension,
   *   a container) or on a boundary the snapshot does not describe; the object
   *   has no rights contract; a scoped object is asked without a scope; the
   *   catalog carries no rights snapshot; or no rights read is coming (no
   *   subscriber, the retry budget is spent).
   *   Show the command active: the database is the barrier and refuses with
   *   `command.forbidden`.
   *
   * A register answers `"read"` and `"write"` by the grant rows of the
   * snapshot (`"read"` — by its `publicRead` too): `"denied"` when none of them
   * can open a record of it, and for `"write"` when the register has no such
   * operation; otherwise `"server-decides"`, never `"allowed"`. Any other
   * action on a register is `"server-decides"`.
   *
   * Without a subscriber ({@link DataRuntime.onRightsChange}) nothing reads
   * the snapshot, so a call before the first one answers `"server-decides"`,
   * never waits forever — except between `hydrate` and `endHydration`: the
   * reconciliation after the hydration reads the rights, so a snapshot
   * decision awaits. `options.row` is accepted and not read yet. After
   * `dispose()` every call answers `"server-decides"`, for any `object`;
   * before it, throws `DataError` `data.unknown-object` on an object outside the catalog.
   */
  can(action: string, object: string, options?: CanOptions): CanAnswer
  /**
   * Calls `listener` whenever an answer of {@link DataRuntime.can} may have
   * changed; returns the unsubscribe. While subscribed, the runtime keeps
   * the rights snapshot fresh by the revalidation interval, and reads it when
   * there is none yet.
   */
  onRightsChange(listener: () => void): () => void
  /**
   * `true` while live updates have been missing for more than 10 seconds: all
   * that time there was no moment when every signal channel the runtime holds
   * was joined. It turns `false` as soon as every one is. It does not say
   * whether the signal service is configured at all — without a signal
   * transport it stays `false`, as after `dispose()`.
   */
  readonly liveUpdatesLost: boolean
  /**
   * Calls `listener` whenever {@link DataRuntime.liveUpdatesLost} changes;
   * returns the unsubscribe.
   */
  onLiveUpdatesChange(listener: () => void): () => void
}

/**
 * What the server hands to the client runtime (`docs/architecture/client-data.md` «SSR-гідратація»): plain JSON,
 * the same after `JSON.parse(JSON.stringify(...))`.
 */
export interface DataSnapshot {
  readonly meta: SnapshotMeta
  readonly core: CoreSnapshot
}

/** Who a {@link DataSnapshot} was taken for. */
export interface SnapshotMeta {
  /** The session `sub` of the runtime that took it. */
  readonly subject: string
}

export interface DataRuntimeOptions {
  /** The client catalog (`client-catalog.json`); validated on creation. */
  catalog: unknown
  transport: DataTransport
  /** The session `sub`. */
  subject: string
  /**
   * Called once when the server, or an override adapter, reports
   * `session-changed`; the runtime is already closed by then.
   */
  onSessionChanged?: () => void
  /**
   * Called once per object or register with its name `"<kind>.<name>"`, on its
   * transition to stale (its kernel, or the read form of the register, differs
   * from the server's or a part of a read or write is refused
   * `command.stale-client`; `docs/architecture/client-data.md` «Звірка
   * сумісності й контракт сесії»). It only offers a reload: the runtime never
   * reloads itself, so unsaved forms of other objects are not lost.
   */
  onStaleClient?: (object: string) => void
  /** The initial `visible` of the runtime (default `true`). */
  visible?: boolean
  /** The runtime journal (default `console.warn`); see {@link DataLogEntry}. */
  log?: (entry: DataLogEntry) => void
  /**
   * Source adapters (`docs/architecture/data-read.md` «Адаптер джерела»).
   * `override` maps a logical object name `"<kind>.<name>"` to a factory of its
   * adapter; a name outside the catalog is `DataError` `data.unknown-object`. Each factory is
   * called once on creation with this runtime's `subject` and transport wrapper
   * `send`: the adapter either reads through `send` (it sets `subject`) or
   * checks the `sub` of its own credentials against `subject` itself. A `CommandFailure` `command.unauthenticated`
   * `session-changed` from an override closes the runtime and calls
   * `onSessionChanged` once, as the same response of the transport does.
   */
  sources?: {
    override?: Readonly<
      Record<
        string,
        (context: {
          subject: string
          send: (request: DataRequest["request"]) => Promise<unknown>
        }) => SourceAdapter
      >
    >
  }
  /**
   * The list strategy per object (`docs/architecture/data-read.md`
   * «Адаптер джерела»): a map of logical names `"<kind>.<name>"` to
   * `full` or `window`; an object not named is `window`. A name outside the
   * catalog is `DataError` `data.unknown-object`; a strategy that is not
   * `full` or `window` is `data.residency-invalid`.
   */
  residency?: Readonly<Record<string, "full" | "window">>
  /** The row limit of a `full` view (default 5 000); overrides `limits.fullLimit`. */
  fullLimit?: number
  /** `full` over its limit fails with `data.full-too-large` (default `false`). */
  strict?: boolean
  /** Memory and request limits of the core (`docs/architecture/client-data.md` «Сховища, власність рядка й версія»); positive integers. */
  limits?: Partial<CoreLimits>
  /**
   * The signal transport of this runtime's `subject`
   * (`docs/architecture/realtime.md` «Порт каналу (T0)»): called once on
   * creation, only when the catalog has `rightsSnapshot`. The runtime owns the
   * transport: every way of closing it calls `close()` synchronously, before
   * `onSessionChanged`. A transport of another subject is never reused.
   */
  signals?: (subject: string) => SignalTransport
}

/**
 * An entry of the runtime journal (`docs/architecture/client-data.md` «Сесія й рантайм»). `transport-failed`: the
 * transport threw, rejected or answered outside the envelope (`error` is the
 * exception or the schema error); the caller saw `command.unavailable`. The
 * other kinds come from the data core.
 */
export type DataLogEntry =
  { kind: "transport-failed"; error: unknown } | CoreLogEntry

// Відмова рантайму після звичайного `dispose()` (вихід, зміна користувача з
// боку host-а): сесії рантайму вже немає, а проміс викликача мусить
// завершитися, а не висіти. Окрема причина, бо write-back і перечитування
// B3-3 мусять відрізнити «рантайм закрито — нічого не робити» від «сервер
// недоступний — перечитати»: без неї таблиця `client-write.md` «Помилки» перечитувала б після
// `dispose()`.
const DISPOSED: CommandError = {
  code: "command.unavailable",
  reason: LIMIT_REASONS.disposed,
}

// Зміна сесії, яку побачило ядро у відповіді `rights` (спека ядра §6, «Зміна суб'єкта»): та сама відмова,
// що її дає сервер, тож викликачі бачать один код.
const SESSION_CHANGED: CommandError = {
  code: "command.unauthenticated",
  reason: LIMIT_REASONS.sessionChanged,
}

const hasVersionPart = (request: RuntimeRequest): boolean =>
  request.type === "read" &&
  request.items.some(
    (item) =>
      typeof item === "object" &&
      item !== null &&
      (item as { type?: unknown }).type === "version"
  )

/**
 * The response carries a rights snapshot: its `rights` item answered `ok`.
 * A refused read or a failed item brings none from the new server.
 */
const rightsReceived = (
  request: RuntimeRequest,
  response: DataResponse | RunResponse
) => {
  if (request.type !== "read" || !response.ok) return false
  const items = (response.value as { items?: unknown } | null)?.items
  if (!Array.isArray(items)) return false
  return request.items.some(
    (item, slot) =>
      typeof item === "object" &&
      item !== null &&
      (item as { type?: unknown }).type === "rights" &&
      (items[slot] as { ok?: unknown } | null)?.ok === true
  )
}

const isSessionChanged = (error: CommandError) =>
  error.code === "command.unauthenticated" &&
  error.reason === LIMIT_REASONS.sessionChanged

/** Creates the data runtime of one user session (`docs/architecture/client-data.md` «Сесія й рантайм»). */
export function createDataRuntime(options: DataRuntimeOptions): DataRuntime {
  const parsed = clientCatalogSchema.safeParse(options.catalog)
  if (!parsed.success) {
    // Лише шляхи (імена полів схеми й індекси): значення каталогу в `what`
    // не йдуть.
    let paths = what``
    parsed.error.issues.slice(0, 5).forEach((issue, at) => {
      let path = what``
      for (const segment of issue.path) {
        if (typeof segment === "number") path = what`${path}[${count(segment)}]`
        else if (typeof segment === "string")
          path = what`${path}/${ident(segment)}`
      }
      paths = at === 0 ? path : what`${paths}, ${path}`
    })
    throw new DataError(
      "data.catalog-invalid",
      what`createDataRuntime: the catalog fails clientCatalogSchema at ${paths}`
    )
  }
  const catalog = parsed.data
  const index = catalogIndex(
    catalog.objects,
    catalog.registers,
    undefined,
    catalog.reports
  )
  const { transport, subject, onSessionChanged } = options
  // Усі перевірки — до першої фабрики адаптера: відмова створення не лишає
  // по собі адаптерів із побічними діями.
  // Невідоме ім'я викликача в `what` не повторюється: лише перелік каталогу.
  const known = namesOf([...index.byRef.keys()].map((n) => ({ name: n })))
  const overrides = Object.entries(options.sources?.override ?? {})
  for (const [name] of overrides) {
    if (!index.byRef.has(name)) {
      throw new DataError(
        "data.unknown-object",
        what`sources.override: a name that is not an object of the catalog; objects: ${known}`
      )
    }
  }
  const residency = new Map<string, "full" | "window">()
  for (const [name, strategy] of Object.entries(options.residency ?? {})) {
    const entry = index.byRef.get(name)
    if (entry === undefined) {
      throw new DataError(
        "data.unknown-object",
        what`residency: a name that is not an object of the catalog; objects: ${known}`
      )
    }
    if (strategy !== "full" && strategy !== "window") {
      throw new DataError(
        "data.residency-invalid",
        what`residency: ${ident(name)} is neither "full" nor "window"`
      )
    }
    residency.set(entry.id, strategy)
  }
  const { fullLimit } = options
  if (
    fullLimit !== undefined &&
    (!Number.isSafeInteger(fullLimit) || fullLimit < 1)
  ) {
    throw new DataError(
      "data.limit-invalid",
      what`fullLimit is not a positive integer`
    )
  }
  // Межі перевіряються тут, до обмежувача й фабрик: кожна хибна межа —
  // той самий `DataError` ядра, а не `RangeError` обмежувача.
  const limits = limitsOf({
    ...options.limits,
    ...(fullLimit === undefined ? {} : { fullLimit }),
  })
  const sink = options.log ?? ((entry: DataLogEntry) => console.warn(entry))
  const log = (entry: DataLogEntry) => {
    try {
      sink(entry)
    } catch {
      // Журнал недоступний — результат запиту від нього не залежить.
    }
  }
  const guarded = (step: () => void) => {
    try {
      step()
    } catch (thrown) {
      log({ kind: "listener-failed", error: thrown })
    }
  }
  // Причина закриття: після неї кожна відповідь, зокрема пізня, відхиляється
  // нею — рядки попереднього користувача викликачу не доходять.
  let closedWith: CommandError | undefined

  // Закриття рантайму — це закриття його ядра: одна purge-пачка (кожен
  // вигляд — `purged` з причиною), потім жодного запиту й запису (`client-data.md` «Сесія й рантайм», «Закриття з причиною»).
  // `closedWith` ставиться до `core.close`, щоб слухач purge-пачки вже не
  // відправив запиту.
  const close = (error: CommandError, reason: CloseReason) => {
    if (closedWith !== undefined) return
    // Причина закриття долі не несе: доля належить запиту, що її отримав, а
    // не закриттю, яке бачать інші запити (`docs/architecture/client-write.md` «Помилки»).
    const cause: CommandError = { ...error }
    delete cause.fate
    closedWith = cause
    // Транспорт закривається синхронно й першим: `core.close` усередині
    // `commit` відкладається, а host після колбека вже створює рантайм
    // нового користувача — старий не повинен більше нічого приймати.
    // Приймач спиняється раніше за транспорт: відкладений `core.close` ще не
    // настав, а вже поставлений перерахунок підписок підписав би закритий.
    // Збій одного кроку не лишає рантайм напівзакритим: транспорт і ядро
    // закриваються попри кидок `Unsubscribe` каналу чи `close()`.
    guarded(() => core.stopSignals())
    guarded(() => signalTransport?.close())
    try {
      core.close(reason)
    } catch {
      // Ядро не закривається всередині `commit` (кидає, лишаючись живим);
      // туди `dispose()` доходить, наприклад, з журналу host-а на
      // `full-truncated`. Закриття відкладається на мікрозадачу — вона
      // настає після `commit` і його сповіщення, — а запити рантайм
      // відхиляє вже зараз.
      queueMicrotask(() => core.close(reason))
    }
  }

  // `session-changed` з будь-якого шляху — відповідь транспорту чи відмова
  // адаптера-перевизначення, що сам звіряє `sub`: спершу закрити,
  // потім колбек — host у колбеку створює рантайм нового користувача, і
  // старий на цей момент уже не відповідає нікому. Колбек — один раз: після
  // першого закриття решта відмов сюди не доходить. Обидва шляхи кличуть це
  // після `await` чи в обробнику промісу, тобто поза будь-яким `commit`.
  const sessionChanged = (error: CommandError) => {
    if (closedWith !== undefined) return
    close(error, "session-changed")
    try {
      onSessionChanged?.()
    } catch (thrown) {
      // Збій колбека host-а не підміняє відмову запиту: викликач однаково
      // бачить `session-changed`, а збій виходить окремо, як неперехоплений.
      queueMicrotask(() => {
        throw thrown
      })
    }
  }

  // Відмова `session-changed` адаптера-перевизначення закриває рантайм так
  // само, як відповідь транспорту: інакше лишились би тільки помилка
  // вигляду, а решта виглядів — з рядками старого суб'єкта. Обробник
  // промісу завжди виконується мікрозадачею, тож навіть синхронний кидок
  // `read` закриває рантайм поза `commit`.
  const watchSessionChanged = (adapter: SourceAdapter): SourceAdapter => ({
    capabilities: adapter.capabilities,
    read(items, readOptions) {
      let pending: ReturnType<SourceAdapter["read"]>
      try {
        pending = adapter.read(items, readOptions)
      } catch (error) {
        pending = Promise.reject(error)
      }
      return pending.catch((error: unknown) => {
        if (error instanceof CommandFailure && isSessionChanged(error.error))
          sessionChanged(error.error)
        throw error
      })
    },
  })

  const send = async (
    request: RuntimeRequest,
    options: RequestOptions = {}
  ): Promise<unknown> => {
    const { signal } = options
    // Помилка запису несе долю ефекту (`docs/architecture/client-write.md` «Помилки»), читання — ні.
    const write = request.type === "run"
    // Відмова до транспорту: `run` не пішов.
    const unsent = (error: CommandError) =>
      new CommandFailure(write ? notSent(error) : error)
    // Відмова після передачі транспорту: доля — з того, що повернулось.
    const sent = (error: CommandError, fate: "applied" | "unknown") =>
      new CommandFailure(write ? { ...error, fate } : error)
    if (closedWith !== undefined) throw unsent(closedWith)
    const body: DataRequest = { subject, request }
    // Та сама міра й той самий код, що в host-а
    // (`docs/architecture/data-read.md` «Інваріанти безпеки»): межу хоста
    // ловить лише чужий клієнт.
    if (jsonBytes(body) > PAYLOAD_MAX_BYTES) {
      throw unsent({
        code: "command.invalid",
        reason: LIMIT_REASONS.payloadTooLarge,
      })
    }
    // Відповідь — від транспорту, а не від ядра: форму перевіряє схема
    // конверта. Без неї обірване тіло чи чужа відповідь з правдоподібними
    // `fate: "not_applied"` і повторюваним кодом відкрила б повтор вже
    // застосованого запису. Розбір — у тому самому `try`: кидок getter-а
    // відповіді хоста (хоч би й `CommandFailure` з `not_applied`) — збій
    // транспорту, а не відмова сервера.
    let parsed:
      | ReturnType<typeof runResponseSchema.safeParse>
      | ReturnType<typeof dataResponseSchema.safeParse>
    try {
      const raw = await (signal === undefined
        ? transport(body)
        : transport(body, { signal }))
      parsed = (write ? runResponseSchema : dataResponseSchema).safeParse(raw)
    } catch (error) {
      // Закритий рантайм важить більше за збій: `AbortError` після
      // `dispose()` чи пізня відмова — це «закрито», а не «недоступно».
      if (closedWith !== undefined) throw sent(closedWith, "unknown")
      // Скасований запит відмовляє причиною скасування, а не «недоступно»:
      // `AbortError` — наслідок нашої ж межі часу.
      if (signal?.aborted) {
        log({ kind: "transport-failed", error: signal.reason })
        throw signal.reason
      }
      // Сирий виняток обійшов би таблицю `client-write.md` «Помилки»: для `run` «недоступно» —
      // результат невідомий, і ядро перечитує ключі без повтору. Оригінал
      // іде в журнал, викликач бачить лише код.
      log({ kind: "transport-failed", error })
      throw sent({ code: "command.unavailable" }, "unknown")
    }
    // Відповідь, що прийшла після закриття, нікуди не йде (`client-data.md` «Сесія й рантайм», «Токени й надгробки»);
    // `run` уже пішов, тож без `ok` його доля невідома.
    if (closedWith !== undefined)
      throw sent(
        closedWith,
        parsed.success && parsed.data.ok ? "applied" : "unknown"
      )
    // Пізня відповідь скасованого запиту: її частин уже ніхто не візьме, тож і
    // хеш з неї не береться — `serverHash` вважав би знімок прав цієї відповіді
    // прийнятим і не просив би його за новим хешем.
    if (signal?.aborted) {
      log({ kind: "transport-failed", error: signal.reason })
      throw signal.reason
    }
    // Не-конверт — те саме, що виняток транспорту: до хешу й
    // зміни сесії він не доходить.
    if (!parsed.success) {
      log({ kind: "transport-failed", error: parsed.error })
      throw sent({ code: "command.unavailable" }, "unknown")
    }
    const response = parsed.data
    // Хеш звіряється лише після перевірки закриття (вище): відповідь закритого
    // рантайму не запускає `version`. Відповідь з частиною `version` хеш лише
    // оновлює, а зі знімком прав, що справді прийшов, не просить його вдруге:
    // він уже від сервера з новим хешем. Відмова чи збій частини `rights`
    // знімка не несуть — його перечитує хвіст за частиною в польоті (ядро даних
    // «Кеш прав клієнта» «Свіжість»).
    const seen = () =>
      core.serverHash(response.serverHash, {
        version: hasVersionPart(request),
        rights: rightsReceived(request, response),
      })
    if (response.ok) {
      seen()
      staleParts(request, response.value)
      return response.value
    }
    const error = errorFromWire(index, response.error)
    if (isSessionChanged(error)) sessionChanged(error)
    else {
      seen()
      // UUID поза каталогом клієнта нічого не називає (`errorFromWire` його
      // відкинув): судять частини запиту, як і без UUID.
      if (request.type !== "run" && error.code === "command.stale-client") {
        const refused =
          error.object === undefined ? undefined : response.error.object
        if (request.type === "read") markRefused(request.items, refused)
        else if (request.type === "fill")
          markRefused([{ query: { object: request.object } }], refused)
      }
    }
    throw new CommandFailure(error)
  }

  // Кого позначає відмова `stale-client` частини чи всього `read` (ядро даних
  // «Звірка сумісності й контракт сесії»): названого у відмові, а без нього —
  // об'єкт чи регістр кожної частини `items`. Викликається лише після перевірки
  // закриття.
  const markRefused = (items: readonly unknown[], refused: unknown) => {
    const names = new Set<string>()
    for (const item of items) {
      const query = (
        item as { query?: { object?: unknown; register?: unknown } } | undefined
      )?.query
      const id = refused ?? query?.object ?? query?.register
      const target =
        typeof id === "string" ? index.targetById.get(id) : undefined
      if (target !== undefined) names.add(target.name)
    }
    for (const name of names) core.staleClient(name)
  }

  // Відмова частини `read` — `stale-client`, хоч би яка причина (колонка поза
  // переліком, невідомий об'єкт, інший kernelHash): сервер причини не несе, тож
  // ядро ставить липку позначку об'єкта чи регістра (ядро даних «Звірка сумісності й
  // контракт сесії»). Викликається лише після перевірки закриття.
  const staleParts = (request: RuntimeRequest, value: unknown) => {
    if (request.type !== "read" || typeof value !== "object" || value === null)
      return
    const items = (value as { items?: unknown }).items
    if (!Array.isArray(items)) return
    items.forEach((item: unknown, slot) => {
      const error = (item as { ok?: unknown; error?: unknown } | null)?.error
      if (
        (item as { ok?: unknown } | null)?.ok !== false ||
        (error as { code?: unknown } | null)?.code !== "command.stale-client"
      )
        return
      markRefused([request.items[slot]], (error as { object?: unknown }).object)
    })
  }

  // Без `rightsSnapshot` приймача немає: транспорт не створюється.
  const signalTransport =
    catalog.rightsSnapshot === true ? options.signals?.(subject) : undefined
  const serverFunction = serverFunctionAdapter(send)
  const adapters = new Map<string, SourceAdapter>()
  const source = createCoreSource(
    (object) =>
      selectSource({
        override: adapters.get(`${object.kind}.${object.name}`),
        serverFunction,
      }),
    index,
    createReadLimiter(limits.readParallel),
    // Запис і версія каталогу — завжди Server Function, навіть коли об'єкт
    // читає адаптер-перевизначення (читання даних «Адаптер джерела»).
    serverFunctionPort(send, serverFunction)
  )
  // Збій побудови ядра чи фабрик не лишає відкритого транспорту.
  const core = (() => {
    try {
      return buildCore()
    } catch (thrown) {
      guarded(() => signalTransport?.close())
      throw thrown
    }
  })()
  function buildCore() {
    return createCore({
      subject,
      source,
      index,
      limits,
      residency,
      ...(options.strict === undefined ? {} : { strict: options.strict }),
      ...(options.visible === undefined ? {} : { visible: options.visible }),
      log,
      snapshotHash: catalog.snapshotHash,
      sortLanguage: catalog.sortLanguage,
      timezone: catalog.timezone,
      rightsSnapshot: catalog.rightsSnapshot === true,
      reportLabels: new Map(
        catalog.reports?.map((report) => [reportName(report), report.kindLabel])
      ),
      ...(signalTransport === undefined ? {} : { signals: signalTransport }),
      // Інший користувач у відповіді `rights` (спека ядра §6) — той самий шлях, що й
      // відмова `session-changed` транспорту: ядро кличе це поза `commit`.
      onSessionChanged: () => sessionChanged(SESSION_CHANGED),
      // Друга відмова токена сигнального з'єднання поспіль: рантайм закривається
      // тим самим шляхом, що й `dispose()`, але з причиною відмови.
      onConnectionRefused: () => close(DISPOSED, "connection-refused"),
      ...(options.onStaleClient === undefined
        ? {}
        : { onStaleClient: options.onStaleClient }),
    })
  }
  // Фабрики — після обгортки `send` і ядра: адаптер отримує саме цей
  // `subject` і саме цю обгортку, тож його запити несуть суб'єкт рантайму.
  try {
    for (const [name, factory] of overrides) {
      adapters.set(name, watchSessionChanged(factory({ subject, send })))
    }
  } catch (thrown) {
    guarded(() => signalTransport?.close())
    throw thrown
  }

  // Шар відповіді права. Відкладене закриття ядра
  // (усередині `commit`) не віддає знімка попереднього користувача: рантайм
  // уже закрито. Перевірка — до ядра, тож закритий рантайм і об'єкт поза
  // каталогом не кидає. Читання закритого рантайму не буде — суд бази.
  const canOf = (
    action: string,
    object: string,
    canOptions: CanOptions | undefined,
    planned: PlannedRead | undefined
  ): CanAnswer =>
    closedWith !== undefined
      ? answerOf(undefined)
      : answerOf(core.can(action, object, canOptions, planned))

  const runtime: DataRuntime = {
    subject,
    get disposed() {
      return closedWith !== undefined
    },
    dispose: () => close(DISPOSED, "disposed"),
    dehydrate: () => ({
      meta: { subject },
      core: core.dehydrate(),
    }),
    hydrate(snapshot) {
      if (closedWith !== undefined) return
      const meta = (snapshot as { meta?: unknown } | null)?.meta as
        { subject?: unknown } | undefined
      if (typeof meta?.subject !== "string")
        throw new DataError(
          "data.snapshot-invalid",
          what`hydrate: the snapshot has no meta.subject`
        )
      // Знімок іншого суб'єкта не входить у цей рантайм: ні рядка, ні
      // підмножини; сервер на звірці однаково відповів би `session-changed`.
      if (meta.subject !== subject)
        throw new DataError(
          "data.snapshot-subject-mismatch",
          what`hydrate: the snapshot was made for another subject than the runtime's`
        )
      core.hydrate(snapshot.core)
    },
    // Збірку клієнта, що розійшлась зі збіркою рендера, ловить `version`, який
    // звірка ядра шле завжди: розбіжність іде шляхом `stale-client`.
    endHydration() {
      if (closedWith === undefined) core.endHydration()
    },
    get visible() {
      return core.visible
    },
    suspend() {
      if (closedWith === undefined) core.suspend()
    },
    resume() {
      if (closedWith === undefined) core.resume()
    },
    preload: core.preload,
    preloadRights: () => core.preloadRights(),
    residencyOf: (object, orderBy) => core.residencyOf(object, orderBy),
    can: (action, object, canOptions) =>
      canOf(action, object, canOptions, undefined),
    // Підписка закритого рантайму нічого не читає: читання й таймер закритої
    // сесії відмовляє шлюз.
    onRightsChange: (listener) => core.onRightsChange(listener),
    get liveUpdatesLost() {
      return core.liveUpdatesLost
    },
    onLiveUpdatesChange: (listener) => core.onLiveUpdatesChange(listener),
  }
  bindRuntimeHandle(runtime, {
    send,
    core,
    writer: createWriter(
      core,
      index,
      createFillCall({ core, index, send, timeoutMs: limits.fillTimeoutMs })
    ),
    logFormCode: ({ object, phase, error }) =>
      log({ kind: "form-handler-failed", object, phase, error }),
    reports: createReportStore({
      core,
      port: reportPort(send),
      // Кожне джерело називає регістр каталогу: це перевірила схема каталогу.
      registersOf: ({ sources }) =>
        sources.map(({ register }) => index.targetById.get(register)!.name),
      columnsOf: (report) =>
        reportFields(
          report,
          index.registerById.get(report.sources[0]!.register)!,
          [...index.byId.values()]
        ),
      timeoutMs: limits.reportTimeoutMs,
    }),
    can: canOf,
  })
  return runtime
}
