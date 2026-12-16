import {
  PINNED_SESSION_SETTINGS,
  PLATFORM_ROLES,
  PLATFORM_SCHEMA,
  CURRENT_USER_FUNCTION_NAME,
  INVITATION_ACCEPT_FUNCTION_NAME,
  PRINCIPAL_ENROLL_FUNCTION_NAME,
  ROW_VERSION_EPOCH_FUNCTION_NAME,
  SESSION_CLAIMS_SETTING,
  SIGNAL_INVALIDATE_FUNCTION_NAME,
  SIGNAL_MERGE_MODE,
  SIGNAL_MODE_SETTING,
  STORAGE_ERRORS,
  STORAGE_FUNCTIONS,
  ZERO_UUID,
  type Change,
  type CommandError,
  type CommandResult,
  type ObjectModule,
  type RuntimeCatalog,
  type RuntimeObject,
  type SessionClaims,
  CommandFailure,
  isPlainObject,
  serviceClaimsRefusal,
  sessionClaimsSchema,
  versionEpochSchema,
} from "simetra/model"
import { logsDatabaseError, mapDatabaseError, type ErrorPhase } from "./errors"
import { inCommand, outsideCommand, rejectNested } from "./hook-context"
import type { Chain } from "./batch-version"
import {
  actForbidden,
  isActRefused,
  prepareInput,
  runPhase,
  type PreparedOperation,
} from "./phase"
import {
  destroysConnection,
  normalizeError,
  type CommandDatabase,
  type DatabaseClient,
  type DatabaseError,
} from "./port"
import { ident, literal } from "./read"
import { z } from "zod"

/** One bound statement of the transaction. */
export interface Statement {
  text: string
  params: (string | null)[]
}

/** A runtime log entry: the full error stays inside the process. */
export type LogEntry = {
  kind: "afterCommit" | "hook" | "defer" | "database"
  error: unknown
}

/** What a created runtime holds; every command reads it. */
export interface RuntimeState {
  database: CommandDatabase
  catalog: RuntimeCatalog
  objectModules: Readonly<Record<string, ObjectModule<object>>>
  defer: ((work: Promise<unknown>) => void) | undefined
  log: (entry: LogEntry) => void
  maxAttempts: number
  maxDepth: number
  /** Operations of a `run` batch, ≤ `BATCH_MAX`; `ctx.run` phases are not counted. */
  maxBatch: number
  /** Rows of one tabular section of an operation, `run` and `ctx.run` alike. */
  maxTabularLines: number
  /**
   * `statement_timeout` ceiling of a server read statement, ms; `ctx.read`
   * sets none (`docs/architecture/data-read.md` «Транзакція й пакет»).
   */
  readTimeout: number
  /**
   * Time budget of one server read transaction, all its parts, ms
   * (`docs/architecture/data-read.md` «Транзакція й пакет»).
   */
  readBudgetMs: number
  /**
   * The request roles of reads by session kind: `user` `undefined` — the
   * fallback path (§6.11); `anonymous` `undefined` — the profile reads no
   * anonymous session.
   */
  readRoles: { user?: string; anonymous?: string }
  /** Time budget of one `run` call with its retries, ms (P4-B spec §7.1). */
  budgetMs: number
  /** `lock_timeout` of a command transaction, ms. */
  lockTimeoutMs: number
  /**
   * Signal phases of a command transaction, `ctx.run` included, after which the
   * rest of the transaction runs in signal merge mode
   * (`docs/architecture/realtime.md` «Злиття»).
   */
  signalMergeThreshold: number
}

type QueryResult = Awaited<ReturnType<DatabaseClient["query"]>>

/** Відмова, якою завершиться спроба: повтор, знищення з'єднання. */
interface Terminal {
  failure: CommandFailure
  retry: boolean
  destroy: boolean
  /** SQLSTATE відмови бази, якщо вона є: за ним обирається пауза повтору. */
  code?: string
  /**
   * `COMMIT` надіслано, а сесію закрито: транзакцію могло бути зафіксовано.
   * Лише для `attachFile`: байти видаляти не можна (ПГ-5 Р6, І14).
   */
  commitUnknown?: true
}

// Серіалізація й взаємне блокування: повтор усієї транзакції (§6.5).
const RETRY_CODES = new Set(["40001", "40P01"])
// Запобіжники простою (`idle_in_transaction_session_timeout`) і транзакції
// (`transaction_timeout`): сервер уже закрив сесію `FATAL`-ом.
const SESSION_TIMEOUT_CODES = new Set(["25P03", "25P04"])
// Взаємне блокування повторюється з паузою: дві транзакції, що одночасно
// повторили той самий порядок замків, знову зійшлися б у ньому. Джитер
// розводить їх у часі. `40001` — без паузи: конфлікт знімку не залежить від
// того, коли почати знову.
const DEADLOCK = "40P01"
const DEADLOCK_PAUSE_BASE_MS = 20

/** Пауза перед повтором після `n`-ї невдалої спроби, мс. */
function pauseOf(code: string | undefined, n: number): number {
  if (code !== DEADLOCK) return 0
  const step = DEADLOCK_PAUSE_BASE_MS * 2 ** (n - 1)
  return step + Math.random() * step
}
const INTERNAL: CommandError = { code: "command.internal" }

const statement = (text: string, ...params: (string | null)[]) => ({
  text,
  params,
})
const TIMEOUT: CommandError = { code: "command.timeout" }
// Стеля одного оператора команди (спека П4-B §7.1, Ф6).
const STATEMENT_CEILING_MS = 30_000
// Значення — зв'язаним параметром: текстовий `SET` не приймає `$1`.
const STATEMENT_TIMEOUT =
  "SELECT pg_catalog.set_config('statement_timeout', $1, true)"
// Мілісекунди межі: округлення вгору й ≥ 1 — `statement_timeout = 0` вимкнув
// би межу зовсім.
const timeoutMs = (remaining: number) => Math.max(1, Math.ceil(remaining))

