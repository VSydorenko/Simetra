import { AsyncLocalStorage } from "node:async_hooks"
import {
  CommandFailure,
  FILTER_IN_MAX,
  HOOK_READ_LIMITS,
  LIMIT_REASONS,
  WireEncodeError,
  dayInZone,
  encodeColumns,
  isDate,
  isPlainObject,
  isRetryableCode,
  metadataRefSchema,
  normalDateTime,
  shortageKeyAttributes,
  zonedDayEnd,
} from "simetra/model"
import type {
  BeforeWriteContext,
  Candidate,
  CommandError,
  FillCheckContext,
  FillingContext,
  HookContext,
  LogicalRow,
  MetadataRef,
  Operation,
  BalanceRow,
  PostingContext,
  ReportFieldContext,
  ServerReadQuery,
  ReadResultOf,
  RuntimeCatalog,
  RuntimeObject,
  RuntimeReport,
  Shortage,
} from "simetra/model"
import type { ObjectState } from "./candidate"
import type { PreparedOperation } from "./phase"
import { problemOf, rejection } from "./problems"
import { executeRead, prepareRead } from "./read"
import type { TransactionHandle } from "./db-transaction"
import type { AttemptDetail } from "./call-scope"

/** Стан команди, один на всі її кадри. */
export interface CommandMark {
  active: boolean
  /**
   * Дедлайн обірвав тіло, що ще виконується: команда скінчилась, а її код — ні.
   * Знята ознака `active` дала б йому відкрити справжній запис.
   */
  cut?: true
}

/** The async context of a running command: its attempt and phase depth. */
export interface Frame {
  /** Знімається, коли команда завершилась: далі виклики — не вкладені. */
  readonly command: CommandMark
  readonly tx: Pick<TransactionHandle, "refuse">
  readonly depth: number
  /**
   * Фаза цілі позначки, усередині якої йде виклик. Її успадковує все, що
   * запустив хук цілі, зокрема `ctx.run`: за нею черга зводить відмову.
   */
  readonly target?: MarkTarget
  /**
   * Ключі документів, чия подія `posting` триває вище в ланцюгу подій. Набір
   * живе в кадрі, бо його успадковує все, що запустила подія, зокрема через
   * інший документ; носій версій і глибина такого ланцюга не бачать.
   */
  readonly posting?: ReadonlySet<string>
  /**
   * Хук до ядра, що виконується зараз: поки він триває, `ctx` лише читає. Ознака
   * — в кадрі, а не в `ctx`: інакше спільний код записав би через збережений
   * `ctx` зовнішнього хука.
   */
  readonly reading?: HookPlace & { readonly hook: ReadingHook }
  /**
   * Черга `ctx.run` хука. Своя на кожен хук, а не на `ctx`: вкладений хук, що
   * кличе збережений зовнішній `ctx`, інакше чекав би на фазу, у якій стоїть сам.
   */
  readonly runs?: { tail: Promise<unknown> }
  /**
   * Код поля звіту, що виконується зараз: його відмови назовні — відмова поля.
   * Черга зводить їх за цією ознакою ({@link currentCode}).
   */
  readonly code?: CodePlace
}

/** Дефект коду поля звіту: чим він є назовні й у журналі. */
interface CodePlace {
  readonly error: CommandError
  detail(cause: unknown): AttemptDetail
}

/** Хуки до ядра: обидва лише читають. */
type ReadingHook = "beforeWrite" | "fillCheck"

/** Фаза цілі позначки в журналі: UUID об'єкта цілі й номер фази. */
export interface MarkTarget {
  readonly object: string
  readonly phase: number
}

/** A phase as its hooks see it. */
export interface HookPhase {
  object: RuntimeObject
  op: PreparedOperation
  /** Порядковий номер фази в спробі (`phase` подій журналу). */
  ordinal: number
  /** Новий на кожну фазу: дані хуків не переходять у фазу `ctx.run` і в повтор. */
  additionalProperties: Map<string, unknown>
  /**
   * `ctx.balances` фази проведення (одиниця «контекст + виклик»,
   * `docs/architecture/posting.md` «Події й читання для контролю»); немає в
   * інших фаз. Аргументи — як їх передав хук.
   */
  balances?(register: unknown, options: unknown): Promise<BalanceRow[]>
  /**
   * Validates the input of `ctx.run` and returns its phase. The validation is
   * synchronous: a hook may change the operation object after the call.
   */
  nestedPhase(operation: unknown): () => Promise<Record<string, unknown> | null>
}

