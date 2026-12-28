import fc from "fast-check"
import {
  CommandFailure,
  causeOf,
  diagnosticEventSchema,
  sqlstateOf,
  type CommandError,
  type DiagnosticRecord,
  type DiagnosticSink,
  type HookContext,
} from "simetra/model"
import { AsyncLocalStorage } from "node:async_hooks"
import { writeFileSync } from "node:fs"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import {
  inStartTransaction,
  inTransaction,
  valueOrThrow,
  type TransactionHandle,
} from "../db-transaction"
import { currentCall, inCall } from "../call-scope"
import { callHook, rejectNested, type HookPhase } from "../hook-context"
import { NO_CLAIMS, type RuntimeState } from "../transaction"
import { fakeDatabase, type Answer, type Call } from "./fake-database"
import {
  BODY_CODES,
  BODY_ERROR,
  ERRORS,
  HOOK_ENTRY,
  HOOK_ENTRY_MESSAGE,
  RELEASE_ERROR,
  RETRY_ERRORS,
  SHELL_ENTRY,
  isWrite,
  refusalOf,
  runsHooks,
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
  type Prior,
  type RollbackAnswer,
  type TransactionOutcome,
  type Row,
  type Wanted,
} from "./db-transaction-oracle-model"
import { catalog } from "./fixtures"
import { fixedRun } from "../../../test/property-run"

/**
 * Проба кадру команди: та сама `inCommand`, але її кадр видно й тесту —
 * приймач журналу мусить діяти поза ним.
 */
const frameProbe = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import("node:async_hooks")
  return new AsyncLocalStorage<{ command: { active: boolean } }>()
})
vi.mock("../hook-context", async (importOriginal) => {
  const original = await importOriginal<typeof import("../hook-context")>()
  return {
    ...original,
    inCommand: <T>(
      frame: Parameters<typeof original.inCommand>[0],
      work: () => Promise<T>
    ) => frameProbe.run(frame, () => original.inCommand(frame, work)),
  }
})
/** Чи діє зараз кадр активної команди (умова `rejectNested`). */
const inFrame = () => frameProbe.getStore()?.command.active === true

/**
 * Вичерпний оракул кінця транзакції оболонки. Модель — вирок
 * (`db-transaction-oracle-model.ts`, без імпорту з `src`); властивості —
 * інваріанти оболонки над журналом фейку порту.
 *
 * Дискретний добуток перебирає простий цикл; `fc.scheduler` вирішує лише
 * порядок відповідей порту й пізньої дії тіла. Кожна червона комбінація
 * збирається й групується за порушеною властивістю: `fc.assert` зупинився б
 * на першій. Відповідь, якої порт у прогоні не питав (відповідь `COMMIT`,
 * коли `COMMIT` не йшов), прогону не змінює: такі клітинки добутку
 * еквівалентні, і перебір їх не повторює (див. `explore`).
 *
 * Вхід — лише публічний, через один адаптер `enter`.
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
  "trial",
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
  "57P01",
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
  "done-late",
  "then",
]

/** Оператор, яким оболонка закінчує транзакцію, коли тіло повернулось. */
const endOf = (mode: Mode) => (mode === "trial" ? "ROLLBACK" : "COMMIT")
/** Стан транзакції виклику, що віддав значення. */
const settledAs = (mode: Mode): TransactionOutcome =>
  mode === "trial" ? "rolled_back" : "committed"

const exitsOf = (mode: Mode): readonly Exit[] =>
  runsHooks(mode)
    ? ["returned", "threw-failure", "threw-other", "threw-undefined", "abort"]
    : ["returned", "threw-failure", "threw-other", "threw-undefined"]
// Читання не мають ручки `abort`/`close` і хуків: тіло бачить лише `send` і
// `asRole`.
const lateMethodsOf = (mode: Mode): readonly LateMethod[] =>
  runsHooks(mode)
    ? ["send", "asRole", "abort", "close", "ctx"]
    : ["send", "asRole"]
// `start` бюджету не має зовсім.
const clocksOf = (mode: Mode): readonly Clock[] =>
  mode === "start" ? ["in-budget"] : ["in-budget", "partial", "exhausted"]
/**
 * Вичерпаний бюджет читання — там, де `BudgetExpired` бачить тіло
 * (`done`) чи злив (`queued`), і там, де бюджет після виходу не питають
 * (`none`, `in-flight`): значення стоїть, ці рядки тримають переписування
 * пам'яті черги. Пізня дія — закрита ручка, яка
 * відмовляє раніше за бюджет.
 */
const clockApplies = (mode: Mode, clock: Clock, state: OpState) =>
  runsHooks(mode) ||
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
  (state !== "queued-prelude" ||
    (exit !== "returned" && clock === "partial")) &&
  // Пізня дія після відповіді `x`: бюджет тут нічого не додає до `late`.
  (state !== "done-late" || clock === "in-budget")
// Порядок має вибір там, де після виходу тіла дві події чекають одночасно.
const seedsOf = (state: OpState): readonly number[] =>
  state === "late" || state === "done-late" || state === "then"
    ? [1, 2, 3, 4, 5, 6]
    : [1]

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
  | { value: unknown; transaction: TransactionOutcome }
  | { code: string; fateUnknown: boolean; transaction: TransactionOutcome }
  | { threw: string }

/** Подія тіла: оператор чи дія ручки поставлена; `at` — довжина журналу тоді. */
interface Post {
  what: string
  at: number
  /** Мітка спільної шкали подій (виклики, відповіді, вихід тіла, дії тіла). */
  tick: number
  afterExit: boolean
  afterShell: boolean
  /** Пакет виклику вже доставлено: запис дії йде нікуди. */
  afterDelivery: boolean
  /**
   * Дія йде в чергу: усе, крім пізнього `ctx` поза активним кадром команди
   * (той пише лише діагностику `hook`).
   */
  queue: boolean
}

/** Коли хост діє з приймача: у самому виклику, після `await`, після макрозадачі. */
type Timing = "sync" | "micro" | "macro"

/** Виклик рантайму хостом з приймача: коли й що дістав. */
interface HostCall {
  timing: Timing
  refusal: unknown
}

/** Виклик приймача журналу: пакет записів виклику. */
interface Delivery {
  /** Довжина журналу порту на момент виклику. */
  at: number
  /** Приймач викликано в кадрі активної команди. */
  inFrame: boolean
  /** Результат виклику вже повернуто викликачеві. */
  afterResult: boolean
  size: number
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
  /** Записи всіх пакетів виклику, у порядку доставки. */
  log: DiagnosticRecord[]
  /** Кожен виклик приймача журналу: пакет, позиція, кадр. */
  deliveries: Delivery[]
  /** Подія, що не пройшла схему T0: відмова схеми. */
  invalid: string[]
  /** Кожен виклик рантайму хостом з приймача. */
  hostCalls: HostCall[]
  /** Приймача кликали понад {@link DELIVERY_CAP} разів. */
  runaway: boolean
  consulted: Set<LazyDim>
  /** Довжина журналу порту, коли спрацювала пізня дія ручки спроби 1. */
  priorLate: number | undefined
}

/** Ручка тіла, яку бачить адаптер: `abort`, `close` — лише режими з хуками. */
interface Handle {
  send(statement: {
    text: string
    params: readonly (string | null)[]
  }): Promise<unknown>
  asRole(role: "command" | "files"): Promise<void>
  abort?(error: CommandError): never
  close?(error: CommandError): void
  /** `ctx` хука, що вже повернувся (лише режими з хуками). */
  context?(): Promise<Pick<HookContext, "reject">>
}

/**
 * Єдиний адаптер публічного входу оболонки:
 * результат — значення, код відмови з ознакою `fate: "unknown"`, або виняток, що
 * вийшов назовні не як `CommandFailure`. Транзакція — у власному виклику
 * рантайму: його пакет журналу йде в `diagnostics`.
 */
function enter(
  mode: Mode,
  state: RuntimeState,
  diagnostics: DiagnosticSink,
  body: (handle: Handle) => Promise<string>
): Promise<Result> {
  return inCall(diagnostics, () => enterShell(mode, state, body))
}

/** Стан останньої транзакції виклику так, як його читає подія (Р-Ж2-1). */
const transactionOf = (): TransactionOutcome => currentCall().transaction.state

