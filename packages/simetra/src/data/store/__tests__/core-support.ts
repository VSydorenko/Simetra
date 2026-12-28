import { vi } from "vitest"
import type {
  CatalogEntry,
  CatalogEntryRegister,
  CatalogEntryAttribute,
  CommandError,
  ReadQuery,
  SignalTransport,
  SourceAdapter,
} from "simetra/model"
import { standardElementId } from "../../../model/schemas"
import {
  MEMBERSHIP_ID,
  ORGANIZATION_ID,
  catalogEntry,
  catalogEntryAttribute,
} from "../../../model/runtime/__tests__/entries"
import type { DataError } from "../../errors"
import {
  coreInternals,
  createCore,
  inspectCore,
  type CoreSession,
} from "../core"
import type { Epochs } from "../epoch"
import type { RowEntry } from "../object-store"
import type { Scope } from "../session"
import { createCoreSource, createReadLimiter, type ServerPort } from "../source"
import { collectReads, type ReadCollector } from "./oracles"
import {
  createFakeSource,
  type FakeObject,
  type FakeRead,
  type FakeSource,
} from "../testing/fake-source"
import {
  DEFAULT_CORE_LIMITS,
  type CoreLimits,
  type CoreLogEntry,
  type Key,
  type Mutation,
  type MutationResult,
  type MutationStatus,
  type RowMutation,
  type RowView,
  type Values,
  type ViewHandle,
  type ViewSnapshot,
} from "../types"

/**
 * Обв'язка тестів виглядів ядра: справжнє ядро над фейковим сервером через
 * справжні `createCoreSource` і обмежувач — тест бачить запити так, як їх
 * побачив би сервер, а не виклики внутрішніх функцій.
 */

export const TASK = "Catalog.Task"
export const ORG = "Catalog.Organization"
export const S = "00000000-0000-4000-8000-0000000000b1"

export const task: CatalogEntry = catalogEntry()
export const org: CatalogEntry = catalogEntry({
  id: ORGANIZATION_ID,
  name: "Organization",
  kindLabel: "organization",
  table: { schema: "public", name: "organization" },
  scopeColumn: "id",
  attributes: [],
  tabularSections: [],
})
export const OBJECTS = [task, org]

const stateFlag = (name: string, column: string): CatalogEntryAttribute => ({
  id: standardElementId(task.id, { logicalName: name }),
  ...{ name, column, type: "Boolean" as const },
  ...{ required: false, insert: false, update: false },
})
/**
 * Завдання з проведенням і повторним відкриттям. Журнал читає факти каталогу,
 * а не вид, тож вид лишається той самий, що в інших тестах.
 */
export const postedTask: CatalogEntry = catalogEntry({
  attributes: [
    ...task.attributes,
    stateFlag("posted", "posted"),
    stateFlag("deletionMark", "deletion_mark"),
  ],
  operationFacts: {
    create: { right: "create" },
    update: { right: "update" },
    markDeletion: { right: "markDeletion" },
    post: { right: "post" },
    unpost: { right: "unpost" },
  },
})
export const POSTING_OBJECTS = [postedTask, org]

/**
 * A nullable `Integer` sort field: of the task fields only the required `title`
 * sorts otherwise, so a view that needs `NULL` in its order takes this one.
 */
export const rankAttribute: CatalogEntryAttribute = {
  name: "rank",
  column: "rank",
  type: "Integer",
  required: false,
  insert: true,
  update: true,
}
export const rankedTask: CatalogEntry = catalogEntry({
  attributes: [...task.attributes, rankAttribute],
})

/** The task with a `BigInt` field: a `bigint` operand is legal there. */
export const bigTask: CatalogEntry = catalogEntry({
  attributes: [
    ...task.attributes,
    catalogEntryAttribute({ name: "big", column: "big", type: "BigInt" }),
  ],
})

export const MEMBER = "Catalog.OrgMember"
/** The membership catalog of the organization root with a creator. */
export const orgMember: CatalogEntry = catalogEntry({
  id: MEMBERSHIP_ID,
  name: "OrgMember",
  kindLabel: "org-member",
  table: { schema: "public", name: "org_member" },
  attributes: [
    task.attributes[0]!,
    catalogEntryAttribute({ name: "user", column: "user_id" }),
  ],
  tabularSections: [],
})
/**
 * The catalog with a root that has a creator
 * (`docs/architecture/rights-administration.md` «Id кореня й `creatorMember`»).
 */
export const ROOT_OBJECTS = [
  task,
  { ...org, rootCreate: true as const, creatorMembership: MEMBERSHIP_ID },
  orgMember,
]