// Одне сховище на модуль для всіх екземплярів рантайму
// (`docs/architecture/server-transaction.md` «Кадр команди від `BEGIN` до долі
// з'єднання»): хук, що викликає `run` іншого екземпляра, інакше взяв би друге
// з'єднання й чекав би на замок своєї ж транзакції. Лише `run` і `exit` — без
// `enterWith`.
const frames = new AsyncLocalStorage<Frame>()

const INTERNAL: CommandError = { code: "command.internal" }

/** Runs `work` as the async context of a command attempt. */
export function inCommand<T>(frame: Frame, work: () => Promise<T>): Promise<T> {
  return frames.run(frame, work)
}

/** Runs `work` as the phase of a deletion-mark target of the current command. */
export function inTarget<T>(
  target: MarkTarget,
  work: () => Promise<T>
): Promise<T> {
  const frame = frames.getStore()
  if (frame === undefined) throw new Error("internal: target outside a command")
  return frames.run({ ...frame, target }, work)
}

/** The target phase of `tx` the caller runs in; `undefined` — outside one. */
export function currentTarget(tx: Frame["tx"]): MarkTarget | undefined {
  const frame = frames.getStore()
  return frame?.tx === tx ? frame.target : undefined
}

/** Whether the caller runs inside a phase `ctx.run` of `tx` started. */
export function isNested(tx: Frame["tx"]): boolean {
  const frame = frames.getStore()
  return frame?.tx === tx && frame.depth > 0
}

/**
 * The field of a report whose code `error` comes from, when the outside must not
 * see `error` itself: a wrong query of the code is a defect of the developer, and
 * a refusal with the path of that query would send the person to correct settings
 * that are right. A missing right, a nested call and what a repeat may cure stay
 * as they are; `undefined` — also outside such a code.
 */
export function currentCode(
  tx: Frame["tx"],
  { code }: CommandError
): CodePlace | undefined {
  const frame = frames.getStore()
  if (frame?.tx !== tx) return undefined
  return code === "command.forbidden" ||
    code === "command.nested" ||
    isRetryableCode(code)
    ? undefined
    : frame.code
}

/** Runs `work` as the `posting` event of the document `key` ({@link Frame.posting}). */
export function inPosting<T>(key: string, work: () => Promise<T>): Promise<T> {
  const frame = frames.getStore()
  if (frame === undefined)
    throw new Error("internal: posting outside a command")
  const posting = new Set(frame.posting).add(key)
  return frames.run({ ...frame, posting }, work)
}

/** Whether the caller runs inside the `posting` event of the document `key` of `tx`. */
export function isPosting(tx: Frame["tx"], key: string): boolean {
  const frame = frames.getStore()
  return frame?.tx === tx && frame.posting?.has(key) === true
}

/** Runs `work` outside any command (`afterCommit` actions). */
export function outsideCommand<T>(work: () => T): T {
  return frames.exit(work)
}

/**
 * `run` чи `read` будь-якого рантайму в асинхронному контексті активної
 * команди — `command.nested` (`docs/architecture/server-transaction.md` «Кадр
 * команди від `BEGIN` до долі з'єднання»). Відмова закриває чергу тієї команди:
 * перехопивши її, хук не продовжить команду. Кличуть його входи методів
 * рантайму (`runtime.ts`, `transaction.ts`), не оболонка транзакції.
 */
// `Frame` несе спробу, у якій виклик запланували: продовження спроби 1, що
// спрацювало під час повтору, закриває вже завершену спробу 1. Сам виклик
// однаково відхиляється, а спроба 2 від нього не залежить — це безпечно.
export function rejectNested(): void {
  const frame = frames.getStore()
  if (frame?.command.active === true) {
    throw frame.tx.refuse({ code: "command.nested" })
  }
  // Черга обірваного тіла вже закрита: відмовляє лише сам виклик.
  if (frame?.command.cut === true) {
    throw new CommandFailure({ code: "command.nested" })
  }
}

