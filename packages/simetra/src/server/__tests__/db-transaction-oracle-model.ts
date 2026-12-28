/**
 * Модель вичерпного оракула кінця транзакції: вирок — таблиця
 * `docs/architecture/server-transaction.md` «Вирок і власник кінця
 * транзакції» (рядки В1–В10) з кодами-літералами
 * `docs/architecture/server-command.md` «Помилки», «Час», «Утрата з'єднання» —
 * чиста функція комбінації добутку й журнал за подією.
 * Файл нічого не імпортує з `src`: його читають як специфікацію, а оракул
 * (`db-transaction-oracle.test.ts`) звіряє з ним журнал фейку порту.
 */

// --- виміри добутку ---------------------------------------------------------

export type Mode =
  "write" | "write-attach" | "trial" | "read" | "snapshot" | "start"
/**
 * Де відмова: відкриття (`connect`, `BEGIN`, перше налаштування — В1),
 * `body` — оператор `x` тіла, `prelude` — нижча межа бюджету (крок 3).
 */
export type Site = "connect" | "begin" | "setup" | "body" | "prelude"
/**
 * Вихід тіла. `threw-other` — виняток-об'єкт, що не `CommandFailure`;
 * `threw-undefined` — кидок значення, що не `Error` (`throw undefined`,
 * `Promise.reject()`): за правилом той самий виняток тіла (В3).
 */
export type Exit =
  "returned" | "threw-failure" | "threw-other" | "threw-undefined" | "abort"
/**
 * Стан оператора `x` тіла на виході тіла. `done-late` — `x` відповів до
 * виходу (його відмова — у пам'яті), а після виходу тіло діє збереженою
 * ручкою: зокрема `abort`-вихід, коли пам'ять уже тримає іншу відмову.
 * `queued-prelude` — `x` стоїть у
 * черзі, а його нижча межа вже чекає відповіді порту, коли тіло виходить
 * `abort`-ом чи кидком (частково витрачений бюджет): пам'ять чи кидок тіла,
 * що настали під час прелюдії оператора, закривають чергу до самого
 * оператора (рішення (б): оператор почався, коли пішов його власний текст).
 */
export type OpState =
  | "none"
  | "done"
  | "in-flight"
  | "queued"
  | "queued-prelude"
  | "late"
  | "done-late"
  | "then"
/**
 * Чим тіло діє через збережену ручку після виходу (стан `late`). `ctx` —
 * збережений контекст хука (`misuse`): в активному кадрі команди — пізня дія
 * черги (відмова `refuse`) і діагностика `hook`; поза кадром чи після кінця
 * команди — лише діагностика `hook`.
 */
export type LateMethod = "send" | "asRole" | "abort" | "close" | "ctx"
export type Kind =
  "ok" | "sqlstate" | "no-sqlstate" | "lost" | "25P03" | "25P04"
/**
 * Стан останньої транзакції виклику в події (спека журналу «Сервер» §5.3,
 * поле `transaction`): чиста функція правил 1–4 від того, що сталося в клітинці.
 */
export type TransactionOutcome =
  "none" | "committed" | "rolled_back" | "unknown"
export type CommitAnswer =
  | "tag-COMMIT"
  | "tag-ROLLBACK"
  | "lost"
  | "sqlstate"
  | "no-sqlstate"
  | "25P03"
  | "25P04"
  | "57P01"
export type RollbackAnswer = "tag-ROLLBACK" | "tag-other" | "throw"
/**
 * Бюджет на виході тіла: цілий, частково витрачений (нижча межа перед
 * наступним оператором, у `write` — і перед `COMMIT`), вичерпаний. У
 * читанні (`ReadBudget`) вичерпаний бюджет настає ще до оператора `x`:
 * той відмовляє `BudgetExpired` без порту (стан `done` — тіло бачить
 * відмову, `queued` — її бачить лише злив).
 */
export type Clock = "in-budget" | "partial" | "exhausted"

/**
 * Код повтору всієї транзакції (`docs/architecture/server-transaction.md`
 * «Рядок режиму»): серіалізація чи взаємне блокування.
 */
export type RetryCode = "40001" | "40P01"

