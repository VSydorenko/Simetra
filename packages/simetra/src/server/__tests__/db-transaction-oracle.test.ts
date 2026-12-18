import fc from "fast-check"
import { CommandFailure, type CommandError } from "simetra/model"
import { createHash } from "node:crypto"
import { writeFileSync } from "node:fs"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { inStartTransaction, inTransaction } from "../db-transaction"
import { rejectNested } from "../hook-context"
import { NO_CLAIMS, type LogEntry, type RuntimeState } from "../transaction"
import { fakeDatabase, type Answer, type Call } from "./fake-database"
import {
  BODY_CODES,
  BODY_ERROR,
  ERRORS,
  RELEASE_ERROR,
  SHELL_ENTRY,
  SHELL_ENTRY_PREFIX,
  isWrite,
  refusalOf,
  verdict,
  type Clock,
  type CommitAnswer,
  type Eager,
  type Exit,
  type Expected,
  type Kind,
  type LateMethod,
  type Lazy,
  type Mode,
  type OpState,
  type RollbackAnswer,
  type Row,
} from "./db-transaction-oracle-model"
import { catalog } from "./fixtures"

/**
 * Вичерпний оракул кінця транзакції оболонки (план #368, задачі 9, 9b). Модель —
 * вирок Р-368-10 (`db-transaction-oracle-model.ts`, без імпорту з `src`);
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
  "25P04",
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
  "queued-prelude",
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
// `start` бюджету не має зовсім.
const clocksOf = (mode: Mode): readonly Clock[] =>
  mode === "start" ? ["in-budget"] : ["in-budget", "partial", "exhausted"]
/**
 * Вичерпаний бюджет читання (П6) — там, де `BudgetExpired` бачить тіло
 * (`done`) чи злив (`queued`), і там, де бюджет після виходу не питають
 * (`none`, `in-flight`): значення стоїть, ці рядки тримають переписування
 * пам'яті черги (рішення архітекторки (д)). Пізня дія — закрита ручка, яка
 * відмовляє раніше за бюджет.
 */
const clockApplies = (mode: Mode, clock: Clock, state: OpState) =>
  isWrite(mode) ||
  clock !== "exhausted" ||
  state === "done" ||
  state === "queued" ||
  state === "none" ||
  state === "in-flight"
/**
 * Вихід тіла (`abort` чи кидок) під час прелюдії оператора з черги — лише з
 * нижчою межею; тіло, що повернулось, тут нічого не додає до стану `queued`.
 */
const stateApplies = (_mode: Mode, exit: Exit, state: OpState, clock: Clock) =>
  state !== "queued-prelude" || (exit !== "returned" && clock === "partial")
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