const BEGIN = statement("BEGIN ISOLATION LEVEL READ COMMITTED")
export const COMMIT = statement("COMMIT")
const ROLLBACK = statement("ROLLBACK")
/**
 * The row version epoch of the database (`docs/architecture/data-read.md`
 * «Умовне читання й епоха версій»): the one statement of a read transaction and
 * of a command transaction alike.
 */
export const EPOCH = statement(
  `SELECT ${ident(PLATFORM_SCHEMA)}.${ident(ROW_VERSION_EPOCH_FUNCTION_NAME)}() AS epoch`
)

/**
 * The epoch from the rows of {@link EPOCH}: 64 hex or `null` (the database
 * has no epoch); any other answer throws — an anomaly.
 */
export function epochOf(
  rows: readonly Record<string, unknown>[]
): string | null {
  const epoch = rows[0]?.epoch
  if (rows.length === 1 && epoch === null) return null
  const parsed = versionEpochSchema.safeParse(epoch)
  if (rows.length !== 1 || !parsed.success) {
    throw new Error("row version epoch is not 64 hex")
  }
  return parsed.data
}

/** `SET LOCAL ROLE` на роль команд — і в транзакції створення рантайму. */
export const COMMAND_ROLE = statement(
  `SET LOCAL ROLE ${ident(PLATFORM_ROLES.command)}`
)
/**
 * `SET LOCAL ROLE` на роль сховища файлів: рантайм доводить членство на
 * старті (`inspect`), а не на першому завантаженні (спека профілю postgres §8.2).
 */
export const FILES_ROLE = statement(
  `SET LOCAL ROLE ${ident(PLATFORM_ROLES.files)}`
)
// Claims і кожне закріплене налаштування T0 — одним оператором (спека П4 §6.5 крок 2): текст
// значень у рядку ядра (момент, `bytea`, `real`/`double precision`, дати)
// і рівність CAS за полями не залежать від налаштувань ролі входу чи бази
// (`extra_float_digits` < 1 округлював би число). Перелік — лише з T0:
// друга копія розійшлась би з оболонкою голови.
const CLAIMS_TEXT =
  `SELECT pg_catalog.set_config(${literal(SESSION_CLAIMS_SETTING)}, $1, true), ` +
  PINNED_SESSION_SETTINGS.map(
    ({ name, value }) =>
      `pg_catalog.set_config(${literal(name)}, ${literal(value)}, true)`
  ).join(", ")
// `transaction_timeout` є лише з PostgreSQL 17; умова — у самому SQL, щоб
// не питати версію окремо.
const transactionTimeout = (param: string) =>
  `CASE WHEN pg_catalog.current_setting('server_version_num')::int >= 170000 ` +
  `THEN pg_catalog.set_config('transaction_timeout', ${param}, true) END`
// Межі часу команди — у тому самому операторі claims, без кругового запиту
// (Ф4, Ф6). Запобіжники простою й транзакції — бюджет + 1 с: бюджет
// спрацьовує раніше, вони ловлять завислий хук чи обірваного клієнта.
// Режим злиття сигналів скидається тут же: значення з
// `ALTER ROLE … SET` ролі входу інакше гасило б сигнал на фазу з першої фази.
// Порожній рядок — не режим злиття: `simetra.signal` гасить лише точне значення.
const COMMAND_CLAIMS_TEXT =
  `${CLAIMS_TEXT}, pg_catalog.set_config(${literal(SIGNAL_MODE_SETTING)}, '', true), ` +
  `pg_catalog.set_config('statement_timeout', $2, true), ` +
  `pg_catalog.set_config('lock_timeout', $3, true), ` +
  `pg_catalog.set_config('idle_in_transaction_session_timeout', $4, true), ` +
  transactionTimeout("$4")
// Налаштування транзакції читання — теж одним оператором
// (`docs/architecture/data-read.md` «Транзакція й пакет»): `set_config('role',
// …, true)` діє як `SET LOCAL ROLE`, тож роль — без окремого кругового запиту.
// Роль — останньою: решту виразів обчислює ще роль входу, як і claims команди
// до `SET LOCAL ROLE`. Епоху цей оператор не читає: `EXECUTE` перевіряється на
// старті виконавця, ще під роллю входу.
const READ_SETUP_TEXT =
  `${CLAIMS_TEXT}, pg_catalog.set_config('statement_timeout', $2, true), ` +
  `${transactionTimeout("$3")}, pg_catalog.set_config('role', $4, true)`
/**
 * The setup statement of a server read transaction: claims, every
 * `PINNED_SESSION_SETTINGS` setting, the statement ceiling, the `transaction_timeout` guard and
 * the read role.
 */
export const readSetupStatement = (
  claims: ClaimsText,
  statementMs: number,
  guardMs: number,
  role: string
) =>
  statement(READ_SETUP_TEXT, claims, String(statementMs), String(guardMs), role)
/** Режим злиття сигналів до кінця транзакції (реалтайм «Злиття»). */
const MERGE_MODE = statement(
  `SELECT pg_catalog.set_config(${literal(SIGNAL_MODE_SETTING)}, ${literal(SIGNAL_MERGE_MODE)}, true)`
)
const INVALIDATE_TEXT = `SELECT ${ident(PLATFORM_SCHEMA)}.${ident(SIGNAL_INVALIDATE_FUNCTION_NAME)}($1::uuid, $2::uuid, $3::uuid)`
/** `current_user_id()` of the session claims: the command and `authorizeChannels` alike. */
export const CURRENT_USER = statement(
  `SELECT ${ident(PLATFORM_SCHEMA)}.${ident(CURRENT_USER_FUNCTION_NAME)}() AS user_id`
)

/**
 * Помилка порту як відмова спроби. Кожен `command.internal` мапінгу йде в
 * журнал з повною помилкою: назовні — лише код. `commitSent` — помилка
 * прийшла на `COMMIT`, уже надісланий базі; `deletes` — об'єкти фаз
 * `delete` спроби, для відкладеного `23503` на `COMMIT` (спека П4 §6.10).
 */