/**
 * Спроба 1 перед комбінацією (лише `write`):
 * оператор `x` чи `COMMIT` відповів кодом повтору. Наслідок — за чинною
 * семантикою повтору: `retried` — спроба 2 і є комбінацією добутку;
 * `exhausted` — спроба 2, остання, відповіла так само; `pause-over` — пауза
 * `40P01` перетинає дедлайн, і спроби 2 немає. `late` — дія ручки спроби 1 з
 * її власного продовження (збережений `send`, `abort`, виклик рантайму з
 * кадру спроби 1) під час спроби 2. `spent` — спроба 1 витратила 40 с
 * бюджету на відповіді коду: дедлайн спроби 2 той самий.
 */
export interface Prior {
  at: "x" | "commit"
  code: RetryCode
  outcome: "retried" | "exhausted" | "pause-over"
  late: "send" | "abort" | "nested" | undefined
  spent: boolean
}

/** Виміри, що задають прогін наперед. */
export interface Eager {
  mode: Mode
  site: Site
  exit: Exit
  state: OpState
  late: LateMethod | undefined
  /**
   * Пізня дія — з коду поза кадром команди (лише режими з хуками): мітка «з журналу»
   * не залежить від кадру.
   */
  outside?: true
  clock: Clock
  /** Зерно `fc.scheduler`. */
  seed: number
  /** Спроба 1 з кодом повтору перед комбінацією; немає — одна спроба. */
  prior?: Prior
}

/** Відповіді, які прогін читає лише тоді, коли порт їх питає. */
export interface Lazy {
  /** Відповідь оператора-підмета: `x` (тіло), `BEGIN` чи налаштування (відкриття), `connect`. */
  kind: Kind
  commit: CommitAnswer
  rollback: RollbackAnswer
  /**
   * Приймач журналу на пакет виклику кличе рантайм (`rejectNested`) і кожен
   * метод збереженої ручки тіла (і `ctx`, якщо тіло його зберегло), а також
   * `send` ручки кожної попередньої спроби — синхронно, після мікрозадачі
   * (`await`) і після макрозадачі (завдання планувальника). Вирок від хоста
   * не залежить: пакет приходить після долі з'єднання й поза кадром, виклик
   * рантайму з приймача — нова команда, а запис після доставки йде нікуди
   * (спека журналу «Сервер» §5.2).
   */
  hostLog: boolean
  releaseThrows: boolean
}

export const isWrite = (mode: Mode) =>
  mode === "write" || mode === "write-attach"
/**
 * Режими з кодом застосунку: кадр команди, повна ручка тіла й бюджет команди.
 * `trial` серед них, але не пише: його кінець — завжди `ROLLBACK`.
 */
export const runsHooks = (mode: Mode) => isWrite(mode) || mode === "trial"

// --- відповіді порту й відмови тіла ------------------------------------------

/** Помилки порту за видом відповіді: модель вимагає в журналі саме їх. */
export const ERRORS: Record<Exclude<Kind, "ok"> | "57P01", unknown> = {
  sqlstate: { code: "53200", message: "out of memory" },
  "no-sqlstate": new Error("driver defect without SQLSTATE"),
  lost: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
  "25P03": { code: "25P03", message: "idle-in-transaction timeout" },
  "25P04": { code: "25P04", message: "transaction timeout" },
  // Обрив з SQLSTATE (адміністративне вимкнення): відповідь лише на `COMMIT`.
  "57P01": { code: "57P01", message: "terminating connection" },
}
/** Відповіді коду повтору: мапер повтору їх у журнал не пише. */
export const RETRY_ERRORS: Record<RetryCode, unknown> = {
  "40001": { code: "40001", message: "could not serialize access" },
  "40P01": { code: "40P01", message: "deadlock detected" },
}
export const RELEASE_ERROR = new Error("release failed")
/** Виняток тіла, що не `CommandFailure` (вихід `threw-other`). */
export const BODY_ERROR = new Error("body defect")
/** Коди відмов, які кидає чи просить тіло (не база). */
export const BODY_CODES = {
  /** `CommandFailure` тіла (вихід `threw-failure`). */
  failure: "command.forbidden",
  /** `abort` ручкою на виході тіла (вихід `abort`). */
  abort: "command.conflict",
  /** `abort`/`close` збереженою ручкою після виходу (стан `late`). */
  late: "command.invalid",
} as const

/**
 * Запис оболонки про дію тіла після його виходу (крок 1: ознака «тіло
 * лишило роботу», після межі — лише журнал): подія `runtime.late-action`
 * без причини.
 */
export const SHELL_ENTRY = Symbol("shell entry")
/**
 * Діагностика `misuse`: подія `runtime.hook-error`, причина — виняток з
 * повідомленням {@link HOOK_ENTRY_MESSAGE}.
 */
