import {
  CommandFailure,
  operationFromWire,
  type CommandError,
} from "simetra/model"
import fc from "fast-check"
import { vi } from "vitest"
import { coreInternals } from "../core"
import { mutationStatus } from "../mutation-status"
import type { ServerPort } from "../source"
import {
  DEFAULT_CORE_LIMITS,
  type Key,
  type Mutation,
  type MutationResult,
  type Values,
} from "../types"
import {
  POSTING_OBJECTS,
  S,
  TASK,
  key,
  setup,
  settle,
  taskValues,
} from "./core-support"
import { cardOf, rowOf, withoutRows } from "./overlay-harness"

/*
 * Модель команд проведення (спека пакета команди §5.2, §5.3): `perform` над
 * справжнім ядром і фейковим сервером, `run` і читання в руках кроків. Склад
 * пакета модель рахує сама — за останньою відповіддю про ключ, яку ядро
 * дістало до старту спроби; функції пакета вона не кличе, інакше судила б ядро
 * його ж кодом. Стан сервера дає лише фейк.
 */

const EPOCH = "e".repeat(64)
/** Останній ключ не має вигляду: сховище його рядка не тримає ніколи. */
const KEYS: readonly Key[] = [key(1), key(2), key(3)]
const VIEWED = 2
const FIELDS = ["title", "notes"] as const
const BUSY: CommandError = { code: "command.busy", fate: "not_applied" }

type Action = "update" | "post" | "unpost" | "markDeletion"

/** Як сервер моделі відповідає на утриманий `run`. */
const HOWS = ["ok", "bare", "busy", "shortage", "lost"] as const

export type PostingStep =
  | {
      readonly t: "call"
      readonly action: Action
      readonly k: number
      /** Поля `values` — бітами {@link FIELDS}. */
      readonly fields: number
      /** Версія викликача: сервера, останньої відповіді чи останнього власного запису. */
      readonly version: "server" | "seen" | "written"
      readonly mark: boolean
    }
  | { readonly t: "make"; readonly posts: boolean; readonly again: boolean }
  | {
      readonly t: "answer"
      readonly pick: number
      readonly how: (typeof HOWS)[number]
    }
  | { readonly t: "reads"; readonly hold: boolean }
  | { readonly t: "read"; readonly pick: number }
  | { readonly t: "refresh"; readonly k: number }
  | { readonly t: "foreign"; readonly k: number; readonly posts: boolean }
  | { readonly t: "act"; readonly pick: number }
  | { readonly t: "time"; readonly ms: number }

const one = <T extends string>(t: T) => fc.constant(t)
const k = fc.nat({ max: KEYS.length - 1 })
const pick = fc.nat({ max: 5 })