export function terminalOf(
  raw: unknown,
  state: RuntimeState,
  phase: ErrorPhase | undefined,
  commitSent: boolean,
  error: DatabaseError = normalizeError(raw),
  deletes: readonly RuntimeObject[] = []
): Terminal {
  const { code } = error
  const sessionTimeout = SESSION_TIMEOUT_CODES.has(code ?? "")
  // Сесія закрита після надсилання `COMMIT`: фіксацію могло бути виконано до
  // обриву, тож результат невідомий — і `25P03`, збережений драйвером раніше,
  // тут не доводить відкату. Помилка без SQLSTATE там — теж невідомий
  // результат, якого б виду вона не була: `command.internal` закомічений
  // запис клієнт вважав би невдалим і повторив би (дубль `create`). Відмова
  // бази з іншим SQLSTATE на `COMMIT` — відомий відкат і мапиться як завжди.
  const closed = error.connectionLost || sessionTimeout || code === undefined
  let terminal: Omit<Terminal, "code">
  if (commitSent && closed) {
    const mapped: CommandError = { code: "command.unavailable" }
    if (logsDatabaseError(error, mapped)) {
      state.log({ kind: "database", error: raw })
    }
    terminal = {
      failure: new CommandFailure(mapped),
      retry: false,
      destroy: true,
      commitUnknown: true,
    }
  } else if (!error.connectionLost && RETRY_CODES.has(code ?? "")) {
    terminal = {
      failure: new CommandFailure({ code: "command.retry-exhausted" }),
      retry: true,
      destroy: false,
    }
  } else if (sessionTimeout) {
    // До `COMMIT` транзакцію відкочено, але сесії вже немає: `ROLLBACK`
    // слати нікуди, з'єднання — знищити.
    terminal = {
      failure: new CommandFailure(TIMEOUT),
      retry: false,
      destroy: true,
    }
  } else {
    const mapped = mapDatabaseError(error, state.catalog, phase, deletes)
    if (logsDatabaseError(error, mapped)) {
      state.log({ kind: "database", error: raw })
    }
    terminal = {
      failure: new CommandFailure(mapped),
      retry: false,
      destroy: destroysConnection(error),
    }
  }
  return code === undefined ? terminal : { ...terminal, code }
}

/**
 * Відмова бази в транзакції читання (читання даних «Транзакція й пакет»).
 * Сесію, закриту запобіжником (`25P03`, `25P04`), — `command.timeout` і
 * знищення з'єднання: `ROLLBACK` слати нікуди. Повтору читання немає (§6.11
 * П4), тож `40001` — за мапінгом, `command.internal`. `lost` — обірване
 * з'єднання: решта частин отримує `command.unavailable`, а не `batch-aborted`.
 */
export function readRefusal(
  raw: unknown,
  state: RuntimeState,
  phase: ErrorPhase | undefined,
  error: DatabaseError = normalizeError(raw)
): { error: CommandError; destroy: boolean; lost: boolean } {
  if (!error.connectionLost && SESSION_TIMEOUT_CODES.has(error.code ?? "")) {
    return { error: TIMEOUT, destroy: true, lost: false }
  }
  const mapped = mapDatabaseError(error, state.catalog, phase)
  if (logsDatabaseError(error, mapped)) {
    state.log({ kind: "database", error: raw })
  }
  return {
    error: mapped,
    destroy: destroysConnection(error),
    lost: error.connectionLost,
  }
}

/**
 * Перевищення дедлайну чинною межею оператора читання, яке ще терпимо, мс.
 * Типово бюджет дорівнює стелі, а відлік іде ще до `connect()`, тож залишок
 * менший за стелю вже на першій частині: без допуску нижча межа йшла б перед
 * кожним оператором, а не лише біля дедлайну. Допуск — значно менший за
 * запас 1 с `transaction_timeout`: оператор упирається в `57014` (тайм-аут
 * частини, з'єднання живе) раніше, ніж сесію закриє `25P04`.
 */
const READ_TIMEOUT_SLACK_MS = 250

/**
 * Бюджет часу транзакції читання (читання даних «Транзакція й пакет») — за
 * правилом {@link Transaction} `budget`: стелю оператора ставить налаштування,
 * а залишок, менший за чинну межу більш ніж на `READ_TIMEOUT_SLACK_MS`, —
 * окремий оператор перед наступним.
 */
export class ReadBudget {
  /** `statement_timeout` оператора налаштування, мс. */
  readonly setup: number
  private statementTimeout: number

  /** `deadline` — мітка `performance.now()` кінця бюджету; `ceiling` — стеля оператора. */
  constructor(
    private readonly deadline: number,
    ceiling: number
  ) {
    this.setup = timeoutMs(Math.min(ceiling, deadline - performance.now()))
    this.statementTimeout = this.setup
  }

  /**
   * Перед оператором: `"expired"` — залишку немає, оператор не йде;
   * оператор — спершу нижча межа; `undefined` — чинна межа виходить за
   * залишок не більш ніж на допуск.
   */
  next(): "expired" | Statement | undefined {
    const remaining = this.deadline - performance.now()
    if (remaining <= 1) return "expired"
    // Порівняння в цілих мілісекундах межі, як у `budget` команди.
    const ms = timeoutMs(remaining)
    if (this.statementTimeout - ms <= READ_TIMEOUT_SLACK_MS) return undefined
    this.statementTimeout = ms
    return statement(STATEMENT_TIMEOUT, String(ms))
  }
}

/**
 * One attempt of a command on one connection: the statement queue.
 * Одиниця черги — оператор чи неподільна пара; перша відмова
 * закриває чергу, і далі порт отримує лише `ROLLBACK`.
 */
