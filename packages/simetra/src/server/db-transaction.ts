import {
  BATCH_MAX,
  MARK_TARGETS_MAX,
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
  type RuntimeObject,
} from "simetra/model"
import {
  logsDatabaseError,
  mapDatabaseError,
  targetError,
  type ErrorPhase,
} from "./errors"
import {
  currentCode,
  currentTarget,
  inCommand,
  isNested,
  type CommandMark,
} from "./hook-context"
import { nestedError } from "./problems"
import {
  anomalyDetail,
  activeCall,
  currentCall,
  targetRefusedDetail,
  thrownDetail,
  type AnomalyCode,
  type AttemptDetail,
  type CallJournal,
  type TransactionState,
} from "./call-scope"
import {
  destroysConnection,
  normalizeError,
  type CommandDatabase,
  type DatabaseClient,
  type DatabaseError,
} from "./port"
import { ident, literal, utcText } from "./read"
import { headsOf, isShellHead } from "./session-rules"
import type { ClaimsText, RuntimeState, Statement } from "./transaction"

/** Відмова, якою завершиться спроба: повтор, знищення з'єднання. */
interface Terminal {
  failure: CommandFailure
  retry: boolean
  destroy: boolean
  /** SQLSTATE відмови бази, якщо вона є: за ним обирається пауза повтору. */
  code?: string
}

// Серіалізація й взаємне блокування: повтор усієї транзакції
// (`docs/architecture/server-transaction.md` «Рядок режиму»).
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
const TIMEOUT: CommandError = { code: "command.timeout" }
// Стеля одного оператора команди (`docs/architecture/server-command.md` «Час», Ф6).
const STATEMENT_CEILING_MS = 30_000
// Значення — зв'язаним параметром: текстовий `SET` не приймає `$1`.
const STATEMENT_TIMEOUT =
  "SELECT pg_catalog.set_config('statement_timeout', $1, true)"
// Мілісекунди межі: округлення вгору й ≥ 1 — `statement_timeout = 0` вимкнув
// би межу зовсім.
const timeoutMs = (remaining: number) => Math.max(1, Math.ceil(remaining))

const COMMIT = statement("COMMIT")
const ROLLBACK = statement("ROLLBACK")

// Claims і кожне закріплене налаштування T0 — одним оператором
// (`docs/architecture/server-transaction.md` «Рядок режиму»): текст значень у
// рядку ядра (момент, `bytea`, `real`/`double precision`, дати) і рівність CAS
// за полями не залежать від налаштувань ролі входу чи бази
// (`extra_float_digits` < 1 округлював би число). Перелік — лише з T0: друга
// копія розійшлась би з оболонкою ядра команди.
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
// Годинник бази — тим самим оператором: «зараз» хука (`ctx.at`) одне на спробу
// й не коштує кругового запиту.
const COMMAND_CLAIMS_TEXT =
  `${CLAIMS_TEXT}, pg_catalog.set_config(${literal(SIGNAL_MODE_SETTING)}, '', true), ` +
  `pg_catalog.set_config('statement_timeout', $2, true), ` +
  `pg_catalog.set_config('lock_timeout', $3, true), ` +
  `pg_catalog.set_config('idle_in_transaction_session_timeout', $4, true), ` +
  `${transactionTimeout("$4")}, ` +
  `${utcText("pg_catalog.transaction_timestamp()")} AS now`
// Налаштування транзакції читання — теж одним оператором
// (`docs/architecture/data-read.md` «Транзакція й пакет»): `set_config('role',
// …, true)` діє як `SET LOCAL ROLE`, тож роль — без окремого кругового запиту.
// Роль — останньою: решту виразів обчислює ще роль входу, як і claims команди
// до `SET LOCAL ROLE`. Епоху цей оператор не читає: `EXECUTE` перевіряється на
// старті виконавця, ще під роллю входу.
const READ_SETUP_TEXT =
  `${CLAIMS_TEXT}, pg_catalog.set_config('statement_timeout', $2, true), ` +
  `${transactionTimeout("$3")}, pg_catalog.set_config('role', $4, true)`
// Читання з кодом застосунку: усе, що команда, а роль запиту — останнім виразом,
// як у читання.
const CODE_SNAPSHOT_SETUP_TEXT = `${COMMAND_CLAIMS_TEXT}, pg_catalog.set_config('role', $5, true)`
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
 * Відмова спроби й подробиця журналу, якої вона вимагає: мапер повертає
 * запис, пише його черга — у буфер виклику.
 */
interface Refusal {
  terminal: Terminal
  entry: AttemptDetail | undefined
}

/** Подробиця журналу за правилом мапера: `logsDatabaseError`. */
const entryOf = (
  raw: unknown,
  error: DatabaseError,
  mapped: CommandError
): AttemptDetail | undefined =>
  logsDatabaseError(error, mapped) ? thrownDetail(raw) : undefined

/**
 * Помилка порту як відмова спроби. Кожен `command.internal` мапінгу йде в
 * журнал з повною помилкою: назовні — лише код. `commitSent` — помилка
 * прийшла на `COMMIT`, уже надісланий базі; `deletes` — об'єкти фаз
 * `delete` спроби, для відкладеного `23503` на `COMMIT`
 * (`docs/architecture/server-command.md` «Помилки»).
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
  let entry: AttemptDetail | undefined
  if (commitSent && closed) {
    // `fate: "unknown"` — у помилці, а не в `Terminal`: його читає кожен режим
    // запису й викликач (запис міг стояти — повтор і видалення байтів наосліп
    // дали б дубль чи втрату; ПГ-5 Р6, І14). Межа виклику цієї долі не послаблює.
    const mapped: CommandError = {
      code: "command.unavailable",
      fate: "unknown",
    }
    entry = entryOf(raw, error, mapped)
    terminal = {
      failure: new CommandFailure(mapped),
      retry: false,
      destroy: true,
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
 * знищення з'єднання: `ROLLBACK` слати нікуди. Повтору читання немає, тож
 * `40001` — за мапінгом, `command.internal`.
 */
function readRefusal(
  raw: unknown,
  state: RuntimeState,
  phase: ErrorPhase | undefined,
  error: DatabaseError = normalizeError(raw)
): {
  error: CommandError
  destroy: boolean
  entry: AttemptDetail | undefined
} {
  if (!error.connectionLost && SESSION_TIMEOUT_CODES.has(error.code ?? "")) {
    return { error: TIMEOUT, destroy: true, entry: undefined }
  }
  const mapped = mapDatabaseError(error, state.catalog, phase)
  return {
    error: mapped,
    destroy: destroysConnection(error),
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
  record: (detail: AttemptDetail) => void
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
    record({ name: "runtime.release-error", error })
  }
}