/** What a hook of any event needs of its phase: the object and the number. */
interface HookPlace {
  object: MetadataRef & { id: string }
  ordinal: number
}

interface Scope {
  live: boolean
  pending: Set<Promise<unknown>>
}

/** Виняток хука чи зловживання його `ctx`: подія про об'єкт і фазу хука. */
export const hookError = (phase: HookPlace, error: unknown): AttemptDetail => ({
  name: "runtime.hook-error",
  object: phase.object.id,
  phase: phase.ordinal,
  error,
})

/**
 * Calls one hook with its `ctx`, then waits for every `ctx` call the hook
 * started. The first failure of the attempt wins even when the hook caught
 * it; a hook's own exception is `command.internal`, logged.
 */
export function callHook<T>(
  tx: TransactionHandle,
  phase: HookPhase,
  hook: (ctx: PostingContext) => T | Promise<T>
): Promise<T> {
  return settleHook(tx, phase, (scope) => hook(contextOf(tx, phase, scope)))
}

/**
 * {@link callHook} for `beforeWrite`: while it runs, no `ctx` of the command
 * writes ({@link Frame.reading}).
 */
export function callBeforeWrite<T>(
  tx: TransactionHandle,
  phase: HookPhase,
  { candidate, stored }: { candidate: ObjectState; stored?: ObjectState },
  hook: (args: {
    ctx: BeforeWriteContext
    candidate: Candidate<object>
    stored?: Candidate<object>
  }) => T | Promise<T>
): Promise<T> {
  return settleHook(
    tx,
    phase,
    (scope) => {
      const { track } = commonOf(tx, phase, scope)
      const shown = (state: ObjectState) =>
        shownState(phase, "beforeWrite", state, track)
      return hook({
        ctx: contextOf(tx, phase, scope),
        candidate: shown(candidate),
        ...(stored === undefined ? {} : { stored: shown(stored) }),
      })
    },
    "beforeWrite"
  )
}

/**
 * {@link callHook} for `fillCheck`: its `ctx` only reads, and while it runs no
 * other `ctx` of the command writes either.
 */
export function callFillCheck<T>(
  tx: TransactionHandle,
  phase: HookPhase,
  { candidate, stored }: { candidate: ObjectState; stored?: ObjectState },
  hook: (args: {
    ctx: FillCheckContext
    candidate: Candidate<object>
    stored?: Candidate<object>
  }) => T | Promise<T>
): Promise<T> {
  return settleHook(
    tx,
    phase,
    (scope) => {
      const { common, track } = commonOf(tx, phase, scope)
      const shown = (state: ObjectState) =>
        shownState(phase, "fillCheck", state, track)
      return hook({
        ctx: Object.freeze(common),
        candidate: shown(candidate),
        ...(stored === undefined ? {} : { stored: shown(stored) }),
      })
    },
    "fillCheck"
  )
}

/**
 * Стан об'єкта для хука: копії, тож змінене на місці запису не міняє, а `rows`
 * діє, лише поки діє `ctx` цього хука.
 */
const shownState = (
  { object }: HookPhase,
  hook: ReadingHook,
  state: ObjectState,
  track: <R>(work: () => Promise<R>) => Promise<R>
): Candidate<object> => ({
  values: structuredClone(state.values),
  rows: (name: string) =>
    track(async () => {
      const section = object.tabularSections.find((s) => s.name === name)
      if (section === undefined)
        throw new Error(
          `candidate-section-unknown: ${hook} of ${object.kind}.${object.name} asked for the rows of ${name}. ` +
            "rows takes the name of a tabular section of the object. " +
            (object.tabularSections.length === 0
              ? "This object has none: remove the call."
              : `Use one of: ${object.tabularSections.map((s) => s.name).join(", ")}.`)
        )
      return structuredClone(await state.rows(section)) as LogicalRow[]
    }),
})

/**
 * Межі `ctx.read` — у журнал: код відмови їх не називає, а межа поліморфного
 * посилання менша за решту. Лише на місцях, які межу мають.
 */