export class Transaction {
  terminal: Terminal | undefined
  readonly changes: Change[] = []
  readonly afterCommit: (() => unknown)[] = []
  /** The current user of the attempt (step 4 of §6.5). */
  user = ""
  act: { sub: string } | undefined
  /**
   * Claims сесії несуть ключ `act` за будь-якого значення — правило SQL
   * (`claims ? 'act'`), а не лише `act` з рядковим `sub`.
   */
  actClaim = false
  /** Фази, які вже почав `ctx.run` у цій спробі (межа `BATCH_MAX`, Ф1). */
  nestedPhases = 0
  /**
   * Сигнальні фази спроби до режиму злиття. Лік — на спробу: повтор після
   * `40001` починає нову транзакцію, а з нею й налаштування режиму.
   */
  private signalPhases = 0
  private signalMerge = false
  /** Пари (об'єкт, скоуп), які вже отримали `invalidate` у режимі злиття. */
  private readonly invalidated = new Set<string>()
  private tail: Promise<unknown> = Promise.resolve()
  /**
   * `statement_timeout` у силі, мс; `undefined` — до claims: поза транзакцією
   * `set_config(…, true)` нічого не дає, а claims ставить його сам.
   */
  private statementTimeout: number | undefined
  /** `COMMIT` надіслано: обрив далі — невідомий результат, не відкат. */
  private commitSent = false
  /**
   * Об'єкти фаз `delete` спроби: відкладений `23503` приходить на `COMMIT`
   * без фази, а відмова `referenced` мусить діяти й там (спека П4 §6.10).
   */
  private readonly deletes = new Set<RuntimeObject>()

  /** `deadline` — мітка `performance.now()`, до якої має завершитися `run`. */
  constructor(
    private readonly client: DatabaseClient,
    readonly state: RuntimeState,
    private readonly deadline: number
  ) {}

  /** Runs a unit after the previous ones; resolves to its last result. */
  enqueue(
    unit: readonly Statement[],
    phase?: ErrorPhase
  ): Promise<QueryResult> {
    if (phase?.kind === "write" && phase.operation === "delete") {
      this.deletes.add(phase.object)
    }
    const result = this.tail.then(async () => {
      let last: QueryResult = { rows: [], command: "" }
      for (const { text, params } of unit) {
        if (this.terminal !== undefined) throw this.terminal.failure
        await this.budget(phase)
        // Після бюджету й прелюдії: їхні відмови ще до `COMMIT`.
        if (text === COMMIT.text) this.commitSent = true
        last = await this.send(text, params, phase)
      }
      return last
    })
    this.tail = result.catch(() => undefined)
    return result
  }

  /**
   * Claims команди з межами часу; `statement_timeout` — від залишку бюджету,
   * тож повтор після витраченого часу не отримує повної стелі.
   */
  async claims(claims: ClaimsText): Promise<void> {
    const ms = timeoutMs(
      Math.min(STATEMENT_CEILING_MS, this.deadline - performance.now())
    )
    const guard = String(this.state.budgetMs + 1000)
    await this.enqueue([
      statement(
        COMMAND_CLAIMS_TEXT,
        claims,
        String(ms),
        String(this.state.lockTimeoutMs),
        guard
      ),
    ])
    this.statementTimeout = ms
  }

  /**
   * Перевірка бюджету перед оператором (єдина точка — `enqueue`): вичерпаний
   * залишок — `command.timeout` без оператора; залишок, менший за чинну
   * межу, — спершу нижча межа. Ціна — ще один круговий запит на оператор в
   * останні 30 с бюджету.
   */
  private async budget(phase: ErrorPhase | undefined): Promise<void> {
    const remaining = this.deadline - performance.now()
    if (remaining <= 1) {
      throw this.close({
        failure: new CommandFailure(TIMEOUT),
        retry: false,
        destroy: false,
      })
    }
    // Порівняння в цілих мілісекундах межі: дробовий залишок інакше завжди
    // менший за своє ж округлення вгору й слав би прелюдію щоразу.
    const ms = timeoutMs(remaining)
    if (this.statementTimeout === undefined || ms >= this.statementTimeout) {
      return
    }
    await this.send(STATEMENT_TIMEOUT, [String(ms)], phase)
    this.statementTimeout = ms
  }

  private async send(
    text: string,
    params: readonly (string | null)[],
    phase: ErrorPhase | undefined
  ): Promise<QueryResult> {
    try {
      return await this.client.query(text, params)
    } catch (raw) {
      const deletes = text === COMMIT.text ? [...this.deletes] : []
      throw this.close(
        terminalOf(
          raw,
          this.state,
          phase,
          this.commitSent,
          normalizeError(raw),
          deletes
        )
      )
    }
  }

  /**
   * Лічить фазу, ядро якої щойно стало в чергу (реалтайм «Злиття»), коли
   * `signals` — ядро фази шле сигнал (див. `phaseSignals` у `phase.ts`):
   * `true` — фаза йде вже в режимі злиття, і ядро сигналу не шле.
   * Фаза, що доводить лік до порогу, ще шле свій сигнал; режим ставиться
   * одразу за її ядром, до будь-якої наступної фази, й більше не знімається.
   * Лік синхронний із чергою: паралельні `ctx.run` хука лічаться в тому
   * порядку, в якому їхні ядра йдуть до бази. Повертає й обіцянку оператора
   * режиму, щоб фаза дочекалася його відмови.
   */
  signalPhase(
    signals: boolean,
    phase: ErrorPhase
  ): { merged: boolean; switched?: Promise<unknown> } {
    if (!signals) return { merged: false }
    if (this.signalMerge) return { merged: true }
    if (++this.signalPhases < this.state.signalMergeThreshold) {
      return { merged: false }
    }
    this.signalMerge = true
    const switched = this.enqueue([MERGE_MODE], phase)
    // Відмову ядра фаза бачить першою; ця обіцянка тоді лишилася б без обробника.
    switched.catch(() => undefined)
    return { merged: false, switched }
  }

