import {
  PINNED_SESSION_SETTINGS,
  SESSION_CLAIMS_SETTING,
  SIGNAL_MODE_SETTING,
  CommandFailure,
  type CommandError,
  type CommandResult,
  type RuntimeObject,
} from "simetra/model"
import { logsDatabaseError, mapDatabaseError, type ErrorPhase } from "./errors"
import {
  destroysConnection,
  normalizeError,
  type DatabaseClient,
  type DatabaseError,
} from "./port"
import { literal } from "./read"
import type {
  ClaimsText,
  LogEntry,
  RuntimeState,
  Statement,
} from "./transaction"

/** Відмова, якою завершиться спроба: повтор, знищення з'єднання. */
export interface Terminal {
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
export const RETRY_CODES = new Set(["40001", "40P01"])
// Запобіжники простою (`idle_in_transaction_session_timeout`) і транзакції
// (`transaction_timeout`): сервер уже закрив сесію `FATAL`-ом.
export const SESSION_TIMEOUT_CODES = new Set(["25P03", "25P04"])
// Взаємне блокування повторюється з паузою: дві транзакції, що одночасно
// повторили той самий порядок замків, знову зійшлися б у ньому. Джитер
// розводить їх у часі. `40001` — без паузи: конфлікт знімку не залежить від
// того, коли почати знову.
const DEADLOCK = "40P01"
const DEADLOCK_PAUSE_BASE_MS = 20

/** Пауза перед повтором після `n`-ї невдалої спроби, мс. */
export function pauseOf(code: string | undefined, n: number): number {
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
export const STATEMENT_CEILING_MS = 30_000
// Значення — зв'язаним параметром: текстовий `SET` не приймає `$1`.
export const STATEMENT_TIMEOUT =
  "SELECT pg_catalog.set_config('statement_timeout', $1, true)"
// Мілісекунди межі: округлення вгору й ≥ 1 — `statement_timeout = 0` вимкнув
// би межу зовсім.
export const timeoutMs = (remaining: number) =>
  Math.max(1, Math.ceil(remaining))

export const COMMIT = statement("COMMIT")
const ROLLBACK = statement("ROLLBACK")

// Claims і кожне закріплене налаштування T0 — одним оператором (спека П4 §6.5 крок 2): текст
// значень у рядку ядра (момент, `bytea`, `real`/`double precision`, дати)
// і рівність CAS за полями не залежать від налаштувань ролі входу чи бази
// (`extra_float_digits` < 1 округлював би число). Перелік — лише з T0:
// друга копія розійшлась би з оболонкою голови.
export const CLAIMS_TEXT =
  `SELECT pg_catalog.set_config(${literal(SESSION_CLAIMS_SETTING)}, $1, true), ` +
  PINNED_SESSION_SETTINGS.map(
    ({ name, value }) =>
      `pg_catalog.set_config(${literal(name)}, ${literal(value)}, true)`
  ).join(", ")
// `transaction_timeout` є лише з PostgreSQL 17; умова — у самому SQL, щоб
// не питати версію окремо.
export const transactionTimeout = (param: string) =>
  `CASE WHEN pg_catalog.current_setting('server_version_num')::int >= 170000 ` +
  `THEN pg_catalog.set_config('transaction_timeout', ${param}, true) END`
// Межі часу команди — у тому самому операторі claims, без кругового запиту
// (Ф4, Ф6). Запобіжники простою й транзакції — бюджет + 1 с: бюджет
// спрацьовує раніше, вони ловлять завислий хук чи обірваного клієнта.
// Режим злиття сигналів скидається тут же: значення з
// `ALTER ROLE … SET` ролі входу інакше гасило б сигнал на фазу з першої фази.
// Порожній рядок — не режим злиття: `simetra.signal` гасить лише точне значення.
export const COMMAND_CLAIMS_TEXT =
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
export const READ_SETUP_TEXT =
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