function readLimitDetail(
  place: HookPlace,
  query: unknown,
  { path = "", reason }: CommandError
): AttemptDetail | undefined {
  const isGroups = reason === LIMIT_REASONS.tooManyGroups
  if (path !== "limit" && !isListAt(query, path)) return undefined
  const { kind, name } = place.object
  return hookError(
    place,
    new Error(
      `hook-read-limit: ctx.read in a hook of ${kind}.${name} was refused at ${path}. ` +
        (isGroups
          ? `In a hook a read with groupBy gives up to ${HOOK_READ_LIMITS.groups} groups, whole or refused (too-many-groups). ` +
            'Narrow "where", group by fewer attributes, or read the objects in parts with "in".'
          : `In a hook one "in" takes 1 to ${HOOK_READ_LIMITS.in} values, ${FILTER_IN_MAX} for a polymorphic reference, and limit is 1 to ${HOOK_READ_LIMITS.page}. ` +
            "Skip the read when the list is empty, and read a longer list in parts.")
    )
  )
}

/** Чи стоїть за `path` запиту перелік — `in` чи `groupBy`; геттер, що кидає, — ні. */
function isListAt(query: unknown, path: string): boolean {
  try {
    return Array.isArray(
      path
        .split(".")
        .reduce<unknown>(
          (at, key) => (at as Record<string, unknown>)[key],
          query
        )
    )
  } catch {
    return false
  }
}

/** {@link callHook} for `filling`: its `ctx` only reads. */
export function callFilling<T>(
  tx: TransactionHandle,
  place: HookPlace,
  hook: (ctx: FillingContext) => T | Promise<T>
): Promise<T> {
  return settleHook(tx, place, (scope) =>
    hook(Object.freeze(commonOf(tx, place, scope).common))
  )
}

/**
 * Calls the code of one report field with its `ctx`, which only reads. A failure
 * of the code is `error` outside, while the journal gets what `defect` makes of its
 * cause; the first failure of the attempt wins, as in {@link callHook}.
 */
export function callReportField<T>(
  tx: TransactionHandle,
  { id, name }: Pick<RuntimeReport, "id" | "name">,
  { error, defect }: { error: CommandError; defect(cause: unknown): Error },
  field: (ctx: ReportFieldContext) => T | Promise<T>
): Promise<T> {
  const place: HookPlace = {
    object: { id, name, kind: "Report" },
    ordinal: tx.phases++,
  }
  return settleHook(
    tx,
    place,
    (scope) => {
      const { user, act, at, read, diagnose } = commonOf(
        tx,
        place,
        scope
      ).common
      return field(
        Object.freeze({
          ...{ user, at, read, diagnose },
          ...(act === undefined ? {} : { act }),
        })
      )
    },
    undefined,
    { error, detail: (cause) => hookError(place, defect(cause)) }
  )
}

async function settleHook<T>(
  tx: TransactionHandle,
  phase: HookPlace,
  hook: (scope: Scope) => T | Promise<T>,
  reading?: ReadingHook,
  code?: CodePlace
): Promise<T> {
  const scope: Scope = { live: true, pending: new Set() }
  const outer = frames.getStore()
  if (outer === undefined) throw new Error("internal: hook outside a command")
  const frame: Frame = {
    ...outer,
    reading:
      reading === undefined
        ? undefined
        : { object: phase.object, ordinal: phase.ordinal, hook: reading },
    runs: { tail: Promise.resolve() },
    code,
  }
  let outcome: { value: T } | undefined
  try {
    outcome = { value: await frames.run(frame, async () => hook(scope)) }
  } catch (error) {
    // Відмова `ctx` (і перехоплена раніше) уже закрила чергу; інакше —
    // власний виняток хука: назовні лише код, текст — у журнал.
    if (tx.terminal === undefined)
      tx.close(
        code?.error ?? INTERNAL,
        code?.detail(error) ?? hookError(phase, error)
      )
  }
  scope.live = false
  // T3 чекає й ті виклики `ctx`, яких хук не чекав: інакше вони йшли б
  // у чергу після кроку, що вже мав їх бачити.
  await Promise.allSettled(scope.pending)
  if (tx.terminal !== undefined) throw tx.terminal.failure
  return outcome!.value
}

