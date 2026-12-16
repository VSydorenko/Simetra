import fc from "fast-check"
import { CommandFailure, type CommandError } from "simetra/model"
import { writeFileSync } from "node:fs"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { inStartTransaction, inTransaction } from "../db-transaction"
import { rejectNested } from "../hook-context"
import { NO_CLAIMS, type LogEntry, type RuntimeState } from "../transaction"
import { fakeDatabase, type Answer, type Call } from "./fake-database"
import { catalog } from "./fixtures"

/**
 * Вичерпний оракул кінця транзакції оболонки (план #368, задача 9). Модель —
 * вирок Р-368-10 (рядки В1–В9) з кодами-літералами спеки П4 §6.5, §6.10;
 * властивості — інваріанти І-368-11…І-368-15 над журналом фейку порту.
 *
 * Дискретний добуток перебирає простий цикл; `fc.scheduler` вирішує лише
 * порядок відповідей порту й пізньої дії тіла. Кожна червона комбінація
 * збирається й групується за порушеною властивістю: `fc.assert` зупинився б
 * на першій. Відповідь, якої порт у прогоні не питав (відповідь `COMMIT`,
 * коли `COMMIT` не йшов), прогону не змінює: такі клітинки добутку
 * еквівалентні, і перебір їх не повторює (див. `explore`).
 *
 * Вхід — лише публічний, через один адаптер `enter`: задача 12 міняє лише його.
 */

// --- виміри добутку ---------------------------------------------------------

type Mode = "write" | "write-attach" | "read" | "snapshot" | "start"
/** Де падає відкриття (В1) чи `body` — відкриття вдале, далі тіло. */
type Site = "connect" | "begin" | "setup" | "body"
type Exit = "returned" | "threw-failure" | "threw-other" | "abort"
/** Стан оператора `x` тіла на виході тіла. */
type OpState = "none" | "done" | "in-flight" | "queued" | "late" | "then"
/** Чим тіло діє через збережену ручку після виходу (стан `late`). */
type LateMethod = "send" | "asRole" | "abort" | "close"
type Kind = "ok" | "sqlstate" | "no-sqlstate" | "lost" | "25P03" | "25P04"
type CommitAnswer =
  "tag-COMMIT" | "tag-ROLLBACK" | "lost" | "sqlstate" | "no-sqlstate" | "25P03"
type RollbackAnswer = "tag-ROLLBACK" | "tag-other" | "throw"
/** `write`: бюджет на виході тіла — цілий, частково витрачений (нижча межа), вичерпаний. */
type Clock = "in-budget" | "partial" | "exhausted"