export const key = (n: number): Key =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`

export interface CoreHarness {
  readonly fake: FakeSource
  readonly core: CoreSession
  readonly log: CoreLogEntry[]
  readonly inspect: ReturnType<typeof inspectCore>
  /** O1 over the reads of the core; checked in the `afterEach` of the test. */
  readonly reads: ReadCollector
}

export function setup(
  options: {
    limits?: Partial<CoreLimits>
    strict?: boolean
    mode?: "auto" | "manual"
    /** Answers rows in reverse server order: only a local sort restores it. */
    reverseRows?: boolean
    /** The catalog of the fake server and the core; default `OBJECTS`. */
    objects?: readonly CatalogEntry[]
    /** The registers of the catalog; their rows come from `setRegisterRows`. */
    registers?: readonly CatalogEntryRegister[]
    /** The adapter over the fake; default the fake's own (or `reverseRows`). */
    adapter?: (fake: FakeSource) => SourceAdapter
    /** The server port over the fake; default the fake's own. */
    server?: (fake: FakeSource) => ServerPort
    /** The monotonic clock of the core; default the core's own. */
    now?: () => number
    /** Initial visibility of the application; default visible. */
    visible?: boolean
    /** The client catalog has `rightsSnapshot`; default no (no `rights` part). */
    rightsSnapshot?: boolean
    /** Kind labels of the reports; default none. */
    reportLabels?: ReadonlyMap<string, string>
    onRightsReplaced?: Parameters<typeof createCore>[0]["onRightsReplaced"]
    onSessionChanged?: () => void
    /** The signal transport of the core; needs `rightsSnapshot` to be used. */
    signals?: SignalTransport
    /** The version epoch of the fake server; own writes answer only with one. */
    epoch?: string
    /** Objects whose module has `beforeWrite`: the fake judges the version (ADR-0096). */
    beforeWrite?: readonly FakeObject[]
  } = {}
): CoreHarness {
  const fake = createFakeSource({
    objects: options.objects ?? OBJECTS,
    ...(options.registers === undefined
      ? {}
      : { registers: options.registers }),
    mode: options.mode,
    ...(options.epoch === undefined ? {} : { epoch: options.epoch }),
    ...(options.beforeWrite === undefined
      ? {}
      : { beforeWrite: options.beforeWrite }),
  })
  const limits = { ...DEFAULT_CORE_LIMITS, ...options.limits }
  const adapter: SourceAdapter =
    options.adapter !== undefined
      ? options.adapter(fake)
      : options.reverseRows === true
        ? {
            capabilities: fake.adapter.capabilities,
            read: async (items, readOptions) => {
              const result = await fake.adapter.read(items, readOptions)
              return {
                ...result,
                items: result.items.map((item) =>
                  item.ok && "rows" in item.value
                    ? {
                        ...item,
                        value: {
                          ...item.value,
                          rows: [...item.value.rows].reverse(),
                        },
                      }
                    : item
                ),
              }
            },
          }
        : fake.adapter
  const source = createCoreSource(
    () => adapter,
    fake.index,
    createReadLimiter(limits.readParallel),
    options.server?.(fake) ?? fake.server
  )
  const log: CoreLogEntry[] = []
  const core = createCore({
    ...(options.reportLabels === undefined
      ? {}
      : { reportLabels: options.reportLabels }),
    subject: "u1",
    sortLanguage: "en-US",
    timezone: "UTC",
    source,
    index: fake.index,
    ...(options.limits === undefined ? {} : { limits: options.limits }),
    ...(options.strict === undefined ? {} : { strict: options.strict }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.visible === undefined ? {} : { visible: options.visible }),
    ...(options.rightsSnapshot === true ? { rightsSnapshot: true } : {}),
    ...(options.onRightsReplaced === undefined
      ? {}
      : { onRightsReplaced: options.onRightsReplaced }),
    ...(options.signals === undefined ? {} : { signals: options.signals }),
    ...(options.onSessionChanged === undefined
      ? {}
      : { onSessionChanged: options.onSessionChanged }),
    log: (e) => log.push(e),
  })
  const inspect = inspectCore(core)
  return {
    fake,
    core,
    log,
    inspect,
    reads: collectReads(inspect, fake, { clock: options.now }),
  }
}

/** Рядок задачі для фейкового сервера; скоуп — `S`. */
export const taskValues = (n: number, values: Values = {}): Values => ({
  ref: key(n),
  org: S,
  title: `t${n}`,
  notes: `body ${n}`,
  ...values,
})

export const seed = (fake: FakeSource, from: number, to: number) => {
  for (let n = from; n <= to; n++) fake.insert(TASK, taskValues(n))
}

/**
 * Межа часу властивості fast-check з бюджету тесту (одне джерело з таймаутом
 * vitest): прогін, що вийшов за бюджет, завершується сам і червоним, а не
 * продовжується у фоні й не зачіпає сусідній тест.
 */
export const interruptWithin = (budgetMs: number) => ({
  interruptAfterTimeLimit: Math.floor(budgetMs * 0.9),
  markInterruptAsFailure: true,
})

// Перерваний прогін fast-check не чекає: він летить далі, і його `finally`
// (закриття ядра й таймерів) інакше спрацював би вже в наступному тесті.
const runsInFlight = new Set<Promise<unknown>>()

/** Registers one model run of a property, so {@link settleRuns} can await it. */
export function modelRun<T>(run: Promise<T>): Promise<T> {
  runsInFlight.add(run)
  const done = () => runsInFlight.delete(run)
  run.then(done, done)
  return run
}

/** Awaits every model run still in flight (an interrupted one included). */
export async function settleRuns(): Promise<void> {
  while (runsInFlight.size > 0) await Promise.allSettled([...runsInFlight])
}

/** Дає дійти всім мікрозадачам відповідей (фейк доставляє мікрозадачею). */
export const settle = async (rounds = 200) => {
  for (let i = 0; i < rounds; i++) await Promise.resolve()
}

/** Ключі читання за ключами (`in` за ключем у логічній формі). */
export const keysOf = (query: ReadQuery | undefined): unknown[] => {
  if (query === undefined || !("where" in query)) return []
  const where = query.where
  return where !== undefined &&
    "op" in where &&
    where.op === "in" &&
    where.attribute === "ref"
    ? (where.value as unknown[])
    : []
}

export const isCard = (read: { query: ReadQuery | undefined }) =>
  read.query !== undefined && "id" in read.query
export const isSection = (read: { query: ReadQuery | undefined }) =>
  read.query !== undefined && "tabularSection" in read.query
export const isKeys = (read: { query: ReadQuery | undefined }) =>
  keysOf(read.query).length > 0
export const isPage = (read: { query: ReadQuery | undefined }) =>
  read.query !== undefined &&
  "limit" in read.query &&
  !("tabularSection" in read.query) &&
  keysOf(read.query).length === 0

/** The answered and pending reads of a register: `readsOf` counts only objects. */
export const registerReads = (fake: FakeSource, name: string) =>
  fake.requestParts
    .flat()
    .filter(
      ({ register: query }) =>
        query !== undefined &&
        `${query.register.kind}.${query.register.name}` === name
    )

export const readsOf = (fake: FakeSource, object: string) =>
  fake.log.filter(
    (r) =>
      r.query !== undefined &&
      `${r.query.object.kind}.${r.query.object.name}` === object
  )

/** Підписка, що рахує сповіщення й пам'ятає знімок кожного. */
export function watch(handle: ViewHandle) {
  const seen: ViewSnapshot[] = []
  const unsubscribe = handle.subscribe(() => seen.push(handle.getSnapshot()))
  return { seen, unsubscribe }
}

/** A row view variant with values. */
export type ValuedRow = Exclude<RowView, { state: "removed" | "hidden" }>

/** The row has values: neither `removed` nor `hidden`. */
export const isValued = (row: RowView | undefined): row is ValuedRow =>
  row !== undefined && row.state !== "removed" && row.state !== "hidden"

/**
 * A row mutation with every action as an optional field: a test reads the
 * action its state gives, an absent one is
 * `undefined`.
 */
export type AnyRowMutation = RowMutation & {
  readonly retry?: () => Mutation | undefined
  readonly cancel?: () => boolean
  readonly dismiss?: () => boolean
  readonly overwrite?: () => Mutation | undefined
}

/**
 * A mutation status with every field of any member as an optional field: a
 * test reads what its state gives, an absent one is
 * `undefined`.
 */
export type AnyMutationStatus = MutationStatus & {
  readonly error?: CommandError | DataError
  readonly result?: MutationResult
  readonly retry?: () => Mutation | undefined
  readonly cancel?: () => boolean
  readonly dismiss?: () => boolean
  readonly overwrite?: () => Mutation | undefined
}

/** The own mutation of any row variant, `undefined` without one. */
export const mutationOf = (
  row: RowView | undefined
): AnyRowMutation | undefined =>
  row !== undefined && "mutation" in row ? row.mutation : undefined

export const valuesOf = (snapshot: ViewSnapshot) =>
  snapshot.rows.map((r) => (isValued(r) ? r.values : undefined))

export const keysIn = (snapshot: ViewSnapshot) =>
  snapshot.rows.map((r) => r.key)

export type { FakeRead }

/**
 * Рядок 22: запит ТЧ — дві частини (рядки й шапка). Бере обидві частини
 * одного запиту; `headerAt` — мить, на яку відповідає шапка (старша за мить
 * рядків дає ТЧ над власником, чию шапку в сховищі не підтверджено версією).
 */
export function takeSection(
  fake: FakeSource,
  which: (read: FakeRead) => boolean
) {
  const section = fake.take(which)
  const header = fake.take((r) => r.log.request === section.log.request)
  return {
    section,
    header,
    answer(headerAt?: number) {
      section.answer()
      header.answer(headerAt)
    },
    fail(error: Parameters<FakeRead["fail"]>[0]) {
      section.fail(error)
      header.answer()
    },
  }
}

/**
 * Deterministic generator for the pinned runs of the model: mulberry32 by
 * default, an LCG started from `seed` (`seed * 2654435761`, as
 * `absence-epoch-replay.test.ts` counts it) when a number is given.
 */
export const seededRandom = (seed: boolean | number = true) => {
  if (typeof seed === "number") {
    let s = (seed * 2654435761) >>> 0
    return () => {
      s = (s * 1664525 + 1013904223) >>> 0
      return s / 2 ** 32
    }
  }
  let a = 0x9e3779b9
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Replaces both sources of randomness of a run, `Math.random` (the jitter of
 * the core) and `crypto.randomUUID` (the key of a created row), with streams
 * started from `seed`; returns the restore.
 */
export function pinRandomness(seed: boolean | number): () => void {
  const { random } = Math
  Math.random = seededRandom(seed)
  // Ключ створення обирає кошик горизонту й місце рядка. Потік ключів — свій:
  // спільний зсунув би джитер закріплених прогонів.
  const next = seededRandom(seed)
  const hex = (digits: number) =>
    Math.floor(next() * 16 ** digits)
      .toString(16)
      .padStart(digits, "0")
  const ids = vi
    .spyOn(crypto, "randomUUID")
    .mockImplementation(
      () => `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`
    )
  return () => {
    ids.mockRestore()
    Math.random = random
  }
}

/** Значення порівнюються як їх звіряє сервер: `null` і відсутнє — одне. */
export const same = (a: unknown, b: unknown) =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/** The writer of a test that never fills. */
export const noFill = () => Promise.reject(new Error("no fill in this test"))

/** A write straight into the stores of the core, past the owner of a scope. */
export const writeInto =
  (core: CoreSession) =>
  <X>(fn: (scope: Scope) => X): X => {
    let result: X
    core.commit(() => (result = fn({ assert() {} })), core.token())
    return result!
  }

/** Moves the clock to an epoch the case names; an epoch already gone is an error. */
export const advanceTo =
  (epochs: Pick<Epochs, "now" | "next">) => (at: number) => {
    if (epochs.now() > at) throw new Error(`epoch ${at} has passed`)
    while (epochs.now() < at) epochs.next()
    return at
  }

/**
 * Позначка розриву сигналів на записі рядка. Публічний вигляд її не показує
 * (`docs/architecture/realtime.md` «Свіжість після розриву»), тож тести, що
 * доводять її появу й зняття, читають стан сховища. Єдиний такий помічник:
 * зникає разом із самою позначкою (#1312).
 */
export const gapMarked = (e: RowEntry | undefined): boolean =>
  e?.stale.disconnect !== undefined

/** {@link gapMarked} of the stored row `key` of `object`. */
export const rowGapMarked = (
  core: CoreSession,
  object: string,
  key: Key
): boolean => gapMarked(coreInternals(core).objects.get(object)?.rows.get(key))

/** The state a shown row has, or `"gap"` while its stored row is {@link gapMarked}. */
export const gapStateOf = (
  core: CoreSession,
  object: string,
  row: RowView
): RowView["state"] | "gap" =>
  rowGapMarked(core, object, row.key) ? "gap" : row.state

/** {@link gapStateOf} of every row a view of `object` shows, in order. */
export const gapStates = (
  core: CoreSession,
  view: Pick<ViewHandle, "getSnapshot">,
  object: string = TASK
) => view.getSnapshot().rows.map((row) => gapStateOf(core, object, row))