/**
 * Спільна частина `ctx` кожної події разом із її сторожами. `filling` дістає
 * лише її: методу, якого тут немає, хук без запису не має, а не дістає відмову.
 */
function commonOf(tx: TransactionHandle, phase: HookPlace, scope: Scope) {
  const { object } = phase
  // Метод `ctx` діє, лише поки виконується його хук, і лише в асинхронному
  // контексті своєї спроби: збережений `ctx` інакше виконав би
  // запит у чужій транзакції з чужими claims. Хук, якого транзакція не
  // дочекалась, ще живий, але його `ctx` закрито разом із нею.
  const valid = () => scope.live && !tx.ended && frames.getStore()?.tx === tx
  const misuse = (
    what = "hook context used outside its hook",
    place: HookPlace = phase
  ) => {
    // Відмова закриває чергу команди, у чиєму контексті стався виклик,
    // перехопивши її, хук не закомітить команду без цієї дії.
    // Після завершення команди — лише журнал: у пакет того самого виклику,
    // якщо його область активна (дія `afterCommit`), інакше — у буфер виклику,
    // що відкрив транзакцію (Р-Ж2-13).
    const detail = hookError(place, new Error(what))
    const frame = frames.getStore()
    if (frame?.command.active === true) return frame.tx.refuse(INTERNAL, detail)
    tx.recordMisuse(detail)
    return new CommandFailure(INTERNAL)
  }
  const track = <R>(work: () => Promise<R>): Promise<R> => {
    let promise: Promise<R>
    if (!valid()) {
      promise = Promise.reject(misuse())
    } else if (tx.terminal !== undefined) {
      // Після першої відмови — жодного звернення до порту.
      promise = Promise.reject(tx.terminal.failure)
    } else {
      // Сирий виняток `work` (не відмова черги) інакше лишив би чергу
      // відкритою, і команда закомітилась би без цієї дії: закриваємо її
      // `command.internal` з журналом — страховка на будь-який виняток.
      promise = work().catch((error: unknown) => {
        if (tx.terminal === undefined) {
          tx.close(INTERNAL, hookError(phase, error))
        }
        throw error
      })
      scope.pending.add(promise)
    }
    // Відмову вже записано в `tx.terminal` чи в журнал; хук, що не чекав
    // виклику, не має породити unhandled rejection.
    promise.catch(() => undefined)
    return promise
  }
  const common: FillingContext = {
    object: { kind: object.kind, name: object.name },
    user: tx.user,
    ...(tx.act === undefined ? {} : { act: { sub: tx.act.sub } }),
    at(value) {
      if (!valid()) throw misuse()
      // Годинник процесу «зараз» не замінює: відповідь без часу — вада T3.
      if (tx.now === undefined) {
        tx.anomaly(new Error("the setup statement answered no database clock"))
      }
      const moment = momentAt(value, tx.now, tx.state.catalog.timezone)
      if (typeof moment === "object") throw misuse(moment.refused)
      return moment
    },
    // Форму результату задає форма запиту; `executeRead` будує її з плану.
    read: <Q extends ServerReadQuery>(query: Q) =>
      track(async () => {
        const prepared = prepareRead(
          tx.state.catalog,
          query,
          undefined,
          HOOK_READ_LIMITS,
          // Хук діє роллю команд, а поле звіту — роллю людини: гостеві звіту немає.
          "user"
        )
        if ("error" in prepared)
          throw tx.close(
            prepared.error,
            readLimitDetail(phase, query, prepared.error)
          )
        const { object: target, plan } = prepared
        try {
          // Та сама транзакція і її роль: хук команди читає те, що бачить ядро,
          // код поля звіту — те, що бачить людина.
          const result = await executeRead(
            target,
            plan,
            async (statement, object) =>
              (await tx.enqueue([statement], { kind: "read", object })).rows,
            // `ctx.read` не має `known`: епоха бази оператора не змінює.
            null
          )
          if ("error" in result)
            throw tx.close(
              result.error,
              readLimitDetail(phase, query, result.error)
            )
          return result as ReadResultOf<Q>
        } catch (error) {
          // Відмова черги вже закрила спробу; інакше — відповідь не тієї форми.
          if (tx.terminal !== undefined) throw error
          tx.anomaly(error)
        }
      }),
    diagnose(input) {
      if (!valid()) throw misuse()
      // Ім'я, рівень і ліміт перевіряє журнал виклику: подія лишається в буфері
      // й після відкату.
      tx.record({
        name: "app.event",
        object: object.id,
        phase: phase.ordinal,
        input,
      })
    },
  }
  return { common, valid, misuse, track }
}