/** Виміри, що задають прогін наперед. */
interface Eager {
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
interface Lazy {
  /** Відповідь оператора-підмета: `x` (тіло), `BEGIN` чи налаштування (відкриття), `connect`. */
  kind: Kind
  commit: CommitAnswer
  rollback: RollbackAnswer
  /** Хост-`log` кличе рантайм (`rejectNested`) — Р-368-15, рядок (14). */
  hostLog: boolean
  releaseThrows: boolean
}
type LazyDim = keyof Lazy
const LAZY_DIMS: readonly LazyDim[] = [
  "kind",
  "commit",
  "rollback",
  "hostLog",
  "releaseThrows",
]

const MODES: readonly Mode[] = [
  "write",
  "write-attach",
  "read",
  "snapshot",
  "start",
]
const isWrite = (mode: Mode) => mode === "write" || mode === "write-attach"
const KINDS: readonly Kind[] = [
  "ok",
  "sqlstate",
  "no-sqlstate",
  "lost",
  "25P03",
  "25P04",
]
const FAILING_KINDS = KINDS.filter((k) => k !== "ok")
const COMMITS: readonly CommitAnswer[] = [
  "tag-COMMIT",
  "tag-ROLLBACK",
  "lost",
  "sqlstate",
  "no-sqlstate",
  "25P03",
]
const ROLLBACKS: readonly RollbackAnswer[] = [
  "tag-ROLLBACK",
  "tag-other",
  "throw",
]
const STATES: readonly OpState[] = [
  "none",
  "done",
  "in-flight",
  "queued",
  "late",
  "then",
]

const exitsOf = (mode: Mode): readonly Exit[] =>
  isWrite(mode)
    ? ["returned", "threw-failure", "threw-other", "abort"]
    : ["returned", "threw-failure", "threw-other"]
// Читання не мають ручки `abort`/`close`: тіло бачить лише `send` і `asRole`.
const lateMethodsOf = (mode: Mode): readonly LateMethod[] =>
  isWrite(mode) ? ["send", "asRole", "abort", "close"] : ["send", "asRole"]
// Час — вимір лише `write`: межа бюджету перед `COMMIT` є лише там (В5).
const clocksOf = (mode: Mode): readonly Clock[] =>
  isWrite(mode) ? ["in-budget", "partial", "exhausted"] : ["in-budget"]
// Порядок має вибір там, де після виходу тіла дві події чекають одночасно.
const seedsOf = (state: OpState): readonly number[] =>
  state === "late" || state === "then" ? [1, 2, 3, 4, 5, 6] : [1]

const lazyValues = (e: Eager, dim: LazyDim): readonly unknown[] => {
  switch (dim) {
    case "kind":
      return e.site === "body" ? KINDS : FAILING_KINDS
    case "commit":
      return COMMITS
    case "rollback":
      return ROLLBACKS
    case "hostLog":
    case "releaseThrows":
      return [false, true]
  }
}

// --- відповіді порту --------------------------------------------------------

const ERRORS: Record<Exclude<Kind, "ok">, unknown> = {
  sqlstate: { code: "53200", message: "out of memory" },
  "no-sqlstate": new Error("driver defect without SQLSTATE"),
  lost: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
  "25P03": { code: "25P03", message: "idle-in-transaction timeout" },
  "25P04": { code: "25P04", message: "transaction timeout" },
}
const RELEASE_ERROR = new Error("release failed")
const BODY_ERROR = new Error("body defect")
const BODY_FAILURE: CommandError = { code: "command.forbidden" }
const ABORT_FAILURE: CommandError = { code: "command.conflict" }
const LATE_FAILURE: CommandError = { code: "command.invalid" }
/** Відмова, яку тіло кидає як `CommandFailure` (вихід `threw-failure`). */
const bodyFailure = () => new CommandFailure(BODY_FAILURE)

const STATEMENTS = {
  x: { text: "SELECT 'x'", params: [] },
  y: { text: "SELECT 'y'", params: [] },
  attach: { text: "SELECT 'attach'", params: [] },
}

/** Мітка оператора в журналі порту. */
function labelOf(text: string): string {
  if (text.startsWith("BEGIN") || text === "COMMIT" || text === "ROLLBACK") {
    return text
  }
  const role = /^SET LOCAL ROLE "(.+)"$/.exec(text)
  if (role !== null) return `role:${role[1]}`
  if (text.includes("'lock_timeout'")) return "claims"
  if (text.includes("set_config('role'")) return "read-setup"
  if (text === "SELECT pg_catalog.set_config('statement_timeout', $1, true)") {
    return "prelude"
  }
  return /^SELECT '(\w+)'$/.exec(text)?.[1] ?? text
}
const labelOfCall = (call: Call): string =>
  "connect" in call
    ? "connect"
    : "release" in call
      ? call.release
        ? "destroy"
        : "release"
      : labelOf(call.text)

// --- прогін ------------------------------------------------------------------

type Result =
  | { value: unknown }
  | { code: string; commitUnknown: boolean }
  | { threw: string }

/** Подія тіла: оператор чи дія ручки поставлена; `at` — довжина журналу тоді. */
interface Post {
  what: string
  at: number
  /** Мітка спільної шкали подій (виклики, відповіді, вихід тіла, дії тіла). */
  tick: number
  afterExit: boolean
  afterShell: boolean
}

interface Observed {
  calls: string[]
  /** Відповідь порту на виклик з тим самим індексом журналу. */
  answers: Record<number, string>
  /** Повний текст оператора з тим самим індексом журналу. */
  texts: Record<number, string>
  /** Скільки інших операторів чекали відповіді, коли пішов цей (індекс журналу). */
  unanswered: Record<number, number>
  posts: Post[]
  /** Мітки шкали: виклик порту й доставка відповіді (індекс журналу), вихід тіла. */
  callTick: Record<number, number>
  answerTick: Record<number, number>
  exitTick: number | undefined
  bodyExit: number | undefined
  shellExit: number | undefined
  result: Result | undefined
  /** Оболонка так і не завершилась, а порядку більше нема що розв'язати. */
  stuck: boolean
  log: LogEntry[]
  consulted: Set<LazyDim>
}

/** Ручка тіла, яку бачить адаптер: `abort`, `close` — лише `write`. */
interface Handle {
  send(statement: {
    text: string
    params: readonly (string | null)[]
  }): Promise<unknown>
  asRole(role: "command" | "files"): Promise<void>
  abort?(error: CommandError): never
  close?(error: CommandError): void
}

/**
 * Єдиний адаптер публічного входу оболонки (задача 12 міняє лише його):
 * результат — значення, код відмови з `commitUnknown`, або виняток, що
 * вийшов назовні не як `CommandFailure`.
 */
async function enter(
  mode: Mode,
  state: RuntimeState,
  body: (handle: Handle) => Promise<string>
): Promise<Result> {
  try {
    if (isWrite(mode)) {
      // Як `runAttempts`: ознака команди гасне з виходом спроби.
      const command = { active: true }
      try {
        const outcome = await inTransaction(
          state,
          "write",
          {
            claims: NO_CLAIMS,
            role: "command",
            deadline: performance.now() + state.budgetMs,
            command,
          },
          (tx) =>
            body({
              send: tx.send,
              asRole: tx.asRole,
              abort: (error) => tx.abort(error),
              close: (error) => {
                tx.close({
                  failure: new CommandFailure(error),
                  retry: false,
                  destroy: false,
                })
              },
            })
        )
        return "terminal" in outcome
          ? {
              code: outcome.terminal.failure.error.code,
              commitUnknown: outcome.terminal.commitUnknown === true,
            }
          : { value: outcome.value }
      } finally {
        command.active = false
      }
    }
    const value =
      mode === "start"
        ? await inStartTransaction(
            { database: state.database, log: state.log },
            body
          )
        : await inTransaction(
            state,
            mode,
            { claims: NO_CLAIMS, role: "simetra_command" },
            body
          )
    return { value }
  } catch (error) {
    if (error instanceof CommandFailure) {
      return { code: error.error.code, commitUnknown: false }
    }
    return { threw: String(error) }
  }
}

const BUDGET_MS = 60_000
// Залишок 20 с — нижче за стелю оператора 30 с: перед наступним оператором
// (чи `COMMIT`) іде нижча межа (`prelude`).
const PARTIAL_MS = 40_000
const noop = () => undefined
/** Вичерпати всі мікрозадачі: оболонка доходить до наступного чекання порту. */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))
const schedulerOf = (seed: number) =>
  fc.sample(fc.scheduler(), { seed, numRuns: 1 })[0]!