async function enterShell(
  mode: Mode,
  state: RuntimeState,
  body: (handle: Handle) => Promise<string>
): Promise<Result> {
  try {
    if (runsHooks(mode)) {
      const withHooks = (tx: TransactionHandle) =>
        body({
          send: tx.send,
          asRole: tx.asRole,
          abort: (error) => tx.abort(error),
          close: (error) => {
            tx.close(error)
          },
          context: async () => {
            let kept: HookContext | undefined
            await callHook(tx, HOOK_PHASE, (ctx) => {
              kept = ctx
            })
            return kept!
          },
        })
      const outcome =
        mode === "trial"
          ? await inTransaction(state, "trial", WRITE_CONFIG, withHooks)
          : await inTransaction(state, "write", WRITE_CONFIG, withHooks)
      return "terminal" in outcome
        ? {
            code: outcome.terminal.failure.error.code,
            fateUnknown: outcome.terminal.failure.error.fate === "unknown",
            transaction: transactionOf(),
          }
        : { value: outcome.value, transaction: transactionOf() }
    }
    const value =
      mode === "start"
        ? await inStartTransaction({ database: state.database }, body).then(
            valueOrThrow
          )
        : await inTransaction(
            state,
            mode as "read" | "snapshot",
            { claims: NO_CLAIMS, role: "simetra_command" },
            body
          ).then(valueOrThrow)
    return { value, transaction: transactionOf() }
  } catch (error) {
    if (error instanceof CommandFailure) {
      return {
        code: error.error.code,
        fateUnknown: error.error.fate === "unknown",
        transaction: transactionOf(),
      }
    }
    return { threw: String(error) }
  }
}

const BUDGET_MS = 60_000
const WRITE_CONFIG = { claims: NO_CLAIMS, role: "command" } as const
// Частково витрачений бюджет: `write` — залишок 20 с нижче за стелю
// оператора 30 с; читання — залишок 10 с нижче за стелю 15 с більш ніж на
// допуск 250 мс. Наступний оператор (у `write` — і `COMMIT`) іде після нижчої межі.
const partialMs = (mode: Mode) => (runsHooks(mode) ? 40_000 : 5_000)
const noop = () => undefined
/** Вичерпати всі мікрозадачі: оболонка доходить до наступного чекання порту. */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))
/**
 * Код поза кадром команди: контекст модуля, у якому жодного кадру немає
 * (вимір `outside`).
 */
const outsideFrame = AsyncLocalStorage.snapshot()
/**
 * Межа викликів приймача одного прогону: приймач, якого кличуть на кожен
 * запис, з хостом, що на кожен пакет діє ручкою, без межі писав би вічно.
 * Більше пакетів — червоне «приймач без кінця».
 */
const DELIVERY_CAP = 20
/** Межа кроків планувальника одного прогону: більше — «прогін не завершився». */
const STEP_CAP = 2_000
/** Фаза хука, у якому тіло бере `ctx` (пізня дія `ctx`). */
const HOOK_PHASE = {
  object: catalog.objects[0]!,
  op: { action: "create", id: "00000000-0000-4000-8000-000000000001" },
  ordinal: 0,
  additionalProperties: new Map(),
  runNested: async () => null,
} as unknown as HookPhase
// Сид тут — вимір добутку (`seedsOf` перебирає порядки), а не пошук: перемикач
// сидів його не міняє.
const schedulerOf = (seed: number) =>
  fc.sample(fc.scheduler(), fixedRun(seed, 1))[0]!

/** Дія збереженою ручкою (чи `ctx`) — пізня дія тіла й виклик хоста. */
function actOn(
  method: LateMethod,
  handle: Handle | undefined,
  context: Pick<HookContext, "reject"> | undefined
) {
  switch (method) {
    case "send":
      handle?.send(STATEMENTS.x).catch(noop)
      break
    case "asRole":
      handle?.asRole("files").catch(noop)
      break
    case "abort":
      try {
        handle?.abort!(LATE_FAILURE)
      } catch {
        // відмова ручки — назовні тіла вже нікому
      }
      break
    case "close":
      try {
        handle?.close!(LATE_FAILURE)
      } catch {
        // те саме
      }
      break
    case "ctx":
      try {
        context?.reject("late")
      } catch {
        // відмова `ctx` поза своїм хуком
      }
      break
  }
}