/**
 * Черга виклику `ctx.run`, не довша за строк команди. Хук вкладеної фази міг би
 * чекати виклику, який сам стоїть за цією фазою: без межі не скінчилось би жодне.
 */
async function turnAfter(tx: TransactionHandle, previous: Promise<unknown>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(tx.close({ code: "command.timeout" })),
      tx.deadline - performance.now()
    )
  })
  await Promise.race([previous, late]).finally(() => clearTimeout(timer))
}

function contextOf(tx: TransactionHandle, phase: HookPhase, scope: Scope) {
  const { object, op } = phase
  const { common, valid, misuse, track } = commonOf(tx, phase, scope)
  // До ядра код застосунку лише читає: рядка фази ще не записано й остаточно не
  // суджено. Судить кадр, а не `ctx`: який би `ctx` хук не взяв.
  const mayWrite = (method: "run" | "afterCommit", fix: string) => {
    const reading = frames.getStore()?.reading
    if (reading === undefined) return
    const { hook } = reading
    const { kind, name } = reading.object
    throw misuse(
      `${hook === "beforeWrite" ? "before-write-reads" : "fill-check-reads"}: ctx.${method} was called while ${hook} of ${kind}.${name} runs. ` +
        `${hook} only reads and returns ${hook === "beforeWrite" ? "the draft" : "the problems"}: the row is not stored yet. ` +
        fix,
      reading
    )
  }
  const ctx: PostingContext = {
    ...common,
    id: op.id,
    action: op.action,
    isNew: op.action === "create",
    ...(op.action === "markDeletion" ? { mark: op.mark } : {}),
    additionalProperties: phase.additionalProperties,
    // Одна реалізація під обома перевантаженнями `HookContext.run`: `null`
    // дає лише операція без рядка (`isRowlessOperation`), і це тримає фаза.
    run: ((operation: Operation) =>
      track(async () => {
        mayWrite(
          "run",
          "Write another object in onWrite, in the same transaction; when this row must refer to a new object, send a batch whose first operation creates it."
        )
        const frame = frames.getStore()!
        // Глибина — з поточної фази в ALS, а не з `ctx`: захоплений
        // кореневий `ctx` не обнуляє її.
        const depth = frame.depth + 1
        if (depth > tx.state.maxDepth) tx.abort({ code: "command.depth" })
        // Глибина не обмежує ширини: хук у циклі інакше тримав би транзакцію
        // й замки на будь-якій кількості фаз. Лічаться лише породжені фази:
        // межа вхідного пакета — окремий вхідний контракт (`BATCH_MAX`
        // конверта, `docs/architecture/data-read.md` «Конверт і обробник»).
        if (!tx.countSpawned(1)) {
          tx.abort({ code: "command.depth", reason: "phases" })
        }
        const nested = phase.nestedPhase(operation)
        // По черзі, навіть коли хук почав їх разом: замок однієї транзакції їх
        // між собою не розділяє. Відмова попередньої закрила команду, тож
        // наступна не починається.
        const runs = frame.runs!
        const turn = turnAfter(tx, runs.tail).then(() =>
          frames.run({ ...frame, depth }, nested)
        )
        runs.tail = turn
        return turn
      })) as HookContext["run"],
    // Властивість є в кожному `ctx`, а тип її дає лише проведенню: хук, що
    // перехопив би `TypeError` поза проведенням, інакше закомітив би команду
    // з пропущеним читанням для контролю. Зловживання закриває чергу.
    balances: (register: unknown, options: unknown) =>
      track(async () => {
        if (phase.balances === undefined) {
          throw misuse("ctx.balances outside posting and undoPosting")
        }
        return phase.balances(register, options)
      }),
    reject(code, options) {
      if (!valid()) throw misuse()
      const { path, shortage: raw, message } = options ?? {}
      const shortage =
        raw === undefined
          ? undefined
          : shortageOf(tx.state.catalog, object, raw)
      if (raw !== undefined && shortage === undefined) {
        throw misuse("ctx.reject with a shortage the catalog does not know")
      }
      const problem = problemOf({ code, path, message })
      if ("defect" in problem)
        throw misuse(`reject-${problem.defect}: ctx.reject ${problem.text}`)
      // Дія фази хука, а не команди: `undoPosting` позначки — це `unpost`.
      tx.abort(rejection(object, op.action, [problem], shortage))
    },
    afterCommit(fn) {
      if (!valid()) throw misuse()
      mayWrite(
        "afterCommit",
        "Register the action in onWrite, which runs after the row is stored."
      )
      tx.afterCommit.push(fn)
    },
  }
  // Типи розділяють контекст запису й проведення; рантайм — одна форма.
  return Object.freeze(ctx)
}