async function runOnce(e: Eager, lazy: Lazy): Promise<Observed> {
  const scheduler = schedulerOf(e.seed)
  const consulted = new Set<LazyDim>()
  const read = <K extends LazyDim>(dim: K): Lazy[K] => {
    consulted.add(dim)
    return lazy[dim]
  }
  const failure = (kind: Kind): Answer =>
    kind === "ok" ? {} : { error: ERRORS[kind] }

  const db = fakeDatabase({
    query: () => undefined,
    connect: () =>
      e.site === "connect"
        ? (failure(read("kind")) as { error: unknown })
        : undefined,
  })
  const answers: Record<number, string> = {}
  const texts: Record<number, string> = {}
  const unanswered: Record<number, number> = {}
  const callTick: Record<number, number> = {}
  const answerTick: Record<number, number> = {}
  let tick = 0
  let exitTick: number | undefined
  const arrivals = new Map<string, () => void>()
  const arrived = (label: string) =>
    new Promise<void>((resolve) => arrivals.set(label, resolve))

  const answerOf = (label: string): Answer => {
    if (label === "COMMIT") {
      const commit = read("commit")
      if (commit === "tag-COMMIT") return {}
      if (commit === "tag-ROLLBACK") return { command: "ROLLBACK" }
      return failure(commit)
    }
    if (label === "ROLLBACK") {
      const rollback = read("rollback")
      if (rollback === "tag-ROLLBACK") return {}
      if (rollback === "tag-other") return { command: "COMMIT" }
      return { error: ERRORS.lost }
    }
    const subject =
      e.site === "body"
        ? label === "x"
        : e.site === "begin"
          ? label.startsWith("BEGIN")
          : e.site === "setup" && (label === "claims" || label === "read-setup")
    return subject ? failure(read("kind")) : {}
  }

  // Обгортка клієнта фейку: відповідь кожного оператора — завдання
  // планувальника; звільнення може кинути.
  const database = {
    async connect() {
      const client = await db.database.connect()
      return {
        query(text: string, params?: readonly (string | null)[]) {
          const index = db.calls.length
          const promise = client.query(text, params)
          const entry = db.pending.at(-1)!
          const label = labelOf(text)
          texts[index] = text
          unanswered[index] = db.pending.length - 1
          callTick[index] = tick++
          const answer = answerOf(label)
          answers[index] =
            "error" in answer
              ? `throw:${Object.entries(ERRORS).find(([, v]) => v === answer.error)![0]}`
              : `tag:${answer.command ?? text.split(" ")[0]}`
          arrivals.get(label)?.()
          void scheduler.schedule(Promise.resolve(), label).then(() => {
            answerTick[index] = tick++
            entry.answer(answer)
          })
          return promise
        },
        release(destroy?: boolean) {
          unanswered[db.calls.length] = db.pending.length
          callTick[db.calls.length] = tick++
          client.release(destroy)
          if (read("releaseThrows")) throw RELEASE_ERROR
        },
      }
    },
  }
  const log: LogEntry[] = []
  const state = {
    database,
    catalog,
    log: (entry: LogEntry) => {
      log.push(entry)
      if (read("hostLog")) {
        try {
          rejectNested()
        } catch {
          // хост перехопив відмову виклику рантайму
        }
      }
    },
    readTimeout: 15_000,
    readBudgetMs: 15_000,
    budgetMs: BUDGET_MS,
    lockTimeoutMs: 5_000,
    maxAttempts: 1,
    signalMergeThreshold: 1_000,
  } as unknown as RuntimeState

  const posts: Post[] = []
  let exited = false
  let bodyExit: number | undefined
  let result: Result | undefined
  const post = (what: string) =>
    posts.push({
      what,
      at: db.calls.length,
      tick: tick++,
      afterExit: exited,
      afterShell: result !== undefined,
    })

  const body = async (handle: Handle): Promise<string> => {
    const send = (name: "x" | "y") => {
      post(name)
      return handle.send(STATEMENTS[name])
    }
    // Тіло чекає, доки оператор дійде до порту (чи відмовить без порту):
    // так стан на виході — саме той, що названо виміром.
    const atPort = (name: "x" | "y", sent: Promise<unknown>) =>
      Promise.race([arrived(name), sent.then(noop, noop)])
    if (e.mode === "write-attach") {
      // Форма тіла `attachFile`: роль сховища лише на оператор вкладення.
      await handle.asRole("files")
      await handle.send(STATEMENTS.attach)
      await handle.asRole("command")
    }
    switch (e.state) {
      case "none":
        break
      case "done":
        await send("x").catch(noop)
        break
      case "in-flight": {
        const x = send("x")
        x.catch(noop)
        await atPort("x", x)
        break
      }
      case "queued": {
        const y = send("y")
        y.catch(noop)
        send("x").catch(noop)
        await atPort("y", y)
        break
      }
      case "late": {
        const y = send("y")
        y.catch(noop)
        await atPort("y", y)
        break
      }
      case "then": {
        const y = send("y")
        y.then(() => send("x")).catch(noop)
        await atPort("y", y)
        break
      }
    }
    if (e.clock === "exhausted") vi.advanceTimersByTime(BUDGET_MS)
    if (e.clock === "partial") vi.advanceTimersByTime(PARTIAL_MS)
    bodyExit = db.calls.length
    exitTick = tick++
    exited = true
    if (e.state === "late") {
      // Збережена ручка діє пізніше — коли саме, вирішує планувальник.
      void scheduler.schedule(Promise.resolve(), "late").then(() => {
        post(`late:${e.late}`)
        switch (e.late) {
          case "send":
            handle.send(STATEMENTS.x).catch(noop)
            break
          case "asRole":
            handle.asRole("files").catch(noop)
            break
          case "abort":
            try {
              handle.abort!(LATE_FAILURE)
            } catch {
              // відмова ручки — назовні тіла вже нікому
            }
            break
          case "close":
            try {
              handle.close!(LATE_FAILURE)
            } catch {
              // те саме
            }
            break
        }
      })
    }
    switch (e.exit) {
      case "returned":
        return "value"
      case "threw-failure":
        throw bodyFailure()
      case "threw-other":
        throw BODY_ERROR
      case "abort":
        return handle.abort!(ABORT_FAILURE)
    }
  }

  let shellExit: number | undefined
  const outcome = enter(e.mode, state, body).then((r) => {
    shellExit = db.calls.length
    result = r
  })
  void outcome
  // Ведення планувальника: мікрозадачі до спокою, тоді одна відповідь.
  let stuck = false
  for (;;) {
    await flush()
    if (result !== undefined) break
    if (scheduler.count() === 0) {
      stuck = true
      break
    }
    await scheduler.waitNext(1)
  }
  // Пізні дії й відповіді після виходу оболонки — теж до кінця.
  while (scheduler.count() > 0) {
    await scheduler.waitNext(1)
    await flush()
  }
  return {
    calls: db.calls.map(labelOfCall),
    answers,
    texts,
    unanswered,
    posts,
    callTick,
    answerTick,
    exitTick,
    bodyExit,
    shellExit,
    result,
    stuck,
    log,
    consulted,
  }
}