export const HOOK_ENTRY = Symbol("hook entry")
export const HOOK_ENTRY_MESSAGE = "hook context used outside its hook"

// --- вирок -------------------------------------------------------------------

export type Row =
  "В1" | "В2" | "В3" | "В4" | "В5" | "В6" | "В7" | "В8" | "В9" | "В10" | "В11"

/** Запис, якого вирок вимагає: значення (чи мітка запису) і номер спроби. */
export interface Wanted {
  value: unknown
  attempt: number
}

export interface Expected {
  row: Row
  result:
    | { value: unknown; transaction: TransactionOutcome }
    | {
        code: string
        fateUnknown: boolean
        transaction: TransactionOutcome
      }
  /** Точна послідовність порту: оператори за мітками, `release`/`destroy`. */
  calls: string[]
  /** Записи пакета виклику, яких вирок вимагає (мультимножина). */
  logs: Wanted[]
}

/** Вирок однієї спроби: записи — без номера спроби. */
type AttemptExpected = Omit<Expected, "logs"> & { logs: unknown[] }

const atAttempt = (attempt: number, values: readonly unknown[]): Wanted[] =>
  values.map((value) => ({ value, attempt }))

/**
 * Що вирок бере зі спостереження, а не з комбінації: пізня дія тіла — окреме
 * завдання планувальника, тож де вона стала відносно межі, вирішує порядок.
 */
export interface Seen {
  /**
   * Скільки пізніх дій черги тіло зробило після свого виходу й до доставки
   * пакета виклику: запис після доставки йде нікуди.
   */
  lateActions: number
  /** Скільки разів тіло скористалося збереженим `ctx` після виходу й до доставки. */
  hookEntries: number
  /**
   * Перша пізня дія поставлена раніше, ніж оболонка зробила перший крок
   * кінця (`COMMIT`, `ROLLBACK` чи звільнення).
   */
  lateBeforeBoundary: boolean
  /**
   * Перша пізня дія поставлена, коли нижча межа перед `COMMIT` уже пішла до
   * порту: ознака настала після кроку 3, тож прелюдія стоїть у порту перед
   * `ROLLBACK`.
   */
  lateAfterPrelude: boolean
}

export const BEGIN: Record<Mode, string> = {
  write: "BEGIN ISOLATION LEVEL READ COMMITTED",
  "write-attach": "BEGIN ISOLATION LEVEL READ COMMITTED",
  trial: "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
  read: "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY",
  snapshot: "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
  start: "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY",
}
export const SETUP: Record<Mode, string[]> = {
  write: ["claims", "role:simetra_command"],
  "write-attach": ["claims", "role:simetra_command"],
  trial: ["claims", "role:simetra_command"],
  read: ["read-setup"],
  snapshot: ["read-setup"],
  start: [],
}

/**
 * Відмова оператора до `COMMIT` (`docs/architecture/server-transaction.md`
 * «Вирок і власник кінця транзакції», `docs/architecture/server-command.md`
 * «Утрата з'єднання»).
 */
export function refusalOf(kind: Exclude<Kind, "ok">): {
  code: string
  destroy: boolean
} {
  switch (kind) {
    case "sqlstate":
      return { code: "command.internal", destroy: false }
    case "no-sqlstate":
      return { code: "command.internal", destroy: true }
    case "lost":
      return { code: "command.unavailable", destroy: true }
    case "25P03":
    case "25P04":
      return { code: "command.timeout", destroy: true }
  }
}
/** Сесія закрита на `COMMIT`: результат невідомий (В8). */
export const CLOSED_ON_COMMIT: ReadonlySet<CommitAnswer> = new Set([
  "lost",
  "no-sqlstate",
  "25P03",
  "25P04",
  "57P01",
])
/**
 * Правило журналу (`docs/architecture/server-transaction.md` «Вирок і власник
 * кінця транзакції»; помилка бази): повну помилку порту мапер пише, коли вона
 * стає `command.internal` чи не має SQLSTATE (обрив, вада драйвера);
 * `25P03`/`25P04` — ні. Для `COMMIT` запису є ще `fate: "unknown"`
 * ({@link commitLogged}).
 */
export const LOGGED: ReadonlySet<Kind | CommitAnswer> = new Set([
  "sqlstate",
  "no-sqlstate",
  "lost",
])

