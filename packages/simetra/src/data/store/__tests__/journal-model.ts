import {
  operationFromWire,
  type CatalogIndex,
  type CommandError,
  type Operation,
} from "simetra/model"
import type { ServerPort } from "../source"
import type { Key, MutationResult, ServerRow, Values } from "../types"

/*
 * Модель запису ядра (план М5a Б, Р-ЖМ-1…Р-ЖМ-4): власний журнал викликів
 * моделі й спроб, які вони дали. `model.test.ts` лише генерує кроки, викликає
 * API ядра й передає сюди факти (виклик, `run`, відповідь сервера, `settled`,
 * дію користувача); очікуване модуль бере зі своїх записів і тексту спеки, а
 * діагностику ядра лише судить.
 */

/** One attempt of a mutation as the model tracks it. */
export interface ModelAttempt {
  id: string
  readonly key: Key
  /**
   * The stored scope of the key at the start; `undefined` — no row. In the
   * write profile — at the arrival of its first `run`: a queued attempt
   * starts later than its call.
   */
  scope: string | null | undefined
  /** The length of the read log when the attempt started (the same way). */
  startedAt: number
  /** The core sent its `run` (a closed runtime sends nothing). */
  sent: boolean
  /** Cancelled or dismissed by the model while unsettled. */
  cancelled: boolean
  /** Unsettled at `close` or started after it: never `ok: true`. */
  mustFail: boolean
  /** The key (or its pair) was purged after the start: no row in `settled`. */
  purged: boolean
  /** What the model's server answered: `ok` or the refusal code. */
  answer?: "ok" | CommandError["code"]
  /** The version the server wrote for an `ok` answer of a live attempt. */
  runVersion?: number
  result?: MutationResult
  /** The write profile: the call of the attempt and the `run`s bound to it. */
  call?: WriteCall
  readonly runs: BoundRun[]
}

/** A mutation in the journal as the model tracks it. */
export interface ModelEntry {
  readonly key: Key
  /** The one field the mutation writes (`title` or `notes`). */
  readonly field: string
  attempt: ModelAttempt
  /** A purge or `removed` erased its fields: no `retry`. */
  erased: boolean
  /** The number of checks before the entry was created. */
  readonly created: number
}

/**
 * One call of the write API in the write profile (Р-ЖМ-1): what the caller
 * gave, and the predecessors of its key queue at the moment of the call
 * (Р-ЖМ-4).
 */
export interface WriteCall {
  readonly seq: number
  readonly key: Key
  readonly values: Values
  readonly baseValues: Values | undefined
  readonly expectedVersion: number
  /** Earlier calls of the key unsettled at the call: they give its cells. */
  readonly before: readonly WriteCall[]
  /**
   * Earlier calls of the key settled refused and still in the journal at the
   * call. Whether such a call gives a cell the spec does not say (§7.1
   * «успадкування»): the oracle accepts both readings.
   */
  readonly lingering: readonly WriteCall[]
  /** The attempts of the call: the first and each `retry`. */
  readonly attempts: ModelAttempt[]
  /** The user cancelled it: it gives no cell to a later start (§7.1). */
  cancelled: boolean
  /** «Скасувати показ» of `unknown`: it still gives its cells. */
  dismissed: boolean
  /**
   * A purge or `removed` may have erased its fields: whether an erased call
   * still gives a cell the spec does not say, so the oracle accepts both.
   */
  erased: boolean
  /** The cells fixed at the first start of the call (a `run` or a settle). */
  cells?: ReadonlyMap<string, readonly Cell[]>
}

/** A cell an oracle accepts; `NO_CELL` — the field has none. */
type Cell = { readonly value: unknown } | typeof NO_CELL
const NO_CELL = "none"

/** A `run` the model's port received in the write profile. */
export interface ArrivedRun {
  readonly request: Parameters<ServerPort["run"]>[0]
  /** The logical operation; `undefined` — the wire does not decode. */
  readonly operation: Operation | undefined
  /** The stored scope of its key and the read log length at the arrival. */
  readonly scope: string | null | undefined
  readonly arrivedAt: number
  bound?: BoundRun
}