// --- модель: вирок Р-368-10 -------------------------------------------------

type Row = "В1" | "В2" | "В3" | "В4" | "В5" | "В6" | "В7" | "В8" | "В9"

interface Expected {
  row: Row
  result: { value: unknown } | { code: string; commitUnknown: boolean }
  calls: string[]
  /**
   * Нижча межа (`prelude`) перед кроком кінця з цим індексом — може бути, а
   * може й ні: послідовність Р-368-10 не каже, чи крок 3 (прелюдія) іде,
   * коли пам'ять чи ознака вже вирішили відмову.
   */
  optionalPreludeAt?: number
  /** Записи журналу, яких вирок вимагає. */
  logs: unknown[]
}

/** Журнал порту збігається з вироком (з необов'язковою прелюдією). */
function sameCalls(o: Observed, x: Expected): boolean {
  const actual = o.calls.join(" ")
  if (actual === x.calls.join(" ")) return true
  if (x.optionalPreludeAt === undefined) return false
  const withPrelude = [...x.calls]
  withPrelude.splice(x.optionalPreludeAt, 0, "prelude")
  return actual === withPrelude.join(" ")
}

const BEGIN: Record<Mode, string> = {
  write: "BEGIN ISOLATION LEVEL READ COMMITTED",
  "write-attach": "BEGIN ISOLATION LEVEL READ COMMITTED",
  read: "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY",
  snapshot: "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
  start: "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY",
}
const SETUP: Record<Mode, string[]> = {
  write: ["claims", "role:simetra_command"],
  "write-attach": ["claims", "role:simetra_command"],
  read: ["read-setup"],
  snapshot: ["read-setup"],
  start: [],
}