  /**
   * `invalidate` пари (скоуп, об'єкт) у режимі злиття — один на пару, на
   * фазі, а не перед `COMMIT`: пізніша фаза могла б вивести писаря зі
   * скоупу, і режим відправки відхилив би сигнал. Пара — з каталогу й рядка
   * ядра (реалтайм «Злиття»): нескоуплений об'єкт — `ZERO_UUID`.
   */
  async invalidate(
    object: RuntimeObject,
    scope: unknown,
    phase: ErrorPhase
  ): Promise<void> {
    const scopeId = typeof scope === "string" ? scope : ZERO_UUID
    const pair = `${object.id}:${scopeId}`
    if (this.invalidated.has(pair)) return
    this.invalidated.add(pair)
    await this.enqueue(
      [
        statement(
          INVALIDATE_TEXT,
          object.id,
          object.scopeKindId ?? ZERO_UUID,
          scopeId
        ),
      ],
      phase
    )
  }

  /** Closes the queue; the first failure decides the attempt. */
  close(terminal: Terminal): CommandFailure {
    this.terminal ??= terminal
    return terminal.failure
  }

  /** Fails the attempt with a non-database error. */
  abort(error: CommandError): never {
    throw this.close({
      failure: new CommandFailure(error),
      retry: false,
      destroy: false,
    })
  }

  /**
   * Fails the attempt with `command.internal` for an anomaly — a database
   * answer of the wrong shape or an unexpected exception — and logs it.
   */
  anomaly(error: unknown): never {
    this.state.log({ kind: "database", error })
    this.abort(INTERNAL)
  }

  /** Resolves once no unit is running. */
  settled(): Promise<unknown> {
    return this.tail
  }
}

/**
 * Завершує невдалу спробу: обірване з'єднання знищується без `ROLLBACK`;
 * `ROLLBACK`, що сам упав, — теж (стан з'єднання невідомий).
 */
export async function endFailed(
  client: DatabaseClient,
  destroy: boolean
): Promise<void> {
  if (!destroy) {
    try {
      await client.query(ROLLBACK.text, ROLLBACK.params)
      client.release()
      return
    } catch {
      // нижче — знищення
    }
  }
  client.release(true)
}

/**
 * Звільняє з'єднання після успішного `COMMIT` (спека П4 §6.5): доля
 * транзакції вже вирішена базою, тож виняток звільнення — лише журнал, а не
 * відмова, яку клієнт повторив би.
 */
export function releaseCommitted(
  client: DatabaseClient,
  log: (entry: LogEntry) => void
): void {
  try {
    client.release()
  } catch (error) {
    log({ kind: "database", error })
  }
}

/** Зафіксована спроба `R` чи відмова, якою вона завершилась. */
type Outcome<R = { result: CommandResult; afterCommit: (() => unknown)[] }> =
  R | { terminal: Terminal }

/**
 * Вкладення файлу в спробі `attachFile`: запис про розмір і тип
 * (`file_attach`) до фази `create` і перевірка, що його забрав тригер.
 */
export interface AttachStep {
  /** Id об'єкта каталогу зі `storage`. */
  object: string
  id: string
  size: number
  type: string
}

const ATTACH_TEXT = `SELECT ${ident(PLATFORM_SCHEMA)}.${ident(STORAGE_FUNCTIONS.attach)}($1::uuid, $2::uuid, $3::bigint, $4::text)`
const PENDING_LEFT = statement(
  `SELECT ${ident(PLATFORM_SCHEMA)}.${ident(STORAGE_FUNCTIONS.pendingLeft)}() AS pending`
)

/** Кроки 1–7 транзакції команди (спека П4 §6.5). */
async function attempt(
  state: RuntimeState,
  command: { active: boolean },
  claims: ClaimsText,
  act: { sub: string } | undefined,
  ops: readonly PreparedOperation[],
  deadline: number,
  fullTabularArrays: boolean,
  attach?: AttachStep
): Promise<Outcome> {
  let client: DatabaseClient
  try {
    client = await state.database.connect()
  } catch (raw) {
    return {
      terminal: terminalOf(
        raw,
        state,
        undefined,
        false,
        normalizeError(raw, true)
      ),
    }
  }
  // Явний тип: виклики `never` звужують типи лише так.
  const tx: Transaction = new Transaction(client, state, deadline)
  tx.act = act
  tx.actClaim = hasActClaim(claims)
  const rows: (Record<string, unknown> | null)[] = []
  let epoch = ""
  let tag: string
  try {
    tag = await inCommand({ command, tx, depth: 0 }, async () => {
      await tx.enqueue([BEGIN])
      await tx.claims(claims)
      await tx.enqueue([COMMAND_ROLE])
      const { rows: users } = await tx.enqueue([CURRENT_USER])
      const user = users[0]?.user_id
      // Без дійсного користувача — жодної фази (Рт8).
      if (user == null) tx.abort({ code: "command.unauthenticated" })
      if (typeof user !== "string") tx.anomaly(new Error("user id is not text"))
      tx.user = user
      if (attach !== undefined) {
        // Роль сховища — лише на цей оператор (Р17): `COMMAND_ROLE` у тій самій
        // одиниці черги повертає роль команд, тож фаза `create` і хуки
        // виконуються під нею. Відмова закриває чергу, і далі йде лише `ROLLBACK`.
        await tx.enqueue([
          FILES_ROLE,
          statement(
            ATTACH_TEXT,
            attach.object,
            attach.id,
            String(attach.size),
            attach.type
          ),
          COMMAND_ROLE,
        ])
      }
      // Носій версій пакета — на спробу: повтор починає з порожнього.
      const chain: Chain = new Map()
      for (const op of ops) {
        rows.push(await runPhase(tx, op, fullTabularArrays, chain))
      }
      if (attach !== undefined) {
        // Запис, який не забрав тригер вкладення, означає, що `create` не
        // вставив рядок цього файлу: відкат, а не зафіксований облік без рядка.
        const { rows: left } = await tx.enqueue([FILES_ROLE, PENDING_LEFT])
        await tx.enqueue([COMMAND_ROLE])
        if (left[0]?.pending === "t") {
          tx.abort({
            code: "command.rejected",
            reason: `storage.${STORAGE_ERRORS.attachInvalid}`,
          })
        }
        if (left[0]?.pending !== "f") {
          tx.anomaly(new Error("storage_pending_left answered no boolean"))
        }
      }
      // Епоха — після записів команди, у її транзакції: скидання епохи бере
      // `LOCK … IN SHARE MODE` на таблиці видів і чекає `COMMIT` цієї
      // транзакції, тож версії результату належать саме прочитаній епосі
      // (§7.2 п. 3, §7.4). Прочитана до записів, вона могла б змінитися між
      // оператором і записом.
      const { rows: epochRows } = await tx.enqueue([EPOCH])
      let read: string | null = null
      try {
        read = epochOf(epochRows)
      } catch (error) {
        tx.anomaly(error)
      }
      // Без епохи результат не має законної форми (схема передачі `run`
      // вимагає 64 hex), а `NULL` функція дає лише на репліці й до
      // застосування — там команда не пише. Відкат до `COMMIT`: відповідь
      // клієнтові мусить збігатися з долею транзакції.
      if (read === null) tx.anomaly(new Error("row version epoch is missing"))
      epoch = read
      return (await tx.enqueue([COMMIT])).command
    })
  } catch (error) {
    return failedAttempt(tx, client, error)
  }
  const refused = committed(client, state, tag)
  if (refused !== undefined) return refused
  return {
    // Єдине джерело — `PreparedOperation.reconciliation` (`prepareInput`);
    // позиція не-`update` — `null` (спека П4 §6.9).
    result: {
      rows,
      changes: tx.changes,
      epoch,
      reconciliation: ops.map((op) =>
        op.action === "update" ? op.reconciliation : null
      ),
    },
    afterCommit: tx.afterCommit,
  }
}