/** A `run` bound to the attempt of a call (Р-ЖМ-3). */
export interface BoundRun {
  readonly call: WriteCall
  readonly attempt: ModelAttempt
  /** 1 — the first `run` of the attempt, 2 — the retry of the version path. */
  readonly index: number
  readonly version: number
  /** The answer of the model's server: `ok` or the refusal code. */
  answer?: "ok" | CommandError["code"]
  reason?: string
}

/**
 * Лічильники прогонів профілю запису: оракул без своїх станів порожній
 * (поле, рівне базі; другий `run` версійного шляху; клітинка, яку спека
 * судить двома прочитаннями).
 */
export const writeCounters = { equalToBase: 0, secondRuns: 0, ambiguous: 0 }

/** Значення порівнюються як їх звіряє сервер: `null` і відсутнє — одне. */
const same = (a: unknown, b: unknown) =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/** What the write model reads from the run it judges. */
export interface WriteModelDeps {
  /** The stored scope of the task key now; `undefined` — no row. */
  readonly storedScope: (key: Key) => string | null | undefined
  /** The length of the fake read log now. */
  readonly logLength: () => number
  /** The runtime is closed. */
  readonly closed: () => boolean
  /** The task row of the fake server at a version (a moment of its clock). */
  readonly serverRow: (key: Key, at: number) => ServerRow | undefined
  /** A violation seen outside a step: the step check fails with it. */
  readonly violation: (message: string) => void
  /** The write profile (Р-ЖМ-1): calls, the key queue and Ж1–Ж2. */
  readonly write: boolean
  readonly index: CatalogIndex
}

