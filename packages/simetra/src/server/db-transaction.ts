import {
  PINNED_SESSION_SETTINGS,
  PLATFORM_ROLES,
  PLATFORM_SCHEMA,
  SESSION_CLAIMS_SETTING,
  SIGNAL_INVALIDATE_FUNCTION_NAME,
  SIGNAL_MERGE_MODE,
  SIGNAL_MODE_SETTING,
  ZERO_UUID,
  CommandFailure,
  type Change,
  type CommandError,
  type CommandResult,
  type RuntimeObject,
} from "simetra/model"
import { logsDatabaseError, mapDatabaseError, type ErrorPhase } from "./errors"
import { inCommand } from "./hook-context"
import {
  destroysConnection,
  normalizeError,
  type CommandDatabase,
  type DatabaseClient,
  type DatabaseError,
} from "./port"
import { ident, literal } from "./read"
import { headsOf, isShellHead } from "./session-rules"
import type {
  ClaimsText,
  LogEntry,
  RuntimeState,
  Statement,
} from "./transaction"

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
export const INTERNAL: CommandError = { code: "command.internal" }

export const statement = (text: string, ...params: (string | null)[]) => ({
  text,
  params,
})
export const TIMEOUT: CommandError = { code: "command.timeout" }
// Стеля одного оператора команди (спека П4-B §7.1, Ф6).
const STATEMENT_CEILING_MS = 30_000
// Значення — зв'язаним параметром: текстовий `SET` не приймає `$1`.
const STATEMENT_TIMEOUT =
  "SELECT pg_catalog.set_config('statement_timeout', $1, true)"
// Мілісекунди межі: округлення вгору й ≥ 1 — `statement_timeout = 0` вимкнув
// би межу зовсім.
const timeoutMs = (remaining: number) => Math.max(1, Math.ceil(remaining))

const COMMIT = statement("COMMIT")
const ROLLBACK = statement("ROLLBACK")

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

/**
 * Відмова спроби й запис журналу, якого вона вимагає. Мапер запису не пише:
 * черга спершу записує відмову, потім журнал (Р-368-15) — хост-`log`, що
 * кличе рантайм, інакше заступив би відмову бази кодом `command.nested`.
 */
interface Refusal {
  terminal: Terminal
  entry: LogEntry | undefined
}

/** Запис журналу за правилом мапера: `logsDatabaseError`. */
const entryOf = (
  raw: unknown,
  error: DatabaseError,
  mapped: CommandError
): LogEntry | undefined =>
  logsDatabaseError(error, mapped)
    ? { kind: "database", error: raw }
    : undefined

/**
 * Помилка порту як відмова спроби. Кожен `command.internal` мапінгу йде в
 * журнал з повною помилкою: назовні — лише код. `commitSent` — помилка
 * прийшла на `COMMIT`, уже надісланий базі; `deletes` — об'єкти фаз
 * `delete` спроби, для відкладеного `23503` на `COMMIT` (спека П4 §6.10).
 */
function terminalOf(
  raw: unknown,
  state: RuntimeState,
  phase: ErrorPhase | undefined,
  commitSent: boolean,
  error: DatabaseError = normalizeError(raw),
  deletes: readonly RuntimeObject[] = []
): Refusal {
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
  let entry: LogEntry | undefined
  if (commitSent && closed) {
    const mapped: CommandError = { code: "command.unavailable" }
    entry = entryOf(raw, error, mapped)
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
    entry = entryOf(raw, error, mapped)
    terminal = {
      failure: new CommandFailure(mapped),
      retry: false,
      destroy: destroysConnection(error),
    }
  }
  return {
    terminal: code === undefined ? terminal : { ...terminal, code },
    entry,
  }
}

/**
 * Відмова бази в транзакції читання (читання даних «Транзакція й пакет»).
 * Сесію, закриту запобіжником (`25P03`, `25P04`), — `command.timeout` і
 * знищення з'єднання: `ROLLBACK` слати нікуди. Повтору читання немає (§6.11
 * П4), тож `40001` — за мапінгом, `command.internal`. `lost` — обірване
 * з'єднання: решта частин отримує `command.unavailable`, а не `batch-aborted`.
 */