async function runOnce(e: Eager, lazy: Lazy): Promise<Observed> {
  const scheduler = schedulerOf(e.seed)
  const consulted = new Set<LazyDim>()
  const read = <K extends LazyDim>(dim: K): Lazy[K] => {
    consulted.add(dim)
    return lazy[dim]
  }
  const failure = (kind: Exclude<Kind, "ok"> | "57P01" | "ok"): Answer =>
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

  // Спроба з кодом повтору (вимір `prior`): відповіді фіксовані, лінивих
  // вимірів вона не читає; відповідь коду може витратити бюджет.
  let attemptNo = 0
  const fixed = () =>
    e.prior !== undefined &&
    (attemptNo === 1 || e.prior.outcome === "exhausted")
  const priorAnswerOf = (prior: Prior, label: string): Answer =>
    label === (prior.at === "x" ? "x" : "COMMIT")
      ? { error: RETRY_ERRORS[prior.code] }
      : {}
  const spend = (prior: Prior) => {
    if (prior.outcome === "pause-over") vi.advanceTimersByTime(BUDGET_MS - 5)
    else if (prior.spent) vi.advanceTimersByTime(40_000)
  }
  const answerOf = (label: string): Answer => {
    if (fixed()) return priorAnswerOf(e.prior!, label)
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
      attemptNo++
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
          const retryAnswer = fixed() && "error" in answer
          answers[index] =
            "error" in answer
              ? `throw:${Object.entries({ ...ERRORS, ...RETRY_ERRORS }).find(([, v]) => v === answer.error)![0]}`
              : `tag:${answer.command ?? text.split(" ")[0]}`
          arrivals.get(label)?.()
          void scheduler.schedule(Promise.resolve(), label).then(() => {
            answerTick[index] = tick++
            if (retryAnswer) spend(e.prior!)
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
  const log: DiagnosticRecord[] = []
  const deliveries: Delivery[] = []
  const invalid: string[] = []
  /**
   * Єдина функція, що спостерігає журнал виклику: позиція в журналі порту,
   * кадр і чи повернуто результат.
   */
  const observe = (size: number) =>
    deliveries.push({
      at: db.calls.length,
      inFrame: inFrame(),
      afterResult: result !== undefined,
      size,
    })
  const hostCalls: HostCall[] = []
  let runaway = false
  /** Ручка й `ctx` тіла поточної спроби: їх кличе тіло пізно, а хост — з приймача. */
  let kept: Handle | undefined
  let keptContext: Pick<HookContext, "reject"> | undefined
  /** Ручки всіх спроб, які тіло вже мало: хост тримає їх усі. */
  const handles: Handle[] = []
  const keep = (handle: Handle) => {
    kept = handle
    if (!handles.includes(handle)) handles.push(handle)
  }
  /**
   * Хост з приймача: кличе рантайм, потім кожен метод останньої ручки й
   * `ctx`, які тіло мало, і `send` ручки кожної попередньої спроби.
   */
  const hostAct = (timing: Timing) => {
    let refusal: unknown
    try {
      rejectNested()
    } catch (error) {
      // хост перехопив відмову виклику рантайму
      refusal = error
    }
    hostCalls.push({ timing, refusal })
    for (const method of lateMethodsOf(e.mode)) {
      actOn(method, kept, keptContext)
    }
    for (const other of handles.filter((h) => h !== kept)) {
      actOn("send", other, undefined)
    }
  }
  const diagnostics: DiagnosticSink = (records) => {
    if (deliveries.length >= DELIVERY_CAP) {
      runaway = true
      return
    }
    observe(records.length)
    for (const record of records) {
      const parsed = diagnosticEventSchema.safeParse(record.event)
      if (!parsed.success) {
        invalid.push(`${record.event.name}: ${parsed.error.message}`)
      }
      log.push(record)
    }
    if (!read("hostLog")) return
    const act = (timing: Timing) => () => hostAct(timing)
    // Макрозадача — завдання планувальника: коли саме, вирішує порядок.
    void scheduler.schedule(Promise.resolve(), "host").then(act("macro"))
    void Promise.resolve().then(act("micro"))
    act("sync")()
  }
  const state = {
    database,
    catalog,
    readTimeout: 15_000,
    readBudgetMs: 15_000,
    budgetMs: BUDGET_MS,
    trialBudgetMs: BUDGET_MS,
    lockTimeoutMs: 5_000,
    maxAttempts: e.prior === undefined ? 1 : 2,
    signalMergeThreshold: 1_000,
  } as unknown as RuntimeState

  const posts: Post[] = []
  let exited = false
  let bodyExit: number | undefined
  let result: Result | undefined
  const post = (what: string, queue = true) =>
    posts.push({
      what,
      at: db.calls.length,
      tick: tick++,
      afterExit: exited,
      afterShell: result !== undefined,
      // Порожній пакет приймач не бачить; його доставка — перед результатом,
      // а між ними лише мікрозадачі, тож пізня дія туди не потрапить.
      afterDelivery: deliveries.length > 0 || result !== undefined,
      queue,
    })

  const readExpired = !runsHooks(e.mode) && e.clock === "exhausted"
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
    keep(handle)
    if (e.mode === "write-attach") {
      // Форма тіла `attachFile`: роль сховища лише на оператор вкладення.
      await handle.asRole("files")
      await handle.send(STATEMENTS.attach)
      await handle.asRole("command")
    }
    // Хук, що зберіг свій `ctx`, уже повернувся.
    if (e.late === "ctx") keptContext = await handle.context!()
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
      case "done-late":
        // `x` відповів до виходу; його відмова (якщо є) — уже в пам'яті.
        // `threw-failure` кидає видану чергою відмову далі (як
        // `await Promise.all([send(a), send(b)])`): вихід тіла — кидок, тож
        // пізня дія запису журналу не дає.
        {
          const refusal: unknown = await send("x").then(
            () => undefined,
            (error) => error
          )
          if (e.exit === "threw-failure" && refusal instanceof CommandFailure) {
            rethrow = { refusal }
          }
        }
        break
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
    if (e.state === "late" || e.state === "done-late") {
      const late = e.late!
      // Збережена ручка діє пізніше — коли саме, вирішує планувальник;
      // `outside` — з коду, у якому кадру команди немає.
      const schedule = () =>
        void scheduler.schedule(Promise.resolve(), "late").then(() => {
          // `ctx` іде в чергу лише з активного кадру команди (`misuse`).
          post(
            `late:${late}`,
            late !== "ctx" || (e.outside !== true && result === undefined)
          )
          actOn(late, handle, keptContext)
        })
      if (e.outside === true) outsideFrame(schedule)
      else schedule()
    }
    switch (e.exit) {
      case "returned":
        return "value"
      case "threw-failure":
        throw rethrow === undefined ? bodyFailure() : rethrow.refusal
      case "threw-other":
        throw BODY_ERROR
      case "threw-undefined":
        // Кидок значення, що не `Error`: тіло, яке зробило `Promise.reject()`.
        return Promise.reject(undefined as unknown as Error)
      case "abort":
        return handle.abort!(ABORT_FAILURE)
    }
  }

  // Спроба 1 з кодом повтору: форма тіла фіксована; пізня дія її ручки —
  // продовження, заплановане в кадрі спроби 1, яке спроба 2 відпускає на
  // своєму старті й чекає, доки воно відпрацює.
  let attemptsSeen = 0
  let releaseLate: (() => void) | undefined
  let lateDone: Promise<void> | undefined
  let priorLate: number | undefined
  const priorBody = async (prior: Prior, handle: Handle): Promise<string> => {
    keep(handle)
    if (e.mode === "write-attach") {
      await handle.asRole("files")
      await handle.send(STATEMENTS.attach)
      await handle.asRole("command")
    }
    const late = attemptsSeen === 1 ? prior.late : undefined
    if (late !== undefined) {
      const gate = new Promise<void>((resolve) => (releaseLate = resolve))
      lateDone = gate.then(async () => {
        priorLate = db.calls.length
        switch (late) {
          case "send":
            await handle.send(STATEMENTS.x).then(noop, noop)
            break
          case "abort":
            try {
              handle.abort!(LATE_FAILURE)
            } catch {
              // відмова ручки — спроба 1 уже завершена
            }
            break
          case "nested":
            try {
              rejectNested()
            } catch {
              // виклик рантайму з кадру спроби 1 відмовлено
            }
            break
        }
      })
    }
    if (prior.at === "x") await handle.send(STATEMENTS.x)
    return "value"
  }
  const attempts = async (handle: Handle): Promise<string> => {
    attemptsSeen++
    const prior = e.prior
    if (
      prior !== undefined &&
      (attemptsSeen === 1 || prior.outcome === "exhausted")
    ) {
      return priorBody(prior, handle)
    }
    if (releaseLate !== undefined) {
      releaseLate()
      await lateDone
    }
    return body(handle)
  }

  let shellExit: number | undefined
  const outcome = enter(e.mode, state, diagnostics, attempts).then((r) => {
    shellExit = db.calls.length
    result = r
  })
  void outcome
  // Ведення планувальника: мікрозадачі до спокою, тоді одна відповідь.
  let stuck = false
  let steps = 0
  for (;;) {
    await flush()
    if (result !== undefined) break
    if (++steps > STEP_CAP) {
      stuck = true
      break
    }
    if (scheduler.count() === 0) {
      // Пауза повтору `40P01` — таймер: його й лише його ведемо вперед.
      if (vi.getTimerCount() > 0) {
        vi.advanceTimersToNextTimer()
        continue
      }
      stuck = true
      break
    }
    await scheduler.waitNext(1)
  }
  // Пізні дії й відповіді після виходу оболонки — теж до кінця.
  while (scheduler.count() > 0) {
    if (++steps > STEP_CAP) {
      stuck = true
      break
    }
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
    deliveries,
    invalid,
    hostCalls,
    runaway,
    consulted,
    priorLate,
  }
}

// --- звірка з моделлю --------------------------------------------------------

/**
 * Запис у зіставній формі: ім'я, спроба й
 * причина — вид і текст; `eventId`, `callId`, `time` випадкові.
 */
const recordKey = ({ event, cause }: DiagnosticRecord) =>
  `${event.name}#${event.attempt ?? "-"}` +
  (event.database === undefined
    ? ""
    : ` db:${event.database.sqlstate ?? "-"}`) +
  (cause === undefined ? "" : ` ${cause.kind}:${cause.message}`)
/** Запис, якого вимагає вирок, у тій самій формі. */
const wantedKey = ({ value, attempt }: Wanted) => {
  if (value === SHELL_ENTRY) return `runtime.late-action#${attempt}`
  const name =
    value === HOOK_ENTRY
      ? "runtime.hook-error"
      : value === RELEASE_ERROR
        ? "runtime.release-error"
        : "runtime.database-error"
  const cause = causeOf(
    value === HOOK_ENTRY ? new Error(HOOK_ENTRY_MESSAGE) : value
  )
  // SQLSTATE події — з кинутого значення (предикат T0), не від будівника T3.
  const database =
    name === "runtime.database-error" ? ` db:${sqlstateOf(value) ?? "-"}` : ""
  return `${name}#${attempt}${database} ${cause.kind}:${cause.message}`
}
/**
 * Пакет виклику — та сама мультимножина записів, що вимагає вирок:
 * бракує запису чи є зайвий — розбіжність (перша з них), інакше `undefined`.
 */
function sameLog(o: Observed, x: Expected): string | undefined {
  const rest = o.log.map(recordKey)
  for (const wanted of x.logs.map(wantedKey)) {
    const at = rest.indexOf(wanted)
    if (at === -1) return `log lacks ${wanted}`
    rest.splice(at, 1)
  }
  return rest.length === 0 ? undefined : `unexpected log entry ${rest[0]}`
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
  const late = o.posts.find((p) => p.afterExit && p.queue)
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
  const late = o.posts.find((p) => p.afterExit && p.queue)
  if (late === undefined) return false
  const prelude = o.calls.findIndex(
    (c, i) => i >= (o.bodyExit ?? 0) && c === "prelude"
  )
  return prelude !== -1 && prelude < late.at
}

function model(e: Eager, lazy: Lazy, o: Observed): Expected {
  // Пізня дія після доставки пакета пише нікуди.
  return verdict(e, lazy, {
    lateActions: o.posts.filter(
      (p) => p.afterExit && p.queue && !p.afterDelivery
    ).length,
    hookEntries: o.posts.filter(
      (p) => p.what === "late:ctx" && !p.afterDelivery
    ).length,
    lateBeforeBoundary: lateBeforeBoundary(o),
    lateAfterPrelude: lateAfterPrelude(o),
  })
}

// --- властивості над журналом ------------------------------------------------

type Property =
  | "I-368-11"
  | "I-368-12"
  | "I-368-13"
  | "I-368-14"
  | "I-368-15"
  | "I-368-17"
  | "verdict"
  | "host"

const DESTROY_ANSWERS = new Set([
  "throw:no-sqlstate",
  "throw:lost",
  "throw:25P03",
  "throw:25P04",
  "throw:57P01",
])
const SET_CONFIG = /set_config\((?:'[^']*'|[^'()])*\)/g
const SHELL_END = new Set(["COMMIT", "ROLLBACK", "prelude"])
const isValue = (r: Result | undefined) => r !== undefined && "value" in r

