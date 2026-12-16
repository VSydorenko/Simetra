/**
 * Модель вичерпного оракула кінця транзакції (план #368): вирок Р-368-10
 * (рядки В1–В9) з кодами-літералами спеки П4 §6.5, §6.10 — чиста функція
 * комбінації добутку. Файл нічого не імпортує з `src`: його читають як
 * специфікацію, а оракул (`db-transaction-oracle.test.ts`) звіряє з ним журнал
 * фейку порту.
 */

// --- виміри добутку ---------------------------------------------------------

export type Mode = "write" | "write-attach" | "read" | "snapshot" | "start"
/**
 * Де відмова: відкриття (`connect`, `BEGIN`, перше налаштування — В1),
 * `body` — оператор `x` тіла, `prelude` — нижча межа бюджету (крок 3).
 */
export type Site = "connect" | "begin" | "setup" | "body" | "prelude"
export type Exit = "returned" | "threw-failure" | "threw-other" | "abort"
/** Стан оператора `x` тіла на виході тіла. */
export type OpState = "none" | "done" | "in-flight" | "queued" | "late" | "then"
/** Чим тіло діє через збережену ручку після виходу (стан `late`). */
export type LateMethod = "send" | "asRole" | "abort" | "close"
export type Kind =
  "ok" | "sqlstate" | "no-sqlstate" | "lost" | "25P03" | "25P04"
export type CommitAnswer =
  | "tag-COMMIT"
  | "tag-ROLLBACK"
  | "lost"
  | "sqlstate"
  | "no-sqlstate"
  | "25P03"
  | "25P04"
export type RollbackAnswer = "tag-ROLLBACK" | "tag-other" | "throw"
/**
 * Бюджет на виході тіла: цілий, частково витрачений (нижча межа перед
 * наступним оператором, у `write` — і перед `COMMIT`), вичерпаний (`write`).
 */
export type Clock = "in-budget" | "partial" | "exhausted"

/** Виміри, що задають прогін наперед. */
export interface Eager {
  mode: Mode
  site: Site
  exit: Exit
  state: OpState
  late: LateMethod | undefined
  clock: Clock
  /** Зерно `fc.scheduler`. */
  seed: number
}

/** Відповіді, які прогін читає лише тоді, коли порт їх питає. */
export interface Lazy {
  /** Відповідь оператора-підмета: `x` (тіло), `BEGIN` чи налаштування (відкриття), `connect`. */
  kind: Kind
  commit: CommitAnswer
  rollback: RollbackAnswer
  /** Хост-`log` кличе рантайм (`rejectNested`) — Р-368-15, рядок (14). */
  hostLog: boolean
  releaseThrows: boolean
}

export const isWrite = (mode: Mode) =>
  mode === "write" || mode === "write-attach"

// --- відповіді порту й відмови тіла ------------------------------------------

/** Помилки порту за видом відповіді: модель вимагає в журналі саме їх. */
export const ERRORS: Record<Exclude<Kind, "ok">, unknown> = {
  sqlstate: { code: "53200", message: "out of memory" },
  "no-sqlstate": new Error("driver defect without SQLSTATE"),
  lost: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
  "25P03": { code: "25P03", message: "idle-in-transaction timeout" },
  "25P04": { code: "25P04", message: "transaction timeout" },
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
 * лишило роботу», після межі — лише журнал).
 */
export const SHELL_ENTRY = Symbol("shell entry")

// --- вирок Р-368-10 ----------------------------------------------------------

export type Row = "В1" | "В2" | "В3" | "В4" | "В5" | "В6" | "В7" | "В8" | "В9"

export interface Expected {
  row: Row
  result: { value: unknown } | { code: string; commitUnknown: boolean }
  /** Точна послідовність порту: оператори за мітками, `release`/`destroy`. */
  calls: string[]
  /**
   * Нижча межа (`prelude`) перед кроком кінця з цим індексом — може бути, а
   * може й ні: послідовність Р-368-10 не каже, чи крок 3 (прелюдія) іде,
   * коли пам'ять чи ознака вже вирішили відмову.
   */
  optionalPreludeAt?: number
  /** Записи журналу, яких вирок вимагає (мультимножина). */
  logs: unknown[]
}

/**
 * Що вирок бере зі спостереження, а не з комбінації: пізня дія тіла — окреме
 * завдання планувальника, тож де вона стала відносно межі, вирішує порядок.
 */
export interface Seen {
  /** Скільки дій тіло зробило після свого виходу. */
  lateActions: number
  /**
   * Перша пізня дія поставлена раніше, ніж оболонка зробила перший крок
   * кінця (`COMMIT`, `ROLLBACK` чи звільнення).
   */
  lateBeforeBoundary: boolean
}