function readRefusal(
  raw: unknown,
  state: RuntimeState,
  phase: ErrorPhase | undefined,
  error: DatabaseError = normalizeError(raw)
): {
  error: CommandError
  destroy: boolean
  lost: boolean
  entry: LogEntry | undefined
} {
  if (!error.connectionLost && SESSION_TIMEOUT_CODES.has(error.code ?? "")) {
    return { error: TIMEOUT, destroy: true, lost: false, entry: undefined }
  }
  const mapped = mapDatabaseError(error, state.catalog, phase)
  return {
    error: mapped,
    destroy: destroysConnection(error),
    lost: error.connectionLost,
    entry: entryOf(raw, error, mapped),
  }
}

/** `SET LOCAL ROLE` на роль команд — і в транзакції створення рантайму. */
const COMMAND_ROLE = statement(
  `SET LOCAL ROLE ${ident(PLATFORM_ROLES.command)}`
)
/**
 * `SET LOCAL ROLE` на роль сховища файлів: рантайм доводить членство на
 * старті (`inspect`), а не на першому завантаженні (спека профілю postgres §8.2).
 */
const FILES_ROLE = statement(`SET LOCAL ROLE ${ident(PLATFORM_ROLES.files)}`)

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
class ReadBudget {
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
 * Завершує невдалу спробу: обірване з'єднання знищується без `ROLLBACK`.
 * Відкат доведено лише тегом `ROLLBACK`: кидок `ROLLBACK`, інший тег (стан
 * з'єднання невідомий) — знищення. Звільнення — рівно одна спроба: виняток
 * звільнення — лише в журнал, а не назовні й не друге звільнення.
 */
async function endFailed(
  client: DatabaseClient,
  destroy: boolean,
  log: (entry: LogEntry) => void
): Promise<void> {
  let doomed = destroy
  if (!doomed) {
    try {
      const { command } = await client.query(ROLLBACK.text, ROLLBACK.params)
      doomed = command !== "ROLLBACK"
    } catch {
      doomed = true
    }
  }
  try {
    client.release(doomed ? true : undefined)
  } catch (error) {
    log({ kind: "database", error })
  }
}

/**
 * Звільняє з'єднання після `COMMIT` (спека П4 §6.5): доля транзакції вже
 * вирішена базою, тож виняток звільнення — лише журнал, а не відмова, яку
 * клієнт повторив би. `destroy` — тег відповіді не `COMMIT`: з'єднання не
 * повертається в пул.
 */
function releaseCommitted(
  client: DatabaseClient,
  log: (entry: LogEntry) => void,
  destroy = false
): void {
  try {
    client.release(destroy ? true : undefined)
  } catch (error) {
    log({ kind: "database", error })
  }
}

/** Зафіксована спроба `R` чи відмова, якою вона завершилась. */
export type Outcome<
  R = { result: CommandResult; afterCommit: (() => unknown)[] },
> = R | { terminal: Terminal }

/**
 * Спроби команди з повтором на серіалізацію й взаємне блокування, в межах
 * одного бюджету часу (Ф2): спільне для `run` і `attachFile`.
 */
export async function runAttempts<R extends object>(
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

// --- Оболонка транзакції ------------------------------------------------------

/**
 * Режими оболонки (спека П4 §6.5): закрита таблиця, ключ — об'єднання
 * літералів. `write` — команда й короткі записи; `read` — читання поза
 * знімком; `snapshot` — де кілька операторів мусять бачити один знімок
 * (§6.11); `start` — створення рантайму, до якого стану рантайму ще немає.
 */
export type TransactionMode = "write" | "read" | "snapshot" | "start"

/** Ролі, на які тіло перемикається через `asRole`: закритий перелік. */
export type ShellRole = "command" | "files"

const ROLE_STATEMENTS = {
  command: COMMAND_ROLE,
  files: FILES_ROLE,
} satisfies Record<ShellRole, Statement>

interface ModeRow {
  begin: string
  /** Режим із записом: мапер `terminalOf`, повтор, кадр команди, правило `COMMIT` значення. */
  writes: boolean
}

const MODES = {
  write: { begin: "BEGIN ISOLATION LEVEL READ COMMITTED", writes: true },
  read: {
    begin: "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY",
    writes: false,
  },
  snapshot: {
    begin: "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
    writes: false,
  },
  start: {
    begin: "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY",
    writes: false,
  },
} satisfies Record<TransactionMode, ModeRow>

type QueryResult = Awaited<ReturnType<DatabaseClient["query"]>>

/** Оператор тіла: фаза (якщо є) іде в мапер режиму. */
export type Send = (
  statement: { text: string; params: readonly (string | null)[] },
  phase?: ErrorPhase
) => Promise<QueryResult>

/** Що оболонка дає тілу транзакції. */
export interface ShellBody {
  send: Send
  /** Єдиний спосіб перемкнути роль у тілі; роль — із закритого переліку. */
  asRole(role: ShellRole): Promise<void>
}

/** Вичерпаний бюджет читання: оператор не йде; не відмова оператора. */
export class BudgetExpired extends CommandFailure {
  constructor() {
    super(TIMEOUT)
    this.name = "BudgetExpired"
  }
}

/**
 * Вада оболонки в тексті оператора тіла: голова (чи голова після `;` поза
 * лапками) — дієслово керування транзакцією чи сесійного стану. Перелік голів
 * — таблиця `session-rules.ts`, спільна з обома статичними стражами; складений
 * текст `SELECT 1; COMMIT` літерал-страж не бачить, а ця перевірка бачить.
 */
function shellDefect(text: string): string | undefined {
  const head = headsOf(text).find(isShellHead)
  return head === undefined
    ? undefined
    : `statement text starts with "${head.split(/\s+/).slice(0, 2).join(" ")}": transaction control and session state belong to the transaction shell (db-transaction.ts), the body sends none`
}

/** Мапер режиму: помилка порту → відмова спроби і її запис журналу. */
type Mapper = (
  raw: unknown,
  phase: ErrorPhase | undefined,
  commitSent: boolean,
  error?: DatabaseError,
  deletes?: readonly RuntimeObject[]
) => Refusal

const readTerminal = (
  raw: unknown,
  state: RuntimeState,
  phase: ErrorPhase | undefined,
  error: DatabaseError = normalizeError(raw)
): Refusal => {
  const refusal = readRefusal(raw, state, phase, error)
  return {
    terminal: {
      failure: new CommandFailure(refusal.error),
      retry: false,
      destroy: refusal.destroy,
    },
    entry: refusal.entry,
  }
}

/**
 * Мапер режиму `start`: каталогу ще немає, тож відмова — лише утрата
 * (`command.unavailable`), запобіжник сесії (`command.timeout` зі знищенням,
 * `ROLLBACK` слати нікуди) чи `command.internal`.
 */
const startTerminal = (
  raw: unknown,
  error: DatabaseError = normalizeError(raw)
): Refusal => {
  if (!error.connectionLost && SESSION_TIMEOUT_CODES.has(error.code ?? "")) {
    return {
      terminal: {
        failure: new CommandFailure(TIMEOUT),
        retry: false,
        destroy: true,
      },
      entry: undefined,
    }
  }
  const mapped: CommandError = {
    code: error.connectionLost ? "command.unavailable" : "command.internal",
  }
  return {
    terminal: {
      failure: new CommandFailure(mapped),
      retry: false,
      destroy: destroysConnection(error),
    },
    entry: entryOf(raw, error, mapped),
  }
}

/** Оператор черги: текст і зв'язані параметри. */
interface Unit {
  text: string
  params: readonly (string | null)[]
}

/** Режим злиття сигналів до кінця транзакції (реалтайм «Злиття»). */
const MERGE_MODE = statement(
  `SELECT pg_catalog.set_config(${literal(SIGNAL_MODE_SETTING)}, ${literal(SIGNAL_MERGE_MODE)}, true)`
)
const INVALIDATE_TEXT = `SELECT ${ident(PLATFORM_SCHEMA)}.${ident(SIGNAL_INVALIDATE_FUNCTION_NAME)}($1::uuid, $2::uuid, $3::uuid)`

/**
 * Єдина черга операторів транзакції: послідовна, пам'ятає першу відмову, і
 * лише вона вирішує результат. `COMMIT` — приватна дія черги, ні тіло, ні
 * фаза її не досягають. Поля спроби команди (`changes`, `user`, сигнали) —
 * дані тієї самої черги: друга черга поруч розійшлася б із першою в пам'яті
 * відмов і в межі `COMMIT`.
 */
class Transaction {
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
  /**
   * Об'єкти фаз `delete` спроби: відкладений `23503` приходить на `COMMIT`
   * без фази, а відмова `referenced` мусить діяти й там (спека П4 §6.10).
   */
  private readonly deletes = new Set<RuntimeObject>()
  private tail: Promise<unknown> = Promise.resolve()
  /** Межу `COMMIT` пройдено: далі черга закрита, а відмови не займають `terminal`. */
  private commitSent = false
  /** `statement_timeout` у силі, мс (режим `write`); `undefined` — до claims. */
  private statementTimeout: number | undefined
  private readBudget: ReadBudget | undefined

  constructor(
    private readonly client: DatabaseClient,
    private readonly log: (entry: LogEntry) => void,
    private readonly row: ModeRow,
    private readonly deadline: number,
    private readonly map: Mapper,
    /** Стан рантайму; `undefined` лише в режимі `start`. */
    private readonly runtime: RuntimeState | undefined
  ) {}

  get state(): RuntimeState {
    if (this.runtime === undefined) {
      throw new Error("the start transaction has no runtime state yet")
    }
    return this.runtime
  }

  /** Оператор тіла: відправник. */
  readonly send: Send = (unit, phase) => this.enqueue([unit], phase)

  /** Єдиний спосіб перемкнути роль у тілі; роль — із закритого переліку. */
  readonly asRole = async (role: ShellRole): Promise<void> => {
    await this.#enqueue([ROLE_STATEMENTS[role]], undefined, true)
  }

  /** Обмежений вигляд для режимів читання: лише відправник і `asRole`. */
  body(): ShellBody {
    return { send: this.send, asRole: this.asRole }
  }

  /**
   * Одиниця черги — оператор чи неподільна пара: іде після попередніх, а
   * результат — останнього оператора.
   */
  enqueue(unit: readonly Unit[], phase?: ErrorPhase): Promise<QueryResult> {
    return this.#enqueue(unit, phase, false)
  }

  #enqueue(
    unit: readonly Unit[],
    phase: ErrorPhase | undefined,
    trusted: boolean
  ): Promise<QueryResult> {
    if (phase?.kind === "write" && phase.operation === "delete") {
      this.deletes.add(phase.object)
    }
    const result = this.tail.then(async () => {
      let last: QueryResult = { rows: [], command: "" }
      for (const { text, params } of unit) {
        this.refuseIfFailed()
        if (this.commitSent) throw new CommandFailure(INTERNAL)
        if (!trusted) this.vet(text)
        await this.prelude(phase)
        // Прелюдія могла чекати: відмова, що настала за цей час, закрила чергу.
        this.refuseIfFailed()
        last = await this.query(text, params, phase)
      }
      return last
    })
    this.tail = result.catch(() => undefined)
    return result
  }

  /** Оператор оболонки (налаштування, `BEGIN`): без перевірки голови. */
  static own(queue: Transaction, unit: Unit): Promise<QueryResult> {
    return queue.#enqueue([unit], undefined, true)
  }

  /** Межа `COMMIT` і відповідь на нього: лише оболонка. */
  static commit(queue: Transaction): Promise<QueryResult> {
    return queue.#commit()
  }

  /**
   * Межа відмов — одна синхронна точка після прелюдії бюджету: перевірка
   * пам'яті відмов і `commitSent` без `await` між ними; відмова до неї —
   * `COMMIT` не йде, лише `ROLLBACK`.
   */
  #commit(): Promise<QueryResult> {
    const result = this.tail.then(async () => {
      this.refuseIfFailed()
      if (this.row.writes) await this.prelude(undefined)
      this.refuseIfFailed()
      this.commitSent = true
      try {
        return await this.client.query(COMMIT.text, COMMIT.params)
      } catch (raw) {
        // Режими читання відповідь на `COMMIT` не судять: значення стоїть.
        if (!this.row.writes) throw raw
        throw this.refused(
          this.map(raw, undefined, true, undefined, [...this.deletes])
        )
      }
    })
    this.tail = result.catch(() => undefined)
    return result
  }

  useReadBudget(budget: ReadBudget): void {
    this.readBudget = budget
  }

  useStatementTimeout(ms: number): void {
    this.statementTimeout = ms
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

  /** Перша відмова вирішує транзакцію; наступні її не змінюють. */
  fail(terminal: Terminal): CommandFailure {
    this.terminal ??= terminal
    return terminal.failure
  }

  /**
   * Відмова ззовні (кадр команди: вкладений виклик, хук). Після межі
   * `COMMIT` вона `terminal` не займає: його вирішує лише відповідь на
   * `COMMIT`, тож `commitUnknown` не губиться.
   */
  close(terminal: Terminal): CommandFailure {
    return this.commitSent ? terminal.failure : this.fail(terminal)
  }

  /** Відмова спроби не від бази. */
  abort(error: CommandError): never {
    throw this.close({
      failure: new CommandFailure(error),
      retry: false,
      destroy: false,
    })
  }

  /**
   * Аномалія — відповідь бази не тієї форми чи непередбачений виняток:
   * `command.internal`, повна помилка — у журнал після запису відмови.
   */
  anomaly(error: unknown): never {
    const failure = this.close({
      failure: new CommandFailure(INTERNAL),
      retry: false,
      destroy: false,
    })
    this.log({ kind: "database", error })
    throw failure
  }

  /** Чекає, поки жоден оператор не виконується. */
  settled(): Promise<unknown> {
    return this.tail
  }

  /** Перша відмова черги закриває її: далі порт не чіпають. */
  private refuseIfFailed(): void {
    if (this.terminal !== undefined) throw this.terminal.failure
  }

  private vet(text: string): void {
    const defect = shellDefect(text)
    if (defect === undefined) return
    const failure = this.fail({
      failure: new CommandFailure(INTERNAL),
      retry: false,
      destroy: false,
    })
    this.log({ kind: "database", error: new Error(defect) })
    throw failure
  }

  /** Відмова бази: спершу пам'ять, потім журнал мапера (Р-368-15). */
  private refused({ terminal, entry }: Refusal): CommandFailure {
    const failure = this.fail(terminal)
    if (entry !== undefined) this.log(entry)
    return failure
  }

  /**
   * Бюджет перед оператором. `write`: вичерпаний — відмова `command.timeout`
   * без оператора, нижчий залишок — спершу нижча межа. Читання: вичерпаний —
   * `BudgetExpired` (не відмова оператора), нижча межа — за допуском
   * {@link ReadBudget}.
   */
  private async prelude(phase: ErrorPhase | undefined): Promise<void> {
    if (this.row.writes) {
      const remaining = this.deadline - performance.now()
      if (remaining <= 1) {
        throw this.fail({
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
      await this.query(STATEMENT_TIMEOUT, [String(ms)], phase)
      this.statementTimeout = ms
      return
    }
    const step = this.readBudget?.next()
    if (step === "expired") throw new BudgetExpired()
    if (step !== undefined) await this.query(step.text, step.params, phase)
  }

  private async query(
    text: string,
    params: readonly (string | null)[],
    phase: ErrorPhase | undefined
  ): Promise<QueryResult> {
    try {
      return await this.client.query(text, params)
    } catch (raw) {
      throw this.refused(this.map(raw, phase, this.commitSent))
    }
  }
}

export type { Transaction }

/** Конфігурація режиму `write`: claims, роль, дедлайн спроб і ознака команди. */
interface WriteConfig {
  claims: ClaimsText
  role: ShellRole
  /** Один абсолютний дедлайн `runAttempts` на всі спроби. */
  deadline: number
  /** Ознака активності команди з `runAttempts` (кадр команди). */
  command: { active: boolean }
}

/** Конфігурація режимів читання: claims і роль запиту (чи сховища). */
interface ReadConfig {
  claims: ClaimsText
  role: string
}

/**
 * Єдина оболонка транзакції сервера: з'єднання, `BEGIN`, налаштування режиму,
 * тіло, `COMMIT` і доля з'єднання. `write` повертає значення чи `Terminal`
 * (повтор — у `runAttempts`); режими читання — значення чи `CommandFailure`.
 */
export function inTransaction<T>(
  state: RuntimeState,
  mode: "write",
  config: WriteConfig,
  body: (tx: Transaction) => Promise<T>
): Promise<Outcome<{ value: T }>>
export function inTransaction<T>(
  state: RuntimeState,
  mode: "read" | "snapshot",
  config: ReadConfig,
  body: (tx: ShellBody) => Promise<T>
): Promise<T>
export function inTransaction<T>(
  state: RuntimeState,
  mode: TransactionMode,
  config: WriteConfig | ReadConfig,
  body: (tx: Transaction) => Promise<T>
): Promise<Outcome<{ value: T }> | T> {
  const row: ModeRow = MODES[mode]
  // Перевантаження тримають зв'язок: `write` дає тілу саму чергу, а решта —
  // лише відправник; реалізація їх не розрізняє.
  return row.writes
    ? inWriteTransaction(state, row, config as WriteConfig, body)
    : inReadTransaction(
        state,
        row,
        config as ReadConfig,
        body as (tx: ShellBody) => Promise<T>
      )
}

/** Звільнення після `COMMIT`; тег не `COMMIT` — відмова й знищення з'єднання. */
function committedTag(
  client: DatabaseClient,
  log: (entry: LogEntry) => void,
  tag: string
): boolean {
  if (tag === "COMMIT") {
    releaseCommitted(client, log)
    return true
  }
  // Перервана транзакція відповідає на `COMMIT` тегом `ROLLBACK`: це доводить,
  // що якийсь оператор упав, а стан з'єднання невідомий.
  log({ kind: "database", error: new Error(`COMMIT answered ${tag}`) })
  releaseCommitted(client, log, true)
  return false
}

async function inReadTransaction<T>(
  state: RuntimeState,
  row: ModeRow,
  { claims, role }: ReadConfig,
  body: (tx: ShellBody) => Promise<T>
): Promise<T> {
  // Бюджет — на всю транзакцію разом із чеканням з'єднання, як і в команди.
  const deadline = performance.now() + state.readBudgetMs
  return inReadOnly(
    state,
    row,
    deadline,
    (raw, phase, _commitSent, error) => readTerminal(raw, state, phase, error),
    async (queue) => {
      const budget = new ReadBudget(deadline, state.readTimeout)
      await Transaction.own(
        queue,
        readSetupStatement(
          claims,
          budget.setup,
          state.readBudgetMs + 1000,
          role
        )
      )
      queue.useReadBudget(budget)
    },
    body,
    state
  )
}

/** Звідки оболонка бере порт і журнал: стан рантайму чи, для `start`, опції. */
interface ShellSource {
  database: CommandDatabase
  log: (entry: LogEntry) => void
}

/**
 * Створення рантайму (спека П4 §6.5): транзакція `READ ONLY` без
 * налаштувань. Тіло першим оператором шле гейт фактів ролі входу, роль
 * перемикає лише через `asRole` після нього. Значення — як у режимах читання
 * (Р-368-6); відмова — `CommandFailure`.
 */
export function inStartTransaction<T>(
  source: ShellSource,
  body: (tx: ShellBody) => Promise<T>
): Promise<T> {
  return inReadOnly(
    source,
    MODES.start,
    Infinity,
    (raw, _phase, _commitSent, error) => startTerminal(raw, error),
    async () => {},
    body,
    undefined
  )
}

/** Спільне тіло режимів без запису: `read`, `snapshot`, `start`. */
async function inReadOnly<T>(
  source: ShellSource,
  row: ModeRow,
  deadline: number,
  map: Mapper,
  prepare: (queue: Transaction) => Promise<void>,
  body: (tx: ShellBody) => Promise<T>,
  runtime: RuntimeState | undefined
): Promise<T> {
  let client: DatabaseClient
  try {
    client = await source.database.connect()
  } catch (raw) {
    const { terminal, entry } = map(
      raw,
      undefined,
      false,
      normalizeError(raw, true)
    )
    if (entry !== undefined) source.log(entry)
    throw terminal.failure
  }
  const { log } = source
  const queue = new Transaction(client, log, row, deadline, map, runtime)
  let value: T | undefined
  let thrown: { error: unknown } | undefined
  try {
    await Transaction.own(queue, statement(row.begin))
    await prepare(queue)
    value = await body(queue.body())
  } catch (error) {
    thrown = { error }
  }
  // Незавершений оператор тіла не обходить пам'ять відмов.
  await queue.settled()
  if (queue.terminal !== undefined) {
    // Значення не стоїть і тоді, коли тіло перехопило відмову оператора.
    await endFailed(client, queue.terminal.destroy, log)
    throw queue.terminal.failure
  }
  if (thrown !== undefined) {
    const { error } = thrown
    if (!(error instanceof CommandFailure)) log({ kind: "database", error })
    await endFailed(client, false, log)
    throw error instanceof CommandFailure ? error : new CommandFailure(INTERNAL)
  }
  let tag: string
  try {
    ;({ command: tag } = await Transaction.commit(queue))
  } catch (raw) {
    // Транзакція лише читала: збій `COMMIT` значення не скасовує, з'єднання
    // завершується за долею, яку назвав мапер.
    const { terminal, entry } = map(raw, undefined, false)
    if (entry !== undefined) log(entry)
    await endFailed(client, terminal.destroy, log)
    return value as T
  }
  if (!committedTag(client, log, tag)) throw new CommandFailure(INTERNAL)
  return value as T
}

async function inWriteTransaction<T>(
  state: RuntimeState,
  row: ModeRow,
  { claims, role, deadline, command }: WriteConfig,
  body: (tx: Transaction) => Promise<T>
): Promise<Outcome<{ value: T }>> {
  let client: DatabaseClient
  try {
    client = await state.database.connect()
  } catch (raw) {
    const { terminal, entry } = terminalOf(
      raw,
      state,
      undefined,
      false,
      normalizeError(raw, true)
    )
    if (entry !== undefined) state.log(entry)
    return { terminal }
  }
  const queue = new Transaction(
    client,
    state.log,
    row,
    deadline,
    (raw, phase, commitSent, error = normalizeError(raw), deletes) =>
      terminalOf(raw, state, phase, commitSent, error, deletes),
    state
  )
  let value: { value: T } | undefined
  let tag = ""
  try {
    // Кадр команди — на весь проміжок `BEGIN`…`COMMIT`: виклик рантайму з
    // нього (хост-`log`, хук) — `command.nested` (спека П4 §6.5).
    await inCommand({ command, tx: queue, depth: 0 }, async () => {
      await Transaction.own(queue, statement(row.begin))
      // `statement_timeout` — від залишку бюджету: повтор після витраченого
      // часу не отримує повної стелі.
      const ms = timeoutMs(
        Math.min(STATEMENT_CEILING_MS, deadline - performance.now())
      )
      await Transaction.own(
        queue,
        statement(
          COMMAND_CLAIMS_TEXT,
          claims,
          String(ms),
          String(state.lockTimeoutMs),
          String(state.budgetMs + 1000)
        )
      )
      queue.useStatementTimeout(ms)
      await queue.asRole(role)
      value = { value: await body(queue) }
      await queue.settled()
      ;({ command: tag } = await Transaction.commit(queue))
    })
  } catch (error) {
    // Відмова черги вже записана; решта — виняток тіла чи аномалія.
    if (queue.terminal === undefined) {
      if (error instanceof CommandFailure) {
        queue.fail({ failure: error, retry: false, destroy: false })
      } else {
        queue.fail({
          failure: new CommandFailure(INTERNAL),
          retry: false,
          destroy: false,
        })
        state.log({ kind: "database", error })
      }
    }
  }
  await queue.settled()
  const { terminal } = queue
  if (terminal !== undefined) {
    await endFailed(client, terminal.destroy, state.log)
    return { terminal }
  }
  if (!committedTag(client, state.log, tag)) {
    return {
      terminal: {
        failure: new CommandFailure(INTERNAL),
        retry: false,
        destroy: true,
      },
    }
  }
  return value!
}