/**
 * The moment `ctx.at` gives for a document date; `now` is the clock of the
 * attempt. A refusal never repeats the value: it goes to the journal.
 */
// Хук JS може передати що завгодно, тож тип аргументу тут нічого не гарантує.
function momentAt(
  value: unknown,
  now: string,
  timezone: string
): string | { refused: string } {
  if (value === undefined || value === null) return now
  if (typeof value === "string") {
    if (normalDateTime(value) !== undefined) return value
    if (isDate(value)) {
      if (value === dayInZone(now, timezone)) return now
      return (
        zonedDayEnd(value, timezone) ?? {
          refused:
            "ctx-at-range: ctx.at got a day whose end is outside the years a moment can hold. " +
            "A day other than today gives its last instant, and a moment is within years 1–9999. " +
            "Check the date before ctx.at, or pass a full moment.",
        }
      )
    }
  }
  return {
    refused:
      "ctx-at-value: ctx.at got a value that is not a document date. " +
      "The value is a moment with an offset, a day YYYY-MM-DD, null or undefined. " +
      "Pass the date as the draft holds it: ctx.at(draft.values?.date).",
  }
}

/**
 * `shortage` of `ctx.reject` checked against the catalog
 * (`docs/architecture/posting.md` «Події й читання для контролю»): a register
 * the document moves (`post.recorderForeignKeys`) with a `balance` virtual
 * table, a resource of that register, exactly the key columns of the table and
 * values those columns carry. Anything else is `undefined`, a hook anomaly.
 */
// Хук JS може передати що завгодно: тип `Shortage` тут нічого не гарантує, а
// хибне місце нестачі на дроті назвало б клієнту не той регістр чи ключ.
function shortageOf(
  catalog: RuntimeCatalog,
  object: RuntimeObject,
  raw: unknown
): Shortage | undefined {
  if (!isPlainObject(raw)) return undefined
  const ref = metadataRefSchema.safeParse(raw.register)
  const { resource, key: own } = raw
  if (!ref.success || typeof resource !== "string" || !isPlainObject(own)) {
    return undefined
  }
  // Перевіряється й іде далі одна копія: геттер хука прочитано один раз.
  const key = { ...own }
  const moved = new Set(
    object.operations?.post?.recorderForeignKeys.map((fk) => fk.registerId)
  )
  const register = catalog.registers?.find(
    (r) =>
      moved.has(r.id) && r.kind === ref.data.kind && r.name === ref.data.name
  )
  const columns =
    register === undefined ? undefined : shortageKeyAttributes(register)
  if (
    register === undefined ||
    columns === undefined ||
    !register.fields.some((f) => f.role === "resource" && f.name === resource)
  ) {
    return undefined
  }
  if (
    Object.keys(key).length !== columns.length ||
    !columns.every((c) => Object.hasOwn(key, c.name))
  ) {
    return undefined
  }
  try {
    // Значення, якого колонка не несе, інакше кинуло б аж у `errorToWire`
    // обробника — без запису про хук у журналі.
    encodeColumns(columns, key)
  } catch (error) {
    if (error instanceof WireEncodeError) return undefined
    throw error
  }
  return { register: ref.data, resource, key }
}