/** Невдала спроба: відмова черги чи непередбачений виняток — завершення з'єднання. */
async function failedAttempt(
  tx: Transaction,
  client: DatabaseClient,
  error: unknown
): Promise<{ terminal: Terminal }> {
  // Непередбачений виняток (не відмова черги) — теж термінальний.
  if (tx.terminal === undefined) {
    if (error instanceof CommandFailure) {
      tx.close({ failure: error, retry: false, destroy: false })
    } else {
      try {
        tx.anomaly(error)
      } catch {
        // відмову вже записано в `tx.terminal`
      }
    }
  }
  await tx.settled()
  const terminal = tx.terminal!
  await endFailed(client, terminal.destroy)
  return { terminal }
}

/** Звільнення після `COMMIT`; тег, що не `COMMIT`, — відмова, а не успіх. */
function committed(
  client: DatabaseClient,
  state: RuntimeState,
  tag: string
): { terminal: Terminal } | undefined {
  releaseCommitted(client, state.log)
  if (tag === "COMMIT") return undefined
  // Перервана транзакція відповідає на `COMMIT` тегом `ROLLBACK`: це не успіх.
  state.log({ kind: "database", error: new Error(`COMMIT answered ${tag}`) })
  return {
    terminal: {
      failure: new CommandFailure(INTERNAL),
      retry: false,
      destroy: false,
    },
  }
}

/**
 * Runs `afterCommit` actions in order; a failing action is logged and the
 * next one still runs.
 */
export async function runAfterCommit(
  actions: readonly (() => unknown)[],
  log: (entry: LogEntry) => void
): Promise<void> {
  for (const action of actions) {
    try {
      await action()
    } catch (error) {
      log({ kind: "afterCommit", error })
    }
  }
}

/**
 * Спроби команди з повтором на серіалізацію й взаємне блокування, в межах
 * одного бюджету часу (Ф2): спільне для `run` і `attachFile`.
 */
async function runAttempts<R extends object>(
  state: RuntimeState,
  once: (command: { active: boolean }, deadline: number) => Promise<Outcome<R>>
): Promise<Outcome<R>> {
  const command = { active: true }
  // Бюджет — на весь виклик, разом із повторами (Ф2).
  const deadline = performance.now() + state.budgetMs
  // `maxAttempts` ≥ 1, тож хоч одна спроба відбудеться.
  let outcome: Outcome<R> | undefined
  try {
    for (let n = 1; n <= state.maxAttempts; n++) {
      outcome = await once(command, deadline)
      if (!("terminal" in outcome) || !outcome.terminal.retry) break
      if (n === state.maxAttempts) break
      const pause = pauseOf(outcome.terminal.code, n)
      if (pause === 0) continue
      // Повтор після паузи не встиг би й першого оператора: це тайм-аут
      // бюджету, а не вичерпаний повтор (бюджет — і на паузи, Ф2).
      if (deadline - performance.now() - pause <= 1) {
        outcome = {
          terminal: {
            failure: new CommandFailure(TIMEOUT),
            retry: false,
            destroy: false,
          },
        }
        break
      }
      await new Promise((resolve) => setTimeout(resolve, pause))
    }
  } finally {
    // Команда завершена: продовження, які запланував хук, — не вкладені.
    command.active = false
  }
  return outcome!
}

/** Результат спроб: відмова — кидком, успіх — після `afterCommit`. */
async function settleOutcome(
  state: RuntimeState,
  outcome: Outcome
): Promise<CommandResult> {
  // Вичерпаний повтор несе `command.retry-exhausted` (`terminalOf`).
  if ("terminal" in outcome) throw outcome.terminal.failure
  const { result, afterCommit } = outcome
  if (afterCommit.length > 0) {
    // Поза сховищем: команда, яку запускає дія, не вкладена.
    const chain = outsideCommand(() => runAfterCommit(afterCommit, state.log))
    if (state.defer === undefined) {
      await chain
    } else {
      try {
        state.defer(chain)
      } catch (error) {
        state.log({ kind: "defer", error })
      }
    }
  }
  return result
}

/** The rejection of `attachFile`: a `CommandFailure` with the commit flag. */
export class FileAttachFailure extends CommandFailure {
  constructor(
    error: CommandError,
    /**
     * `true` when `COMMIT` was sent and the session closed: the row may exist,
     * so the caller must keep the bytes. `false` — a known rollback or a
     * refusal before the database.
     */
    readonly commitUnknown: boolean
  ) {
    super(error)
    this.name = "FileAttachFailure"
  }
}