/** Відмова оператора до `COMMIT` (§6.5 «Утрата з'єднання», §6.10). */
function refusalOf(kind: Exclude<Kind, "ok">): {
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
const CLOSED_ON_COMMIT: ReadonlySet<CommitAnswer> = new Set([
  "lost",
  "no-sqlstate",
  "25P03",
])

/**
 * Пізня дія тіла (після виходу) — до межі `COMMIT`: поставлена раніше, ніж
 * оболонка зробила перший крок кінця (`COMMIT`, `ROLLBACK` чи звільнення).
 * Межа — синхронна точка, тож пізня дія, окреме завдання, між нею й `COMMIT`
 * не потрапить.
 */
function lateBeforeBoundary(o: Observed): boolean {
  const late = o.posts.find((p) => p.afterExit)
  if (late === undefined) return false
  const end = o.calls.findIndex(
    (c, i) =>
      i >= (o.bodyExit ?? 0) &&
      (c === "COMMIT" || c === "ROLLBACK" || c === "release" || c === "destroy")
  )
  return end === -1 || late.at <= end
}

function model(e: Eager, lazy: Lazy, o: Observed): Expected {
  const calls = ["connect"]
  const logs: unknown[] = []
  if (lazy.releaseThrows && e.site !== "connect") logs.push(RELEASE_ERROR)
  // `write` з частково витраченим бюджетом: перед першим оператором після
  // виходу тіла (чи перед `COMMIT`) — нижча межа.
  const lowered = isWrite(e.mode) && e.clock === "partial"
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
  const end = (row: Row, code: string) => {
    if (lowered && e.exit === "returned" && !preludeSent) {
      optionalPreludeAt = calls.length
    }
    if (destroy) calls.push("destroy")
    else rollback()
    return fail(row, code)
  }

  if (e.site === "connect") {
    return fail("В1", "command.unavailable")
  }
  calls.push(BEGIN[e.mode])
  const kind = lazy.kind
  if (e.site === "begin" && kind !== "ok") {
    record(refusalOf(kind))
    return end("В1", memory!)
  }
  // `start` без налаштувань: клітинка «відмова налаштування» — тіло без відмови.
  const setup = SETUP[e.mode]
  if (setup.length > 0) {
    calls.push(setup[0]!)
    if (e.site === "setup" && kind !== "ok") {
      record(refusalOf(kind))
      return end("В1", memory!)
    }
    calls.push(...setup.slice(1))
  }
  if (e.mode === "write-attach") {
    calls.push("role:simetra_files", "attach", "role:simetra_command")
  }
  const xFails = e.site === "body" && kind !== "ok"
  const abort = { code: ABORT_FAILURE.code, destroy: false }
  const returned = e.exit === "returned"
  const xAnswer = () => {
    calls.push("x")
    if (xFails) record(refusalOf(kind as Exclude<Kind, "ok">))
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
      if (xFails) record(refusalOf(kind as Exclude<Kind, "ok">))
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
          if (lowered) {
            calls.push("prelude")
            preludeSent = true
          }
          xAnswer()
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
  if (e.exit === "threw-failure") return end("В3", BODY_FAILURE.code)
  if (e.exit === "threw-other") {
    logs.push(BODY_ERROR)
    return end("В3", "command.internal")
  }
  if ((e.state === "late" || e.state === "then") && lateBeforeBoundary(o)) {
    return end("В4", "command.internal")
  }
  if (isWrite(e.mode) && e.clock === "exhausted") {
    return end("В5", "command.timeout")
  }
  if (lowered && !preludeSent) calls.push("prelude")
  calls.push("COMMIT")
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

// --- властивості над журналом ------------------------------------------------

type Property =
  "I-368-11" | "I-368-12" | "I-368-13" | "I-368-14" | "I-368-15" | "verdict"

const DESTROY_ANSWERS = new Set([
  "throw:no-sqlstate",
  "throw:lost",
  "throw:25P03",
  "throw:25P04",
])
const SET_CONFIG = /set_config\((?:'[^']*'|[^'()])*\)/g
const SHELL_END = new Set(["COMMIT", "ROLLBACK", "prelude"])
const isValue = (r: Result | undefined) => r !== undefined && "value" in r

function check(e: Eager, lazy: Lazy, o: Observed, x: Expected) {
  const found: { property: Property; detail: string }[] = []
  const flag = (property: Property, detail: string) =>
    found.push({ property, detail })
  const queries = o.calls
    .map((label, index) => ({ label, index, answer: o.answers[index] }))
    .filter((c) => c.answer !== undefined)
  const releases = o.calls.flatMap((c, i) =>
    c === "release" || c === "destroy" ? [i] : []
  )

  // І-368-11: з'єднання невідомого стану не повертається в пул.
  if (e.site !== "connect") {
    // Відмова з SQLSTATE (і на `COMMIT`) стан з'єднання не робить невідомим:
    // його доводить наступний тег `ROLLBACK`.
    const unknown = queries.some(
      ({ label, answer }) =>
        DESTROY_ANSWERS.has(answer!) ||
        (label === "COMMIT" && answer === "tag:ROLLBACK") ||
        (label === "ROLLBACK" && answer !== "tag:ROLLBACK")
    )
    if (releases.length !== 1) {
      flag("I-368-11", `release called ${releases.length} times`)
    }
    for (const i of releases) {
      if (o.calls[i] !== "release") continue
      if (unknown) flag("I-368-11", "connection of unknown state pooled")
      if (o.unanswered[i]! > 0) {
        flag("I-368-11", "pooled with a statement still unanswered")
      }
      const previous = queries.filter((q) => q.index < i).at(-1)
      const proven =
        previous !== undefined &&
        ((previous.label === "ROLLBACK" &&
          previous.answer === "tag:ROLLBACK") ||
          (previous.label === "COMMIT" && previous.answer === "tag:COMMIT"))
      if (!proven) {
        flag("I-368-11", "pooled without a ROLLBACK or COMMIT tag right before")
      }
    }
  }

  // І-368-12: кожне налаштування оболонки — до кінця транзакції
  // (`set_config(…, true)`, `SET LOCAL`), жодного сесійного `SET`.
  for (const text of Object.values(o.texts)) {
    for (const call of text.match(SET_CONFIG) ?? []) {
      if (!/,\s*true\)$/.test(call))
        flag("I-368-12", `session setting: ${call}`)
    }
    if (/^SET\s/i.test(text) && !/^SET\s+LOCAL\s/i.test(text)) {
      flag("I-368-12", `session SET: ${text}`)
    }
  }

  // І-368-13: `write` — значення лише після тегу `COMMIT`; `commitUnknown`
  // — лише коли `COMMIT` надіслано, а відповідь невідома.
  if (isWrite(e.mode) && o.result !== undefined) {
    const commit = queries.find((q) => q.label === "COMMIT")
    if (isValue(o.result) && commit?.answer !== "tag:COMMIT") {
      flag("I-368-13", "value without a COMMIT tag")
    }
    if ("code" in o.result && o.result.commitUnknown) {
      const closed = commit !== undefined && DESTROY_ANSWERS.has(commit.answer!)
      if (!closed)
        flag(
          "I-368-13",
          "commitUnknown without a COMMIT whose outcome is unknown"
        )
    }
  }

  // І-368-14: значення ніколи після відмови оператора, що дійшов до порту.
  if (isValue(o.result)) {
    const refused = queries.find(
      (q) =>
        q.label !== "COMMIT" &&
        q.label !== "ROLLBACK" &&
        q.answer!.startsWith("throw:")
    )
    if (refused !== undefined) {
      flag(
        "I-368-14",
        `value after ${refused.label} refused (${refused.answer})`
      )
    }
  }

  // І-368-15: після виходу оболонки — жодного оператора; після виходу тіла —
  // лише поставлені до виходу, коли тіло повернулось.
  const after = (from: number | undefined) =>
    from === undefined ? [] : queries.filter((q) => q.index >= from)
  for (const q of after(o.shellExit)) {
    flag("I-368-15", `${q.label} reached the port after the shell exited`)
  }
  const released = releases[0]
  if (released !== undefined) {
    for (const q of queries.filter((q) => q.index > released)) {
      flag("I-368-15", `${q.label} reached the port after release`)
    }
  }
  for (const q of after(o.bodyExit)) {
    if (SHELL_END.has(q.label)) continue
    const posted = o.posts.find((p) => p.what === q.label)
    const allowed =
      e.exit === "returned" && posted !== undefined && !posted.afterExit
    if (!allowed) {
      flag("I-368-15", `${q.label} reached the port after the body exited`)
    }
  }

  // Вирок Р-368-10: результат, послідовність порту, обов'язкові записи журналу.
  if (o.stuck) flag("verdict", "the shell never settled")
  // Одна послідовна черга й злив до долі з'єднання (кроки 2, 6).
  for (const [index, count] of Object.entries(o.unanswered)) {
    if (count > 0) {
      flag(
        "verdict",
        `${o.calls[+index]} while ${count} statement(s) unanswered`
      )
    }
  }
  if (JSON.stringify(o.result) !== JSON.stringify(x.result)) {
    flag(
      "verdict",
      `result ${JSON.stringify(o.result)}, expected ${JSON.stringify(x.result)} (${x.row})`
    )
  }
  if (!sameCalls(o, x)) {
    flag(
      "verdict",
      `port [${o.calls.join(", ")}], expected [${x.calls.join(", ")}] (${x.row})`
    )
  }
  for (const entry of x.logs) {
    const logged = o.log.some(
      (l) =>
        l.kind === "database" && fc.stringify(l.error) === fc.stringify(entry)
    )
    if (!logged) flag("verdict", `log lacks ${fc.stringify(entry)} (${x.row})`)
  }
  return found
}