/**
 * Відповідь `COMMIT` у журналі: у режимі запису кожна відповідь, що закриває
 * сесію, — це `fate: "unknown"`, а він пишеться незалежно від SQLSTATE (§5.3
 * «Невідомий `COMMIT`»); у читанні — за правилом {@link LOGGED}.
 */
export const commitLogged = (mode: Mode, answer: CommitAnswer): boolean =>
  LOGGED.has(answer) || (isWrite(mode) && CLOSED_ON_COMMIT.has(answer))

/**
 * Вирок виклику з повтором: спроба 1 з кодом повтору — `ROLLBACK` і пул (відкат
 * доведено тегом), без запису мапера; далі за наслідком {@link Prior}. Пізня
 * дія ручки спроби 1 відмовляє без порту й лише пише запис оболонки (тіло
 * спроби 1 не кинуло власного винятку); на спробу 2 вона не впливає.
 */
export function verdict(e: Eager, lazy: Lazy, seen: Seen): Expected {
  const prior = e.prior
  if (prior === undefined) {
    const x = attemptVerdict(e, lazy, seen)
    return { ...x, logs: atAttempt(1, x.logs) }
  }
  const one = [
    "connect",
    BEGIN[e.mode],
    ...SETUP[e.mode],
    ...(e.mode === "write-attach"
      ? ["role:simetra_files", "attach", "role:simetra_command"]
      : []),
    prior.at === "x" ? "x" : "COMMIT",
    "ROLLBACK",
    "release",
  ]
  // Записи спроби 1 і спроби 2 — в одному пакеті виклику; дія хоста з
  // приймача (і ручкою спроби 1) настає після доставки й пише нікуди.
  const logs: unknown[] = lazy.releaseThrows ? [RELEASE_ERROR] : []
  const refused = (code: string, calls: string[], second: unknown[] = []) => ({
    row: "В2" as Row,
    result: { code, fateUnknown: false, transaction: "rolled_back" as const },
    calls,
    logs: [...atAttempt(1, logs), ...atAttempt(2, second)],
  })
  switch (prior.outcome) {
    case "pause-over":
      // Повтор після паузи не встиг би й першого оператора (Ф2).
      return refused("command.timeout", one)
    case "exhausted":
      // Спроба 2 пише лише виняток свого звільнення.
      return refused(
        "command.retry-exhausted",
        [...one, ...one],
        lazy.releaseThrows ? [RELEASE_ERROR] : []
      )
    case "retried": {
      if (prior.late !== undefined && prior.at === "commit") {
        logs.push(SHELL_ENTRY)
      }
      // Дедлайн один на всі спроби: частково витрачений бюджет спроби 2 після
      // витрачених спробою 1 40 с — вичерпаний.
      const clock = prior.spent && e.clock === "partial" ? "exhausted" : e.clock
      const next = attemptVerdict({ ...e, clock, prior: undefined }, lazy, seen)
      // Спроба 2 без `BEGIN` (збій `connect`) лишає факти спроби 1: її
      // `BEGIN` пішов, кінець — відкат; `none` — лише без жодного `BEGIN`.
      if (e.site === "connect") next.result.transaction = "rolled_back"
      return {
        ...next,
        calls: [...one, ...next.calls],
        logs: [...atAttempt(1, logs), ...atAttempt(2, next.logs)],
      }
    }
  }
}