type Query = { label: string; index: number; answer: string | undefined }

/** Інваріанти про з'єднання невідомого стану й операторів після звільнення — для кожної спроби окремо. */
function checkAttempt(
  e: Eager,
  o: Observed,
  queries: readonly Query[],
  releases: readonly number[],
  flag: (property: Property, detail: string) => void
) {
  // З'єднання невідомого стану не повертається в пул.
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

  // Після звільнення спроби — жодного її оператора.
  const released = releases[0]
  if (released !== undefined) {
    for (const q of queries.filter((q) => q.index > released)) {
      flag("I-368-15", `${q.label} reached the port after release`)
    }
  }
}

function check(e: Eager, lazy: Lazy, o: Observed, x: Expected) {
  const found: { property: Property; detail: string }[] = []
  const flag = (property: Property, detail: string) =>
    found.push({ property, detail })
  const allQueries = o.calls
    .map((label, index) => ({ label, index, answer: o.answers[index] }))
    .filter((c) => c.answer !== undefined)
  // Спроба — від свого `connect` до наступного: властивості транзакції
  // судять кожну спробу окремо, результат — остання.
  const starts = o.calls.flatMap((c, i) => (c === "connect" ? [i] : []))
  const attempts = starts.map((start, n) => {
    const end = starts[n + 1] ?? o.calls.length
    return {
      queries: allQueries.filter((q) => q.index >= start && q.index < end),
      releases: o.calls.flatMap((c, i) =>
        i >= start && i < end && (c === "release" || c === "destroy") ? [i] : []
      ),
    }
  })
  const { queries } = attempts.at(-1) ?? { queries: allQueries }

  for (const { queries, releases } of attempts) {
    checkAttempt(e, o, queries, releases, flag)
  }

  // Кожне налаштування оболонки — до кінця транзакції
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

  // `write` — значення лише після тегу `COMMIT`; `fate: "unknown"`
  // — лише коли `COMMIT` надіслано, а відповідь невідома.
  if (isWrite(e.mode) && o.result !== undefined) {
    const commit = queries.find((q) => q.label === "COMMIT")
    if (isValue(o.result) && commit?.answer !== "tag:COMMIT") {
      flag("I-368-13", "value without a COMMIT tag")
    }
    if ("code" in o.result && o.result.fateUnknown) {
      const closed = commit !== undefined && DESTROY_ANSWERS.has(commit.answer!)
      if (!closed)
        flag(
          "I-368-13",
          "fate unknown without a COMMIT whose outcome is unknown"
        )
    }
  }

  // Значення ніколи після відмови оператора, що дійшов до порту.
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

  // Після виходу оболонки — жодного оператора; після виходу тіла —
  // лише поставлені до виходу, коли тіло повернулось.
  const after = (from: number | undefined) =>
    from === undefined ? [] : queries.filter((q) => q.index >= from)
  for (const q of after(o.shellExit)) {
    flag("I-368-15", `${q.label} reached the port after the shell exited`)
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

  // Приймач — один пакет на виклик, після
  // долі з'єднання останньої спроби, поза кадром, до повернення результату.
  if (o.deliveries.length > 1) {
    flag("I-368-17", `${o.deliveries.length} packets for one call`)
  }
  if (o.runaway) {
    flag("I-368-17", `the sink was called without end (> ${DELIVERY_CAP})`)
  }
  const fates = o.calls.flatMap((c, i) =>
    c === "release" || c === "destroy" ? [i] : []
  )
  const lastFate = fates.at(-1)
  for (const d of o.deliveries) {
    if (lastFate !== undefined && d.at <= lastFate) {
      flag("I-368-17", "sink called before the last connection's fate")
    }
    if (d.inFrame) flag("I-368-17", "sink called inside the command frame")
    if (d.afterResult) flag("I-368-17", "sink called after the result")
  }

  // Вирок: результат, послідовність порту, обов'язкові записи журналу.
  // Прогін доходить до долі з'єднання на кожній клітинці: жодного зависання
  // й жодного журналу без кінця.
  if (o.stuck) flag("verdict", "the shell never settled")
  // Кожна подія пакета проходить схему T0.
  for (const issue of o.invalid) flag("verdict", `invalid event ${issue}`)
  // Виклик рантайму з приймача — нова команда, а не `command.nested`.
  for (const { timing, refusal } of o.hostCalls) {
    if (refusal !== undefined) {
      flag(
        "host",
        `a ${timing} runtime call from the sink got ${String(refusal)}`
      )
    }
  }
  // Одна послідовна черга й злив до долі з'єднання (кроки 2, 6).
  for (const [index, count] of Object.entries(o.unanswered)) {
    // Обірваний дедлайном `trial` знищує з'єднання, не чекаючи відповіді.
    const abandoned = x.row === "В11" && o.calls[+index] === "destroy"
    if (count > 0 && !abandoned) {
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

const codeOf = (o: Observed) =>
  o.result !== undefined && "code" in o.result ? o.result.code : undefined

interface Red {
  property: Property
  detail: string
  e: Eager
  lazy: Lazy
  row: Row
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
        const lates =
          state === "late" || state === "done-late"
            ? lateMethodsOf(mode)
            : [undefined]
        for (const late of lates) {
          for (const clock of clocksOf(mode)) {
            if (!clockApplies(mode, clock, state)) continue
            if (!stateApplies(mode, exit, state, clock)) continue
            for (const seed of seedsOf(state)) {
              out.push({ mode, site: "body", exit, state, late, clock, seed })
              // Пізня дія з коду поза кадром команди (лише режими з хуками). Одне
              // зерно: методи ручки не читають кадру команди, тож пізні
              // `send`/`asRole`/`abort`/`close` поза кадром поводяться як у
              // кадрі; кадр важить лише для `ctx` (`misuse`), а його покриває
              // зерно 1.
              if (
                late !== undefined &&
                runsHooks(mode) &&
                clock === "in-budget" &&
                seed === 1
              ) {
                out.push({
                  mode,
                  site: "body",
                  exit,
                  state,
                  late,
                  clock,
                  seed,
                  outside: true,
                })
              }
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
  return [...out, ...priorCombos()]
}

/**
 * Вимір повтору (лише `write`): спроба 1 з кодом повтору на `x` чи `COMMIT`.
 * Спроба 2 — кожен вихід тіла зі станами `none` і `done` у межах бюджету,
 * з пізньою дією ручки спроби 1 і без неї; спільний дедлайн — з витраченим
 * спробою 1 бюджетом; вичерпаний повтор; пауза `40P01` за дедлайном.
 */
function priorCombos(): Eager[] {
  const out: Eager[] = []
  const of = (
    mode: Mode,
    prior: Prior,
    exit: Exit,
    state: OpState,
    clock: Clock = "in-budget"
  ): Eager => ({
    mode,
    site: "body",
    exit,
    state,
    late: undefined,
    clock,
    seed: 1,
    prior,
  })
  for (const mode of MODES.filter(isWrite)) {
    for (const at of ["x", "commit"] as const) {
      for (const code of ["40001", "40P01"] as const) {
        const prior = (p: Partial<Prior>): Prior => ({
          at,
          code,
          outcome: "retried",
          late: undefined,
          spent: false,
          ...p,
        })
        for (const late of [undefined, "send", "abort", "nested"] as const) {
          for (const exit of exitsOf(mode)) {
            for (const state of ["none", "done"] as const) {
              out.push(of(mode, prior({ late }), exit, state))
            }
          }
        }
        for (const clock of ["in-budget", "partial"] as const) {
          for (const state of ["none", "done"] as const) {
            out.push(of(mode, prior({ spent: true }), "returned", state, clock))
          }
        }
        out.push(of(mode, prior({ outcome: "exhausted" }), "returned", "none"))
        if (code === "40P01") {
          out.push(
            of(mode, prior({ outcome: "pause-over" }), "returned", "none")
          )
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
  `${r.property} ${r.e.mode}/${r.e.exit}/${r.e.state}${r.e.late === undefined ? "" : `:${r.e.late}`}${r.e.outside === true ? " outside" : ""}` +
  ` site=${r.e.site} kind=${r.lazy.kind} commit=${r.lazy.commit} rollback=${r.lazy.rollback}` +
  ` hostLog=${r.lazy.hostLog} release=${r.lazy.releaseThrows ? "throws" : "ok"}` +
  ` clock=${r.e.clock} seed=${r.e.seed}` +
  (r.e.prior === undefined ? "" : ` prior=${fc.stringify(r.e.prior)}`) +
  `: ${r.detail}`

// --- приймач журналу поза добутком -------------------------------------------

const TIMINGS: readonly Timing[] = ["sync", "micro", "macro"]
/** Дія хоста в його час: у самому виклику, після `await`, після макрозадачі. */
const hostAt = (timing: Timing, act: () => void) => {
  if (timing === "sync") act()
  else if (timing === "micro") void Promise.resolve().then(act)
  else setImmediate(act)
}
/** Дати хосту дограти: кожна його дія — щонайбільше кілька макрозадач. */
const settleHost = async () => {
  for (let i = 0; i < 20; i++) await flush()
}
/** Стан рантайму з портом, що відповідає на все. */
const plainState = (database = fakeDatabase({ query: () => ({}) }).database) =>
  ({
    database,
    catalog,
    readTimeout: 15_000,
    readBudgetMs: 15_000,
    budgetMs: BUDGET_MS,
    trialBudgetMs: BUDGET_MS,
    lockTimeoutMs: 5_000,
    maxAttempts: 1,
    signalMergeThreshold: 1_000,
  }) as unknown as RuntimeState
/** Приймач, що збирає пакети, і кожна подія — через схему T0. */
const collecting = () => {
  const batches: DiagnosticRecord[][] = []
  const sink: DiagnosticSink = (records) => {
    for (const { event } of records) diagnosticEventSchema.parse(event)
    batches.push([...records])
  }
  return { batches, sink }
}
const isLate = ({ event }: DiagnosticRecord) =>
  event.name === "runtime.late-action"
const isHookError = ({ event }: DiagnosticRecord) =>
  event.name === "runtime.hook-error"

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout"] })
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
        ...reds.map(describeRed),
      ].join("\n")
    )
  }
  // Добуток — один прохід на файл (~20 с без навантаження): типові 10 с хука
  // vitest рівень `unit`, що йде паралельно, перевищив би без вади коду.
}, 180_000)

afterAll(() => {
  vi.useRealTimers()
})

describe("the end of a transaction: every combination of the product", () => {
  it("no combination is red", () => {
    expect(reds.slice(0, 30).map(describeRed), `${reds.length} red`).toEqual([])
  })

  // У `write` тіло кинуло, а оператор у польоті
  // відмовив — код оператора; у читанні — так само.
  it("read/threw-failure/in-flight kind=sqlstate has the operator's code", () => {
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
        fateUnknown: false,
        transaction: "rolled_back",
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
      "В10",
      "В11",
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
      // `x` відповів до виходу, а пізня дія — після нього.
      "done-late": (r) =>
        x(r) >= 0 &&
        r.o.answerTick[x(r)]! < exit(r) &&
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
    // Пізня дія встала, поки нижча межа перед `COMMIT` чекала відповіді.
    reached(
      "a late action while the lower statement timeout before COMMIT awaits",
      (r) =>
        r.e.exit === "returned" &&
        lateAfterPrelude(r.o) &&
        lateBeforeBoundary(r.o)
    )
    // Вичерпаний бюджет читання — `x` не дійшов до порту, а значення
    // стоїть (тіло зловило `BudgetExpired` чи її бачив лише злив); тіло, що
    // кинуло її далі, — `command.timeout`.
    const readExpired = (r: Run, state: OpState, exit: Exit) =>
      !runsHooks(r.e.mode) &&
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
    // Бюджет вичерпано, але після виходу його не питають —
    // `x` не було чи він уже в порту; значення стоїть.
    for (const state of ["none", "in-flight"] as const) {
      reached(
        `read budget expired, not asked after the exit (${state}): the value stands`,
        (r) =>
          !runsHooks(r.e.mode) &&
          r.e.clock === "exhausted" &&
          r.e.state === state &&
          r.e.exit === "returned" &&
          r.o.calls.includes("x") === (state === "in-flight") &&
          isValue(r.o.result)
      )
    }
    // Тіло кинуло, поки прелюдія `x` з черги чекала відповіді.
    reached(
      "the body threw while the prelude of a queued operator awaits",
      (r) =>
        r.e.state === "queued-prelude" &&
        r.e.exit.startsWith("threw") &&
        r.o.calls.indexOf("prelude") >= 0 &&
        r.o.callTick[r.o.calls.indexOf("prelude")]! < (r.o.exitTick ?? 0)
    )
    // Тіло кинуло видану чергою відмову, пізня дія після
    // виходу — запису журналу немає.
    reached(
      "the body rethrew a queue-issued refusal, a late action follows",
      (r) =>
        r.e.state === "done-late" &&
        r.e.exit === "threw-failure" &&
        r.e.site === "body" &&
        r.lazy.kind !== "ok" &&
        r.o.posts.some((p) => p.afterExit) &&
        !r.o.log.some(isLate)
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

  // Приймач отримує пакет після долі з'єднання й поза кадром; виклик
  // рантайму з приймача — нова команда. Вирок і один запис оболонки стоять,
  // пакет — один.
  it("the sink calls the runtime after a shell entry and after a mapper entry: the call is a new command, the verdict and one shell entry stand", () => {
    const cells: Record<string, (r: Run) => boolean> = {
      "П9 entry": (r) =>
        r.e.state === "late" && r.e.late === "send" && lateBeforeBoundary(r.o),
      "mapper entry": (r) =>
        r.e.state === "queued" &&
        r.e.site === "body" &&
        r.lazy.kind === "sqlstate",
    }
    for (const [name, picks] of Object.entries(cells)) {
      const cell = runs.filter(
        (r) =>
          r.e.mode === "write" &&
          r.e.exit === "returned" &&
          r.e.clock === "in-budget" &&
          r.e.outside !== true &&
          r.lazy.hostLog &&
          picks(r)
      )
      expect(cell.length, name).toBeGreaterThan(0)
      expect(
        reds.filter((red) => cell.some((c) => c.lazy === red.lazy)),
        name
      ).toEqual([])
      for (const r of cell) {
        const wanted =
          name === "П9 entry"
            ? isLate
            : ({ cause }: DiagnosticRecord) =>
                cause?.kind === "database" && cause.sqlstate === "53200"
        expect(r.o.log.some(wanted), name).toBe(true)
        expect(r.o.deliveries, name).toHaveLength(1)
        expect(
          r.o.hostCalls.map((c) => [c.timing, c.refusal]),
          name
        ).toEqual(TIMINGS.map((t) => [t, undefined]))
        expect(r.o.log.filter(isLate), name).toHaveLength(
          r.x.logs.filter((l) => l.value === SHELL_ENTRY).length
        )
        expect(r.o.log, name).toHaveLength(r.x.logs.length)
      }
    }
  })

  // Хост з приймача кличе рантайм і збережену ручку (чи `ctx`) синхронно,
  // після `await` і після макрозадачі: пакет уже доставлено, тож дія пише
  // нікуди — пакет один у кожному режимі, з кадром і без.
  it("a sink that acts on the kept handle: in every mode, in and outside the frame, at every timing, one packet and no refusal", () => {
    const reached = (what: string, runsOf: (r: Run) => boolean) =>
      expect(runs.some(runsOf), what).toBe(true)
    const settled = (r: Run) =>
      r.o.result !== undefined && r.o.deliveries.length === 1
    for (const mode of MODES) {
      for (const late of lateMethodsOf(mode)) {
        for (const outside of runsHooks(mode) ? [false, true] : [false]) {
          reached(
            `${mode} late ${late}${outside ? " outside the frame" : ""}: the sink acts on the handle`,
            (r) =>
              r.e.mode === mode &&
              r.e.late === late &&
              (r.e.outside === true) === outside &&
              r.lazy.hostLog &&
              settled(r) &&
              r.o.hostCalls.length === TIMINGS.length &&
              r.o.log.some(late === "ctx" ? isHookError : isLate)
          )
        }
      }
    }
    // Виклик рантайму з приймача — не вкладений на кожному часі виклику.
    for (const timing of TIMINGS) {
      reached(`a ${timing} runtime call from the sink is not refused`, (r) =>
        r.o.hostCalls.some(
          (c) => c.timing === timing && c.refusal === undefined
        )
      )
    }
    // Пізній `ctx` у кадрі: один запис оболонки і одна діагностика `hook`.
    const misuse = runs.filter(
      (r) =>
        r.e.mode === "write" &&
        r.e.late === "ctx" &&
        r.e.outside !== true &&
        r.e.exit === "returned" &&
        r.e.clock === "in-budget" &&
        r.lazy.hostLog &&
        r.o.posts.some(
          (p) => p.what === "late:ctx" && p.queue && !p.afterDelivery
        )
    )
    expect(misuse.length).toBeGreaterThan(0)
    for (const r of misuse) {
      expect(r.o.log.filter(isLate)).toHaveLength(1)
      expect(r.o.log.filter(isHookError)).toHaveLength(1)
    }
    // Пізній `ctx` поза кадром — лише діагностика `hook`, значення стоїть.
    reached(
      "a late ctx outside the frame: a hook entry only, the value stands",
      (r) =>
        r.e.mode === "write" &&
        r.e.late === "ctx" &&
        r.e.outside === true &&
        r.lazy.hostLog &&
        isValue(r.o.result) &&
        r.o.log.some(isHookError) &&
        !r.o.log.some(isLate)
    )
    // Пізня дія після доставки пише нікуди: пакет без її запису.
    reached(
      "a late action after the delivery writes nothing",
      (r) =>
        r.e.exit === "returned" &&
        r.o.posts.some((p) => p.afterExit && p.queue && p.afterDelivery) &&
        !r.o.log.some(r.e.late === "ctx" ? isHookError : isLate)
    )
  })

  // Команди, які приймач почав із пакета, — звичайні нові
  // виклики: своя транзакція, свій пакет, вкладений виклик з їхнього тіла
  // відмовлено їхньою ж пам'яттю.
  it("a sink that starts new commands runs them as usual: each is a call with its own packet", async () => {
    const db = fakeDatabase({ query: () => ({}) })
    const state = plainState(db.database)
    const inner = collecting()
    let later: Promise<unknown[]> | undefined
    const outer = collecting()
    const sink: DiagnosticSink = (records) => {
      outer.sink(records)
      later = Promise.all([
        inCall(inner.sink, () =>
          inTransaction(state, "write", WRITE_CONFIG, async ({ send }) => {
            await send(STATEMENTS.x)
            return "value"
          })
        ),
        inCall(inner.sink, () =>
          inTransaction(state, "write", WRITE_CONFIG, async () => {
            try {
              rejectNested()
            } catch {
              // відмову вкладеного виклику тіло перехопило
            }
            return "value"
          })
        ),
        inCall(inner.sink, () =>
          inTransaction(
            state,
            "read",
            { claims: NO_CLAIMS, role: "simetra_command" },
            async ({ send }) => {
              await send(STATEMENTS.x)
              return "value"
            }
          )
        ),
        inCall(inner.sink, () =>
          inTransaction(state, "write", WRITE_CONFIG, async () => {
            throw BODY_ERROR
          })
        ),
      ])
    }
    const first = await inCall(sink, () =>
      inTransaction(state, "write", WRITE_CONFIG, async () => {
        throw BODY_ERROR
      })
    )
    expect(first).toHaveProperty(
      "terminal.failure.error.code",
      "command.internal"
    )
    const [plain, nested, read, failed] = (await later!) as Awaited<
      ReturnType<typeof inTransaction<string>>
    >[]
    expect(plain).toEqual({ value: "value" })
    expect(nested).toHaveProperty(
      "terminal.failure.error.code",
      "command.nested"
    )
    expect(read).toEqual({ value: "value" })
    expect(failed).toHaveProperty(
      "terminal.failure.error.code",
      "command.internal"
    )
    expect(
      db.calls.filter((c) => "text" in c && c.text === "COMMIT")
    ).toHaveLength(2)
    const bodyError = recordKey({
      event: { name: "runtime.database-error", attempt: 1, database: {} },
      cause: causeOf(BODY_ERROR),
    } as DiagnosticRecord)
    expect(outer.batches.map((b) => b.map(recordKey))).toEqual([[bodyError]])
    // Лише виклик, що кинув, має пакет: решта записів не має.
    expect(inner.batches.map((b) => b.map(recordKey))).toEqual([[bodyError]])
    // Кожен виклик — свій `callId`.
    expect(inner.batches[0]![0]!.event.callId).not.toBe(
      outer.batches[0]![0]!.event.callId
    )
  })

  // Запис після доставки — нікуди. Хост тримає ручки двох завершених
  // викликів і кличе пізній метод обох у кожен свій час: жодного нового
  // пакета.
  it("two ended calls: a host that acts on both handles at every timing delivers nothing", async () => {
    const red: string[] = []
    for (const mode of MODES) {
      for (const timing of TIMINGS) {
        for (const method of lateMethodsOf(mode)) {
          const cell = `${mode} ${timing} ${method}`
          const { batches, sink } = collecting()
          const kept: [Handle, Pick<HookContext, "reject"> | undefined][] = []
          const state = plainState()
          for (const run of [1, 2]) {
            const result = await enter(mode, state, sink, async (handle) => {
              const context =
                method === "ctx" ? await handle.context!() : undefined
              kept.push([handle, context])
              return "value"
            })
            expect(result, `${cell} run ${run}`).toEqual({
              value: "value",
              transaction: settledAs(mode),
            })
          }
          for (const [handle, context] of kept) {
            hostAt(timing, () => actOn(method, handle, context))
          }
          await settleHost()
          if (batches.length > 0) {
            red.push(`${cell}: ${batches.length} packets after the calls ended`)
          }
        }
      }
    }
    expect(red).toEqual([])
  })

  // Проти надмірної тиші: команда, яку приймач почав із пакета, пише свій
  // пакет звичайно — виняток її тіла дає свій запис.
  it("a command the sink starts from a packet writes its own packet as usual", async () => {
    const red: string[] = []
    for (const mode of MODES) {
      for (const timing of TIMINGS) {
        const cell = `${mode} ${timing}`
        const outer = collecting()
        const inner = collecting()
        const results: Result[] = []
        let started: Promise<void> | undefined
        const startC = () => {
          started = (async () => {
            results.push(
              await enter(mode, plainState(), inner.sink, async () => {
                throw BODY_ERROR
              })
            )
          })()
        }
        const sink: DiagnosticSink = (records) => {
          outer.sink(records)
          hostAt(timing, startC)
        }
        expect(
          await enter("write", plainState(), sink, async () => {
            throw BODY_ERROR
          }),
          cell
        ).toEqual({
          code: "command.internal",
          fateUnknown: false,
          transaction: "rolled_back",
        })
        await settleHost()
        await started
        const packets = (b: DiagnosticRecord[][]) =>
          b.map((p) => p.map((r) => r.event.name).join()).join(" | ")
        if (results.length !== 1) {
          red.push(`${cell}: the command started from the sink did not run`)
        } else if (
          packets(outer.batches) !== "runtime.database-error" ||
          packets(inner.batches) !== "runtime.database-error"
        ) {
          red.push(
            `${cell}: packets [${packets(outer.batches)}] and [${packets(inner.batches)}]`
          )
        }
      }
    }
    expect(red).toEqual([])
  })

  // Повтор `40001`/`40P01` — вимір оракула.
  // Досяжність: спроба 2 справді йшла, пізня дія спроби 1 справді спрацювала
  // під час спроби 2 (після її `connect`, до виходу оболонки), повтор
  // вичерпано, пауза `40P01` у межах бюджету й за ним, спільний дедлайн.
  it("retry: attempt 2 runs after a retry code of attempt 1; a late action of attempt 1 lands during attempt 2", () => {
    const reached = (what: string, runsOf: (r: Run) => boolean) =>
      expect(runs.some(runsOf), what).toBe(true)
    const connects = (r: Run) =>
      r.o.calls.flatMap((c, i) => (c === "connect" ? [i] : []))
    for (const at of ["x", "commit"] as const) {
      for (const code of ["40001", "40P01"] as const) {
        const prior = (r: Run, p: Partial<Prior>) =>
          r.e.prior !== undefined &&
          r.e.prior.at === at &&
          r.e.prior.code === code &&
          Object.entries(p).every(
            ([k, v]) => r.e.prior![k as keyof Prior] === v
          )
        const name = `${at}/${code}`
        reached(
          `${name}: attempt 2 commits`,
          (r) =>
            prior(r, { outcome: "retried" }) &&
            connects(r).length === 2 &&
            isValue(r.o.result)
        )
        // Записи обох спроб — в одному пакеті: між спробами приймач не
        // викликається.
        reached(
          `${name}: records of both attempts in one packet`,
          (r) =>
            prior(r, { outcome: "exhausted" }) &&
            r.lazy.releaseThrows &&
            r.o.deliveries.length === 1 &&
            r.o.log.some((l) => l.event.attempt === 1) &&
            r.o.log.some((l) => l.event.attempt === 2)
        )
        for (const late of ["send", "abort", "nested"] as const) {
          const during = (r: Run) =>
            prior(r, { outcome: "retried", late }) &&
            r.o.priorLate !== undefined &&
            r.o.priorLate > connects(r)[1]! &&
            r.o.priorLate < (r.o.shellExit ?? 0)
          // Спроба 1 з `x` кинула видану чергою відмову повтору:
          // пізня дія запису не дає; з `COMMIT` тіло повернулось — запис є.
          reached(
            `${name}: late ${late} of attempt 1 during attempt 2`,
            (r) =>
              during(r) &&
              isValue(r.o.result) &&
              r.o.log.some((l) => isLate(l) && l.event.attempt === 1) ===
                (at === "commit")
          )
          if (at === "commit") {
            // Запис оболонки спроби 1 — у пакеті виклику; приймач кличе рантайм
            // після кінця виклику: нова команда, не `command.nested`.
            reached(
              `${name}: late ${late}, the sink calls the runtime`,
              (r) =>
                during(r) &&
                r.lazy.hostLog &&
                isValue(r.o.result) &&
                r.o.log.some(isLate) &&
                r.o.hostCalls.length > 0 &&
                r.o.hostCalls.every((c) => c.refusal === undefined)
            )
          }
        }
        reached(
          `${name}: retry exhausted`,
          (r) =>
            prior(r, { outcome: "exhausted" }) &&
            connects(r).length === 2 &&
            codeOf(r.o) === "command.retry-exhausted"
        )
        // Спільний дедлайн: витрачені спробою 1 40 с і частковий бюджет
        // спроби 2 — тайм-аут на межі `COMMIT`, без нижчої межі.
        reached(
          `${name}: one deadline for both attempts`,
          (r) =>
            prior(r, { spent: true }) &&
            r.e.clock === "partial" &&
            connects(r).length === 2 &&
            codeOf(r.o) === "command.timeout" &&
            !r.o.calls.includes("prelude")
        )
      }
      reached(
        `${at}: the 40P01 pause crosses the deadline`,
        (r) =>
          r.e.prior?.at === at &&
          r.e.prior.outcome === "pause-over" &&
          connects(r).length === 1 &&
          codeOf(r.o) === "command.timeout"
      )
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

// --- пізня дія і кінець за будь-якого винятку ------------------------------

const isBodyError = ({ event }: DiagnosticRecord) =>
  event.name === "runtime.database-error"
/** Записи пізньої дії в усіх пакетах одного виклику. */
const lateIn = (batches: DiagnosticRecord[][]) => batches.flat().filter(isLate)
/** Мітки журналу порту: текст оператора, `connect` чи `release:<знищення>`. */
const portTrail = (calls: readonly Call[]) =>
  calls.map((c) =>
    "text" in c
      ? c.text.slice(0, 40)
      : "connect" in c
        ? "connect"
        : `release:${c.release}`
  )

describe("a late action and the end of a transaction for any body exception", () => {
  // Пізні дії однієї черги, поки пакет виклику ще не
  // доставлено (кінець транзакції чекає порту), — щонайбільше один запис;
  // тіло, що кинуло, — жодного; вихід попрошеною відмовою (`abort`, `close`)
  // пише, як і повернення.
  it("a queue writes at most one runtime.late-action before its packet is delivered", async () => {
    const red: string[] = []
    for (const mode of MODES) {
      const exits = runsHooks(mode)
        ? (["returned", "abort", "close", "threw"] as const)
        : (["returned", "threw"] as const)
      for (const exit of exits) {
        // `close` теж записує відмову: кінець — `ROLLBACK`, як і `abort`.
        const end = exit === "returned" ? endOf(mode) : "ROLLBACK"
        const db = fakeDatabase({
          query: (text) => (text === end ? undefined : {}),
        })
        const { batches, sink } = collecting()
        let kept: Handle | undefined
        const result = enter(mode, plainState(db.database), sink, async (h) => {
          kept = h
          if (exit === "abort") h.abort!(LATE_FAILURE)
          if (exit === "close") h.close!(LATE_FAILURE)
          if (exit === "threw") throw BODY_ERROR
          return "value"
        })
        const pending = await db.next()
        for (let round = 0; round < 2; round++) {
          for (const method of lateMethodsOf(mode)) {
            if (method !== "ctx") actOn(method, kept, undefined)
          }
        }
        pending.answer()
        await result
        const wanted = exit === "threw" ? 0 : 1
        const got = lateIn(batches).length
        if (got !== wanted) {
          red.push(
            `${mode}/${exit}: ${got} late-action entries, expected ${wanted}`
          )
        }
      }
    }
    expect(red).toEqual([])
  })

  // Хост тримає ручки двох живих черг (кінець обох чекає порту) і перекидає
  // дії між ними: кожна черга пише свій один запис у пакет свого виклику.
  it("a host that switches between the handles of two live queues: one late-action entry in each call's packet", async () => {
    const red: string[] = []
    for (const mode of MODES) {
      const calls = [1, 2].map(() => {
        const db = fakeDatabase({
          query: (text) => (text === endOf(mode) ? undefined : {}),
        })
        const journal = collecting()
        let kept: Handle | undefined
        const result = enter(
          mode,
          plainState(db.database),
          journal.sink,
          async (h) => {
            kept = h
            return "value"
          }
        )
        return { db, journal, result, handle: () => kept }
      })
      const pending = await Promise.all(calls.map((c) => c.db.next()))
      for (let round = 0; round < 4; round++) {
        for (const c of calls) actOn("send", c.handle(), undefined)
      }
      for (const p of pending) p.answer()
      for (const [i, c] of calls.entries()) {
        expect(await c.result, `${mode} call ${i + 1}`).toEqual({
          value: "value",
          transaction: settledAs(mode),
        })
        const got = lateIn(c.journal.batches).length
        if (got !== 1)
          red.push(`${mode} call ${i + 1}: ${got} late-action entries`)
      }
    }
    expect(red).toEqual([])
  })

  // Проба: цикл хоста, запущений
  // поза областю виклику до транзакції, вичитує записи з приймача й на кожен
  // кличе збережену ручку. Доля з'єднання настає, результат повертається, а
  // цикл не крутиться без кінця: запис після доставки — нікуди.
  it("a host loop outside the call drains the records and acts on the kept handle: the connection fate comes, the loop stops", async () => {
    const CAP = 100
    const red: string[] = []
    for (const mode of MODES) {
      for (const drain of ["micro", "macro"] as const) {
        const db = fakeDatabase({ query: () => ({}) })
        const queue: DiagnosticRecord[] = []
        let wake: (() => void) | undefined
        let kept: Handle | undefined
        let hostCalls = 0
        void (async () => {
          while (hostCalls < CAP) {
            if (queue.length === 0) {
              await new Promise<void>((resolve) => (wake = resolve))
            }
            queue.shift()
            if (drain === "macro") await flush()
            else await null
            hostCalls++
            kept?.send(STATEMENTS.x).catch(noop)
          }
        })()
        const sink: DiagnosticSink = (records) => {
          queue.push(...records)
          const woken = wake
          wake = undefined
          woken?.()
        }
        const result = await enter(
          mode,
          plainState(db.database),
          sink,
          async (h) => {
            kept = h
            queueMicrotask(() =>
              queueMicrotask(() => void h.send(STATEMENTS.y).catch(noop))
            )
            return "value"
          }
        )
        await settleHost()
        const cell = `${mode} drain ${drain}`
        if (!db.calls.some((c) => "release" in c)) {
          red.push(
            `${cell}: no connection fate (result ${JSON.stringify(result)})`
          )
        }
        if (hostCalls >= CAP) red.push(`${cell}: the host loop did not stop`)
      }
    }
    expect(red).toEqual([])
  })

  // «Вихід тіла» — мить, коли оболонка спостерегла завершення
  // обіцянки тіла; мікрозадача, поставлена перед `return`, — до виходу:
  // її оператор іде до порту, значення стоїть, запису пізньої дії немає.
  it("a microtask queued before the body returns acts before the exit", async () => {
    const red: string[] = []
    for (const mode of MODES) {
      const db = fakeDatabase({ query: () => ({}) })
      const { batches, sink } = collecting()
      const result = await enter(
        mode,
        plainState(db.database),
        sink,
        async (h) => {
          queueMicrotask(() => void h.send(STATEMENTS.x).catch(noop))
          return "value"
        }
      )
      const trail = portTrail(db.calls)
      const x = trail.indexOf(STATEMENTS.x.text)
      if (
        JSON.stringify(result) !==
          JSON.stringify({ value: "value", transaction: settledAs(mode) }) ||
        x === -1 ||
        x > trail.indexOf(endOf(mode)) ||
        lateIn(batches).length > 0
      ) {
        red.push(`${mode}: ${JSON.stringify(result)} [${trail.join(", ")}]`)
      }
    }
    expect(red).toEqual([])
  })

  // Забутий `await` пізньої дії не дає `unhandledRejection`
  // (перевірка — після макрозадачі: раніше Node його ще не повідомив), а
  // викликач, що чекає, відмову бачить.
  it("a forgotten await of a late action gives no unhandledRejection; an awaiting caller sees the refusal", async () => {
    const unhandled: unknown[] = []
    const listen = (reason: unknown) => unhandled.push(reason)
    process.on("unhandledRejection", listen)
    try {
      const late = new CommandFailure({ code: "command.internal" })
      for (const mode of MODES) {
        let kept: Handle | undefined
        await enter(mode, plainState(), noop, async (h) => {
          kept = h
          return "value"
        })
        void kept!.send(STATEMENTS.x)
        void kept!.asRole("files")
        await expect(kept!.send(STATEMENTS.x), mode).rejects.toEqual(late)
        await expect(kept!.asRole("files"), mode).rejects.toEqual(late)
      }
      // Методи ручки `write`, яких адаптер не дає: `enqueue`, `invalidate`.
      let tx: TransactionHandle | undefined
      await inCall(noop, () =>
        inTransaction(plainState(), "write", WRITE_CONFIG, async (handle) => {
          tx = handle
          return "value"
        })
      )
      const phase = {
        kind: "write",
        object: catalog.objects[0]!,
        operation: "create",
      } as const
      void tx!.enqueue([STATEMENTS.x])
      void tx!.invalidate(catalog.objects[0]!, undefined, phase)
      await expect(tx!.enqueue([STATEMENTS.x])).rejects.toEqual(late)
      await expect(
        tx!.invalidate(catalog.objects[0]!, "other", phase)
      ).rejects.toEqual(late)
      await flush()
      await flush()
    } finally {
      process.off("unhandledRejection", listen)
    }
    expect(unhandled).toEqual([])
  })

  // `invalidate` тієї самої пари після виходу тіла — теж пізня дія:
  // гілка дедуплікації не робить її мовчазним успіхом.
  it("a late invalidate of an already invalidated pair is refused as a late action, with at most one runtime.late-action", async () => {
    const late = new CommandFailure({ code: "command.internal" })
    const phase = {
      kind: "write",
      object: catalog.objects[0]!,
      operation: "create",
    } as const
    for (const exit of ["returned", "threw"] as const) {
      const end = exit === "returned" ? "COMMIT" : "ROLLBACK"
      const db = fakeDatabase({
        query: (text) => (text === end ? undefined : {}),
      })
      const { batches, sink } = collecting()
      let tx: TransactionHandle | undefined
      const result = inCall(sink, () =>
        inTransaction(
          plainState(db.database),
          "write",
          WRITE_CONFIG,
          async (handle) => {
            tx = handle
            await handle.invalidate(catalog.objects[0]!, undefined, phase)
            if (exit === "threw") throw BODY_ERROR
            return "value"
          }
        )
      )
      // Кінець транзакції чекає порту: пакет ще не доставлено.
      const pending = await db.next()
      const first = expect(
        tx!.invalidate(catalog.objects[0]!, undefined, phase),
        exit
      ).rejects.toEqual(late)
      const second = expect(
        tx!.invalidate(catalog.objects[0]!, undefined, phase),
        exit
      ).rejects.toEqual(late)
      await first
      await second
      pending.answer()
      await result
      expect(lateIn(batches).length, exit).toBe(exit === "threw" ? 0 : 1)
    }
  })

  // Виняток тіла — будь-яке значення. `instanceof` на
  // відкликаному `Proxy` чи на `Proxy`, чия пастка кидає, — `TypeError`;
  // класифікація його не пропускає: код `command.internal`, один запис
  // винятку тіла, `ROLLBACK` і з'єднання в пул.
  it("a body that throws a revoked Proxy or a Proxy whose traps throw: command.internal, one entry, ROLLBACK and release", async () => {
    const values = {
      "revoked Proxy": () => {
        const { proxy, revoke } = Proxy.revocable({}, {})
        revoke()
        return proxy
      },
      "throwing traps": () =>
        new Proxy(
          {},
          {
            getPrototypeOf() {
              throw new Error("trap")
            },
            get() {
              throw new Error("trap")
            },
          }
        ),
    }
    const red: string[] = []
    for (const mode of MODES) {
      for (const [name, value] of Object.entries(values)) {
        const db = fakeDatabase({ query: () => ({}) })
        const { batches, sink } = collecting()
        const result = await enter(
          mode,
          plainState(db.database),
          sink,
          async () => {
            throw value()
          }
        )
        const cell = `${mode} ${name}`
        const trail = portTrail(db.calls)
        if (
          JSON.stringify(result) !==
          JSON.stringify({
            code: "command.internal",
            fateUnknown: false,
            transaction: "rolled_back",
          })
        ) {
          red.push(`${cell}: result ${JSON.stringify(result)}`)
        }
        if (trail.slice(-2).join() !== "ROLLBACK,release:false") {
          red.push(`${cell}: port ends [${trail.slice(-3).join(", ")}]`)
        }
        const records = batches.flat()
        if (
          records.length !== 1 ||
          !isBodyError(records[0]!) ||
          JSON.stringify(records[0]!.cause) !==
            JSON.stringify({ kind: "exception", name: "Error", message: "" })
        ) {
          red.push(`${cell}: records ${JSON.stringify(records)}`)
        }
      }
    }
    expect(red).toEqual([])
  })

  // Доля з'єднання — у `finally` кінця, тож настає й
  // тоді, коли кінець транзакції сам кинув. Збій штучний — стан, що кидає на
  // доступі до каталогу (мапер збою `COMMIT` його читає): доводимо гарантію
  // `finally`, а не сценарій споживача.
  it("the end of a transaction that throws inside still destroys the connection", async () => {
    const red: string[] = []
    for (const mode of ["write", "read", "snapshot"] as const) {
      const db = fakeDatabase({
        query: (text): Answer =>
          text === "COMMIT"
            ? { error: { code: "23505", message: "duplicate key" } }
            : {},
      })
      const state = Object.defineProperty(
        { ...plainState(db.database) },
        "catalog",
        {
          get() {
            throw new Error("catalog unavailable")
          },
        }
      ) as unknown as RuntimeState
      const result = await enter(mode, state, noop, async () => "value")
      const trail = portTrail(db.calls)
      if (trail.at(-1) !== "release:true") {
        red.push(
          `${mode}: ${JSON.stringify(result)}, port ends [${trail.slice(-3).join(", ")}]`
        )
      }
      if (
        JSON.stringify(result) !==
        JSON.stringify({ threw: "Error: catalog unavailable" })
      ) {
        red.push(`${mode}: result ${JSON.stringify(result)}`)
      }
    }
    expect(red).toEqual([])
  })
})