/**
 * Чи несуть claims ключ `act` — та сама умова, що в SQL видачі й прийняття
 * (`claims ? 'act'`): за серіалізованим текстом, який отримає база. Функція
 * тотальна: її кличуть і поза `try` спроби, а `JSON.stringify` нетипізованої
 * сесії дає `undefined`. Нерозбірні claims — як з `act` (fail-closed): ознака
 * лише забороняє видачу.
 */
export function hasActClaim(claims: string | undefined): boolean {
  try {
    const parsed: unknown = JSON.parse(claims as string)
    return isPlainObject(parsed) && Object.hasOwn(parsed, "act")
  } catch {
    return true
  }
}

const UNAUTHENTICATED: CommandError = { code: "command.unauthenticated" }

declare const CLAIMS_BRAND: unique symbol

/**
 * Claims text that only the T3 serializer produces (`claimsText`,
 * `NO_CLAIMS`): every statement that sets the session claims accepts only
 * this type, so a claims text built past the serializer is a type error.
 */
// Р-ПМ2-13: правило «один серіалізатор» тримає компілятор на приймачах, а не
// пошук форми виклику: обгортка чи інше ім'я параметра його не обійдуть.
export type ClaimsText = string & { readonly [CLAIMS_BRAND]: true }

/**
 * Claims, яких немає: функції ключів, що не судять актора (вхід, сесія за
 * ключем), кличуть під роллю команд без сесії; `current_user_id()` читає
 * порожнє налаштування як `NULL` (спека ключів §5.3, §5.4).
 */
export const NO_CLAIMS = "" as ClaimsText

/**
 * Claims сесії текстом для бази — єдиний серіалізатор T3 (Р-ПМ2-13):
 * жоден інший код `server/` claims не серіалізує. Відмови службових claims
 * (`serviceClaimsRefusal`, спека ключів §5.4) судить завжди, і над тим
 * текстом, який отримає база, а не над об'єктом: `toJSON` чи геттер дали б
 * базі інше. `schema` — ще й повний суд `sessionClaimsSchema` (читання й
 * методи; без `sub` політики бачили б анонімний запит, Рт8); `run`,
 * `attachFile` і прийняття схеми не судять — анонімна команда йде, як
 * була, і її судить `current_user_id()`. Відмова — `command.unauthenticated`
 * до бази; claims, читання яких кидає, — `command.internal`.
 */
export function claimsText(
  session: SessionClaims,
  judge: "schema" | "service"
): ClaimsText {
  try {
    if (judge === "schema" && !sessionClaimsSchema.safeParse(session).success)
      throw new CommandFailure(UNAUTHENTICATED)
    const text: unknown = JSON.stringify(session)
    if (typeof text !== "string") throw new CommandFailure(INTERNAL)
    const sent: unknown = JSON.parse(text)
    if (isPlainObject(sent) && serviceClaimsRefusal(sent) !== undefined)
      throw new CommandFailure(UNAUTHENTICATED)
    return text as ClaimsText
  } catch (error) {
    if (error instanceof CommandFailure) throw error
    throw new CommandFailure(INTERNAL)
  }
}

/** A command: validation, attempts with retry, then `afterCommit` (§6.5). */
export async function runCommand(
  state: RuntimeState,
  session: SessionClaims,
  input: unknown,
  fullTabularArrays = false
): Promise<CommandResult> {
  rejectNested()
  const ops = prepareInput(state.catalog, input, state)
  // Повний масив сам видаляє пропущені рядки: `deleteIds` поруч із ним не
  // діяв би, а мовчазний ігнор сховав би помилку викликача.
  const withDeletes = fullTabularArrays
    ? ops.find((op) => op.action === "update" && op.deleteIds !== undefined)
    : undefined
  if (withDeletes !== undefined) {
    // Об'єкт операції, що відмовила: `prepareInput` уже знайшов його в каталозі.
    throw new CommandFailure({
      code: "command.invalid",
      path: "deleteIds",
      pathKind: "structural",
      object: withDeletes.object,
    })
  }
  const claims = claimsText(session, "service")
  // Видача, провізія й ключі в сесії з `act` — відмова до бази (спека
  // запрошень §4, крок 2; спека принципалів §5.2, крок 1; спека ключів
  // §5.3): секрет, ключ чи службовий користувач лягли б у контекст агента.
  // Фаза перевіряє те саме для `ctx.run`.
  if (hasActClaim(claims)) {
    for (const op of ops) {
      if (isActRefused(op.action)) {
        throw new CommandFailure(actForbidden(op.object, op.action))
      }
    }
  }
  // Знімок входу одразу й копія на кожну спробу: ні викликач після виклику,
  // ні невдала спроба не змінюють того, що виконує наступна. Id, які
  // згенерував `prepareInput`, — у знімку: повтор бере ті самі.
  const snapshot = structuredClone(ops)
  const act =
    typeof session.act?.sub === "string" ? { sub: session.act.sub } : undefined
  const outcome = await runAttempts(state, (command, deadline) =>
    attempt(
      state,
      command,
      claims,
      act,
      structuredClone(snapshot),
      deadline,
      fullTabularArrays
    )
  )
  return settleOutcome(state, outcome)
}

const ACCEPT_TEXT = `SELECT ${ident(PLATFORM_SCHEMA)}.${ident(INVITATION_ACCEPT_FUNCTION_NAME)}(pg_catalog.decode($1, 'hex'))::text AS r`

/**
 * Відповідь `invitation_accept` (спека запрошень §5): причини `failed` —
 * лише ті, що пише функція; інша відповідь — аномалія з відкатом, а не
 * зафіксована невідома відмова.
 */
const acceptAnswerSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("accepted"),
    scopeKind: z.guid(),
    scope: z.guid(),
    member: z.guid(),
  }),
  z.strictObject({
    outcome: z.literal("failed"),
    reason: z.enum([
      "actor",
      "unknown",
      "expired",
      "member-gone",
      "changed",
      "issuer",
      "already-member",
    ]),
  }),
  z.strictObject({
    outcome: z.literal("rate-limited"),
    reason: z.literal("rate-limited"),
  }),
])