// --- перебір -----------------------------------------------------------------

/**
 * Клас червоних комбінацій на `fc3a34bb9` (звіт задачі 9): перший збіг за
 * порядком переліку. Ознаки — виміри комбінації й, де клас залежить від
 * порядку чи має одну відому форму, спостереження: клас не накриває жодного
 * зеленого прогону (окремий тест), тож новий дефект у тій самій комбінації
 * лишається видимим, поки форма його відхилення інша. Тест класу —
 * `it.fails`: він червоніє, щойно клас стане зеленим, і тоді стає звичайним `it`.
 */
interface RedClass {
  id: string
  covers(e: Eager, lazy: Lazy, o: Observed, x: Expected): boolean
}
const codeOf = (o: Observed) =>
  o.result !== undefined && "code" in o.result ? o.result.code : undefined
/** Відхилення лише в коді результату: порт і решта — як за вироком. */
const onlyCode = (o: Observed, x: Expected, code: string) =>
  codeOf(o) === code && sameCalls(o, x)
const lateSend = (e: Eager) =>
  e.state === "late" && (e.late === "send" || e.late === "asRole")
const DESTROY_KINDS: ReadonlySet<Kind> = new Set([
  "no-sqlstate",
  "lost",
  "25P03",
  "25P04",
])
const RED_CLASSES: readonly RedClass[] = [
  // Питання П1 до В1: відмова `connect()` з SQLSTATE — мапер чи `command.unavailable`.
  {
    id: "open: connect refused with a SQLSTATE",
    covers: (e, lazy, o) =>
      e.site === "connect" &&
      ["sqlstate", "25P03", "25P04"].includes(lazy.kind) &&
      o.calls.join(" ") === "connect",
  },
  // П3: пізня дія ручки, що не оператор (`abort`, `close`), до межі — її код
  // займає пам'ять замість ознаки «тіло лишило роботу».
  {
    id: "late abort/close of a closed handle",
    covers: (e, _lazy, o, x) =>
      e.state === "late" &&
      (e.late === "abort" || e.late === "close") &&
      e.exit === "returned" &&
      lateBeforeBoundary(o) &&
      onlyCode(o, x, LATE_FAILURE.code),
  },
  // П2: порядок В4/В5 — ознака «тіло лишило роботу» і вичерпаний бюджет.
  {
    id: "left-work flag vs exhausted budget",
    covers: (e, _lazy, o, x) =>
      isWrite(e.mode) &&
      e.clock === "exhausted" &&
      e.exit === "returned" &&
      (e.state === "then" || lateSend(e)) &&
      lateBeforeBoundary(o) &&
      onlyCode(o, x, "command.timeout"),
  },
  {
    id: "A1: operator through .then",
    covers: (e) =>
      e.state === "then" && (e.exit === "returned" || !isWrite(e.mode)),
  },
  {
    id: "A2: late send after a throwing body",
    covers: (e) => lateSend(e) && e.exit !== "returned" && !isWrite(e.mode),
  },
  {
    id: "(12): late send after a returned body",
    covers: (e, _lazy, o) =>
      lateSend(e) && e.exit === "returned" && lateBeforeBoundary(o),
  },
  {
    id: "write: body exception recorded before the drain",
    covers: (e, lazy) =>
      isWrite(e.mode) &&
      e.exit.startsWith("threw") &&
      e.state === "in-flight" &&
      lazy.kind !== "ok" &&
      // Та сама відмова, що й виняток тіла (`command.internal`, без знищення).
      !(e.exit === "threw-other" && lazy.kind === "sqlstate"),
  },
  {
    id: "write: destroy flag lost after the first refusal",
    covers: (e, lazy) =>
      isWrite(e.mode) &&
      e.exit === "abort" &&
      e.state === "in-flight" &&
      DESTROY_KINDS.has(lazy.kind),
  },
  {
    id: "read: queued operator runs after a throwing body",
    covers: (e) =>
      !isWrite(e.mode) && e.exit.startsWith("threw") && e.state === "queued",
  },
  {
    id: "(14): host log calls the runtime",
    covers: (e, lazy, o) =>
      isWrite(e.mode) && lazy.hostLog && codeOf(o) === "command.nested",
  },
]
const classOf = (e: Eager, lazy: Lazy, o: Observed, x: Expected) =>
  RED_CLASSES.find((c) => c.covers(e, lazy, o, x))?.id