/** Вирок однієї спроби для комбінації добутку й порядку пізньої дії. */
function attemptVerdict(e: Eager, lazy: Lazy, seen: Seen): AttemptExpected {
  const calls = ["connect"]
  const logs: unknown[] = []
  if (lazy.releaseThrows && e.site !== "connect") logs.push(RELEASE_ERROR)
  // Пізня дія: відмовлені дії тіла після виходу — щонайбільше
  // один запис оболонки на чергу, коли тіло не кинуло (повернулось чи
  // `abort` ручкою), до межі й після; тіло кинуло — без запису.
  // Обірване дедлайном тіло нічого не кинуло: його кінець уже не спостерігають.
  // Тіло без жодного `await` (`none`) закінчилось раніше, ніж таймер міг спрацювати.
  const cut =
    e.mode === "trial" && e.clock === "exhausted" && e.state !== "none"
  if (
    (cut || e.exit === "returned" || e.exit === "abort") &&
    seen.lateActions > 0
  ) {
    logs.push(SHELL_ENTRY)
  }
  // Діагностика `misuse` — безумовно, за кожен пізній виклик `ctx`.
  for (let i = 0; i < seen.hookEntries; i++) logs.push(HOOK_ENTRY)
  // Виняток тіла, що не `CommandFailure`, — запис у кожному рядку, не
  // лише в В3: і тоді, коли пам'ять уже вирішила відмову.
  if (!cut && e.exit === "threw-other") logs.push(BODY_ERROR)
  if (!cut && e.exit === "threw-undefined") logs.push(undefined)
  // Частково витрачений бюджет: нижча межа перед першим оператором після
  // виходу тіла; у `write` — і перед `COMMIT`, якщо оператора не було.
  const lowered = e.clock === "partial"
  let preludeSent = false
  const fail = (
    row: Row,
    code: string,
    transaction: TransactionOutcome,
    fateUnknown = false
  ): AttemptExpected => ({
    row,
    result: { code, fateUnknown, transaction },
    calls,
    logs,
  })
  const rollback = () => {
    calls.push(
      "ROLLBACK",
      lazy.rollback === "tag-ROLLBACK" ? "release" : "destroy"
    )
  }
  let memory: string | undefined
  let destroy = false
  const record = (refusal: { code: string; destroy: boolean }) => {
    memory ??= refusal.code
    destroy ||= refusal.destroy
  }
  /** Відмова оператора, що дійшов до порту: пам'ять і журнал мапера. */
  const refused = (kind: Exclude<Kind, "ok">) => {
    record(refusalOf(kind))
    if (LOGGED.has(kind)) logs.push(ERRORS[kind])
  }
  const kind = lazy.kind
  const fails = (site: Site) => e.site === site && kind !== "ok"
  const end = (row: Row, code: string) => {
    if (destroy) calls.push("destroy")
    else rollback()
    // `BEGIN` надіслано, `COMMIT` — ні (чи відмовлено): правило 4.
    return fail(row, code, "rolled_back")
  }
  /** Нижча межа; її відмова закриває чергу. */
  const prelude = () => {
    calls.push("prelude")
    preludeSent = true
    if (fails("prelude")) refused(kind as Exclude<Kind, "ok">)
  }

  if (e.site === "connect") {
    // В1: відмова `connect()` без SQLSTATE — `command.unavailable` і
    // журнал; з SQLSTATE — мапер, як відмова будь-якого оператора.
    const failure = kind as Exclude<Kind, "ok">
    if (kind === "lost" || kind === "no-sqlstate") {
      logs.push(ERRORS[failure])
      return fail("В1", "command.unavailable", "none")
    }
    if (LOGGED.has(failure)) logs.push(ERRORS[failure])
    return fail("В1", refusalOf(failure).code, "none")
  }
  calls.push(BEGIN[e.mode])
  if (fails("begin")) {
    refused(kind as Exclude<Kind, "ok">)
    return end("В1", memory!)
  }
  // `start` без налаштувань: клітинка «відмова налаштування» — тіло без відмови.
  const setup = SETUP[e.mode]
  if (setup.length > 0) {
    calls.push(setup[0]!)
    if (fails("setup")) {
      refused(kind as Exclude<Kind, "ok">)
      return end("В1", memory!)
    }
    calls.push(...setup.slice(1))
  }
  if (e.mode === "write-attach") {
    calls.push("role:simetra_files", "attach", "role:simetra_command")
  }
  const abort = { code: BODY_CODES.abort, destroy: false }
  const returned = e.exit === "returned"
  // `BudgetExpired` — не відмова оператора: `x` до порту не
  // йде, а пам'ять лишається порожньою. Тіло, що ловить, дає значення;
  // тіло, що кидає її далі (`threw-failure` у стані `done`), — В3 з її кодом.
  const readExpired = !runsHooks(e.mode) && e.clock === "exhausted"
  const xAnswer = () => {
    calls.push("x")
    if (fails("body")) refused(kind as Exclude<Kind, "ok">)
  }
  // В11: дедлайн `trial` настав, поки тіло виконувалось. Перша відмова лишається
  // кодом; оператор без відповіді — знищення одразу, без `ROLLBACK`.
  if (cut) {
    const waiting = e.state !== "done"
    if (!waiting) xAnswer()
    else calls.push(e.state === "in-flight" ? "x" : "y")
    record({ code: "command.timeout", destroy: waiting })
    return end("В11", memory!)
  }
  switch (e.state) {
    case "none":
      if (e.exit === "abort") record(abort)
      break
    case "done":
      if (!readExpired) xAnswer()
      if (e.exit === "abort") record(abort)
      break
    case "in-flight":
      // `abort` — поки `x` у польоті; його відмова приходить пізніше.
      calls.push("x")
      if (e.exit === "abort") record(abort)
      if (fails("body")) refused(kind as Exclude<Kind, "ok">)
      break
    case "queued":
      calls.push("y")
      if (e.exit === "abort") record(abort)
      // Тіло повернулось — злив виконує й поставлене до виходу; кинуло —
      // оператор, що ще не почався, відмовляє без порту й без пам'яті.
      if (returned) {
        if (runsHooks(e.mode) && e.clock === "exhausted") {
          record({ code: "command.timeout", destroy: false })
        } else if (!readExpired) {
          if (lowered) prelude()
          if (memory === undefined) xAnswer()
        }
      }
      break
    case "queued-prelude":
      // Тіло вийшло, поки прелюдія `x` чекала (рішення (б)): прелюдія —
      // оператор оболонки, її відповідь чекаємо, а сам `x` не почався й до
      // порту не йде. `abort` — перша відмова, відмова прелюдії додає лише
      // ознаку знищення; тіло кинуло — відмова прелюдії займає пам'ять.
      calls.push("y", "prelude")
      preludeSent = true
      if (e.exit === "abort") record(abort)
      if (fails("prelude")) refused(kind as Exclude<Kind, "ok">)
      break
    case "done-late":
      // Перша відмова — `x`; `abort` її не заступає, вихід лишається `abort`.
      xAnswer()
      if (e.exit === "abort") record(abort)
      break
    case "late":
    case "then":
      calls.push("y")
      if (e.exit === "abort") record(abort)
      break
  }

  if (memory !== undefined) return end("В2", memory)
  if (e.exit === "threw-failure") {
    const rethrown = readExpired && e.state === "done"
    return end("В3", rethrown ? "command.timeout" : BODY_CODES.failure)
  }
  if (e.exit === "threw-other" || e.exit === "threw-undefined") {
    return end("В3", "command.internal")
  }
  // В5 старше за В4: вичерпаний бюджет вирішує й тоді, коли тіло
  // лишило роботу; запис про пізню дію лишається (журнал — за подією).
  if (runsHooks(e.mode) && e.clock === "exhausted") {
    return end("В5", "command.timeout")
  }
  const leftWork =
    (e.state === "late" || e.state === "done-late" || e.state === "then") &&
    seen.lateBeforeBoundary
  // Крок 3: нижча межа — лише коли пам'ять і ознака порожні й далі йде
  // `COMMIT`; пізня дія, поставлена вже під час прелюдії, ставить ознаку
  // після неї.
  if (
    lowered &&
    isWrite(e.mode) &&
    !preludeSent &&
    (!leftWork || seen.lateAfterPrelude)
  ) {
    prelude()
    if (memory !== undefined) return end("В2", memory)
  }
  if (leftWork) return end("В4", "command.internal")
  // В10: `trial` не фіксує нічого; значення стоїть за будь-якої відповіді
  // `ROLLBACK`, вона вирішує лише долю з'єднання.
  if (e.mode === "trial") {
    rollback()
    return {
      row: "В10",
      result: { value: "value", transaction: "rolled_back" },
      calls,
      logs,
    }
  }
  calls.push("COMMIT")
  if (commitLogged(e.mode, lazy.commit)) {
    logs.push(
      ERRORS[
        lazy.commit as Exclude<CommitAnswer, "tag-COMMIT" | "tag-ROLLBACK">
      ]
    )
  }
  // Правило 3: тег `COMMIT` — `committed`; `READ ONLY` зі значенням — теж.
  const value = {
    row: "В6" as Row,
    result: { value: "value", transaction: "committed" as const },
    calls,
    logs,
  }
  switch (lazy.commit) {
    case "tag-COMMIT":
      calls.push("release")
      return value
    case "tag-ROLLBACK":
      calls.push("destroy")
      logs.push(new Error("COMMIT answered ROLLBACK"))
      return fail("В7", "command.internal", "rolled_back")
    default:
      if (isWrite(e.mode)) {
        if (CLOSED_ON_COMMIT.has(lazy.commit)) {
          calls.push("destroy")
          // Правило 2: `COMMIT` надіслано, відповідь загублено.
          return fail("В8", "command.unavailable", "unknown", true)
        }
        rollback()
        return fail("В8", "command.internal", "rolled_back")
      }
      if (CLOSED_ON_COMMIT.has(lazy.commit)) calls.push("destroy")
      else rollback()
      return { ...value, row: "В9" }
  }
}