/**
 * Звільняє з'єднання після тегу `COMMIT`
 * (`docs/architecture/server-transaction.md` «Інваріанти оболонки»): доля
 * транзакції вже вирішена базою, тож виняток звільнення — лише журнал, а не
 * відмова, яку клієнт повторив би.
 */
function releaseCommitted(
  client: DatabaseClient,
  record: (detail: AttemptDetail) => void
): void {
  try {
    client.release()
  } catch (error) {
    record({ name: "runtime.release-error", error })
  }
}

/**
 * Обіцянка методу ручки вже з обробником: забутий `await` не дає
 * `unhandledRejection`, а `await` викликача відмову бачить
 * (`docs/architecture/server-transaction.md` «Інваріанти оболонки»).
 */
function handled<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => undefined)
  return promise
}

/**
 * Відмова черги серед будь-якого кинутого значення: `instanceof` на
 * відкликаному `Proxy` чи на `Proxy` з пасткою, що кидає, сам кидає, тож
 * класифікація ловить і це — виняток тіла не ламає кінця
 * (server-transaction.md «Кінець стійкий»).
 */
function failureOf(value: unknown): CommandFailure | undefined {
  try {
    return value instanceof CommandFailure ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Спроби транзакції з повтором на серіалізацію й взаємне блокування, в межах
 * одного бюджету часу (Ф2): `attempts` — 1 у режимі без повтору. Ознака
 * команди й дедлайн — одні на весь виклик, разом із повторами й паузами.
 */
async function runAttempts<T>(
  attempts: number,
  budgetMs: number,
  once: (
    command: CommandMark,
    deadline: number,
    attempt: number
  ) => Promise<Sum<T>>
): Promise<Sum<T>> {
  const command: CommandMark = { active: true }
  // Бюджет — на весь виклик, разом із повторами (Ф2).
  const deadline = performance.now() + budgetMs
  // `attempts` ≥ 1, тож хоч одна спроба відбудеться.
  let outcome: Sum<T> | undefined
  try {
    for (let n = 1; n <= attempts; n++) {
      outcome = await once(command, deadline, n)
      if (!("terminal" in outcome) || !outcome.terminal.retry) break
      if (n === attempts) break
      const pause = pauseOf(outcome.terminal.code, n)
      if (pause === 0) continue
      // Повтор після паузи не встиг би й першого оператора: це тайм-аут
      // бюджету, а не вичерпаний повтор (бюджет — і на паузи, Ф2). Вихід
      // тіла — той, з яким завершилась остання спроба.
      if (deadline - performance.now() - pause <= 1) {
        outcome = { terminal: refusal(TIMEOUT), exit: outcome.exit }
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
 * Режими оболонки (`docs/architecture/server-transaction.md` «Рядок режиму»):
 * закрита таблиця, ключ — об'єднання літералів. `write` — команда й короткі
 * записи; `read` — читання поза знімком; `snapshot` — де кілька операторів
 * мусять бачити один знімок; `codeSnapshot` — те саме, коли частину відповіді
 * рахує код застосунку; `trial` — код застосунку над одним знімком, що
 * нічого не лишає по собі; `start` — створення рантайму, до якого стану
 * рантайму ще немає.
 */
export type TransactionMode =
  "write" | "read" | "snapshot" | "codeSnapshot" | "trial" | "start"

/** Ролі, на які тіло перемикається через `asRole`: закритий перелік. */
type ShellRole = "command" | "files"

const ROLE_STATEMENTS = {
  command: COMMAND_ROLE,
  files: FILES_ROLE,
} satisfies Record<ShellRole, Statement>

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
  /** Записує деталь цієї спроби в журнал виклику; номер спроби ставить черга. */
  record(detail: AttemptDetail): void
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

/** Відмова не від бази: без повтору; `destroy` — стан з'єднання невідомий. */
const refusal = (error: CommandError, destroy = false): Terminal => ({
  failure: new CommandFailure(error),
  retry: false,
  destroy,
})

/**
 * Звідки вийшло тіло: `open` — відкриття (`BEGIN`, налаштування)
 * впало, тіла не було; `body` — тіло кинуло; `end` — тіло повернулось.
 */
type Exit = "open" | "body" | "end"

/** Вихід тіла, з яким оболонка йде до кінця транзакції. */
type BodyOutcome<T> =
  { exit: "end"; value: T } | { exit: "open" | "body"; error: unknown }

/** Результат транзакції: значення чи відмова з виходом тіла, що до неї привів. */
type Sum<T> = { value: T } | { terminal: Terminal; exit: Exit }

/**
 * Бюджет часу режиму (`docs/architecture/server-transaction.md` «Рядок
 * режиму»): `command` — межа команди перед кожним оператором і на межі кінця;
 * `read` — {@link ReadBudget} без прелюдії перед `COMMIT`; `none` — без межі.
 */
type Budget = "command" | "read" | "none"

/**
 * Рядок режиму несе всі відмінності режимів: вхід, черга й кінець транзакції
 * читають лише його, без розгалужень за назвою режиму
 * (server-transaction.md «Одна оболонка, режим — рядок таблиці»).
 */
interface ModeRow<C> {
  begin: string
  /** Оператори оболонки після `BEGIN`: налаштування від конфігурації й стану. */
  setup(
    queue: Transaction,
    config: C,
    state: RuntimeState | undefined,
    deadline: number
  ): Promise<void>
  /** Мапер режиму; `state` — `undefined` лише в режимі `start`. */
  map(state: RuntimeState | undefined): Mapper
  budget: Budget
  /** Тривалість бюджету, мс; `state` — `undefined` лише в режимі `start`. */
  budgetMs(state: RuntimeState | undefined): number
  /**
   * Повтор усієї транзакції на `40001`/`40P01`
   * (`docs/architecture/server-transaction.md` «Рядок режиму»); інакше — мапер.
   */
  retry: boolean
  /** Кадр команди `inCommand` на проміжок `BEGIN`…доля з'єднання. */
  frame: boolean
  /**
   * Кінець після тіла, що повернулось: `rollback` — ніколи `COMMIT`, а значення
   * стоїть за будь-якої відповіді `ROLLBACK`, бо ефекту в нього немає.
   */
  end: "commit" | "rollback"
  /**
   * Дедлайн обриває тіло, що ще виконується, а не лише відмовляє наступний
   * оператор: хук, який не закінчиться ніколи, не тримає з'єднання. Лише там,
   * де ефекту немає: команду, яку тіло ще веде, кинути не можна.
   */
  cutsBody: boolean
  /**
   * Збій `COMMIT`: `judge` — відмова за мапером із `commitSent`; `stands` —
   * транзакція лише читала, значення стоїть, доля з'єднання — від мапера.
   */
  commitFailure: "judge" | "stands"
  /** Що бачить тіло: сама черга чи лише відправник і `asRole`. */
  handle(queue: Transaction): TransactionHandle | ShellBody
}

/**
 * What the body of a `write`, `trial` or `codeSnapshot` transaction, its phases and
 * hooks see of the transaction queue: they send statements and ask for a refusal; recording a
 * refusal, the budget and the end of the transaction belong to the shell.
 * The same object as the queue, not a wrapper: hooks compare it by identity.
 */
export interface TransactionHandle {
  readonly send: Send
  readonly asRole: (role: ShellRole) => Promise<void>
  enqueue(unit: readonly Unit[], phase?: ErrorPhase): Promise<QueryResult>
  signalPhase(
    signals: boolean,
    phase: ErrorPhase
  ): { merged: boolean; switched?: Promise<unknown> }
  invalidate(
    object: RuntimeObject,
    scope: unknown,
    phase: ErrorPhase
  ): Promise<void>
  /** Asks for a refusal; `detail` goes to the call's journal buffer. */
  close(error: CommandError, detail?: AttemptDetail): CommandFailure
  abort(error: CommandError): never
  /**
   * `code` and the catalog UUID `object` name the cause in the journal event;
   * the caller still gets `command.internal`.
   */
  anomaly(error: unknown, code?: AnomalyCode, object?: string): never
  /**
   * A refusal from the command frame: a nested runtime call, `ctx` outside its
   * hook; `detail` goes to the call's journal buffer.
   */
  refuse(error: CommandError, detail?: AttemptDetail): CommandFailure
  /** Writes a detail of this attempt to the buffer of the call that opened the transaction. */
  readonly record: (detail: AttemptDetail) => void
  /**
   * Like `record`, for a `ctx` used outside its hook: the scope of the same
   * call (the `afterCommit` packet) when one is active, else the buffer of the
   * call that opened the transaction.
   */
  readonly recordMisuse: (detail: AttemptDetail) => void
  /** A read-only copy of the first refusal of the attempt. */
  readonly terminal: Readonly<Terminal> | undefined
  readonly changes: Change[]
  readonly afterCommit: (() => unknown)[]
  user: string
  act: { sub: string } | undefined
  actClaim: boolean
  /**
   * The clock of the database at the start of the attempt, fixed-width UTC with
   * microseconds: "now" of `ctx.at`. `undefined` until the setup statement
   * answered it.
   */
  readonly now: string | undefined
  /**
   * Counts `count` phases the server starts on its own (a `ctx.run` call,
   * deletion-mark targets) in one synchronous step; `false` when the attempt
   * has passed `BATCH_MAX`.
   */
  countSpawned(count: number): boolean
  /**
   * Counts `count` deletion-mark targets, also as spawned phases, in one
   * synchronous step; `false` when the attempt has passed `MARK_TARGETS_MAX`
   * or `BATCH_MAX`.
   */
  countTargets(count: number): boolean
  /** The end of the budget of the command, as `performance.now()`. */
  readonly deadline: number
  /** The body has left: nothing it started may act through the handle or `ctx`. */
  readonly ended: boolean
  /** Targets {@link countTargets} still accepts. */
  readonly targetsLeft: number
  /** Phases started in this attempt: the next phase takes this number (`phase` of an event). */
  phases: number
  /** The runtime state without the port: the connection belongs to the shell. */
  readonly state: Omit<RuntimeState, "database">
}

/**
 * Єдина черга операторів транзакції: послідовна, пам'ятає першу відмову, і
 * лише вона вирішує результат. Кінець транзакції — один власник, `#finish`:
 * вихід тіла закриває ручку, злив, межа `COMMIT` і доля з'єднання
 * (server-transaction.md «Вирок і власник кінця транзакції»).
 * Поля спроби команди (`changes`, `user`, сигнали) — дані тієї самої черги:
 * друга черга поруч розійшлася б із першою в пам'яті відмов і в межі `COMMIT`.
 */
class Transaction implements TransactionHandle {
  /** Пам'ять відмов: перша відмова вирішує транзакцію. */
  #terminal: Terminal | undefined
  /**
   * Ознака знищення — АБО всіх відмов класу знищення, і тих, що настали після
   * першої: код лишається першим, а з'єднання невідомого стану в пул не йде.
   */
  #doomed = false
  /** Вихід тіла: ручка закрита; `undefined` — тіло ще виконується. */
  #exit: Exit | undefined
  /**
   * Тіло кинуло будь-що, крім відмови, яку воно попросило саме (`#requested`):
   * оператор, що ще не почався, до порту не йде, а пізня дія ручки — без
   * запису оболонки.
   */
  #threw = false
  /**
   * Відмови, яких просило саме тіло до виходу (`abort`, `close`, `anomaly`,
   * `refuse`): тіло, що вийшло однією з них, вийшло власною попрошеною
   * відмовою, а не кинуло. Відмова оператора сюди не входить — її тіло лише
   * передає далі.
   */
  readonly #requested = new WeakSet<CommandFailure>()
  /**
   * Запис пізньої дії вже є: щонайбільше один на чергу
   * (`docs/architecture/server-transaction.md` «Вирок і власник кінця
   * транзакції»).
   */
  #lateRecorded = false
  /**
   * Доля з'єднання вже вирішена (`ROLLBACK` і звільнення чи знищення):
   * `finally` кінця знищує з'єднання, лише коли кінець кинув раніше за неї.
   */
  #fated = false
  /** Оператор у порту, відповіді ще немає. */
  #inFlight = false
  /** Стан транзакції виклику вже вирішено (`committed`, `rolled_back`, `unknown`). */
  #settled = false
  /** `BEGIN` ушов до порту: без нього кінець лишає `none`. */
  #began = false
  /**
   * Ознака «тіло лишило роботу»: дія ручки після виходу тіла. Її читає лише
   * межа `COMMIT`, тож дія після межі вироку не змінює.
   */
  #leftWork = false
  readonly changes: Change[] = []
  readonly afterCommit: (() => unknown)[] = []
  /**
   * The current user of the attempt (step 3 of
   * `docs/architecture/server-command.md` «Кроки команди»).
   */
  user = ""
  act: { sub: string } | undefined
  /**
   * Claims сесії несуть ключ `act` за будь-якого значення — правило SQL
   * (`claims ? 'act'`), а не лише `act` з рядковим `sub`.
   */
  actClaim = false
  now: string | undefined
  /** Породжені фази спроби: їх почав сервер, а не вхідний пакет (Ф1). */
  private spawnedPhases = 0
  /** Цілі позначки спроби, з усіх коренів: замки ієрархій спільні до `COMMIT`. */
  private markTargets = 0
  /** Лічильник фаз спроби: номер фази в подіях журналу. */
  phases = 0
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
   * без фази, а відмова `referenced` мусить діяти й там
   * (`docs/architecture/server-command.md` «Помилки»).
   */
  private readonly deletes = new Set<RuntimeObject>()
  private tail: Promise<unknown> = Promise.resolve()
  /** `statement_timeout` у силі, мс (режим `write`); `undefined` — до claims. */
  private statementTimeout: number | undefined
  private readBudget: ReadBudget | undefined

  constructor(
    private readonly client: DatabaseClient,
    /** Пакет виклику, що відкрив транзакцію: пізня дія пише в нього ж. */
    private readonly journal: CallJournal,
    /** Номер спроби транзакції (з 1). */
    private readonly attempt: number,
    private readonly row: ModeRow<never>,
    readonly deadline: number,
    private readonly map: Mapper,
    /** Стан рантайму; `undefined` лише в режимі `start`. */
    private readonly runtime: RuntimeState | undefined
  ) {}

  /**
   * Єдиний вихід у журнал: буфер виклику, без хоста (спека журналу «Сервер»
   * §5.2). Приймач отримає пакет після долі з'єднання, тож запис не кличе
   * нічого.
   */
  readonly record = (detail: AttemptDetail): void => {
    this.journal.write({ ...detail, attempt: this.attempt })
  }

  readonly recordMisuse = (detail: AttemptDetail): void => {
    // Лише пакет того самого виклику: чужий виклик не отримує подію з чужими
    // `object` і `phase` (Р-Ж2-13).
    const current = activeCall()
    const target =
      current?.callId === this.journal.callId ? current : this.journal
    target.write({ ...detail, attempt: this.attempt })
  }

  /**
   * Копія першої відмови спроби: записує відмову лише черга, тож посилання
   * назовні не дає змінити пам'ять.
   */
  get terminal(): Readonly<Terminal> | undefined {
    return this.#terminal === undefined ? undefined : { ...this.#terminal }
  }

  get ended(): boolean {
    return this.#exit !== undefined
  }

  get state(): RuntimeState {
    return stateOf(this.runtime)
  }

  /** Оператор тіла: відправник. */
  readonly send: Send = (unit, phase) => this.enqueue([unit], phase)

  /** Єдиний спосіб перемкнути роль у тілі; роль — із закритого переліку. */
  readonly asRole = (role: ShellRole): Promise<void> =>
    handled(
      this.#enqueue([ROLE_STATEMENTS[role]], undefined, true).then(
        () => undefined
      )
    )

  /**
   * Лік і звірка — один синхронний крок: між ними не стане інша фаза.
   */
  countSpawned(count: number): boolean {
    this.spawnedPhases += count
    return this.spawnedPhases <= BATCH_MAX
  }

  countTargets(count: number): boolean {
    this.markTargets += count
    return this.countSpawned(count) && this.markTargets <= MARK_TARGETS_MAX
  }

  get targetsLeft(): number {
    return Math.max(
      0,
      Math.min(
        MARK_TARGETS_MAX - this.markTargets,
        BATCH_MAX - this.spawnedPhases
      )
    )
  }

  /** Обмежений вигляд для режимів читання: відправник, `asRole` і запис у журнал виклику. */
  body(): ShellBody {
    return { send: this.send, asRole: this.asRole, record: this.record }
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
    trusted: boolean,
    sent?: () => void
  ): Promise<QueryResult> {
    // Ручка закрита з виходом тіла (крок 1 `#finish`): оператор до порту не йде.
    if (this.#exit !== undefined) {
      return handled(Promise.reject(this.#late()))
    }
    if (phase?.kind === "write" && phase.operation === "delete") {
      this.deletes.add(phase.object)
    }
    const result = this.tail.then(async () => {
      let last: QueryResult = { rows: [], command: "" }
      for (const { text, params } of unit) {
        this.refuseUnstarted()
        if (!trusted) this.vet(text)
        await this.prelude(phase)
        // Оператор почався, лише коли пішов його власний текст: прелюдія —
        // оператор оболонки, і за час її відповіді відмова чи кидок тіла
        // закривають чергу до самого оператора (рішення (б)).
        this.refuseUnstarted()
        sent?.()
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

  /**
   * `BEGIN`: стан `begun` ставиться, коли оператор іде до порту, а не коли
   * його поставлено в чергу — вичерпаний бюджет до `BEGIN` лишає факти попередньої транзакції (чи `none`).
   */
  static begin(queue: Transaction, unit: Unit): Promise<QueryResult> {
    return queue.#enqueue([unit], undefined, true, () => {
      queue.journal.beginTransaction(
        queue.attempt,
        queue.row.commitFailure === "judge"
      )
      queue.#began = true
    })
  }

  /**
   * Транзакція від відкриття до долі з'єднання: функція входу дає лише
   * з'єднання, відкриття й тіло; результат — тільки з `#finish`.
   */
  static async run<T>(
    queue: Transaction,
    open: () => Promise<void>,
    body: () => Promise<T>,
    command: CommandMark
  ): Promise<Sum<T>> {
    try {
      await open()
    } catch (error) {
      return queue.#finish({ exit: "open", error })
    }
    let outcome: BodyOutcome<T>
    try {
      const running = body()
      outcome = {
        exit: "end",
        value: await (queue.row.cutsBody
          ? queue.#untilCut(running, command)
          : running),
      }
    } catch (error) {
      outcome = { exit: "body", error }
    }
    return queue.#finish(outcome)
  }

  /**
   * Тіло або дедлайн — що раніше. Пізній кінець тіла вже нічого не вирішує, а
   * його відмова має обробник (`race`), тож не стає `unhandledRejection`.
   */
  async #untilCut<T>(running: Promise<T>, command: CommandMark): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const cut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // Оператор без відповіді не дає відкотити: чекати його — чекати порту
        // без межі, тож з'єднання знищується.
        const failure = this.fail(refusal(TIMEOUT, this.#inFlight))
        this.#requested.add(failure)
        command.cut = true
        reject(failure)
      }, this.deadline - performance.now())
    })
    try {
      return await Promise.race([running, cut])
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Кінець транзакції — один власник, вирок — таблиця server-transaction.md
   * «Вирок і власник кінця транзакції»:
   * (1) вихід тіла закриває ручку; (2) злив: тіло кинуло — завершується лише
   * оператор у польоті, повернулось — усі, поставлені до виходу; (3)–(5)
   * `#commit`; (6) доля з'єднання — і тоді, коли кінець сам кинув.
   */
  async #finish<T>(outcome: BodyOutcome<T>): Promise<Sum<T>> {
    try {
      return await this.#conclude(outcome)
    } finally {
      // Внутрішня вада кінця не лишає з'єднання поза пулом: стан
      // транзакції невідомий, тож — знищення; виняток іде далі.
      if (!this.#fated) this.#destroy()
    }
  }

  /**
   * Стан транзакції у виклику: його пише лише кінець оболонки (Р-Ж2-1).
   * `#settled` — `COMMIT` уже вирішив стан, тож відкат кінця його не змінює.
   */
  #mark(state: TransactionState): void {
    this.journal.markTransaction(state)
    this.#began = true
    this.#settled = state !== "begun" && state !== "in-doubt"
  }

  /** Знищення з'єднання невідомого стану; виняток звільнення — лише журнал. */
  #destroy(): void {
    this.#fated = true
    try {
      this.client.release(true)
    } catch (error) {
      this.record({ name: "runtime.release-error", error })
    }
  }

  async #conclude<T>(outcome: BodyOutcome<T>): Promise<Sum<T>> {
    this.#exit = outcome.exit
    const failure =
      outcome.exit === "end" ? undefined : failureOf(outcome.error)
    if (outcome.exit !== "end") {
      // Тіло, що вийшло відмовою, якої просило само (`abort` ручкою), діє
      // ручкою; кинуте — і чужий виняток, і видана чергою відмова оператора
      // (`Promise.all` відхиляється нею) — запису пізньої дії не дає. Код — з пам'яті.
      this.#threw = !(failure !== undefined && this.#requested.has(failure))
      // Виняток тіла, що не `CommandFailure`, — запис у кожному рядку вироку.
      if (failure === undefined) this.record(thrownDetail(outcome.error))
    }
    // Знищуване з'єднання обірваного тіла відповіді не чекає: оператор у польоті
    // є лише тоді, коли дедлайн настав раніше за неї.
    if (!(this.row.cutsBody && this.#doomed && this.#inFlight)) await this.tail
    if (outcome.exit === "end") {
      if (await this.#commit()) return { value: outcome.value }
    } else {
      // В3: виняток тіла займає пам'ять лише після зливу — оператор у
      // польоті, що відмовив, вирішує раніше (рядок (18)).
      // Відмова тіла — той самий екземпляр: викликач читання кидає його далі.
      this.fail(
        failure !== undefined
          ? { failure, retry: false, destroy: false }
          : refusal(INTERNAL)
      )
    }
    const terminal = { ...this.#terminal!, destroy: this.#doomed }
    // Відомий кінець без фіксації: відкат, відмова `COMMIT` бази чи кінець до
    // `COMMIT` (правило 4 спеки §5.3); `unknown` уже поставив `#commit`.
    if (this.#began && !this.#settled) this.#mark("rolled_back")
    this.#fated = true
    await endFailed(this.client, terminal.destroy, this.record)
    return { terminal, exit: outcome.exit }
  }

  /**
   * Кроки 3–5 вироку (server-transaction.md «Вирок і власник кінця
   * транзакції») після тіла, що повернулось: `true` — значення стоїть,
   * з'єднання вже звільнено; `false` — відмова в пам'яті. Режим із кінцем
   * `rollback` проходить ту саму межу, але замість `COMMIT` відкочує.
   */
  async #commit(): Promise<boolean> {
    if (this.#terminal !== undefined) return false
    if (this.row.budget === "command") {
      // В5 старше за В4: вичерпаний бюджет вирішує й тоді, коли тіло лишило
      // роботу.
      if (this.deadline - performance.now() <= 1) {
        this.fail(refusal(TIMEOUT))
        return false
      }
      // Нижча межа — лише коли далі йде `COMMIT`; її відмова — у пам'яті.
      if (!this.#leftWork && this.row.end === "commit")
        await this.prelude(undefined).catch(() => undefined)
    }
    // Межа відмов — одна синхронна точка: пам'ять і ознака без `await` до
    // `client.query(COMMIT)`; відмова до неї — `COMMIT` не йде, лише
    // `ROLLBACK`. Після неї нового оператора в черзі немає (ручка закрита,
    // злив позаду), тож `commitSent` маперу дає лише сам `COMMIT`.
    if (this.#leftWork) this.fail(refusal(INTERNAL))
    if (this.#terminal !== undefined) return false
    if (this.row.end === "rollback") {
      this.#mark("rolled_back")
      this.#fated = true
      await endFailed(this.client, false, this.record)
      return true
    }
    let answer: { tag: string } | { raw: unknown }
    // `in-doubt` — лише в транзакції запису: у читанні значення стоїть і
    // без відповіді `COMMIT`.
    if (this.row.commitFailure === "judge") this.#mark("in-doubt")
    try {
      answer = {
        tag: (await this.client.query(COMMIT.text, COMMIT.params)).command,
      }
    } catch (raw) {
      answer = { raw }
    }
    if ("raw" in answer) {
      if (this.row.commitFailure === "judge") {
        const failure = this.refused(
          this.map(answer.raw, undefined, true, undefined, [...this.deletes])
        )
        this.#mark(failure.error.fate === "unknown" ? "unknown" : "rolled_back")
        return false
      }
      // Транзакція лише читала: збій `COMMIT` значення не скасовує, з'єднання
      // завершується за долею, яку назвав мапер.
      const { terminal, entry } = this.map(answer.raw, undefined, false)
      if (entry !== undefined) this.record(entry)
      this.#mark("committed")
      this.#fated = true
      await endFailed(this.client, terminal.destroy, this.record)
      return true
    }
    if (answer.tag === "COMMIT") {
      this.#mark("committed")
      this.#fated = true
      releaseCommitted(this.client, this.record)
      return true
    }
    // Перервана транзакція відповідає на `COMMIT` тегом `ROLLBACK`: це
    // доводить, що якийсь оператор упав, а стан з'єднання невідомий.
    this.#mark("rolled_back")
    this.fail(refusal(INTERNAL, true))
    this.record(anomalyDetail(`COMMIT answered ${answer.tag}`))
    return false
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
  invalidate(
    object: RuntimeObject,
    scope: unknown,
    phase: ErrorPhase
  ): Promise<void> {
    // Ручка закрита з виходом тіла: дедуплікація не робить пізню дію успіхом.
    if (this.#exit !== undefined) {
      return handled(Promise.reject(this.#late()))
    }
    const scopeId = typeof scope === "string" ? scope : ZERO_UUID
    const pair = `${object.id}:${scopeId}`
    if (this.invalidated.has(pair)) return Promise.resolve()
    this.invalidated.add(pair)
    return handled(
      this.enqueue(
        [
          statement(
            INVALIDATE_TEXT,
            object.id,
            object.scopeKindId ?? ZERO_UUID,
            scopeId
          ),
        ],
        phase
      ).then(() => undefined)
    )
  }

  /**
   * Перша відмова вирішує транзакцію: код — її, а ознака знищення — АБО всіх.
   *
   * Єдиний запис відмови, тож і єдине місце, де зводиться помилка фази цілі
   * позначки, `ctx.run` чи коду поля звіту: хоч би хто її дав — ядро, перевірка, `ctx.reject`,
   * `ctx.read` чи вкладений `ctx.run`. Міняється лише публічна помилка; повтор і
   * доля з'єднання — від первинної. Викликач бере повернуту відмову, а не свою.
   */
  private fail(terminal: Terminal): CommandFailure {
    const target = currentTarget(this)
    const { error } = terminal.failure
    const code = currentCode(this, error)
    const failure =
      code !== undefined
        ? new CommandFailure(code.error)
        : target !== undefined
          ? new CommandFailure(targetError(error))
          : isNested(this) && error.problems !== undefined
            ? new CommandFailure(nestedError(error))
            : terminal.failure
    // Повтор — не відмова команди: `command.retry-exhausted` і так без полів,
    // а подія лишилася б і в команди, яку повтор довів до кінця.
    if (
      target !== undefined &&
      this.#terminal === undefined &&
      !terminal.retry
    ) {
      this.record(targetRefusedDetail(target, error))
    }
    // Чого саме не прийняла черга, назовні не йде: каже лише журнал.
    if (code !== undefined && this.#terminal === undefined)
      this.record(code.detail(terminal.failure))
    this.#terminal ??= { ...terminal, failure }
    this.#doomed ||= terminal.destroy
    return failure
  }

  /**
   * Відмова, яку просить тіло: до виходу тіла — пам'ять, після — пізня дія.
   * `detail` іде в буфер виклику; хоста запис не кличе, тож порядок щодо
   * запису відмови нічого не вирішує.
   */
  close(error: CommandError, detail?: AttemptDetail): CommandFailure {
    const failure = this.#request(refusal(error))
    if (detail !== undefined) this.record(detail)
    return failure
  }

  /** Відмова спроби не від бази. */
  abort(error: CommandError): never {
    throw this.#request(refusal(error))
  }

  /**
   * Аномалія — відповідь бази не тієї форми чи непередбачений виняток:
   * `command.internal`, повна помилка — у журнал після запису відмови.
   * `code` і `object` називають причину в події, назовні вони не йдуть.
   */
  anomaly(error: unknown, code?: AnomalyCode, object?: string): never {
    const failure = this.#request(refusal(INTERNAL))
    this.record(thrownDetail(error, code, object))
    throw failure
  }

  /**
   * Відмова з кадру команди (вкладений виклик рантайму, `ctx` поза своїм
   * хуком): до виходу тіла — пам'ять; після — пізня дія. Викликач завжди
   * дістає власну відмову: вона не займає пам'яті після виходу тіла й не
   * змінює коду транзакції.
   */
  refuse(error: CommandError, detail?: AttemptDetail): CommandFailure {
    let failure: CommandFailure
    if (this.#exit !== undefined) {
      this.#late()
      failure = new CommandFailure(error)
    } else {
      failure = this.fail(refusal(error))
      this.#requested.add(failure)
    }
    if (detail !== undefined) this.record(detail)
    return failure
  }

  #request(terminal: Terminal): CommandFailure {
    if (this.#exit === undefined) {
      const failure = this.fail(terminal)
      this.#requested.add(failure)
      return failure
    }
    return this.#late()
  }

  /**
   * Єдиний автор наслідків дії ручки після виходу тіла: до порту вона не
   * йде, ставить ознаку «тіло лишило роботу» (її читає лише межа `COMMIT`) і
   * пише запис оболонки — один на чергу й лише коли тіло не кинуло: кинуте
   * тіло вже назвало свою відмову, а хост, що на кожен запис знову діє
   * ручкою, інакше живив би журнал без кінця. Після доставки пакета виклику
   * запис іде нікуди.
   */
  #late(): CommandFailure {
    this.#leftWork = true
    if (!this.#threw && !this.#lateRecorded) {
      this.#lateRecorded = true
      this.record({ name: "runtime.late-action" })
    }
    return new CommandFailure(INTERNAL)
  }

  /**
   * Оператор, що ще не почався: перша відмова закриває чергу, кидок тіла —
   * теж, але без пам'яті (В3 вирішує виняток тіла).
   */
  private refuseUnstarted(): void {
    if (this.#terminal !== undefined) throw this.#terminal.failure
    if (this.#threw) throw new CommandFailure(INTERNAL)
  }

  private vet(text: string): void {
    const defect = shellDefect(text)
    if (defect === undefined) return
    const failure = this.fail({
      failure: new CommandFailure(INTERNAL),
      retry: false,
      destroy: false,
    })
    this.record(anomalyDetail(defect))
    throw failure
  }

  /** Відмова бази: пам'ять відмов і запис журналу мапера (запис іде в буфер виклику, без виклику хоста). */
  private refused({ terminal, entry }: Refusal): CommandFailure {
    const failure = this.fail(terminal)
    if (entry !== undefined) this.record(entry)
    return failure
  }

  /**
   * Бюджет перед оператором. `command`: вичерпаний — відмова
   * `command.timeout` без оператора, нижчий залишок — спершу нижча межа.
   * `read`: вичерпаний — `BudgetExpired` (не відмова оператора), нижча межа —
   * за допуском {@link ReadBudget}.
   */
  private async prelude(phase: ErrorPhase | undefined): Promise<void> {
    if (this.row.budget === "command") {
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
    // `read` — бюджет, який поставило налаштування; `none` його не має.
    const step = this.readBudget?.next()
    if (step === "expired") throw new BudgetExpired()
    if (step !== undefined) await this.query(step.text, step.params, phase)
  }

  private async query(
    text: string,
    params: readonly (string | null)[],
    phase: ErrorPhase | undefined
  ): Promise<QueryResult> {
    this.#inFlight = true
    try {
      return await this.client.query(text, params)
    } catch (raw) {
      // `COMMIT` черга шле повз цей метод: оператор тут — завжди до межі.
      throw this.refused(this.map(raw, phase, false))
    } finally {
      this.#inFlight = false
    }
  }
}

/** Конфігурація режиму `write`: claims і роль команди (чи сховища). */
interface WriteConfig {
  claims: ClaimsText
  role: ShellRole
}

/** Конфігурація режиму `trial`: код застосунку — лише під роллю команд. */
interface TrialConfig {
  claims: ClaimsText
  role: "command"
}

/** Конфігурація режимів читання: claims і роль запиту (чи сховища). */
interface ReadConfig {
  claims: ClaimsText
  role: string
}

/** Конфігурація входу за режимом: `start` її не має. */
interface ModeConfig {
  write: WriteConfig
  read: ReadConfig
  snapshot: ReadConfig
  codeSnapshot: ReadConfig
  trial: TrialConfig
  start: undefined
}

/**
 * Повтор — властивість режиму, а не мапера: відмова `40001`/`40P01`
 * необірваного з'єднання в режимі з повтором — `command.retry-exhausted` з
 * ознакою повтору; решта — мапер режиму.
 */
const retrying =
  (map: Mapper): Mapper =>
  (raw, phase, commitSent, error = normalizeError(raw), deletes) =>
    !error.connectionLost && RETRY_CODES.has(error.code ?? "")
      ? {
          terminal: {
            failure: new CommandFailure({ code: "command.retry-exhausted" }),
            retry: true,
            destroy: false,
            code: error.code!,
          },
          entry: undefined,
        }
      : map(raw, phase, commitSent, error, deletes)

const stateOf = (state: RuntimeState | undefined): RuntimeState => {
  if (state === undefined) {
    throw new Error("the start transaction has no runtime state yet")
  }
  return state
}

/**
 * Налаштування режимів із кодом застосунку: claims, межі часу від бюджету
 * `budgetMs` режиму й годинник бази. `role` — роль запиту, яку ставить той
 * самий оператор; без неї роль ставить викликач.
 */
async function codeSetup(
  queue: Transaction,
  claims: ClaimsText,
  { lockTimeoutMs }: RuntimeState,
  { ceilingMs, budgetMs }: { ceilingMs: number; budgetMs: number },
  deadline: number,
  role?: string
): Promise<void> {
  // `statement_timeout` — від залишку бюджету: повтор після витраченого
  // часу не отримує повної стелі.
  const ms = timeoutMs(Math.min(ceilingMs, deadline - performance.now()))
  const limits = [String(ms), String(lockTimeoutMs), String(budgetMs + 1000)]
  const { rows } = await Transaction.own(
    queue,
    role === undefined
      ? statement(COMMAND_CLAIMS_TEXT, claims, ...limits)
      : statement(CODE_SNAPSHOT_SETUP_TEXT, claims, ...limits, role)
  )
  const now = rows[0]?.now
  if (typeof now === "string") queue.now = now
  queue.useStatementTimeout(ms)
}

/** {@link codeSetup} під роллю команд чи сховища. */
async function commandSetup(
  queue: Transaction,
  { claims, role }: WriteConfig,
  state: RuntimeState,
  budgetMs: number,
  deadline: number
): Promise<void> {
  const limits = { ceilingMs: STATEMENT_CEILING_MS, budgetMs }
  await codeSetup(queue, claims, state, limits, deadline)
  await queue.asRole(role)
}

/** Налаштування читання: claims, стеля оператора, запобіжник і роль запиту. */
async function readSetup(
  queue: Transaction,
  { claims, role }: ReadConfig,
  runtime: RuntimeState | undefined,
  deadline: number
): Promise<void> {
  const state = stateOf(runtime)
  const budget = new ReadBudget(deadline, state.readTimeout)
  await Transaction.own(
    queue,
    readSetupStatement(claims, budget.setup, state.readBudgetMs + 1000, role)
  )
  queue.useReadBudget(budget)
}

const readMap = (runtime: RuntimeState | undefined): Mapper => {
  const state = stateOf(runtime)
  return (raw, phase, _commitSent, error) =>
    readTerminal(raw, state, phase, error)
}

const READ_ROW = {
  setup: readSetup,
  map: readMap,
  budget: "read",
  budgetMs: (runtime) => stateOf(runtime).readBudgetMs,
  retry: false,
  frame: false,
  end: "commit",
  cutsBody: false,
  commitFailure: "stands",
  handle: (queue) => queue.body(),
} satisfies Omit<ModeRow<ReadConfig>, "begin">

/**
 * Режими оболонки (`docs/architecture/server-transaction.md` «Рядок режиму»):
 * закрита таблиця, ключ — об'єднання літералів, рядок — усі відмінності режиму.
 */
const MODES: { [M in TransactionMode]: ModeRow<ModeConfig[M]> } = {
  write: {
    begin: "BEGIN ISOLATION LEVEL READ COMMITTED",
    setup: (queue, config, runtime, deadline) => {
      const state = stateOf(runtime)
      return commandSetup(queue, config, state, state.budgetMs, deadline)
    },
    map: (runtime) => {
      const state = stateOf(runtime)
      return (raw, phase, commitSent, error = normalizeError(raw), deletes) =>
        terminalOf(raw, state, phase, commitSent, error, deletes)
    },
    budget: "command",
    budgetMs: (runtime) => stateOf(runtime).budgetMs,
    retry: true,
    frame: true,
    end: "commit",
    cutsBody: false,
    commitFailure: "judge",
    handle: (queue) => queue,
  },
  read: {
    begin: "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY",
    ...READ_ROW,
  },
  snapshot: {
    begin: "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
    ...READ_ROW,
  },
  // Знімок, у якому частину відповіді рахує код застосунку: роль і тривалість —
  // читання, решта — як у `trial`. Бюджет — команди: вичерпаний мусить записати
  // відмову, інакше `ctx.read` закінчився б `command.internal`.
  codeSnapshot: {
    begin: "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
    setup: (queue, { claims, role }, runtime, deadline) => {
      const state = stateOf(runtime)
      const { readTimeout: ceilingMs, readBudgetMs: budgetMs } = state
      const limits = { ceilingMs, budgetMs }
      return codeSetup(queue, claims, state, limits, deadline, role)
    },
    map: readMap,
    budget: "command",
    budgetMs: (runtime) => stateOf(runtime).readBudgetMs,
    retry: false,
    frame: true,
    end: "rollback",
    cutsBody: true,
    commitFailure: "stands",
    handle: (queue) => queue,
  },
  // Код застосунку без наслідків: `READ ONLY` відмовляє запис, а відкат гасить
  // і те, чого `READ ONLY` не забороняє (`NOTIFY`). Кадр і повна черга — як у
  // команди: хук діє через той самий `ctx`, а виклик рантайму з нього записав би
  // справді.
  trial: {
    begin: "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
    setup: (queue, config, runtime, deadline) => {
      const state = stateOf(runtime)
      return commandSetup(queue, config, state, state.trialBudgetMs, deadline)
    },
    map: readMap,
    budget: "command",
    budgetMs: (runtime) => stateOf(runtime).trialBudgetMs,
    retry: false,
    frame: true,
    end: "rollback",
    cutsBody: true,
    commitFailure: "stands",
    handle: (queue) => queue,
  },
  // Створення рантайму: стану ще немає, тож без налаштувань і бюджету;
  // каталогу немає — мапер без нього.
  start: {
    begin: "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY",
    setup: async () => {},
    map: () => (raw, _phase, _commitSent, error) => startTerminal(raw, error),
    budget: "none",
    budgetMs: () => Infinity,
    retry: false,
    frame: false,
    end: "commit",
    cutsBody: false,
    commitFailure: "stands",
    handle: (queue) => queue.body(),
  },
}

/** Звідки оболонка бере порт: стан рантайму чи, для `start`, опції. */
interface ShellSource {
  database: CommandDatabase
}

/**
 * Одна спроба транзакції за рядком режиму: з'єднання, `BEGIN`, налаштування,
 * тіло, кінець у `#finish` — у кадрі команди, коли рядок його вимагає.
 */
async function attempt<C, T>(
  source: ShellSource,
  runtime: RuntimeState | undefined,
  row: ModeRow<C>,
  config: C,
  deadline: number,
  command: CommandMark,
  journal: CallJournal,
  n: number,
  body: (tx: TransactionHandle | ShellBody) => Promise<T>
): Promise<Sum<T>> {
  const map = row.retry ? retrying(row.map(runtime)) : row.map(runtime)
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
    if (entry !== undefined) journal.write({ ...entry, attempt: n })
    return { terminal, exit: "open" }
  }
  const queue = new Transaction(
    client,
    journal,
    n,
    row as ModeRow<never>,
    deadline,
    map,
    runtime
  )
  const run = () =>
    Transaction.run(
      queue,
      async () => {
        await Transaction.begin(queue, statement(row.begin))
        await row.setup(queue, config, runtime, deadline)
      },
      () => body(row.handle(queue)),
      command
    )
  // Кадр команди — на весь проміжок `BEGIN`…`COMMIT` і кінець транзакції:
  // виклик рантайму з нього (хук) — `command.nested`
  // (`docs/architecture/server-transaction.md` «Кадр команди від `BEGIN` до
  // долі з'єднання»).
  return row.frame ? inCommand({ command, tx: queue, depth: 0 }, run) : run()
}

/**
 * Вхід за рядком режиму: спроби (повтор — лише в рядку з повтором) з одним
 * дедлайном бюджету й однією ознакою команди на весь виклик. Пакет журналу —
 * виклику, що відкрив транзакцію: записи всіх спроб ідуть у нього.
 */
function enter<C, T>(
  source: ShellSource,
  runtime: RuntimeState | undefined,
  row: ModeRow<C>,
  config: C,
  body: (tx: TransactionHandle | ShellBody) => Promise<T>
): Promise<Sum<T>> {
  const journal = currentCall()
  return runAttempts(
    row.retry ? stateOf(runtime).maxAttempts : 1,
    // Відлік — разом із чеканням з'єднання.
    row.budgetMs(runtime),
    (command, deadline, n) =>
      attempt(source, runtime, row, config, deadline, command, journal, n, body)
  )
}

/**
 * Єдина оболонка транзакції сервера: з'єднання, `BEGIN`, налаштування режиму,
 * тіло, `COMMIT` і доля з'єднання. Результат — сума `#finish`: значення чи
 * `Terminal` з виходом тіла. `write` сам повторює спроби: тіло виконується
 * на кожну спробу, тож знімок входу копіює саме тіло. `trial` і `codeSnapshot`
 * завжди відкочують: значення тіла — єдиний його наслідок. Читання розгортає
 * {@link valueOrThrow}.
 */
export function inTransaction<T>(
  state: RuntimeState,
  mode: "write",
  config: WriteConfig,
  body: (tx: TransactionHandle) => Promise<T>
): Promise<Sum<T>>
export function inTransaction<T>(
  state: RuntimeState,
  mode: "trial",
  config: TrialConfig,
  body: (tx: TransactionHandle) => Promise<T>
): Promise<Sum<T>>
export function inTransaction<T>(
  state: RuntimeState,
  mode: "codeSnapshot",
  config: ReadConfig,
  body: (tx: TransactionHandle) => Promise<T>
): Promise<Sum<T>>
export function inTransaction<T>(
  state: RuntimeState,
  mode: "read" | "snapshot",
  config: ReadConfig,
  body: (tx: ShellBody) => Promise<T>
): Promise<Sum<T>>
export function inTransaction<T>(
  state: RuntimeState,
  mode: Exclude<TransactionMode, "start">,
  config: WriteConfig | ReadConfig,
  body: (tx: TransactionHandle) => Promise<T>
): Promise<Sum<T>> {
  // Перевантаження тримають зв'язок режиму, конфігурації й ручки тіла;
  // реалізація читає лише рядок.
  return enter(
    state,
    state,
    MODES[mode] as ModeRow<WriteConfig | ReadConfig>,
    config,
    body as (tx: TransactionHandle | ShellBody) => Promise<T>
  )
}

/**
 * The value of a read transaction, or its refusal thrown as the
 * `CommandFailure` the transaction ended with.
 */
export function valueOrThrow<T>(sum: Sum<T>): T {
  if ("terminal" in sum) throw sum.terminal.failure
  return sum.value
}

/**
 * Створення рантайму (`docs/architecture/server-transaction.md` «Рядок
 * режиму»): транзакція `READ ONLY` без налаштувань. Тіло першим оператором шле
 * гейт фактів ролі входу, роль перемикає лише через `asRole` після нього.
 * Результат — сума, як у режимах читання
 * (`docs/architecture/server-transaction.md` «Одна оболонка, режим — рядок
 * таблиці»).
 */
export function inStartTransaction<T>(
  source: ShellSource,
  body: (tx: ShellBody) => Promise<T>
): Promise<Sum<T>> {
  return enter(
    source,
    undefined,
    MODES.start,
    undefined,
    body as (tx: TransactionHandle | ShellBody) => Promise<T>
  )
}