interface Red {
  property: Property
  detail: string
  e: Eager
  lazy: Lazy
  row: Row
  redClass: string | undefined
}

const eagerCombos = (): Eager[] => {
  const out: Eager[] = []
  for (const mode of MODES) {
    for (const site of ["connect", "begin", "setup"] as const) {
      out.push({
        mode,
        site,
        exit: "returned",
        state: "none",
        late: undefined,
        clock: "in-budget",
        seed: 1,
      })
    }
    for (const exit of exitsOf(mode)) {
      for (const state of STATES) {
        const lates = state === "late" ? lateMethodsOf(mode) : [undefined]
        for (const late of lates) {
          for (const clock of clocksOf(mode)) {
            for (const seed of seedsOf(state)) {
              out.push({ mode, site: "body", exit, state, late, clock, seed })
            }
          }
        }
      }
    }
  }
  return out
}

/**
 * Перебір відповідей, які прогін справді читав: відповідь, якої порт не
 * питав, прогону не змінює (фейк і планувальник детерміновані), тож її
 * варіанти — та сама клітинка. Кожне розгалуження фіксує попередні виміри
 * вузла на типових значеннях: кожне призначення — рівно один прогін.
 */
async function explore(
  e: Eager,
  fixed: Partial<Lazy>,
  visit: (lazy: Lazy, o: Observed) => void
) {
  const lazy = {
    ...(Object.fromEntries(
      LAZY_DIMS.map((d) => [d, lazyValues(e, d)[0]])
    ) as unknown as Lazy),
    ...fixed,
  }
  const o = await runOnce(e, lazy)
  visit(lazy, o)
  const open = LAZY_DIMS.filter((d) => !(d in fixed) && o.consulted.has(d))
  for (let i = 0; i < open.length; i++) {
    const dim = open[i]!
    const prefix = Object.fromEntries(open.slice(0, i).map((d) => [d, lazy[d]]))
    for (const value of lazyValues(e, dim).slice(1)) {
      await explore(e, { ...fixed, ...prefix, [dim]: value }, visit)
    }
  }
}

interface Run {
  e: Eager
  lazy: Lazy
  o: Observed
  x: Expected
}

const reds: Red[] = []
const runs: Run[] = []