export const POSTING_STEP: fc.Arbitrary<PostingStep> = fc.oneof(
  {
    weight: 10,
    arbitrary: fc.record({
      t: one("call"),
      action: fc.constantFrom<Action>(
        ...(["update", "update", "post", "post", "unpost"] as const),
        "markDeletion"
      ),
      k,
      fields: fc.nat({ max: 3 }),
      version: fc.constantFrom("server", "seen", "written"),
      mark: fc.boolean(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      t: one("make"),
      posts: fc.boolean(),
      again: fc.boolean(),
    }),
  },
  {
    weight: 10,
    arbitrary: fc.record({
      t: one("answer"),
      pick,
      how: fc.constantFrom<(typeof HOWS)[number]>("ok", "ok", ...HOWS),
    }),
  },
  { weight: 2, arbitrary: fc.record({ t: one("reads"), hold: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({ t: one("read"), pick }) },
  { weight: 2, arbitrary: fc.record({ t: one("refresh"), k }) },
  {
    weight: 3,
    arbitrary: fc.record({ t: one("foreign"), k, posts: fc.boolean() }),
  },
  { weight: 4, arbitrary: fc.record({ t: one("act"), pick }) },
  {
    weight: 1,
    arbitrary: fc.record({
      t: one("time"),
      ms: fc.constantFrom(1_000, 6_000, DEFAULT_CORE_LIMITS.runTimeoutMs),
    }),
  }
)

/** Стани, яких мусить дійти закріплений прогін: без них оракул порожній. */
export const emptyPostingCounters = () => ({
  // Рядки таблиці складу §5.2.
  "[update, post] by post": 0,
  "[create, post]": 0,
  "[post]": 0,
  "[update, post] by update": 0,
  "[update]": 0,
  "[unpost]": 0,
  "[markDeletion]": 0,
  // Склад на старті інший, ніж у мить виклику, в обидва боки.
  "posted while it waited": 0,
  "unposted while it waited": 0,
  "read before the package": 0,
  "the row behind the server": 0,
  "the second operation refused": 0,
  "a package of two unknown": 0,
  "run after its deadline": 0,
  "a mark moved by a package": 0,
  "post over an unsettled mutation": 0,
  "retry of a post over an unsettled mutation": 0,
  "a create with lines": 0,
  // Обидва шляхи повтору: той самий вміст новим викликом і дія журналу.
  "a create with lines called again": 0,
  "a create with lines retried": 0,
  "a refusal covered by another action": 0,
})
export const postingCounters = emptyPostingCounters()

interface Attempt {
  readonly mutation: Mutation
  result?: MutationResult
  runs: number
}

interface Call {
  readonly seq: number
  readonly key: Key
  readonly action: Action | "create"
  readonly creates: boolean
  readonly values: Values
  /** Рядки нового документа; `undefined` — виклик їх не несе. */
  readonly lines: readonly Values[] | undefined
  readonly mark: boolean
  /** Версія, яку шле виклик; позначку рухають власні записи, яких вона чекала. */
  sends: number
  /** Стан «проведено», який модель бачила в мить виклику. */
  readonly posted: boolean | undefined
  readonly attempts: Attempt[]
  acted: boolean
}

type Request = Parameters<ServerPort["run"]>[0]
interface Held {
  readonly request: Request
  readonly call: Call
  readonly attempt: Attempt
  readonly resolve: (value: unknown) => void
  readonly reject: (error: unknown) => void
}

interface Seen {
  readonly version: number
  readonly posted: boolean
}

/**
 * Рядки `n`-го створення: жодного, один чи два. За номером, а не кроком: нове
 * поле кроку зсунуло б закріплене насіння.
 */
const linesFor = (n: number): readonly Values[] | undefined =>
  n % 3 === 0
    ? undefined
    : Array.from({ length: n % 3 }, (_, i) => ({
        ref: key(1000 + 10 * n + i),
        qty: n + i,
      }))

const current = (call: Call) => call.attempts.at(-1)!
const stateOf = (call: Call) => mutationStatus(current(call).mutation).state
const REFUSED = ["failed", "conflict", "unknown"]

/** Один прогін моделі; кидає на першому порушенні. */
export async function runPosting(steps: readonly PostingStep[]) {
  const held: Held[] = []
  const calls: Call[] = []
  const seen = new Map<Key, Seen>()
  // Рядки ключа, прочитані за поточний крок: одна відповідь може принести той
  // самий ключ карткою й списком різних версій, а ядро складає за рядком власного
  // перечитування, не за сусіднім.
  const read = new Map<Key, Seen[]>()
  const violations: string[] = []
  const flag = (message: string) => violations.push(message)
  /** Виклики, чиє створення з рядками вже йшло на дріт. */
  const sentLines = new Set<Call>()
  let made = 0
  let holding = false

  const deliver = (row: unknown, byRead = false) => {
    const { id, version, posted } = row as Record<string, unknown>
    if (typeof id !== "string" || typeof posted !== "boolean") return
    const at = Number(version)
    if (byRead) read.set(id, [...(read.get(id) ?? []), { version: at, posted }])
    // Старіша відповідь новішої не заступає: сховище тримає новішу версію.
    if ((seen.get(id)?.version ?? 0) <= at)
      seen.set(id, { version: at, posted })
  }

  /** Операції, які мусить нести дріт виклику, що стартує над рядком `over`. */
  const expected = (
    call: Call,
    over: Seen | undefined
  ): Record<string, unknown>[] => {
    const { key: id, values } = call
    const post = { action: "post", id }
    const version = { expectedVersion: call.sends }
    const empty = Object.keys(values).length === 0
    if (call.creates)
      return call.action === "post"
        ? [{ action: "create", id }, post]
        : [{ action: "create", id }]
    switch (call.action) {
      case "post":
        return empty
          ? [{ ...post, ...version }]
          : [{ action: "update", id, ...version }, post]
      case "update":
        return over?.posted === true
          ? [{ action: "update", id, ...version }, post]
          : [{ action: "update", id, ...version }]
      case "markDeletion":
        return [{ action: "markDeletion", id, ...version, mark: call.mark }]
      default:
        return [{ action: call.action, id, ...version }]
    }
  }

  const count = (call: Call, operations: number, over: Seen | undefined) => {
    const c = postingCounters
    if (call.creates) {
      if (operations === 2) c["[create, post]"]++
    } else if (call.action === "post")
      c[operations === 2 ? "[update, post] by post" : "[post]"]++
    else if (call.action === "unpost") c["[unpost]"]++
    else if (call.action === "markDeletion") c["[markDeletion]"]++
    else {
      c[operations === 2 ? "[update, post] by update" : "[update]"]++
      if (call.posted === false && operations === 2)
        c["posted while it waited"]++
      if (call.posted === true && operations === 1)
        c["unposted while it waited"]++
      if (call.key === KEYS[VIEWED]) c["read before the package"]++
      const row = h.fake.row(TASK, call.key)
      if (row !== undefined && row.version > (over?.version ?? 0))
        c["the row behind the server"]++
    }
  }

  /**
   * Рядок, який ядро справді застосувало: доставлену відповідь воно могло й
   * відкинути, а пакет складає за своїм рядком. Ключа без власника сховище не
   * тримає — тоді судить остання відповідь.
   */
  const applied = (id: Key): Seen | undefined => {
    const entry = coreInternals(h.core).objects.get(TASK)?.rows.get(id)
    const posted = entry?.row?.values.posted
    return entry !== undefined && typeof posted === "boolean"
      ? { version: entry.version, posted }
      : undefined
  }

  // `run` іде ще всередині виклику, до повернення мутації: його прив'язують
  // після кроку, а рядок, над яким його складено, — у мить надходження.
  const arrived: (Pick<Held, "request" | "resolve" | "reject"> & {
    readonly over: Seen | undefined
    readonly beside: readonly Seen[]
  })[] = []
  const arrive: ServerPort["run"] = (request) => {
    const first = (request.batch ?? [request.operation])[0]!
    const id = "id" in first ? first.id! : ""
    const over = applied(id) ?? seen.get(id)
    const beside = [...(read.get(id) ?? [])]
    return new Promise((resolve, reject) =>
      arrived.push({ request, resolve, reject, over, beside })
    )
  }

  /** Кожна спроба створення шле рядки виклику, з тими самими ключами. */
  const judgeLines = (call: Call, request: Request) => {
    const wires = request.batch ?? [request.operation]
    const sent = wires.map((wire) => {
      const decoded = operationFromWire(h.fake.index, wire)
      if (!decoded.ok) throw new Error("the model: a wire does not decode")
      const { value } = decoded
      return "tabularSections" in value
        ? value.tabularSections?.lines
        : undefined
    })
    const want = wires.map((_, i) => (i === 0 ? call.lines : undefined))
    if (JSON.stringify(sent) !== JSON.stringify(want))
      flag(
        `call ${call.seq}: sent lines ${JSON.stringify(sent)}, not ${JSON.stringify(want)}`
      )
    if (call.lines === undefined) return
    postingCounters["a create with lines"]++
    if (sentLines.has(call)) postingCounters["a create with lines retried"]++
    else if ([...sentLines].some((c) => c.key === call.key))
      postingCounters["a create with lines called again"]++
    sentLines.add(call)
  }

  const bind = () => {
    for (const run of arrived.splice(0)) bindOne(run)
  }
  const bindOne = ({
    over: last,
    beside,
    ...run
  }: (typeof arrived)[number]) => {
    const wires = run.request.batch ?? [run.request.operation]
    const id = "id" in wires[0]! ? wires[0].id : undefined
    const call = calls.find((c) => c.key === id && stateOf(c) === "pending")
    if (call === undefined) {
      flag(`a run of ${id} without a pending call`)
      return
    }
    const attempt = current(call)
    const at = `call ${call.seq} ${call.action}`
    if (++attempt.runs > 1) flag(`${at}: a second run of one attempt`)
    if (held.some((h) => h.call.key === id && h.attempt.result === undefined))
      flag(`${at}: two runs of the key in flight`)
    const got = wires.map((wire) => ({
      action: wire.action,
      id: "id" in wire ? wire.id : undefined,
      ...("expectedVersion" in wire && wire.expectedVersion !== undefined
        ? { expectedVersion: Number(wire.expectedVersion) }
        : {}),
      ...("mark" in wire ? { mark: wire.mark } : {}),
    }))
    // Останній рядок або сусідній того самого ходу, за яким склад сходиться:
    // єдине місце, де досить доставленого рядка, а не застосованого.
    const over =
      beside.find(
        (row) =>
          row.version >= call.sends &&
          JSON.stringify(got) === JSON.stringify(expected(call, row))
      ) ?? last
    // Склад за рядком, старішим за версію викликача, — за станом, якого вже
    // немає: спершу перечитування.
    if (call.action === "update" && (over?.version ?? 0) < call.sends)
      flag(`${at}: composed over version ${over?.version}, sends ${call.sends}`)
    const want = expected(call, over)
    if (JSON.stringify(got) !== JSON.stringify(want))
      flag(`${at}: sent ${JSON.stringify(got)}, not ${JSON.stringify(want)}`)
    judgeLines(call, run.request)
    count(call, wires.length, over)
    held.push({ ...run, call, attempt })
  }

  const h = setup({
    epoch: EPOCH,
    objects: POSTING_OBJECTS,
    server: (fake) => ({ read: fake.server.read, run: arrive }),
  })
  h.fake.onAnswer((answer) => {
    for (const { response } of answer.reads)
      if (response !== undefined && "rows" in response)
        for (const row of response.rows as unknown[]) deliver(row, true)
  })
  KEYS.forEach((_, i) =>
    h.fake.insert(
      TASK,
      taskValues(i + 1, { posted: i === 1, deletionMark: false })
    )
  )
  const cards = KEYS.slice(0, VIEWED).map((id) => {
    const card = cardOf(h.core, id)
    card.subscribe(() => {})
    return card
  })
  await settle()
  h.fake.hold = () => holding

  const unsettledOf = (id: Key) =>
    calls.filter(
      (c) => c.key === id && c.attempts.some((a) => a.result === undefined)
    )

  const watch = (call: Call, mutation: Mutation) => {
    const attempt: Attempt = { mutation, runs: 0 }
    call.attempts.push(attempt)
    void mutation.settled.then((result) => {
      attempt.result = result
    })
    return attempt
  }

  /** `post` за неосілою власною мутацією: `refused`, журнал без змін. */
  const judgeBusy = (
    what: string,
    busy: boolean,
    mutation: Mutation,
    before: number
  ) => {
    const status = mutationStatus(mutation)
    const refused =
      status.state === "refused" &&
      "code" in status.error &&
      status.error.code === "data.key-busy"
    if (refused !== busy)
      flag(`${what}: key-busy ${refused}, the model ${busy}`)
    if (refused && h.inspect.serviceSizes().journal !== before)
      flag(`${what}: key-busy changed the journal`)
    return refused
  }

  const call = (
    action: Call["action"],
    id: Key,
    creates: boolean,
    values: Values,
    expectedVersion: number,
    mark: boolean,
    lines?: readonly Values[]
  ) => {
    const older = unsettledOf(id)
    const before = h.inspect.serviceSizes().journal
    const record: Call = {
      ...{ seq: ++made, key: id, action, creates, values, lines, mark },
      sends: expectedVersion,
      posted: seen.get(id)?.posted,
      attempts: [],
      acted: false,
    }
    const target = creates
      ? { new: true as const, key: id }
      : { key: id, expectedVersion }
    // `run` міг би піти синхронно: виклик уже мусить бути у переліку.
    const mutation = h.core.perform(TASK, action, target, {
      ...{ values, mark },
      ...(lines === undefined ? {} : { tabularSections: { lines } }),
    })
    if (mutationStatus(mutation).state === "settled") return
    const busy = action === "post" && older.length > 0
    if (judgeBusy(`call ${record.seq} post`, busy, mutation, before)) {
      postingCounters["post over an unsettled mutation"]++
      return
    }
    watch(record, mutation)
    calls.push(record)
  }

  /** Виконує утриманий `run`: сервер діє й тоді, коли відповіді вже не чекають. */
  const answer = async (run: Held, how: (typeof HOWS)[number]) => {
    held.splice(held.indexOf(run), 1)
    const { call: made, attempt } = run
    const alive = attempt.result === undefined
    const two = run.request.batch !== undefined
    if (!alive) postingCounters["run after its deadline"]++
    if (how === "busy") {
      run.reject(new CommandFailure(BUSY))
      return
    }
    h.fake.postingRefuses = how === "shortage"
    h.fake.afterWrite = how === "lost" ? "unknown" : undefined
    let value: Record<string, unknown>
    try {
      value = (await h.fake.server.run(run.request)) as typeof value
    } catch (error) {
      if (two && error instanceof CommandFailure) {
        if (error.error.code === "command.rejected")
          postingCounters["the second operation refused"]++
        if (error.error.fate === "unknown")
          postingCounters["a package of two unknown"]++
      }
      run.reject(error)
      return
    } finally {
      h.fake.postingRefuses = false
      h.fake.afterWrite = undefined
    }
    const operations = value.operations as {
      row: unknown
      previousVersion: number | null
      writtenVersion: number
    }[]
    const after = operations.at(-1)!.writtenVersion
    if (alive) {
      if (how !== "bare") deliver(operations.at(-1)!.row)
      void attempt.mutation.settled.then((result) => {
        if (!result.ok) return
        // Новіша позначка, що ще чекає, іде від версії, яку лишив цей запис:
        // її `run` прив'язують після кроку, тобто після цього осідання.
        for (const mark of calls)
          if (
            mark.action === "markDeletion" &&
            mark.seq > made.seq &&
            current(mark).result === undefined &&
            current(mark).runs === 0 &&
            mark.sends === operations[0]!.previousVersion
          ) {
            mark.sends = after
            if (two) postingCounters["a mark moved by a package"]++
          }
        if (result.writtenVersions.at(-1) !== after)
          flag(
            `call ${made.seq}: the last written version ${result.writtenVersions.join()}, the server left ${after}`
          )
        if (
          result.writtenVersions.length !== operations.length ||
          result.rows.length !== operations.length
        )
          flag(`call ${made.seq}: not one element per operation`)
      })
    }
    run.resolve(how === "bare" ? withoutRows(value) : value)
  }

  /** Чи може новіший виклик зняти відмову старшого. */
  const mayCover = (newer: Call, older: Call) => {
    if (newer.key !== older.key || newer.seq <= older.seq) return false
    if (newer.creates || older.creates) return newer.creates && older.creates
    const fields = Object.keys(older.values)
    const carries = fields.every((f) => Object.hasOwn(newer.values, f))
    if (newer.action === older.action) return carries
    const saves = [newer, older].every(
      ({ action }) => action === "update" || action === "post"
    )
    // Відмову проведення без полів збереження не вирішує.
    return saves && carries && fields.length > 0
  }

  const check = () => {
    bind()
    for (const older of calls) {
      const { result } = current(older)
      if (result === undefined || result.ok || older.acted) continue
      const inJournal = REFUSED.includes(stateOf(older))
      const fate = "fate" in result.error ? result.error.fate : undefined
      // Збереження не каже, чи проведено документ, тож непевного проведення не
      // знімає.
      const covering = calls.filter(
        (c) =>
          mayCover(c, older) &&
          !(
            fate !== "not_applied" &&
            older.action === "post" &&
            c.action === "update"
          )
      )
      // Введене зникає з рядка лише за новішим записом тих самих полів.
      if (!inJournal && covering.length === 0)
        flag(`call ${older.seq}: a refusal left the journal, nothing covers it`)
      const saved = covering.filter((c) => current(c).result?.ok === true)
      if (inJournal && saved.length > 0)
        flag(`call ${older.seq}: a covered refusal stays in the journal`)
      if (!inJournal && saved.some((c) => c.action !== older.action))
        postingCounters["a refusal covered by another action"]++
    }
    // Документ стоїть з кожним своїм рядком рівно раз, а без нього рядків немає.
    for (const { seq, key: id, creates, lines } of calls) {
      if (!creates) continue
      const want = h.fake.row(TASK, id) === undefined ? [] : (lines ?? [])
      const got = h.fake.linesOf(TASK, id, "lines")
      if (JSON.stringify(got) !== JSON.stringify(want))
        flag(
          `call ${seq}: the server has lines ${JSON.stringify(got)}, not ${JSON.stringify(want)}`
        )
    }
    cards.forEach((card, i) => {
      const row = rowOf(card)
      if (!("fields" in row)) return
      for (const c of calls)
        if (c.key === KEYS[i] && REFUSED.includes(stateOf(c)))
          for (const field of Object.keys(c.values))
            if (row.fields[field] === undefined)
              flag(`call ${c.seq}: the refused ${field} is not in the row`)
    })
    if (violations.length > 0) throw new Error(violations.join("\n"))
  }

  const run = async (s: PostingStep) => {
    read.clear()
    switch (s.t) {
      case "call": {
        const id = KEYS[s.k]!
        const server = h.fake.row(TASK, id)!.version
        const written = calls
          .filter((c) => c.key === id)
          .map((c) => current(c).result)
          .filter((r) => r?.ok === true)
          .at(-1)
        const version = {
          server,
          seen: seen.get(id)?.version ?? server,
          written: (written?.ok && written.writtenVersions.at(-1)) || server,
        }[s.version]
        const fields = FIELDS.filter((_, bit) => s.fields & (1 << bit))
        const values =
          s.action === "update" && fields.length === 0
            ? { title: `v${made}` }
            : s.action === "update" || s.action === "post"
              ? Object.fromEntries(fields.map((f) => [f, `v${made}`]))
              : {}
        call(s.action, id, false, values, version, s.mark)
        break
      }
      case "make": {
        const last = calls.filter((c) => c.creates).at(-1)
        const id = s.again && last !== undefined ? last.key : key(100 + made)
        // Ключ із неосілою спробою — синхронна помилка викликача, не мутація.
        if (unsettledOf(id).length > 0) break
        const values = { org: S, title: `n${made}`, notes: "new" }
        // Повтор того самого документа несе ті самі рядки.
        const lines =
          s.again && last !== undefined ? last.lines : linesFor(made)
        call(s.posts ? "post" : "create", id, true, values, 0, false, lines)
        break
      }
      case "answer":
        if (held.length > 0) await answer(held[s.pick % held.length]!, s.how)
        break
      case "reads":
        holding = s.hold
        if (!holding) h.fake.deliverAll()
        break
      case "read":
        if (h.fake.pending.length > 0)
          h.fake.take(s.pick % h.fake.pending.length).answer()
        break
      case "refresh":
        cards[s.k]?.refresh()
        break
      case "foreign": {
        const id = KEYS[s.k]!
        const { posted } = h.fake.row(TASK, id)!.values
        h.fake.edit(
          TASK,
          id,
          s.posts ? { posted: posted !== true } : { notes: "f" }
        )
        break
      }
      case "act": {
        const offered = calls.filter((c) => REFUSED.includes(stateOf(c)))
        const c = offered[s.pick % Math.max(1, offered.length)]
        if (c === undefined) break
        const status = mutationStatus(current(c).mutation)
        if (status.state === "failed" && status.retry !== undefined) {
          const older = unsettledOf(c.key)
          const before = h.inspect.serviceSizes().journal
          const again = status.retry()
          if (again === undefined) {
            flag(`call ${c.seq}: an offered retry did nothing`)
            break
          }
          const busy = c.action === "post" && older.length > 0
          if (judgeBusy(`retry ${c.seq}`, busy, again, before)) {
            postingCounters["retry of a post over an unsettled mutation"]++
            if (stateOf(c) !== "failed")
              flag(`retry ${c.seq}: key-busy took the refusal out`)
            break
          }
          watch(c, again)
        } else if (status.state === "unknown") {
          status.dismiss()
          c.acted = true
        } else if (status.state === "failed" || status.state === "conflict") {
          status.cancel()
          c.acted = true
        }
        break
      }
      case "time":
        await vi.advanceTimersByTimeAsync(s.ms)
    }
  }

  try {
    for (const s of steps) {
      await run(s)
      await settle()
      bind()
      check()
    }
    // Злив: жодна мутація не лишається в черзі чи в польоті.
    holding = false
    for (let i = 0; i < 4 * calls.length + 4; i++) {
      read.clear()
      h.fake.deliverAll()
      // Рядок уже в ядрі, коли відповідь запису пускає наступний: інакше
      // модель бачила б його раніше за ядро.
      await settle()
      if (held.length > 0) await answer(held[0]!, "ok")
      await settle()
      bind()
    }
    check()
    for (const c of calls)
      if (current(c).result === undefined)
        flag(`call ${c.seq}: still unsettled after the drain`)
    if (violations.length > 0) throw new Error(violations.join("\n"))
    // Пакет судять за рядком, який ядро застосувало, тож відкинуту ним новішу
    // відповідь склад не видасть: сховище звіряємо з сервером окремо.
    for (const card of cards) card.refresh()
    await settle()
    h.fake.deliverAll()
    await settle()
    for (const id of KEYS.slice(0, VIEWED)) {
      const mine = applied(id)
      const { version, values } = h.fake.row(TASK, id)!
      if (mine?.version !== version || mine.posted !== values.posted)
        throw new Error(
          `${id}: the store holds ${JSON.stringify(mine)}, the server ${version} ${String(values.posted)}`
        )
    }
    // Оракул O1 — після кожного прогону: його `afterEach` судив би всі прогони
    // разом і тримав би їхні ядра в пам'яті до кінця пошуку.
    await settle()
    const reads = h.reads.finish()
    if (reads.length > 0) throw new Error(`O1: ${reads.join("\n")}`)
  } finally {
    h.reads.stop()
    h.core.close("disposed")
  }
}