export const BEGIN: Record<Mode, string> = {
  write: "BEGIN ISOLATION LEVEL READ COMMITTED",
  "write-attach": "BEGIN ISOLATION LEVEL READ COMMITTED",
  read: "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY",
  snapshot: "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
  start: "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY",
}
export const SETUP: Record<Mode, string[]> = {
  write: ["claims", "role:simetra_command"],
  "write-attach": ["claims", "role:simetra_command"],
  read: ["read-setup"],
  snapshot: ["read-setup"],
  start: [],
}

/** Відмова оператора до `COMMIT` (§6.5 «Утрата з'єднання», §6.10). */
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
])
/**
 * Правило журналу (спека П4 §6.5, «Утрата з'єднання»; помилка бази):
 * повну помилку порту мапер пише, коли вона стає `command.internal` чи не
 * має SQLSTATE (обрив, вада драйвера); `25P03`/`25P04` — ні.
 */
export const LOGGED: ReadonlySet<Kind | CommitAnswer> = new Set([
  "sqlstate",
  "no-sqlstate",
  "lost",
])

/** Вирок Р-368-10 для комбінації добутку й порядку пізньої дії. */
export function verdict(e: Eager, lazy: Lazy, seen: Seen): Expected {
  const calls = ["connect"]
  const logs: unknown[] = []
  if (lazy.releaseThrows && e.site !== "connect") logs.push(RELEASE_ERROR)
  // Кожна дія тіла після виходу — один запис оболонки (крок 1).
  for (let i = 0; i < seen.lateActions; i++) logs.push(SHELL_ENTRY)
  // Частково витрачений бюджет: нижча межа перед першим оператором після
  // виходу тіла; у `write` — і перед `COMMIT`, якщо оператора не було.
  const lowered = e.clock === "partial"
  let preludeSent = false
  let optionalPreludeAt: number | undefined
  const fail = (row: Row, code: string, commitUnknown = false): Expected => ({
    row,
    result: { code, commitUnknown },
    calls,
    optionalPreludeAt,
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
    if (lowered && isWrite(e.mode) && e.exit === "returned" && !preludeSent) {
      optionalPreludeAt = calls.length
    }
    if (destroy) calls.push("destroy")
    else rollback()
    return fail(row, code)
  }
  /** Нижча межа; її відмова закриває чергу. */
  const prelude = () => {
    calls.push("prelude")
    preludeSent = true
    if (fails("prelude")) refused(kind as Exclude<Kind, "ok">)
  }

  if (e.site === "connect") {
    // Відмова `connect()` — `command.unavailable`; без SQLSTATE — журнал.
    if (kind === "lost" || kind === "no-sqlstate") logs.push(ERRORS[kind])
    return fail("В1", "command.unavailable")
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
  const xAnswer = () => {
    calls.push("x")
    if (fails("body")) refused(kind as Exclude<Kind, "ok">)
  }
  switch (e.state) {
    case "none":
      if (e.exit === "abort") record(abort)
      break
    case "done":
      xAnswer()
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
        if (isWrite(e.mode) && e.clock === "exhausted") {
          record({ code: "command.timeout", destroy: false })
        } else {
          if (lowered) prelude()
          if (memory === undefined) xAnswer()
        }
      }
      break
    case "late":
    case "then":
      calls.push("y")
      if (e.exit === "abort") record(abort)
      break
  }

  if (memory !== undefined) return end("В2", memory)
  if (e.exit === "threw-failure") return end("В3", BODY_CODES.failure)
  if (e.exit === "threw-other") {
    logs.push(BODY_ERROR)
    return end("В3", "command.internal")
  }
  if ((e.state === "late" || e.state === "then") && seen.lateBeforeBoundary) {
    return end("В4", "command.internal")
  }
  if (isWrite(e.mode) && e.clock === "exhausted") {
    return end("В5", "command.timeout")
  }
  if (lowered && isWrite(e.mode) && !preludeSent) {
    prelude()
    if (memory !== undefined) return end("В2", memory)
  }
  calls.push("COMMIT")
  if (LOGGED.has(lazy.commit)) {
    logs.push(ERRORS[lazy.commit as Exclude<Kind, "ok">])
  }
  const value = { row: "В6" as Row, result: { value: "value" }, calls, logs }
  switch (lazy.commit) {
    case "tag-COMMIT":
      calls.push("release")
      return value
    case "tag-ROLLBACK":
      calls.push("destroy")
      logs.push(new Error("COMMIT answered ROLLBACK"))
      return fail("В7", "command.internal")
    default:
      if (isWrite(e.mode)) {
        if (CLOSED_ON_COMMIT.has(lazy.commit)) {
          calls.push("destroy")
          return fail("В8", "command.unavailable", true)
        }
        rollback()
        return fail("В8", "command.internal")
      }
      if (CLOSED_ON_COMMIT.has(lazy.commit)) calls.push("destroy")
      else rollback()
      return { ...value, row: "В9" }
  }
}