const describeRed = (r: Red) =>
  `${r.property} ${r.e.mode}/${r.e.exit}/${r.e.state}${r.e.late === undefined ? "" : `:${r.e.late}`}` +
  ` site=${r.e.site} kind=${r.lazy.kind} commit=${r.lazy.commit} rollback=${r.lazy.rollback}` +
  ` hostLog=${r.lazy.hostLog} release=${r.lazy.releaseThrows ? "throws" : "ok"}` +
  ` clock=${r.e.clock} seed=${r.e.seed}: ${r.detail}`

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["performance"] })
  for (const e of eagerCombos()) {
    await explore(e, {}, (lazy, o) => {
      const x = model(e, lazy, o)
      runs.push({ e, lazy, o, x })
      for (const red of check(e, lazy, o, x)) {
        reds.push({
          ...red,
          e,
          lazy,
          row: x.row,
          redClass: classOf(e, lazy, o, x),
        })
      }
    })
  }
  // Повний перелік червоних рядків для звіту: `ORACLE_REPORT=<файл>`.
  const report = process.env.ORACLE_REPORT
  if (report !== undefined) {
    const cells = eagerCombos().reduce(
      (sum, e) =>
        sum + LAZY_DIMS.reduce((n, d) => n * lazyValues(e, d).length, 1),
      0
    )
    writeFileSync(
      report,
      [
        `# ${runs.length} runs cover ${cells} cells of the product`,
        ...reds.map((r) => `${r.redClass ?? "-"} | ${describeRed(r)}`),
      ].join("\n")
    )
  }
}, 120_000)

afterAll(() => {
  vi.useRealTimers()
})

describe("the end of a transaction (Р-368-10): every combination of the product", () => {
  it("no combination is red outside the classes known on fc3a34bb9", () => {
    const outside = reds.filter((r) => r.redClass === undefined)
    expect(
      outside.slice(0, 30).map(describeRed),
      `${outside.length} red`
    ).toEqual([])
  })

  it("a red class covers no green run", () => {
    const red = new Set(reds.map((r) => r.lazy))
    const green = runs.filter(
      (r) => !red.has(r.lazy) && classOf(r.e, r.lazy, r.o, r.x) !== undefined
    )
    expect(
      green
        .slice(0, 20)
        .map(
          (r) =>
            `${classOf(r.e, r.lazy, r.o, r.x)}: ${JSON.stringify(r.e)} ${JSON.stringify(r.lazy)}`
        ),
      `${green.length} green`
    ).toEqual([])
  })

  // Червоні на базі класи: кожен має контрприклад; тест стане червоним, коли
  // клас позеленіє (тоді — звичайний `it`).
  it.fails.each(RED_CLASSES.map((c) => c.id))("red class: %s", (id) => {
    const red = reds.filter((r) => r.redClass === id)
    expect(red.slice(0, 10).map(describeRed), `${red.length} red`).toEqual([])
  })

  it("reachability: every verdict row, operator state and late timing is reached", () => {
    const reached = (what: string, runsOf: (r: Run) => boolean) =>
      expect(runs.some(runsOf), what).toBe(true)
    for (const row of [
      "В1",
      "В2",
      "В3",
      "В4",
      "В5",
      "В6",
      "В7",
      "В8",
      "В9",
    ] as const) {
      reached(row, (r) => r.x.row === row)
    }
    // Стан оператора — за шкалою подій журналу, а не за назвою виміру.
    const x = (r: Run) => r.o.calls.indexOf("x")
    const exit = (r: Run) => r.o.exitTick ?? Infinity
    const posted = (r: Run, what: string) =>
      r.o.posts.find((p) => p.what === what)
    const states: Record<OpState, (r: Run) => boolean> = {
      none: (r) =>
        r.e.site === "body" && r.o.exitTick !== undefined && !posted(r, "x"),
      done: (r) => x(r) >= 0 && r.o.answerTick[x(r)]! < exit(r),
      "in-flight": (r) =>
        x(r) >= 0 &&
        r.o.callTick[x(r)]! < exit(r) &&
        r.o.answerTick[x(r)]! > exit(r),
      queued: (r) =>
        posted(r, "x")?.afterExit === false && r.o.callTick[x(r)]! > exit(r),
      late: (r) => r.o.posts.some((p) => p.what.startsWith("late:")),
      then: (r) => posted(r, "x")?.afterExit === true,
    }
    for (const state of STATES) {
      reached(
        `operator state ${state}`,
        (r) => r.e.state === state && states[state](r)
      )
    }
    reached(
      "a lower statement timeout before the next statement or COMMIT",
      (r) => r.o.calls.includes("prelude")
    )
    for (const mode of MODES) {
      for (const late of lateMethodsOf(mode)) {
        const lateRuns = (r: Run) =>
          r.e.mode === mode && r.e.late === late && r.e.exit === "returned"
        reached(
          `${mode} late ${late} before the boundary`,
          (r) => lateRuns(r) && lateBeforeBoundary(r.o)
        )
        reached(
          `${mode} late ${late} after the boundary`,
          (r) => lateRuns(r) && !lateBeforeBoundary(r.o)
        )
      }
      reached(
        `${mode}: a late action after the shell exited`,
        (r) => r.e.mode === mode && r.o.posts.some((p) => p.afterShell)
      )
    }
    // Кожна відповідь порту справді прозвучала.
    const bodyCombo = { site: "body" } as Eager
    for (const dim of LAZY_DIMS) {
      for (const value of lazyValues(bodyCombo, dim)) {
        reached(
          `${dim}=${String(value)} answered`,
          (r) => r.lazy[dim] === value && r.o.consulted.has(dim)
        )
      }
    }
  })

  it("a run replays exactly: the fake and the scheduler are deterministic", async () => {
    for (const run of runs.filter((_, i) => i % 997 === 0)) {
      const again = await runOnce(run.e, run.lazy)
      expect([again.calls, again.result, again.posts]).toEqual([
        run.o.calls,
        run.o.result,
        run.o.posts,
      ])
    }
  })
})