export function createWriteModel(deps: WriteModelDeps) {
  // Журнал моделі: мутація ключа, доки її не прибрав успіх, дія чи `close`.
  const journal = new Map<Key, ModelEntry>()
  const attempts: ModelAttempt[] = []
  const attemptById = new Map<string, ModelAttempt>()
  // Спроба, чий `run` порт чекає синхронно під час виклику (старі профілі).
  let sending: ModelAttempt | undefined

  /** Starts tracking an attempt; `sending` links it to the `run` it sends. */
  const begin = (key: Key) => {
    const attempt: ModelAttempt = {
      id: "",
      key,
      scope: deps.storedScope(key),
      startedAt: deps.logLength(),
      sent: false,
      cancelled: false,
      mustFail: deps.closed(),
      purged: false,
      runs: [],
    }
    // Профіль запису прив'язує `run` до виклику розбором запиту (Р-ЖМ-3).
    if (!deps.write) sending = attempt
    return attempt
  }

  /** The attempt the `run` now arriving belongs to (old profiles). */
  const takeSending = () => {
    const attempt = sending
    sending = undefined
    return attempt
  }

  /** Records the mutation a call returned and watches its `settled`. */
  const track = (
    attempt: ModelAttempt,
    mutation: { id: string; settled: Promise<MutationResult> }
  ) => {
    sending = undefined
    attempt.id = mutation.id
    attempts.push(attempt)
    attemptById.set(mutation.id, attempt)
    if (deps.closed() && attempt.sent)
      deps.violation(`${mutation.id}: sent after close`)
    if (!deps.write) {
      void mutation.settled.then((result) => settled(attempt, result))
      return
    }
    // Ж1: `settled` ніколи не відхиляється (§7.1).
    mutation.settled.then(
      (result) => settled(attempt, result),
      () => deps.violation(`${mutation.id}: Ж1: settled rejected`)
    )
  }

  const settled = (attempt: ModelAttempt, result: MutationResult) => {
    attempt.result = result
    const at = `${attempt.key} ${attempt.id}`
    if (result.ok && attempt.mustFail)
      deps.violation(`${at}: settled ok after close`)
    // Скасована спроба нічого не пише й рядків не віддає.
    if (
      result.ok &&
      attempt.cancelled &&
      result.rows.some((r) => r !== undefined)
    )
      deps.violation(`${at}: a cancelled attempt settled with a row`)
    if (result.ok && attempt.purged && result.rows[0] !== undefined)
      deps.violation(`${at}: settled with a row of a key purged in flight`)
    if (deps.write) judgeSettled(attempt, result, at)
    // Локальна відмова профілю запису (розбіжна база, перечитування без
    // доказу) осідає без `run`: сервер нічого не відповідав (§7.1).
    const local = deps.write && !result.ok && attempt.runs.length === 0
    if (!attempt.mustFail && !attempt.cancelled && !local) {
      // Результат — той, що дав сервер моделі, без автоповтору й підміни.
      const answer = result.ok ? "ok" : result.error.code
      if (attempt.answer !== answer)
        deps.violation(
          `${at}: settled ${answer}, the server answered ${String(attempt.answer)}`
        )
    }
    if (result.ok && result.rows[0] !== undefined) {
      const row = result.rows[0]
      const server = deps.serverRow(attempt.key, row.version)
      for (const [field, value] of Object.entries(row.values)) {
        if (!Object.is(server?.values[field], value))
          deps.violation(`${at}: settled ${field} ≠ server at ${row.version}`)
      }
    }
    // Успіх прибирає мутацію з журналу; відмова лишає її (§6.5).
    const entry = journal.get(attempt.key)
    if (result.ok && entry?.attempt === attempt) journal.delete(attempt.key)
  }

  /** The model forgets the `run` link, as after a call that returned nothing. */
  const unsend = () => {
    sending = undefined
  }

  // ── Профіль запису: журнал викликів, черга ключа, Ж1–Ж2 ──
  const calls: WriteCall[] = []
  const arrived: ArrivedRun[] = []

  const current = (call: WriteCall) => call.attempts[call.attempts.length - 1]!
  const unsettled = (call: WriteCall) => current(call).result === undefined
  /** The call stays in the journal refused: its user has not acted yet. */
  const refusedInJournal = (call: WriteCall) => {
    const result = current(call).result
    return (
      result !== undefined &&
      !result.ok &&
      // `DataError` (`journal-full`, стерто, `close`) у журналі не лишається.
      typeof result.error.code === "string" &&
      result.error.code.startsWith("command.") &&
      !call.cancelled &&
      !call.dismissed
    )
  }

  /**
   * A call of the write API (Р-ЖМ-4): its predecessors are fixed now — every
   * earlier call of the key still unsettled; a refusal still in the journal
   * is the ambiguous reading.
   */
  const call = (
    attempt: ModelAttempt,
    given: {
      key: Key
      values: Values
      baseValues: Values | undefined
      expectedVersion: number
    }
  ): WriteCall => {
    const ofKey = calls.filter((c) => c.key === given.key && !c.cancelled)
    const made: WriteCall = {
      seq: calls.length,
      ...given,
      before: ofKey.filter(unsettled),
      lingering: ofKey.filter(refusedInJournal),
      attempts: [attempt],
      cancelled: false,
      dismissed: false,
      erased: false,
    }
    attempt.call = made
    calls.push(made)
    return made
  }

  /** A `retry` of the call: a new attempt of the same fields and base. */
  const retried = (made: WriteCall, attempt: ModelAttempt) => {
    attempt.call = made
    made.attempts.push(attempt)
  }

  /**
   * The cells of the call (§7.1 «успадкування», Р-ЖМ-4): of each field — the
   * value of the nearest predecessor that carries it, not cancelled, else
   * the caller's `baseValues`. The cells a reading of the spec leaves open
   * (a lingering refusal, an erased predecessor) are accepted both ways.
   */
  const cellsOf = (made: WriteCall) => {
    if (made.cells !== undefined) return made.cells
    const nearest = [...made.before, ...made.lingering]
      .filter((p) => !p.cancelled)
      .sort((a, b) => b.seq - a.seq)
    const cells = new Map<string, Cell[]>()
    for (const field of Object.keys(made.values)) {
      const options: Cell[] = []
      let definite = false
      for (const p of nearest) {
        if (!Object.hasOwn(p.values, field)) continue
        options.push({ value: p.values[field] })
        if (made.before.includes(p) && !p.erased) {
          definite = true
          break
        }
      }
      if (!definite)
        options.push(
          made.baseValues !== undefined && Object.hasOwn(made.baseValues, field)
            ? { value: made.baseValues[field] }
            : NO_CELL
        )
      if (options.length > 1) writeCounters.ambiguous++
      cells.set(field, options)
    }
    made.cells = cells
    return cells
  }

  /** The port received a `run`: it is bound later, in the order of arrival. */
  const arrive = (request: ArrivedRun["request"]): ArrivedRun => {
    const decoded = operationFromWire(deps.index, request.operation)
    const operation = decoded.ok ? decoded.value : undefined
    const key =
      operation !== undefined && "id" in operation ? operation.id : undefined
    const run: ArrivedRun = {
      request,
      operation,
      scope: key === undefined ? undefined : deps.storedScope(key),
      arrivedAt: deps.logLength(),
    }
    arrived.push(run)
    return run
  }

  /**
   * Binds each `run` not yet bound, in the order of arrival (Р-ЖМ-3), to the
   * head of the model key queue: the attempt of the key awaiting the retry
   * of its version path, else the first call whose current attempt is
   * unsettled and sent nothing. It runs after the microtasks of a step, so
   * the model has heard every settle before the next `run` of the key.
   * Тимчасово, до #111: квитанції дадуть `mutationId` на дроті, і прив'язка
   * перейде на нього.
   */
  const bind = () => {
    for (const run of arrived.splice(0)) {
      const op = run.operation
      if (op === undefined || !("id" in op) || op.id === undefined) {
        deps.violation("Ж2: a run that names no key of a call")
        continue
      }
      const key = op.id
      const ofKey = calls.filter((c) => c.key === key)
      const awaiting = ofKey.find((c) => {
        const a = current(c)
        return a.result === undefined && a.runs.length > 0
      })
      const fresh = (c: WriteCall, settledToo: boolean) => {
        const a = current(c)
        return (
          !c.cancelled &&
          a.runs.length === 0 &&
          (a.result === undefined || (settledToo && a.mustFail))
        )
      }
      const made =
        awaiting ??
        ofKey.find((c) => fresh(c, false)) ??
        // Закриття в тому самому кроці осіло спробу після її `run`.
        ofKey.find((c) => fresh(c, true))
      if (made === undefined) {
        deps.violation(`${key}: Р-ЖМ-3: a run bound to no call`)
        continue
      }
      const attempt = current(made)
      const version =
        "expectedVersion" in op && typeof op.expectedVersion === "number"
          ? op.expectedVersion
          : Number.NaN
      const bound: BoundRun = {
        call: made,
        attempt,
        index: attempt.runs.length + 1,
        version,
      }
      if (attempt.runs.length === 0) {
        attempt.startedAt = run.arrivedAt
        attempt.scope = run.scope
      }
      attempt.sent = true
      attempt.runs.push(bound)
      run.bound = bound
      judgeRun(run, bound)
    }
  }

  /**
   * Ж1 (другий `run`) і Ж2 (§7.1 «Хост чує `ok`…», «База — клітинки й
   * версія», «Конфлікт»): `run` несе дію й ключ виклику, рівно дані поля з
   * тими самими значеннями, навіть рівні базі; `expectedValues` — клітинки
   * цих полів при `baseValues`; версія з `baseValues` — версія рядка
   * сервера, якому дорівнює кожна клітинка.
   */
  const judgeRun = (run: ArrivedRun, bound: BoundRun) => {
    const { call: made, attempt, index, version } = bound
    const at = `${made.key} ${attempt.id} run ${index}`
    const flag = (message: string) => deps.violation(`${at}: ${message}`)
    const op = run.operation!
    if (index > 1) {
      // Другий `run` — лише повтор версійного шляху `update` з `baseValues`
      // після відмови `conflict` `version` першого (§7.1 «Конфлікт»).
      const first = attempt.runs[0]!
      if (
        index > 2 ||
        made.baseValues === undefined ||
        first.answer !== "command.conflict" ||
        first.reason !== "version"
      ) {
        flag(
          `Ж1: a run after ${String(first.answer)} ${String(first.reason)} of the attempt`
        )
        return
      }
      if (!(version > first.version))
        flag(`Ж2: the version path retried at ${version}, not newer`)
      writeCounters.secondRuns++
    }
    if (op.action !== "update") {
      flag(`Ж2: ${op.action} for an update call`)
      return
    }
    if (op.tabularSections !== undefined)
      flag("Ж2: an update call sent tabular sections")
    // Рівно поля виклику з тими самими значеннями, навіть рівні базі.
    const values = op.values ?? {}
    const given = Object.keys(made.values)
    if (
      Object.keys(values).length !== given.length ||
      given.some(
        (f) => !Object.hasOwn(values, f) || !same(values[f], made.values[f])
      )
    )
      flag(
        `Ж2: values ${JSON.stringify(values)}, the call gave ${JSON.stringify(made.values)}`
      )
    const cells = cellsOf(made)
    const expected = op.expectedValues
    const row = deps.serverRow(made.key, version)
    const rowHolds = row !== undefined && row.version === version
    if (made.baseValues !== undefined) {
      if (expected === undefined) {
        flag("Ж2: a call with baseValues sent no expectedValues")
        return
      }
      if (
        Object.keys(expected).length !== given.length ||
        !given.every((f) => Object.hasOwn(expected, f))
      )
        flag(
          `Ж2: expectedValues ${JSON.stringify(expected)} for fields ${given.join(",")}`
        )
      for (const f of given) {
        const options = cells.get(f)!
        if (!options.some((c) => c !== NO_CELL && same(c.value, expected[f])))
          flag(
            `Ж2: cell ${f} ${JSON.stringify(expected[f])}, the model ${JSON.stringify(options)}`
          )
        if (same(values[f], expected[f])) writeCounters.equalToBase++
      }
      // Версія спроби з `baseValues` — версія рядка, з яким звірено кожну
      // клітинку: рядок сервера на цій версії несе саме ці значення.
      if (!rowHolds)
        flag(`Ж2: version ${version} the key never had on the server`)
      else
        for (const f of given)
          if (!same(row.values[f], expected[f]))
            flag(
              `Ж2: cell ${f} ${JSON.stringify(expected[f])} ≠ server ${JSON.stringify(row.values[f])} at ${version}`
            )
      return
    }
    if (expected !== undefined)
      flag("Ж2: a call without baseValues sent expectedValues")
    // Без `baseValues` — версія викликача, або версія рядка, з яким звірено
    // успадковану клітинку кожного поля (§7.1, чернетка явного режиму).
    if (version === made.expectedVersion) return
    const checked =
      rowHolds &&
      given.every((f) =>
        cells.get(f)!.some((c) => c !== NO_CELL && same(c.value, row.values[f]))
      )
    if (!checked)
      flag(
        `Ж2: version ${version}, the caller's ${made.expectedVersion}, and no inherited cell of each field matches it`
      )
  }

  /**
   * Ж1 (§7.1 «Хост чує `ok` лише з відповіді сервера на `run` цієї
   * спроби»): `ok` осідає лише після відповіді `ok` сервера моделі на `run`,
   * прив'язаний до цієї спроби. Осілий виклик фіксує свої клітинки.
   */
  const judgeSettled = (
    attempt: ModelAttempt,
    result: MutationResult,
    at: string
  ) => {
    if (attempt.call !== undefined) cellsOf(attempt.call)
    if (!result.ok) return
    const last = attempt.runs[attempt.runs.length - 1]
    if (last === undefined)
      deps.violation(`${at}: Ж1: settled ok without a run`)
    else if (last.answer !== "ok")
      deps.violation(
        `${at}: Ж1: settled ok, its run answered ${String(last.answer)}`
      )
  }

  /** The user cancelled the call (§6.5): no cell to later starts. */
  const cancel = (made: WriteCall) => {
    made.cancelled = true
    if (current(made).result === undefined) current(made).cancelled = true
  }

  /** «Скасувати показ» of `unknown`: its cells stay (§7.1). */
  const dismiss = (made: WriteCall) => {
    made.dismissed = true
    if (current(made).result === undefined) current(made).cancelled = true
  }

  /** A purge or `removed` may have erased the fields of these calls. */
  const erase = (which: (made: WriteCall) => boolean) => {
    for (const made of calls) if (which(made)) made.erased = true
  }

  /** Keys with a call in the journal: unsettled or refused awaiting the user. */
  const liveKeys = () => [
    ...new Set(
      calls.filter((c) => unsettled(c) || refusedInJournal(c)).map((c) => c.key)
    ),
  ]

  return {
    journal,
    attempts,
    attemptById,
    begin,
    takeSending,
    track,
    unsend,
    call,
    retried,
    arrive,
    bind,
    cancel,
    dismiss,
    erase,
    liveKeys,
  }
}