const BODY_FAILURE: CommandError = { code: BODY_CODES.failure }
const ABORT_FAILURE: CommandError = { code: BODY_CODES.abort }
const LATE_FAILURE: CommandError = { code: BODY_CODES.late }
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
// Частково витрачений бюджет: `write` — залишок 20 с нижче за стелю
// оператора 30 с; читання — залишок 10 с нижче за стелю 15 с більш ніж на
// допуск 250 мс. Наступний оператор (у `write` — і `COMMIT`) іде після нижчої межі.
const partialMs = (mode: Mode) => (isWrite(mode) ? 40_000 : 5_000)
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
        : e.site === "prelude"
          ? label === "prelude"
          : e.site === "begin"
            ? label.startsWith("BEGIN")
            : e.site === "setup" &&
              (label === "claims" || label === "read-setup")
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

  const readExpired = !isWrite(e.mode) && e.clock === "exhausted"
  let exhausted = false
  const exhaust = () => {
    if (!exhausted) vi.advanceTimersByTime(BUDGET_MS)
    exhausted = true
  }
  let lowered = false
  const lower = () => {
    if (!lowered) vi.advanceTimersByTime(partialMs(e.mode))
    lowered = true
  }
  let rethrow: { refusal: unknown } | undefined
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
      case "done": {
        // Читання з вичерпаним бюджетом: час минає ще до `x`, тож `x`
        // відмовляє `BudgetExpired`; `threw-failure` кидає її далі.
        if (readExpired) exhaust()
        const refusal: unknown = await send("x").then(noop, (error) => error)
        if (readExpired && e.exit === "threw-failure") rethrow = { refusal }
        break
      }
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
      case "queued-prelude": {
        // Як `queued`, але тіло виходить, лише коли нижча межа перед `x`
        // уже в порту: бюджет зменшено, поки `y` чекав відповіді.
        const y = send("y")
        y.catch(noop)
        const x = send("x")
        x.catch(noop)
        await atPort("y", y)
        lower()
        await Promise.race([arrived("prelude"), x.then(noop, noop)])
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
    if (e.clock === "exhausted") exhaust()
    if (e.clock === "partial") lower()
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
        throw rethrow === undefined ? bodyFailure() : rethrow.refusal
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

// --- звірка з моделлю --------------------------------------------------------

const KNOWN_ERRORS: ReadonlySet<unknown> = new Set([
  ...Object.values(ERRORS),
  RELEASE_ERROR,
  BODY_ERROR,
])
const describeWanted = (wanted: unknown) =>
  wanted === SHELL_ENTRY ? "a shell entry" : fc.stringify(wanted)
const describeEntry = (entry: LogEntry) =>
  `${entry.kind === "database" ? "" : `${entry.kind}: `}${fc.stringify(entry.error)}`
/**
 * Журнал рантайму — той самий мультимножиною записів, що вимагає вирок:
 * бракує запису чи є зайвий — розбіжність (перша з них), інакше `undefined`.
 * Кожен запис вироку — вид `database`; запис оболонки — `Error` з початком
 * {@link SHELL_ENTRY_PREFIX}.
 */
function sameLog(o: Observed, x: Expected): string | undefined {
  const rest = [...o.log]
  const matches = ({ kind, error }: LogEntry, wanted: unknown) => {
    if (kind !== "database") return false
    if (wanted === SHELL_ENTRY) {
      return (
        error instanceof Error && error.message.startsWith(SHELL_ENTRY_PREFIX)
      )
    }
    if (wanted instanceof Error && !KNOWN_ERRORS.has(wanted)) {
      return error instanceof Error && error.message === wanted.message
    }
    return error === wanted
  }
  for (const wanted of x.logs) {
    const at = rest.findIndex((entry) => matches(entry, wanted))
    if (at === -1) return `log lacks ${describeWanted(wanted)}`
    rest.splice(at, 1)
  }
  return rest.length === 0
    ? undefined
    : `unexpected log entry ${describeEntry(rest[0]!)}`
}

/** Журнал порту — точно той, що за вироком. */
const sameCalls = (o: Observed, x: Expected) =>
  o.calls.join(" ") === x.calls.join(" ")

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

/**
 * Пізня дія тіла поставлена, коли нижча межа після виходу тіла вже пішла до
 * порту (індекс її виклику менший за довжину журналу на момент дії).
 */
function lateAfterPrelude(o: Observed): boolean {
  const late = o.posts.find((p) => p.afterExit)
  if (late === undefined) return false
  const prelude = o.calls.findIndex(
    (c, i) => i >= (o.bodyExit ?? 0) && c === "prelude"
  )
  return prelude !== -1 && prelude < late.at
}

function model(e: Eager, lazy: Lazy, o: Observed): Expected {
  return verdict(e, lazy, {
    lateActions: o.posts.filter((p) => p.afterExit).length,
    lateBeforeBoundary: lateBeforeBoundary(o),
    lateAfterPrelude: lateAfterPrelude(o),
  })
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
  const logMismatch = sameLog(o, x)
  if (logMismatch !== undefined) flag("verdict", `${logMismatch} (${x.row})`)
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
/**
 * Відхилення лише в журналі: бракує записів `entry`, яких вимагає журнал за
 * подією (П9, П10); результат, порт і решта журналу — як за вироком.
 */
const onlyMissing = (o: Observed, x: Expected, entry: unknown) =>
  sameLog(o, x) !== undefined &&
  JSON.stringify(o.result) === JSON.stringify(x.result) &&
  sameCalls(o, x) &&
  sameLog(o, { ...x, logs: x.logs.filter((l) => l !== entry) }) === undefined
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
  // П3, рядок (16): пізня дія ручки, що не оператор (`abort`, `close`), до
  // межі — її код займає пам'ять замість ознаки «тіло лишило роботу».
  {
    id: "(16): late abort/close before the boundary takes the memory",
    covers: (e, _lazy, o, x) =>
      e.state === "late" &&
      (e.late === "abort" || e.late === "close") &&
      e.exit === "returned" &&
      lateBeforeBoundary(o) &&
      onlyCode(o, x, LATE_FAILURE.code),
  },
  // П3 і ознака знищення разом: пізня дія ручки встала, поки нижча межа
  // перед `COMMIT` чекала відповіді, а та відмовила класом знищення — код
  // пізньої дії займає пам'ять, і відмова прелюдії вже не знищує з'єднання.
  {
    id: "(16) and (15): late abort/close during the COMMIT prelude, destroy flag lost",
    covers: (e, _lazy, o, x) =>
      e.state === "late" &&
      (e.late === "abort" || e.late === "close") &&
      e.exit === "returned" &&
      e.site === "prelude" &&
      lateAfterPrelude(o) &&
      codeOf(o) === LATE_FAILURE.code &&
      x.calls.at(-1) === "destroy" &&
      o.calls.slice(0, x.calls.length - 1).join(" ") ===
        x.calls.slice(0, -1).join(" ") &&
      o.calls[x.calls.length - 1] === "ROLLBACK",
  },
  // П9: дія тіла після виходу відмовляє із записом у журнал, коли тіло не
  // кинуло; база не пише.
  {
    id: "journal by event (П9): late action refused without an entry",
    covers: (e, _lazy, o, x) =>
      (e.state === "late" || e.state === "then") &&
      onlyMissing(o, x, SHELL_ENTRY),
  },
  // П10: виняток тіла, що не `CommandFailure`, — запис і тоді, коли пам'ять
  // уже вирішила відмову (В2); база пише його лише без записаної відмови.
  {
    id: "journal by event (П10): body exception not logged after a recorded refusal",
    covers: (e, _lazy, o, x) =>
      e.exit === "threw-other" &&
      x.row === "В2" &&
      onlyMissing(o, x, BODY_ERROR),
  },
  {
    id: "A1 (12): operator through .then",
    covers: (e) =>
      e.state === "then" && (e.exit === "returned" || !isWrite(e.mode)),
  },
  {
    id: "A2 (13): late send after a throwing body",
    covers: (e) => lateSend(e) && e.exit !== "returned" && !isWrite(e.mode),
  },
  {
    id: "(12): late send after a returned body",
    covers: (e, _lazy, o) =>
      lateSend(e) && e.exit === "returned" && lateBeforeBoundary(o),
  },
  // Відхилення — у результаті чи порту: виняток `threw-other` і відмова
  // `53200` мають той самий код без знищення, тож там клас зелений.
  {
    id: "(18) and (15): write, body exception recorded before the drain",
    covers: (e, lazy, o, x) =>
      isWrite(e.mode) &&
      e.exit.startsWith("threw") &&
      // Відмова настає після кидка тіла: `x` у польоті чи нижча межа `x` з
      // черги (рішення (б): прелюдія — оператор оболонки, її відповідь чекаємо).
      ((e.state === "in-flight" && e.site === "body") ||
        (e.state === "queued-prelude" && e.site === "prelude")) &&
      lazy.kind !== "ok" &&
      (JSON.stringify(o.result) !== JSON.stringify(x.result) ||
        !sameCalls(o, x)),
  },
  {
    id: "(15): write, destroy flag lost after the first refusal",
    covers: (e, lazy) =>
      isWrite(e.mode) &&
      e.exit === "abort" &&
      // Відмова класу знищення настає після `abort`: `x` у польоті чи
      // нижча межа `x` з черги.
      ((e.state === "in-flight" && e.site === "body") ||
        (e.state === "queued-prelude" && e.site === "prelude")) &&
      DESTROY_KINDS.has(lazy.kind),
  },
  {
    id: "(17): read, queued operator runs after a throwing body",
    // `x` (чи його нижча межа) справді пішов до порту після виходу тіла: з
    // вичерпаним бюджетом він відмовляє `BudgetExpired` без порту, і клас зелений.
    covers: (e, _lazy, o) =>
      !isWrite(e.mode) &&
      e.exit.startsWith("threw") &&
      (e.state === "queued" || e.state === "queued-prelude") &&
      o.calls.slice(o.bodyExit).some((c) => c === "x" || c === "prelude"),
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
            if (!clockApplies(mode, clock, state)) continue
            if (!stateApplies(mode, exit, state, clock)) continue
            for (const seed of seedsOf(state)) {
              out.push({ mode, site: "body", exit, state, late, clock, seed })
              // Відмова самої нижчої межі — лише там, де вона йде.
              if (clock === "partial") {
                out.push({
                  mode,
                  site: "prelude",
                  exit,
                  state,
                  late,
                  clock,
                  seed,
                })
              }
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

/** Відбиток червоних рядків класу (комірка, властивість, розбіжність). */
const pinOf = (id: string) => {
  const lines = reds
    .filter((r) => r.redClass === id)
    .map(describeRed)
    .sort()
  return {
    lines: lines.length,
    digest: createHash("sha256")
      .update(lines.join("\n"))
      .digest("hex")
      .slice(0, 16),
  }
}

/**
 * Червоні рядки кожного класу на `fc3a34bb9`, закріплені відбитком: будь-який
 * новий чи зниклий рядок у класі змінює відбиток. Задача 11 оновлює запис
 * класу разом зі зміною коду, що його зачіпає.
 */
const RED_PINS: Record<string, { lines: number; digest: string }> = {
  "(16): late abort/close before the boundary takes the memory": {
    lines: 972,
    digest: "232331f8ea5bc788",
  },
  "(16) and (15): late abort/close during the COMMIT prelude, destroy flag lost":
    { lines: 840, digest: "4a0d238458828d10" },
  "journal by event (П9): late action refused without an entry": {
    lines: 5866,
    digest: "4cb519e592dfd13c",
  },
  "journal by event (П10): body exception not logged after a recorded refusal":
    { lines: 460, digest: "5da82d2127e974d6" },
  "A1 (12): operator through .then": {
    lines: 43960,
    digest: "038b7586470ddc78",
  },
  "A2 (13): late send after a throwing body": {
    lines: 36692,
    digest: "248e9b9b0c4a5375",
  },
  "(12): late send after a returned body": {
    lines: 11374,
    digest: "3edb83680ac20f21",
  },
  "(18) and (15): write, body exception recorded before the drain": {
    lines: 1680,
    digest: "86dab78da33f5474",
  },
  "(15): write, destroy flag lost after the first refusal": {
    lines: 448,
    digest: "b5b29cea470da4b0",
  },
  "(17): read, queued operator runs after a throwing body": {
    lines: 1864,
    digest: "2bb85a7ec7a218a5",
  },
  "(14): host log calls the runtime": {
    lines: 2504,
    digest: "956e2416343674a3",
  },
}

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
        ...RED_CLASSES.map(
          (c) =>
            `# pin ${JSON.stringify(c.id)}: ${JSON.stringify(pinOf(c.id))},`
        ),
        ...reds.map((r) => `${r.redClass ?? "-"} | ${describeRed(r)}`),
      ].join("\n")
    )
  }
  // Добуток — один прохід на файл (~7 с без навантаження): типові 10 с хука
  // vitest рівень `unit`, що йде паралельно, перевищив би без вади коду.
}, 60_000)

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

  it("every red class is pinned: its red lines are exactly those of fc3a34bb9", () => {
    expect(
      Object.fromEntries(RED_CLASSES.map((c) => [c.id, pinOf(c.id)]))
    ).toEqual(RED_PINS)
  })

  // Червоні на базі класи: кожен має контрприклад; тест стане червоним, коли
  // клас позеленіє (тоді — звичайний `it`).
  it.fails.each(RED_CLASSES.map((c) => c.id))("red class: %s", (id) => {
    const red = reds.filter((r) => r.redClass === id)
    expect(red.slice(0, 10).map(describeRed), `${red.length} red`).toEqual([])
  })

  // П5, рядок Р-368-7 (18): у `write` тіло кинуло, а оператор у польоті
  // відмовив — код оператора. У читанні це правило на базі вже діє.
  it("П5: read/threw-failure/in-flight kind=sqlstate is green on fc3a34bb9 with the operator's code", () => {
    const cell = runs.filter(
      (r) =>
        r.e.mode === "read" &&
        r.e.exit === "threw-failure" &&
        r.e.state === "in-flight" &&
        r.e.site === "body" &&
        r.lazy.kind === "sqlstate"
    )
    expect(cell.length).toBeGreaterThan(0)
    expect(reds.filter((r) => cell.some((c) => c.lazy === r.lazy))).toEqual([])
    for (const r of cell) {
      expect(r.o.result).toEqual({
        code: refusalOf("sqlstate").code,
        commitUnknown: false,
      })
    }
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
      // Поставлений до виходу, а на порт пішов після виходу й після відповіді `y`.
      queued: (r) =>
        posted(r, "x")?.afterExit === false &&
        r.o.callTick[x(r)]! > exit(r) &&
        r.o.callTick[x(r)]! > r.o.answerTick[r.o.calls.indexOf("y")]!,
      // Нижча межа `x` пішла до виходу тіла, а відповідь отримала після.
      "queued-prelude": (r) => {
        const at = r.o.calls.indexOf("prelude")
        return (
          posted(r, "x")?.afterExit === false &&
          at >= 0 &&
          r.o.callTick[at]! < exit(r) &&
          r.o.answerTick[at]! > exit(r)
        )
      },
      late: (r) =>
        r.o.posts.some((p) => p.what.startsWith("late:") && p.afterExit),
      then: (r) => posted(r, "x")?.afterExit === true,
    }
    for (const state of STATES) {
      reached(
        `operator state ${state}`,
        (r) => r.e.state === state && states[state](r)
      )
    }
    // Нижча межа справді дійшла до порту — у `write` і в читанні — і
    // справді відмовляла.
    const prelude = (r: Run) => r.o.calls.indexOf("prelude")
    for (const write of [true, false]) {
      reached(
        `a lower statement timeout at the port (write: ${write})`,
        (r) => isWrite(r.e.mode) === write && prelude(r) >= 0
      )
      reached(
        `a lower statement timeout refused (write: ${write})`,
        (r) =>
          isWrite(r.e.mode) === write &&
          prelude(r) >= 0 &&
          r.o.answers[prelude(r)]!.startsWith("throw:")
      )
    }
    // П7: пізня дія встала, поки нижча межа перед `COMMIT` чекала відповіді.
    reached(
      "a late action while the lower statement timeout before COMMIT awaits",
      (r) =>
        r.e.exit === "returned" &&
        lateAfterPrelude(r.o) &&
        lateBeforeBoundary(r.o)
    )
    // П6: вичерпаний бюджет читання — `x` не дійшов до порту, а значення
    // стоїть (тіло зловило `BudgetExpired` чи її бачив лише злив); тіло, що
    // кинуло її далі, — `command.timeout`.
    const readExpired = (r: Run, state: OpState, exit: Exit) =>
      !isWrite(r.e.mode) &&
      r.e.clock === "exhausted" &&
      r.e.state === state &&
      r.e.exit === exit &&
      !r.o.calls.includes("x")
    for (const state of ["done", "queued"] as const) {
      reached(
        `read budget expired before x (${state}): the value stands`,
        (r) => readExpired(r, state, "returned") && isValue(r.o.result)
      )
    }
    // Рішення (д): бюджет вичерпано, але після виходу його не питають —
    // `x` не було чи він уже в порту; значення стоїть.
    for (const state of ["none", "in-flight"] as const) {
      reached(
        `read budget expired, not asked after the exit (${state}): the value stands`,
        (r) =>
          !isWrite(r.e.mode) &&
          r.e.clock === "exhausted" &&
          r.e.state === state &&
          r.e.exit === "returned" &&
          r.o.calls.includes("x") === (state === "in-flight") &&
          isValue(r.o.result)
      )
    }
    // Рішення (б): тіло кинуло, поки прелюдія `x` з черги чекала відповіді.
    reached(
      "the body threw while the prelude of a queued operator awaits",
      (r) =>
        r.e.state === "queued-prelude" &&
        r.e.exit.startsWith("threw") &&
        r.o.calls.indexOf("prelude") >= 0 &&
        r.o.callTick[r.o.calls.indexOf("prelude")]! < (r.o.exitTick ?? 0)
    )
    reached(
      "read budget expired: the body rethrew BudgetExpired",
      (r) =>
        readExpired(r, "done", "threw-failure") &&
        codeOf(r.o) === "command.timeout"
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