/** What `invitation_accept` answered in a committed transaction. */
export type AcceptAnswer = z.infer<typeof acceptAnswerSchema>

/** Відповідь `jsonb` функції за схемою; не тієї форми — `undefined`. */
function jsonAnswer<A>(
  schema: z.ZodType<A>,
  text: unknown
): { answer: A } | undefined {
  if (typeof text !== "string") return undefined
  try {
    const parsed = schema.safeParse(JSON.parse(text))
    return parsed.success ? { answer: parsed.data } : undefined
  } catch {
    return undefined
  }
}

/**
 * Одна функція бази у власній транзакції команди: claims, роль команд і
 * одразу функція — жодного оператора, що взяв би знімок актора раніше
 * (функція прийняття тоді відмовила б `rights-context`). Кожна відповідь
 * функції фіксується: рядок `failed` журналу запрошень, лік спроб і
 * спожитий ключ входу мусять пережити відмову. Відповідь не тієї форми
 * (`parse` дає `undefined`) — аномалія з відкатом. Повтор — на серіалізації
 * й взаємному блокуванні, як у `run`.
 */
async function runCommitted<A>(
  state: RuntimeState,
  claims: ClaimsText,
  call: Statement,
  parse: (text: unknown) => { answer: A } | undefined,
  name: string
): Promise<A> {
  rejectNested()
  const outcome = await runAttempts(state, (_, deadline) =>
    committedAttempt(state, claims, call, parse, name, deadline)
  )
  if ("terminal" in outcome) throw outcome.terminal.failure
  return outcome.answer
}

async function committedAttempt<A>(
  state: RuntimeState,
  claims: ClaimsText,
  call: Statement,
  parse: (text: unknown) => { answer: A } | undefined,
  name: string,
  deadline: number
): Promise<Outcome<{ answer: A }>> {
  let client: DatabaseClient
  try {
    client = await state.database.connect()
  } catch (raw) {
    return {
      terminal: terminalOf(
        raw,
        state,
        undefined,
        false,
        normalizeError(raw, true)
      ),
    }
  }
  const tx: Transaction = new Transaction(client, state, deadline)
  let parsed: { answer: A } | undefined
  let tag: string
  try {
    await tx.enqueue([BEGIN])
    await tx.claims(claims)
    await tx.enqueue([COMMAND_ROLE])
    const { rows } = await tx.enqueue([call])
    parsed = parse(rows[0]?.r)
    if (parsed === undefined) {
      tx.anomaly(new Error(`${name} answered no known outcome`))
    }
    ;({ command: tag } = await tx.enqueue([COMMIT]))
  } catch (error) {
    return failedAttempt(tx, client, error)
  }
  return committed(client, state, tag) ?? parsed
}

/**
 * Прийняття запрошення у власній транзакції команди (спека запрошень §5);
 * `hash` — hex `sha256` тексту секрету.
 */
export function runAccept(
  state: RuntimeState,
  // Текст серіалізатора (`claimsText`): метод уже судив ним сесію.
  claims: ClaimsText,
  hash: string
): Promise<AcceptAnswer> {
  return runCommitted(
    state,
    claims,
    statement(ACCEPT_TEXT, hash),
    (text) => jsonAnswer(acceptAnswerSchema, text),
    INVITATION_ACCEPT_FUNCTION_NAME
  )
}

const ENROLL_TEXT = `SELECT ${ident(PLATFORM_SCHEMA)}.${ident(PRINCIPAL_ENROLL_FUNCTION_NAME)}(pg_catalog.decode($1, 'hex'), pg_catalog.decode($2, 'hex')) AS r`

/** Відповідь `principal_enroll` (спека ключів §5.3, крок 5). */
const enrollAnswerSchema = z.strictObject({
  userId: z.guid(),
  keyId: z.guid(),
  expiresAt: z.string().min(1),
})

/** What `principal_enroll` answered in a committed transaction. */
export type EnrollAnswer = z.infer<typeof enrollAnswerSchema>

/**
 * Вхід принципала (спека ключів §5.3) у власній транзакції команди без
 * claims: функція не судить актора. `null` — ключ входу недійсний чи
 * видавця понижено; транзакцію фіксують і тоді, бо ключ входу одноразовий:
 * спожитий у ній ключ мусить лишитися спожитим. Хеші — hex `sha256`
 * текстів ключа входу й нового постійного ключа.
 */
export function runEnroll(
  state: RuntimeState,
  entryHash: string,
  newHash: string
): Promise<EnrollAnswer | null> {
  return runCommitted<EnrollAnswer | null>(
    state,
    NO_CLAIMS,
    statement(ENROLL_TEXT, entryHash, newHash),
    (text) =>
      text === null ? { answer: null } : jsonAnswer(enrollAnswerSchema, text),
    PRINCIPAL_ENROLL_FUNCTION_NAME
  )
}

/**
 * `attachFile` (спека профілю postgres §8.2 крок 4): одна внутрішня фаза
 * `create` рядка файлу з записом `file_attach` перед нею, у спробах і з
 * бюджетом `run`. Рядок і запис — одна транзакція: повтор після відкату не
 * лишає ні подвійного обліку, ні осиротілого запису.
 */
export async function runAttach(
  state: RuntimeState,
  session: SessionClaims,
  operation: unknown,
  attach: AttachStep
): Promise<CommandResult> {
  rejectNested()
  const ops = prepareInput(state.catalog, operation, state)
  const claims = claimsText(session, "service")
  const snapshot = structuredClone(ops)
  const act =
    typeof session.act?.sub === "string" ? { sub: session.act.sub } : undefined
  const outcome = await runAttempts(state, (command, deadline) =>
    attempt(
      state,
      command,
      claims,
      act,
      structuredClone(snapshot),
      deadline,
      false,
      attach
    )
  )
  if ("terminal" in outcome) {
    throw new FileAttachFailure(
      outcome.terminal.failure.error,
      outcome.terminal.commitUnknown === true
    )
  }
  return settleOutcome(state, outcome)
}
