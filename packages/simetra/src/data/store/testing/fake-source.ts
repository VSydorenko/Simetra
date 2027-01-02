import {
  COMMAND_CORE_ERRORS,
  CommandFailure,
  LIMIT_REASONS,
  REOPEN_WITHOUT_POST,
  UUID_TEXT,
  catalogIndex,
  encodeRow,
  errorToWire,
  frozenValues,
  dataRequestSchema,
  operationFromWire,
  expectedRefusalOf,
  operationSchema,
  postAction,
  readPartFromWire,
  readQuerySchema,
  readResultToWire,
  sectionLineFields,
  type CatalogEntry,
  type CatalogEntryAttribute,
  type CatalogEntryRegister,
  type CatalogIndex,
  type CellField,
  type FieldPlaces,
  type ForeignField,
  type CommandError,
  type CommandErrorCode,
  type FieldInfo,
  type Filter,
  type ObjectFilter,
  type FilterCollator,
  type FilterFieldType,
  type KnownVersions,
  type MetadataRef,
  type Operation,
  type OrderBy,
  type ReadCells,
  type ReadQueryValue,
  type ReadQuery,
  type ReadRows,
  type RightsSnapshot,
  type WireOperation,
  type ServerReadQuery,
  type WireReadParts,
  type WireReadResult,
  type WireRowsQuery,
  cellFields,
  compareRows,
  compileFilter,
  fieldInfoOf,
  fieldInfoOfColumns,
  fieldOrderable,
  filterCollator,
  HIDDEN_VALUE,
  keyColumnAttribute,
  READ_BATCH_FOREIGN_MAX,
  registerSource,
  type RegisterTableSource,
  sameFieldValue,
} from "simetra/model"
import { scopeOf } from "../object-store"
import type { ServerFunctionAdapter } from "../../adapter"
import type {
  CoreSource,
  ReadOptions,
  RegisterPageQuery,
  ServerPort,
  StoreSource,
} from "../source"
import { createGate, issueTestFlight, type Flight } from "../sync/flight"
import {
  TEST_SITE,
  type ReadCause,
  type ReadTarget,
  type SiteCode,
  type TestSite,
} from "../sync/vocabulary"
import type { Key, ObjectName, ServerRow, Values } from "../types"

/**
 * Фейковий сервер і керований транспорт для тестів ядра T4. Сервер — джерело
 * правди з історією: кожна зміна бере наступне значення годинника, і воно ж
 * стає версією рядка (версія з послідовності, `client-write.md` «Версія рядка»). Тому відповідь можна
 * виконати на будь-яку мить історії — так моделюються асинхронна репліка й
 * запит, що обігнав пізнішу зміну («показаний рядок = стан сервера на мить
 * його читання»). Відповідь доходить і тоді, коли викликача вже немає:
 * захист від пізніх відповідей тримає ядро, а не транспорт (звіт спайку §2).
 */

type RunRequest = Parameters<ServerPort["run"]>[0]
/** Операції, які фейк виконує. */
type ServedOperation = Extract<
  Operation,
  { action: "create" | "update" | "markDeletion" | "post" | "unpost" }
>

/** Запис набору записів регістра: рядка й версії не має. */
type RegisterWrite = Extract<Operation, { action: "write" }>

/** An object as the fake takes it: a reference or `"<kind>.<name>"`. */
export type FakeObject = MetadataRef | ObjectName

/** A register source whose rows the fake serves. */
export type FakeRegisterSource =
  | RegisterTableSource
  | Exclude<RegisterPageQuery["source"], string>["virtualTable"]

/** Configuration of {@link createFakeSource}. */
export interface FakeSourceInit {
  /** The catalog the fake server serves; the client maps with the same one. */
  readonly objects: readonly CatalogEntry[]
  /** The registers of the catalog; their rows come from `setRegisterRows`. */
  readonly registers?: readonly CatalogEntryRegister[]
  /** `auto` answers every read itself; `manual` holds every read. Default `auto`. */
  readonly mode?: "auto" | "manual"
  /** The response budget in rows; see {@link FakeSource.responseRows}. */
  readonly responseRows?: number
  /** The row version epoch of the fake database; default `null`. */
  readonly epoch?: string | null
  /** The catalog snapshot hash a `version` part answers; default `"fake-snapshot"`. */
  readonly snapshotHash?: string
  /** The sort language of the fake database; default `"en-US"`. */
  readonly sortLanguage?: string
  /**
   * Objects over which the fake judges an `update` with `expectedValues` by the
   * version and refuses with `reason: "version"`. The server does so only for
   * another version epoch, whatever hooks the object has (ADR-0204): this is a
   * short way to that refusal without a switch of the epoch. Default none.
   */
  readonly beforeWrite?: readonly FakeObject[]
}

/** One read part the fake server received, in the order of arrival. */
export interface FakeReadLog {
  /** The wire query of the part, `known` taken off. */
  readonly wire: WireRowsQuery
  /** The `known` of the part, when it carried one. */
  readonly known: KnownVersions | undefined
  /** Index of the request the part arrived in. */
  readonly request: number
  /** The logical query of an object read, when the wire query decoded. */
  readonly query: ReadQuery | undefined
  /** Server clock when the read arrived. */
  readonly issuedAt: number
  /** The wire answer, once delivered. */
  response?: WireReadResult
  /** The epoch of the request's answer and its place among all answers, once it left the fake. */
  answered?: { readonly epoch: string | null; readonly order: number }
  /** The refusal, once delivered. */
  error?: unknown
}

/** One answer of the fake: its version epoch and the read parts it brought. */
export interface FakeAnswer {
  readonly epoch: string | null
  readonly reads: readonly FakeReadLog[]
}

/** One part of a request as the fake received it. */
export interface FakePart {
  readonly type: "query" | "rights" | "version"
  /** The logical query of an object `query` part, when the wire query decoded. */
  readonly query: ReadQuery | undefined
  /** The query of a register page; `query` is `undefined` then. */
  readonly register?: RegisterPageQuery
}

/** A read held by the fake transport until the test delivers it. */
export interface FakeRead {
  readonly log: FakeReadLog
  /** Logical name of the read object or register, when it decoded. */
  readonly object: ObjectName | undefined
  readonly query: ReadQuery | undefined
  /** The query of a register page; `query` is `undefined` then. */
  readonly register?: RegisterPageQuery
  readonly issuedAt: number
  /**
   * Executes the read on the server state at moment `at` (default: now) and
   * delivers the answer — or its refusal (`response-too-large`, an invalid
   * query). `at` below `issuedAt` is a stale replica.
   */
  answer(at?: number): void
  /** Delivers a refusal of the server without reading. */
  fail(error: CommandError | CommandErrorCode): void
}

/** The fake server and its controlled transport. */
export interface FakeSource {
  /** The adapter the core reads through. */
  readonly adapter: ServerFunctionAdapter
  /**
   * The server port of the core: `run` serves one `create`, `update` or
   * `markDeletion` (the version check, then the `deletionMark` of the row
   * set to the mark, even when it is the same). A
   * `create` takes the client's id, and a scope kind root with
   * `rootCreate` none: the server generates it (P4 spec §6.13); `creatorMember` is
   * accepted, no membership row is modelled. An `update` with
   * `expectedValues` is CAS by fields (ADR-0096): the version is not
   * compared, a changed field that differs from the stored one is
   * `command.conflict` `reason: "fields"`; for an object of
   * {@link FakeSourceInit.beforeWrite} `expectedValues` is ignored and a
   * version other than `expectedVersion` is `reason: "version"`. A section
   * array replaces the section whole (a row outside it is gone; a kept row
   * keeps a column its element does not carry) and raises
   * the owner version; a line naming anything but its key and the
   * section's `insert` attributes is `command.stale-client`, as T3 refuses it.
   * Without `expectedValues` a version other than
   * `expectedVersion` is `command.conflict` `version`, a kernel hash other than
   * the catalog's is `command.stale-client`) and answers in a microtask with
   * the row without lazy columns, its change and {@link epoch}; `read` is the
   * {@link adapter}'s own, so the `version` part answers {@link snapshotHash}
   * and {@link kernelHashes} in the request of the adapter's parts. Every
   * refusal of `run` comes before the write, from a rolled-back transaction:
   * `fate: "not_applied"`; see {@link afterWrite} for the other ends. A batch
   * is served whole or not at all; an operation without `expectedVersion`
   * takes the version the earlier one left on its key. An object whose
   * catalog entry has the `post` operation is posted and unposted by the state
   * rules of the server: `markDeletion` with `mark: true` of a posted row also
   * unposts it, in the same operation, and with `mark: false` is refused
   * `posted`; its movements are not modelled. A `write` changes the `records`
   * of its register by the modes and the rules of `expected` of the server;
   * keys and values compare by the type of the column, and a new value is kept
   * as the write spells it. The period is not truncated to the periodicity;
   * rights, the obligatory scope of `filter` and an empty required dimension
   * are not modelled. A package mixes no `write` with an operation on an object.
   */
  readonly server: Omit<ServerPort, "run"> & {
    run(request: RunRequest): Promise<unknown>
  }
  /**
   * The posting hook of the application refuses every `post` and `unpost`,
   * also the unposting a deletion mark starts, with `shortage` (the fake has
   * no balances to judge). Default `false`.
   */
  postingRefuses: boolean
  /**
   * The moment the server gives an `autotime` attribute sent as a day without
   * a time; default — noon of that day in UTC. A day in `expectedValues` is
   * refused, as T3 refuses it.
   */
  momentOf: (day: string) => string
  /**
   * How the server ends each `run` it serves (`docs/architecture/client-write.md` «Помилки»); `undefined` —
   * its answer. Otherwise the write commits and the answer is lost:
   * `applied` — `command.internal` with `fate: "applied"` (the answer failed
   * after the commit); `unknown` — `command.unavailable` with `fate:
   * "unknown"` (the server is in doubt at `COMMIT`); `lost` — no answer: a
   * rejection that is not a server refusal (the transport broke).
   */
  afterWrite: "applied" | "unknown" | "lost" | undefined
  /**
   * While `true`, a `run` breaks on its way: the server never gets it, and the
   * client hears the same as after {@link afterWrite} `lost`. Default `false`.
   */
  breaksBeforeRun: boolean
  /** The catalog snapshot hash a `version` part answers. */
  snapshotHash: string
  /**
   * The kernel hash per object id a `version` part answers; the catalog's own
   * to begin with. A test changes an entry to make the object incompatible.
   */
  kernelHashes: Record<string, string>
  /**
   * The read hash per register id a `version` part answers, when the fake has
   * `registers`; the catalog's own to begin with.
   */
  registerHashes: Record<string, string>
  readonly index: CatalogIndex
  /**
   * The row version epoch of the database. A part with `known` of the same
   * epoch gets markers for the rows whose version matches; with another epoch
   * (or while this is `null`) it gets full rows, as the server does.
   */
  epoch: string | null
  /**
   * The epoch of the primary, where every `run` goes: the last {@link epoch}
   * that is not `null` (`null` is a replica without one). A `versionEpoch` of
   * the request that differs from it refuses an operation with
   * `expectedVersion` as T3 does: `command.conflict` `version` after the
   * checks of the phase, without `currentVersion`.
   */
  readonly primaryEpoch: string | null
  /**
   * A restore of the database: {@link epoch} becomes `epoch`, and the row gets
   * `values` (and `sections`, each whole) under the version it already has —
   * {@link edit} always raises it. Returns that version.
   */
  restore(
    epoch: string | null,
    object: string,
    key: Key,
    values: Values,
    sections?: Readonly<Record<string, readonly Values[]>>
  ): number
  /**
   * The snapshot a `rights` part answers; with `known` equal to
   * {@link rightsVersion} the answer carries no `snapshot`. A test replaces
   * both to move the rights of the user.
   */
  rightsSnapshot: RightsSnapshot
  /** The `rightsVersion` of {@link rightsSnapshot}, 64 hex. */
  rightsVersion: string
  /** Makes the next `rights` parts fail with this error; `undefined` — answer. */
  rightsError: CommandError | undefined
  /** While `true`, a `rights` part waits until {@link releaseRights}. */
  holdRights: boolean
  /** Answers the held `rights` parts, each with the state of that moment. */
  releaseRights(): void
  /** The `known` of every `rights` part received, in order (`undefined` — none sent). */
  readonly rightsReads: readonly (string | undefined)[]
  /** The `rights` parts received: the request index, `known` and the answer. */
  readonly rightsLog: readonly {
    request: number
    known: string | undefined
    response?: unknown
  }[]
  /** The number of parts of every request received, in order. */
  readonly requests: readonly number[]
  /**
   * The parts of every request received, by request index and slot: the kind
   * of the part and, for a read, its logical query. The oracle O1 pairs them
   * with the events of `watchReads` one by one.
   */
  readonly requestParts: readonly (readonly FakePart[])[]
  /** Server clock: the moment of the last change; versions come from it. */
  readonly clock: number
  /**
   * Response budget in rows of the answer. Over it a read by keys, a card and
   * owner lines are refused `command.invalid` `response-too-large`; a page is
   * cut to its longest fitting prefix with `more: true`. Default: no limit.
   */
  responseRows: number
  /** `manual` holds every new read in {@link pending}. */
  mode: "auto" | "manual"
  /** In `auto` mode, a read matching this predicate is held anyway. */
  hold: ((read: FakeRead) => boolean) | undefined
  /** Reads held for the test, oldest first. */
  readonly pending: readonly FakeRead[]
  /** Every read received, in order. */
  readonly log: readonly FakeReadLog[]
  /**
   * Hears every answer as it leaves the fake, before the core does: the parts
   * of one read request, or one `run` (`reads` is empty).
   */
  onAnswer(listener: (answer: FakeAnswer) => void): void
  /** Requests received and not yet fully delivered. */
  readonly inFlight: number
  /** The largest {@link inFlight} seen since creation or {@link resetCounters}. */
  readonly maxInFlight: number
  resetCounters(): void
  /** Takes a held read out of the queue: by index (default the oldest) or predicate. */
  take(which?: number | ((read: FakeRead) => boolean)): FakeRead
  /** Answers every held read at the current moment, oldest first. */
  deliverAll(): void

  /** Creates a row (the key in its key field); returns its version. */
  insert(object: FakeObject, values: Values): number
  /** A foreign change of a live row: merges `values`; returns the new version. */
  edit(object: FakeObject, key: Key, values: Values): number
  /** A foreign deletion of a live row; its section lines go with it. */
  remove(object: FakeObject, key: Key): void
  /** Replaces the lines of a tabular section and raises the owner version. */
  setLines(
    object: FakeObject,
    owner: Key,
    section: string,
    lines: readonly Values[]
  ): number
  /** The lines of a section at moment `at` (default: now); none — `[]`. */
  linesOf(
    object: FakeObject,
    owner: Key,
    section: string,
    at?: number
  ): readonly Values[]
  /**
   * Replaces the rows of one source of a register, by the logical names of its
   * columns; returns the tick. A `write` of {@link server} changes only
   * `records`: the fake computes no slice, no balances from movements,
   * takes no parameter of the source into account and hides no row by scope.
   */
  setRegisterRows(
    register: FakeObject,
    source: FakeRegisterSource,
    rows: readonly Values[]
  ): number
  /** The rows of one source of a register now. */
  registerRows(
    register: FakeObject,
    source: FakeRegisterSource
  ): readonly Values[]
  /** The row at moment `at` (default: now), visibility aside. */
  row(object: FakeObject, key: Key, at?: number): ServerRow | undefined
  /**
   * From the next tick on, rows only of these scopes are visible (as RLS);
   * `undefined` — all. Visibility is part of the history: a read answered at
   * an earlier moment sees the visibility of that moment. Returns the tick.
   */
  setVisibleScopes(scopes: Iterable<string | null> | undefined): number
  /**
   * The same for one object on top of {@link setVisibleScopes}: its rows are
   * visible only in these scopes (rights that differ per object, as RLS);
   * `undefined` — no extra limit. Part of the history too. Returns the tick.
   */
  setObjectScopes(
    object: FakeObject,
    scopes: Iterable<string | null> | undefined
  ): number
  /** Marks a row as alone exceeding the response budget. */
  oversize(object: FakeObject, key: Key, on?: boolean): void
}

interface Revision<T> {
  readonly at: number
  readonly value: T | null
}

const nameOf = (object: FakeObject): ObjectName =>
  typeof object === "string" ? object : `${object.kind}.${object.name}`

/** Значення на мить `at`: остання ревізія не пізніше за неї. */
function valueAt<T>(history: readonly Revision<T>[], at: number): T | null {
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i]!.at <= at) return history[i]!.value
  }
  return null
}

const toError = (error: CommandError | CommandErrorCode): CommandError =>
  typeof error === "string" ? { code: error } : error

const tooLarge = () =>
  new CommandFailure({
    code: "command.invalid",
    reason: LIMIT_REASONS.responseTooLarge,
  })

const DAY = /^\d{4}-\d{2}-\d{2}$/

/** Місце в переліку текстом фіксованої ширини: порядок тексту — його порядок. */
const rank = (at: number): string => String(at).padStart(6, "0")

/**
 * Значення ключової колонки з типом, за яким його впорядковує база. Ключ —
 * фізичні колонки: пара дає дві (мітку виду й id), перерахування — мітку, а
 * решта типів без порядку `orderBy` (`Ref`) — як ключ.
 */
function keyValue(
  attribute: CatalogEntryAttribute,
  column: string
): { type: FilterFieldType; of: (value: unknown) => unknown } {
  const { pair, enumValues, type } = attribute
  const nullable = (of: (value: unknown) => unknown) => (value: unknown) =>
    value === null || value === undefined ? null : of(value)
  if (pair?.typeColumn === column) {
    // Колонка типу пари — `COLLATE "C"`: порядок кодових одиниць, а не мови
    // бази.
    const labels = pair.targets.map((t) => t.label).sort()
    return {
      type: "Key",
      of: nullable((value) => {
        const { type: name } = value as { type: string }
        const target = pair.targets.find((t) => nameOf(t.object) === name)!
        return rank(labels.indexOf(target.label))
      }),
    }
  }
  if (pair !== undefined) {
    return {
      type: "Key",
      of: nullable((value) => (value as { id: string }).id),
    }
  }
  // Колонка ключа джерела стоїть у ньому сама, тож порядок тут — міток.
  if (enumValues !== undefined) {
    const labels = enumValues.map((v) => v.label).sort()
    return {
      type: "Key",
      of: nullable((value) =>
        rank(labels.indexOf(enumValues.find((v) => v.name === value)!.label))
      ),
    }
  }
  return {
    type: fieldOrderable({ type }) ? type : "Key",
    of: (value) => value,
  }
}

/**
 * Порядок джерела регістра (`docs/architecture/registers.md` «Серверне
 * читання»): члени `orderBy`, далі за зростанням кожна колонка ключа, якої в
 * них немає. Ключ складений, тож `compareRows` отримує по одному члену.
 */
function sourceComparator(
  orderBy: OrderBy,
  table: {
    readonly columns: readonly CatalogEntryAttribute[]
    readonly key: readonly string[]
  },
  collator: FilterCollator
): (a: Values, b: Values) => number {
  const info = fieldInfoOfColumns(table.columns)
  const terms = orderBy.map((item) =>
    compareRows([item], info, item.attribute, collator)
  )
  const named = new Set(
    orderBy.map((item) => info.get(item.attribute)!.attribute!.column)
  )
  for (const column of table.key) {
    if (named.has(column)) continue
    const attribute = keyColumnAttribute(table.columns, column)!
    const { type, of } = keyValue(attribute, column)
    const compare = compareRows(
      [],
      new Map([["key", { type }]]),
      "key",
      collator
    )
    terms.push((a, b) =>
      compare(
        { key: of((a as Values)[attribute.name]) },
        { key: of((b as Values)[attribute.name]) }
      )
    )
  }
  return (a, b) => {
    for (const term of terms) {
      const c = term(a, b)
      if (c !== 0) return c
    }
    return 0
  }
}

/**
 * Відбір списку з полями через посилання, тризначний, як у базі: на полі «немає
 * доступу» кожна умова, крім `isHidden`, — «невідомо».
 */
function listFilter(
  filter: ObjectFilter,
  info: FieldInfo,
  collator: FilterCollator
): (row: Values) => boolean {
  type Truth = boolean | null
  const build = (node: ObjectFilter): ((row: Values) => Truth) => {
    if ("not" in node) {
      const inner = build(node.not)
      return (row) => {
        const truth = inner(row)
        return truth === null ? null : !truth
      }
    }
    if ("and" in node || "or" in node) {
      // `false` спиняє «і», `true` — «або»; інакше «невідомо» сильніше.
      const stop = "or" in node
      const parts = ("or" in node ? node.or : node.and).map(build)
      return (row) => {
        const truths = parts.map((part) => part(row))
        if (truths.includes(stop)) return stop
        return truths.includes(null) ? null : !stop
      }
    }
    const { attribute } = node
    if (node.op === "isHidden") return (row) => row[attribute] === HIDDEN_VALUE
    const leaf = node as Filter
    const yes = compileFilter(leaf, info, collator)
    const no = compileFilter({ not: leaf }, info, collator)
    return (row) =>
      row[attribute] === HIDDEN_VALUE
        ? null
        : yes(row)
          ? true
          : no(row)
            ? false
            : null
  }
  const judge = build(filter)
  return (row) => judge(row) === true
}

/**
 * Чи є в дереві умова `eq`, `in` чи `isNull` за ключем — тоді це читання за
 * ключами; `isNull` під `not` — сторінка (`hasKeyCondition` сервера).
 */
function byKeys(
  filter: ObjectFilter | undefined,
  keyName: string,
  negated = false
): boolean {
  if (filter === undefined) return false
  if ("and" in filter) {
    return filter.and.some((f) => byKeys(f, keyName, negated))
  }
  if ("or" in filter) {
    return filter.or.some((f) => byKeys(f, keyName, negated))
  }
  if ("not" in filter) return byKeys(filter.not, keyName, !negated)
  if (filter.attribute !== keyName) return false
  return (
    filter.op === "eq" ||
    filter.op === "in" ||
    (filter.op === "isNull" && !negated)
  )
}

/**
 * Creates a fake server with a controlled transport (see {@link FakeSource}).
 * It serves the list, card, owner-lines and register page forms; section pages,
 * counts and groups are not served yet — such a read is refused with a plain `Error`.
 */
export function createFakeSource(init: FakeSourceInit): FakeSource {
  const index = catalogIndex(init.objects, init.registers)
  const collator = filterCollator(init.sortLanguage ?? "en-US")
  const tables = new Map<ObjectName, Map<Key, Revision<Values>[]>>()
  const lines = new Map<string, Revision<readonly Values[]>[]>()
  const registerRows = new Map<string, Revision<readonly Values[]>[]>()
  const beforeWrite = new Set<ObjectName>()
  const oversized = new Set<string>()
  const pending: FakeRead[] = []
  const log: FakeReadLog[] = []
  const answerListeners: ((answer: FakeAnswer) => void)[] = []
  const answered = (answer: FakeAnswer) => {
    for (const listener of answerListeners) listener(answer)
  }
  let clock = 0
  // Видимість — теж ревізії на годиннику: відповідь на мить `at` бачить
  // права тієї миті (застаріла репліка разом зі зміною доступу).
  const visibility: Revision<ReadonlySet<string | null> | "all">[] = [
    { at: 0, value: "all" },
  ]
  const requests: number[] = []
  const requestParts: FakePart[][] = []
  let inFlight = 0
  let maxInFlight = 0

  for (const entry of init.objects) {
    tables.set(`${entry.kind}.${entry.name}`, new Map())
  }

  const entryOf = (object: FakeObject): CatalogEntry => {
    const entry = index.byRef.get(nameOf(object))
    if (entry === undefined)
      throw new Error(`fake: unknown object ${nameOf(object)}`)
    return entry
  }
  const tableOf = (object: FakeObject) => tables.get(nameOf(entryOf(object)))!
  for (const object of init.beforeWrite ?? []) {
    beforeWrite.add(nameOf(entryOf(object)))
  }
  const linesId = (object: ObjectName, owner: Key, section: string) =>
    `${object}\u0000${owner}\u0000${section}`
  // Межа видимості окремого об'єкта поверх загальної, теж ревізіями.
  const objectVisibility = new Map<
    string,
    Revision<ReadonlySet<string | null> | "all">[]
  >()
  const isVisible = (entry: CatalogEntry, values: Values, at: number) => {
    const scope = scopeOf(entry, values)
    const scopes = valueAt(visibility, at) ?? "all"
    if (scopes !== "all" && !scopes.has(scope)) return false
    const own = objectVisibility.get(`${entry.kind}.${entry.name}`)
    const mine = own === undefined ? "all" : (valueAt(own, at) ?? "all")
    return mine === "all" || mine.has(scope)
  }
  const isOversized = (entry: CatalogEntry, key: unknown) =>
    oversized.has(`${entry.kind}.${entry.name}\u0000${String(key)}`)
  // Розмір відповіді в рядках; рядок понад бюджет — безмежний розмір.
  const size = (entry: CatalogEntry, rows: readonly Values[]) =>
    rows.some((row) => isOversized(entry, row[entry.keyName]))
      ? Infinity
      : rows.length
  const includedSize = (extra: Record<string, Values[]> | undefined) =>
    Object.entries(extra ?? {}).reduce(
      (sum, [name, rows]) => sum + size(index.byRef.get(name)!, rows),
      0
    )
  // Безмежний розмір не вміщується і в безмежний бюджет.
  const fits = (total: number) =>
    Number.isFinite(total) && total <= fake.responseRows

  const liveRow = (object: FakeObject, key: Key) => {
    const history = tableOf(object).get(key)
    const current = history === undefined ? null : valueAt(history, clock)
    if (history === undefined || current === null) {
      throw new Error(`fake: no live row ${nameOf(object)} ${key}`)
    }
    return { history, current }
  }

  // Скасування записів поточного `run`: відмова пізнішої операції пакета
  // відкочує й ранішу, як транзакція сервера.
  let rollback: (() => void)[] = []

  const write = (object: FakeObject, key: Key, values: Values): number => {
    const entry = entryOf(object)
    const table = tableOf(object)
    const version = ++clock
    const history = table.get(key) ?? []
    history.push({
      at: version,
      value: { ...values, [entry.keyName]: key, [entry.versionName]: version },
    })
    table.set(key, history)
    rollback.push(() => history.pop())
    return version
  }

  /** Видимі рядки об'єкта на мить `at`; списочна форма — без лінивих полів. */
  const rowsAt = (entry: CatalogEntry, at: number, card: boolean) => {
    const lazy = card
      ? new Set<string>()
      : new Set(
          entry.attributes.filter((a) => a.load === "lazy").map((a) => a.name)
        )
    const out: Values[] = []
    for (const history of tables.get(`${entry.kind}.${entry.name}`)!.values()) {
      const values = valueAt(history, at)
      if (values === null || !isVisible(entry, values, at)) continue
      out.push(
        lazy.size === 0
          ? values
          : Object.fromEntries(
              Object.entries(values).filter(([name]) => !lazy.has(name))
            )
      )
    }
    return out
  }

  const included = (
    entry: CatalogEntry,
    names: readonly string[] | undefined,
    rows: readonly Values[],
    at: number
  ) => {
    if (names === undefined) return undefined
    const out = new Map<string, Map<Key, Values>>()
    for (const name of names) {
      const target = entry.attributes.find((a) => a.name === name)?.ref
      const targetEntry =
        target === undefined ? undefined : index.byId.get(target.object)
      if (targetEntry === undefined) continue
      const wanted = new Set(rows.map((row) => row[name]))
      const group =
        out.get(`${targetEntry.kind}.${targetEntry.name}`) ?? new Map()
      for (const row of rowsAt(targetEntry, at, false)) {
        const key = row[targetEntry.keyName] as Key
        if (wanted.has(key)) group.set(key, row)
      }
      out.set(`${targetEntry.kind}.${targetEntry.name}`, group)
    }
    return Object.fromEntries(
      [...out].map(([name, group]) => [name, [...group.values()]])
    )
  }

  /**
   * Поля через посилання, клітинки яких несе список, за іменем; шлях, якого
   * каталог не має, — відмова, як у сервера.
   */
  const foreignOf = (
    entry: CatalogEntry,
    query: FieldPlaces
  ): ReadonlyMap<string, CellField<CatalogEntryAttribute>> => {
    const fields = cellFields(entry, query, [...index.byId.values()])
    if ("refused" in fields)
      throw new CommandFailure({
        code: "command.invalid",
        path: fields.at,
        pathKind: "structural",
        reason: LIMIT_REASONS.fieldPath,
      })
    return fields
  }

  /**
   * Значення полів через посилання на мить `at`: рядок цілі, якого читач не
   * бачить, — «немає доступу», порожнє посилання — порожньо. `read` дає їх для
   * відбору й порядку, `cells` — для відповіді: там посилання несе назву цілі.
   */
  const foreignReader = (
    fields: ReadonlyMap<string, CellField<CatalogEntryAttribute>>,
    at: number
  ): {
    read: (row: Values) => Values
    cells: (foreign: Values) => ReadCells
  } => {
    const targets = new Map(
      [...fields.values()]
        .flatMap(({ targets: ids }) => ids)
        .map((id) => {
          const target = index.byId.get(id)!
          const rows = rowsAt(target, at, false)
          return [id, new Map(rows.map((r) => [r[target.keyName], r]))] as const
        })
    )
    const valueOf = (
      { root, steps, targets: ids }: ForeignField<CatalogEntryAttribute>,
      row: Values
    ): unknown => {
      let value = row[root.name] ?? null
      for (const [i, id] of ids.entries()) {
        if (value === null) return null
        const target = targets.get(id)!.get(value)
        if (target === undefined) return HIDDEN_VALUE
        const step = steps[i]
        if (step !== undefined) value = target[step.attribute.name] ?? null
      }
      return value
    }
    const cellOf = (
      { kinds: [kind] = [] }: CellField<CatalogEntryAttribute>,
      value: unknown
    ): unknown => {
      if (value === HIDDEN_VALUE || value === null) return null
      if (kind === undefined) return value
      const { object, main, date } = kind
      const target = targets.get(object.id)!.get(value)!
      return {
        ...{ id: value, name: main === undefined ? null : target[main.name] },
        ...(date === undefined ? {} : { date: target[date.name] }),
      }
    }
    return {
      read: (row) =>
        Object.fromEntries(
          [...fields].map(([name, field]) => [name, valueOf(field, row)])
        ),
      cells: (foreign) => {
        const hidden = Object.keys(foreign).filter(
          (name) => foreign[name] === HIDDEN_VALUE
        )
        return {
          values: Object.fromEntries(
            [...fields].map(([name, field]) => [
              name,
              cellOf(field, foreign[name]),
            ])
          ),
          ...(hidden.length === 0 ? {} : { hidden }),
        }
      },
    }
  }

  const registerId = (register: FakeObject, source: FakeRegisterSource) =>
    `${nameOf(register)}\u0000${source}`
  const sourceOf = (register: FakeObject, source: FakeRegisterSource) => {
    const entry = index.registerByRef.get(nameOf(register))
    const table =
      entry &&
      registerSource(
        entry,
        source === "records" || source === "movements"
          ? source
          : { virtualTable: source }
      )
    if (table === undefined)
      throw new Error(`fake: unknown source ${nameOf(register)} ${source}`)
    return table
  }

  const registerPage = (query: RegisterPageQuery, at: number): ReadRows => {
    const source =
      typeof query.source === "string"
        ? query.source
        : query.source.virtualTable
    const table = sourceOf(query.register, source)
    const history = registerRows.get(registerId(query.register, source))
    let rows = [...((history && valueAt(history, at)) ?? [])]
    const { where, offset = 0 } = query
    if (where !== undefined) {
      const info = fieldInfoOfColumns(table.columns)
      rows = rows.filter(compileFilter(where, info, collator))
    }
    rows.sort(sourceComparator(query.orderBy ?? [], table, collator))
    rows = rows.slice(offset, offset + query.limit)
    if (fits(rows.length)) return { rows }
    // Ключ джерела складений: читання за ключами — лише коли кожна його
    // колонка має `eq`, `in` чи `isNull` (`isSourcePage` сервера).
    const addressed =
      table.key.length > 0 &&
      table.key.every((column) =>
        byKeys(where, keyColumnAttribute(table.columns, column)!.name)
      )
    if (addressed || fake.responseRows < 1) throw tooLarge()
    return { rows: rows.slice(0, fake.responseRows), more: true }
  }

  /** Виконання логічного запиту на мить `at` — як серверне читання під RLS. */
  const execute = (query: ServerReadQuery, at: number): ReadRows => {
    const parsed = readQuerySchema.safeParse(query)
    if (!parsed.success) {
      const [issue] = parsed.error.issues
      throw new CommandFailure({
        code: "command.invalid",
        path: (issue?.path ?? []).map(String).join("."),
        pathKind: "structural",
      })
    }
    if ("groupBy" in query) throw new Error("fake: groups are not served")
    if ("register" in query) {
      if ("count" in query) throw new Error("fake: counts are not served")
      return registerPage(query, at)
    }
    const entry = entryOf(query.object)
    if ("tabularSection" in query) {
      if (!("owner" in query)) {
        throw new Error(
          "fake: only owner lines of a tabular section are served"
        )
      }
      const owner = rowsAt(entry, at, false).find(
        (row) => row[entry.keyName] === query.owner
      )
      // Невидимий власник — порожня відповідь без версії, як у сервера.
      if (owner === undefined) return { rows: [] }
      const history = lines.get(
        linesId(nameOf(query.object), query.owner, query.tabularSection)
      )
      const rows = [...((history && valueAt(history, at)) ?? [])]
      // Позначка «понад бюджет» на власнику — це його ТЧ, що не вміщується.
      const total = isOversized(entry, query.owner) ? Infinity : rows.length
      if (!fits(total)) throw tooLarge()
      return { rows, ownerVersion: owner[entry.versionName] as number }
    }
    if ("count" in query) throw new Error("fake: counts are not served")
    const info = fieldInfoOf(entry)
    if ("id" in query) {
      const row = rowsAt(entry, at, true).find(
        (r) => r[entry.keyName] === query.id
      )
      if (row === undefined) return { rows: [] }
      const card: Record<string, unknown> = { ...row }
      if (query.tabularSections !== undefined) {
        const names =
          query.tabularSections === true
            ? entry.tabularSections.map((s) => s.name)
            : query.tabularSections
        card.tabularSections = Object.fromEntries(
          names.map((name) => {
            const history = lines.get(
              linesId(nameOf(query.object), query.id, name)
            )
            return [name, [...((history && valueAt(history, at)) ?? [])]]
          })
        )
      }
      const extra = included(entry, query.include, [card], at)
      if (!fits(size(entry, [card]) + includedSize(extra))) throw tooLarge()
      return extra === undefined
        ? { rows: [card] }
        : { rows: [card], included: extra }
    }
    if ("values" in query)
      throw new Error("fake: values by keys are not served")
    const where = query.where
    const fields = foreignOf(entry, query)
    const reader = foreignReader(fields, at)
    const foreign = new Map<Values, Values>()
    // Чужі поля стоять поруч із власними лише для відбору й порядку: рядок
    // відповіді їх не несе.
    const placed = (row: Values): Values => ({ ...row, ...foreign.get(row) })
    const allFields =
      fields.size === 0
        ? info
        : new Map([
            ...info,
            ...fieldInfoOfColumns(
              [...fields.values()].map(({ attribute }) => attribute)
            ),
          ])
    let rows = rowsAt(entry, at, false)
    for (const row of fields.size === 0 ? [] : rows)
      foreign.set(row, reader.read(row))
    if (where !== undefined) {
      const test = listFilter(where, allFields, collator)
      rows = rows.filter((row) => test(placed(row)))
    }
    const compare = compareRows(
      query.orderBy ?? [],
      allFields,
      entry.keyName,
      collator
    )
    rows = rows
      .map((row) => ({ row, by: placed(row) }))
      .sort((a, b) => compare(a.by, b.by))
      .map(({ row }) => row)
    rows = rows.slice(query.offset ?? 0, (query.offset ?? 0) + query.limit)
    // Бюджет — рядки відповіді разом із рядками `included`.
    const total = (part: readonly Values[]) =>
      size(entry, part) + includedSize(included(entry, query.include, part, at))
    let more = false
    if (!fits(total(rows))) {
      // Читання за ключами не обрізається (`docs/architecture/data-read.md`
      // «Конверт і обробник»); сторінка — найдовшим префіксом.
      if (byKeys(where, entry.keyName)) throw tooLarge()
      let end = 0
      while (end < rows.length && fits(total(rows.slice(0, end + 1)))) end++
      if (end === 0) throw tooLarge()
      rows = rows.slice(0, end)
      more = true
    }
    const extra = included(entry, query.include, rows, at)
    return {
      rows,
      // Після межі бюджету: клітинки йдуть місце в місце з рядками.
      ...(fields.size === 0
        ? {}
        : { cells: rows.map((row) => reader.cells(foreign.get(row)!)) }),
      ...(extra === undefined ? {} : { included: extra }),
      ...(more ? { more: true as const } : {}),
    }
  }

  /**
   * Правило сервера (читання даних «Умовне читання й епоха версій»): рядок,
   * версію якого клієнт уже має в тій самій епосі, іде маркером; частковий —
   * коли в об'єкта є колонки `copy`.
   */
  const withMarkers = (
    query: ServerReadQuery,
    result: ReadRows,
    known: KnownVersions | undefined
  ): ReadQueryValue => {
    if (
      known === undefined ||
      fake.epoch === null ||
      known.epoch !== fake.epoch ||
      "register" in query ||
      "tabularSection" in query
    ) {
      return result
    }
    const entry = entryOf(query.object)
    const copies = entry.attributes.filter((a) => a.copy === true)
    return {
      ...result,
      rows: result.rows.map((row) => {
        const key = String(row[entry.keyName]).toLowerCase()
        const at = known.keys.findIndex((k) => k.toLowerCase() === key)
        if (at < 0 || known.versions[at] !== String(row[entry.versionName])) {
          return row
        }
        // З `include` маркер несе й колонки посилань (`data-read.md` «Умовне читання й епоха версій»).
        const carried = [
          ...copies.map((a) => a.name),
          ...("include" in query ? (query.include ?? []) : []),
        ]
        return carried.length === 0
          ? { known: at }
          : {
              known: at,
              copies: Object.fromEntries(
                carried.map((name) => [name, row[name]])
              ),
            }
      }),
    }
  }

  /** Відповідь запису: рядок без лінивих колонок і без ТЧ, як після `fitRunResult`. */
  const answerOf = (
    object: FakeObject,
    id: Key,
    version: number,
    operation: Operation["action"],
    previousVersion: number | null
  ) => {
    const entry = entryOf(object)
    const values = valueAt(tableOf(object).get(id)!, version)!
    const lazy = new Set(
      entry.attributes.filter((a) => a.load === "lazy").map((a) => a.name)
    )
    const row = Object.fromEntries(
      Object.entries(values).filter(([name]) => !lazy.has(name))
    )
    const scope = scopeOf(entry, values)
    return {
      // Кожна дія фейка рядок лишає; хуків запису він не має.
      operations: [
        {
          row: encodeRow(entry, row),
          previousVersion,
          writtenVersion: version,
        },
      ],
      changes: [
        {
          object: entry.id,
          ...(entry.scopeKindId === undefined
            ? {}
            : { scopeKind: entry.scopeKindId }),
          ...(scope === null ? {} : { scope }),
          id,
          version,
          operation,
        },
      ],
      epoch: fake.epoch,
    }
  }

  // Масив ТЧ — повна заміна: рядок поза масивом зникає (`server-command.md` «Повні масиви ТЧ»). Наявний
  // рядок зберігає колонку, якої елемент не несе, як `UPDATE` ядра бази.
  const writeSections = (
    object: MetadataRef,
    owner: Key,
    version: number,
    sections: Readonly<Record<string, readonly Values[]>> = {}
  ) => {
    const entry = entryOf(object)
    for (const [section, rows] of Object.entries(sections)) {
      const id = linesId(nameOf(entry), owner, section)
      const history = lines.get(id) ?? []
      const keyName = entry.tabularSections.find(
        (t) => t.name === section
      )!.keyName
      const before = (history.length > 0 ? valueAt(history, clock) : null) ?? []
      history.push({
        at: version,
        value: rows.map((line) => ({
          ...before.find((old) => old[keyName] === line[keyName]),
          ...line,
        })),
      })
      lines.set(id, history)
      rollback.push(() => history.pop())
    }
  }

  /**
   * Запис `create`: id дає клієнт, а для кореня виду скоупу — сервер (спека
   * П4 §6.13). `creatorMember` лише приймається (мапінг дроту пускає його
   * тільки для запису з `creatorMembership`): членства фейк не моделює.
   */
  const runCreate = (op: Extract<Operation, { action: "create" }>) => {
    const entry = entryOf(op.object)
    const root = entry.rootCreate === true
    if (root === (op.id !== undefined))
      throw new CommandFailure({
        code: "command.invalid",
        path: "id",
        pathKind: "attribute",
      })
    const id = op.id ?? crypto.randomUUID()
    const history = tableOf(op.object).get(id)
    if (history !== undefined && valueAt(history, clock) !== null)
      // Як ядро запису: другого рядка ключ не дає.
      throw new CommandFailure({
        code: "command.conflict",
        reason: "exists",
        object: op.object,
      })
    const version = write(op.object, id, { ...op.values })
    writeSections(op.object, id, version, op.tabularSections)
    return answerOf(op.object, id, version, "create", null)
  }

  /**
   * Одна операція `write` над поточними записами: нові записи регістра чи
   * відмова. Ключ — колонки `records.key`, неназваний вимір порожній.
   */
  const writtenRecords = (
    entry: CatalogEntryRegister,
    op: RegisterWrite,
    operationIndex: number,
    stored: readonly Values[]
  ): readonly Values[] => {
    const object: MetadataRef = { kind: entry.kind, name: entry.name }
    const refuse = (path: string) =>
      new CommandFailure({
        code: "command.invalid",
        path,
        object,
        operationIndex,
        pathKind: path.includes(".") ? "record" : "structural",
      })
    const { columns, key } = entry.records!
    const keyNames = new Set(
      key.map((column) => keyColumnAttribute(columns, column)!.name)
    )
    const fields = columns.map((c) => c.name).filter((n) => !keyNames.has(n))
    const dimensions = new Set(
      entry.fields.flatMap((f) => (f.role === "dimension" ? [f.name] : []))
    )
    // Ключ запису каталог дає в порядку «носій скоупу, виміри, період».
    const period =
      entry.periodicity === undefined || entry.periodicity === "NonPeriodic"
        ? undefined
        : keyColumnAttribute(columns, key.at(-1)!)!.name
    const narrowing = [...keyNames].filter(
      (name) => dimensions.has(name) || name === period
    )
    // Як у бази, рівність — за типом колонки: той самий момент чи id в іншому
    // записі — той самий ключ.
    const agree = (names: Iterable<string>, a: Values, b: Values) =>
      [...names].every((name) =>
        sameFieldValue(
          columns.find((c) => c.name === name)!,
          a[name],
          b[name]
        )
      )
    const byKey = <T extends { row: Values }>(
      rows: readonly T[],
      row: Values
    ) => rows.find((one) => agree(keyNames, one.row, row))
    /** Повні записи за ключем; повтор ключа й поля `filter` — відмова. */
    const keyed = (input: "records" | "expected", rows: readonly Values[]) => {
      const out: { at: number; row: Values }[] = []
      rows.forEach((row, at) => {
        for (const name of Object.keys(row))
          if (Object.hasOwn(op.filter, name))
            throw refuse(`${input}.${at}.${name}`)
        const full: Values = { ...op.filter, ...row }
        if (period !== undefined && (full[period] ?? null) === null)
          throw refuse(`${input}.${at}.${period}`)
        if (byKey(out, full)) throw refuse(`${input}.${at}`)
        out.push({ at, row: full })
      })
      return out
    }
    if (op.mode !== "replace" && op.records.length === 0)
      throw refuse("records")
    const outside = Object.keys(op.filter).find((name) => !keyNames.has(name))
    if (outside !== undefined) throw refuse(`filter.${outside}`)
    if (
      period !== undefined &&
      Object.hasOwn(op.filter, period) &&
      (op.filter[period] ?? null) === null
    )
      throw refuse(`filter.${period}`)
    // Заміна за самим скоупом через пропущений ключ стерла б увесь регістр.
    if (
      op.mode === "replace" &&
      narrowing.length > 0 &&
      !narrowing.some((name) => Object.hasOwn(op.filter, name))
    )
      throw refuse("filter")
    const records = keyed("records", op.records)
    const covered = (row: Values) =>
      agree(Object.keys(op.filter), row, op.filter)
    // Межі звірки: `merge` — ключі `records`, `replace` — усе за `filter`.
    const touched = (row: Values) =>
      op.mode === "replace" ? covered(row) : byKey(records, row) !== undefined
    if (op.expected !== undefined) {
      const expected = keyed("expected", op.expected)
      for (const { at, row } of expected) {
        if (!touched(row)) throw refuse(`expected.${at}`)
        const changed = byKey(records, row)?.row
        for (const name of fields)
          if (
            (changed === undefined || Object.hasOwn(changed, name)) &&
            !Object.hasOwn(row, name)
          )
            throw refuse(`expected.${at}.${name}`)
      }
      const seen = stored.filter(touched)
      const agrees =
        seen.length === expected.length &&
        seen.every((row) => {
          const base = byKey(expected, row)?.row
          return base !== undefined && agree(Object.keys(base), row, base)
        })
      if (!agrees)
        throw new CommandFailure({
          ...{ code: "command.conflict", reason: "fields" },
          ...{ object, operationIndex },
        })
    }
    const empty = Object.fromEntries(columns.map((c) => [c.name, null]))
    return [
      ...stored.flatMap((row) => {
        const change = byKey(records, row)?.row
        if (change === undefined)
          return op.mode === "replace" && covered(row) ? [] : [row]
        if (op.mode === "keepExisting") return [row]
        // Ключ лишається таким, як збережений: його запис не міняє.
        const key = Object.fromEntries([...keyNames].map((n) => [n, row[n]]))
        return [{ ...row, ...change, ...key }]
      }),
      ...records
        .filter(({ row }) => !stored.some((one) => agree(keyNames, one, row)))
        .map(({ row }) => ({ ...empty, ...row })),
    ]
  }

  /** Пакет записів регістрів: операція бачить те, що лишила попередня. */
  const runRegisterWrites = (
    request: RunRequest,
    wires: readonly WireOperation[]
  ) => {
    const operations = wires.map((wire, at) => {
      const decoded = operationFromWire(index, wire)
      if (!decoded.ok)
        throw new CommandFailure(
          "invalid" in decoded
            ? decoded.invalid
            : { code: "command.stale-client" }
        )
      const op = decoded.value as RegisterWrite
      const name = nameOf(op.object)
      const entry = index.registerByRef.get(name)!
      if (entry.kernelHash === undefined)
        throw new Error(`fake: write of ${name} is not served`)
      if (request.kernels[entry.id] !== entry.kernelHash)
        throw new CommandFailure({
          code: "command.stale-client",
          object: op.object,
        })
      // Дріт вимагає `expected` від того, хто міняє чи видаляє.
      const refusal = expectedRefusalOf(op)
      if (refusal !== undefined)
        throw new CommandFailure({
          ...{ code: "command.invalid", reason: refusal.reason },
          ...{ path: "expected", pathKind: "structural" },
        })
      const id = registerId(op.object, "records")
      const history = registerRows.get(id) ?? []
      const stored = valueAt(history, clock) ?? []
      history.push({
        value: writtenRecords(entry, op, at, stored),
        at: ++clock,
      })
      registerRows.set(id, history)
      rollback.push(() => history.pop())
      return { row: null, previousVersion: null, writtenVersion: null }
    })
    // Запис регістра не має ні `id`, ні версії, тож змін відповідь не несе.
    return { operations, changes: [], epoch: fake.epoch }
  }

  const invalid = (reason: string, object: MetadataRef) =>
    new CommandFailure({ code: "command.invalid", reason, object })

  /**
   * Запис, як його виконав би сервер: операції пакета по черзі, одним тактом
   * успіху чи відмови.
   */
  const runWrite = (request: RunRequest) => {
    // Конверт — справжньою схемою T0: зайве поле чи не-епоха дістали б
    // відмову й від сервера.
    const envelope = dataRequestSchema.shape.request.safeParse({
      type: "run",
      ...request,
    })
    if (!envelope.success) throw new CommandFailure({ code: "command.invalid" })
    const wires =
      request.batch === undefined ? [request.operation] : request.batch
    const writes = wires.filter((wire) => wire.action === "write")
    if (writes.length > 0) {
      if (writes.length < wires.length)
        throw new Error("fake: a package mixes a register with an object")
      return runRegisterWrites(request, wires)
    }
    const ops = wires.map((wire) => decodeRun(request, wire))
    judgeChain(ops)
    // Версія, яку лишила остання операція над ключем (носій версій T3).
    const chain = new Map<string, number>()
    // Документи, відкриті цим запуском, які він має ще провести.
    const owed = new Set<string>()
    const answers = ops.map((op, at) => {
      const answer = runOne(op, {
        chain,
        owed,
        reposting: repostingOf(
          ops
            .slice(at + 1)
            .filter(
              (o) => o.id === op.id && nameOf(o.object) === nameOf(op.object)
            )
        ),
      })
      const { id, version } = answer.changes[0]!
      chain.set(`${op.object.kind}.${op.object.name}:${id}`, version)
      return answer
    })
    // Епоху T3 звіряє раз, після всіх операцій, і лише коли хоч одна несе
    // власну версію (`commandTransaction`): її відмова `currentVersion` не має.
    const versioned = ops.find(hasOwnVersion)
    if (
      versioned !== undefined &&
      request.versionEpoch !== undefined &&
      request.versionEpoch !== primaryEpoch
    )
      throw new CommandFailure({
        code: "command.conflict",
        reason: "version",
        object: versioned.object,
      })
    return {
      operations: answers.flatMap((a) => a.operations),
      changes: answers.flatMap((a) => a.changes),
      epoch: fake.epoch,
    }
  }

  /**
   * Хто проводить проведений документ після `update`, за пізнішими операціями
   * того самого ключа: правило сервера («Операції й пакет» проведення).
   */
  const repostingOf = (later: readonly Operation[]) => {
    const next = later.find(
      (op) =>
        op.action === "post" ||
        op.action === "unpost" ||
        (op.action === "markDeletion" && op.mark)
    )
    if (next !== undefined) return next.action === "post" ? "client" : "refused"
    return later.some((op) => op.action === "update") ? "later" : "now"
  }

  const hasOwnVersion = (op: Operation) =>
    "expectedVersion" in op && op.expectedVersion !== undefined

  /** Операцію `update` судять її поля, а не версія (ADR-0096). */
  // `beforeWrite` тут — перемикач фейка: сервер і з хуком судить поля.
  const judgedByFields = (op: Operation) =>
    op.action === "update" &&
    op.expectedValues !== undefined &&
    !beforeWrite.has(nameOf(entryOf(op.object)))

  /**
   * Правило ланцюга версій пакета, до першого запису: операція без власної
   * версії успадковує її лише від операції, чию версію звірено, а з базою
   * полів — не успадковує зовсім.
   */
  const judgeChain = (ops: readonly ReturnType<typeof decodeRun>[]) => {
    const verified = new Map<string, boolean>()
    for (const op of ops) {
      const id = `${nameOf(entryOf(op.object))}:${op.id}`
      if (op.action === "create") {
        verified.set(id, true)
        continue
      }
      const based = op.action === "update" && op.expectedValues !== undefined
      if (!hasOwnVersion(op) && (based || verified.get(id) !== true))
        throw new CommandFailure({
          code: "command.invalid",
          path: "expectedVersion",
          pathKind: "structural",
          object: op.object,
        })
      if (hasOwnVersion(op)) verified.set(id, !judgedByFields(op))
    }
  }

  /** Операція дроту після перевірок, які сервер робить до бази. */
  const decodeRun = (request: RunRequest, wire: WireOperation) => {
    const decoded = operationFromWire(index, wire)
    if (!decoded.ok) {
      throw new CommandFailure(
        "invalid" in decoded
          ? decoded.invalid
          : { code: "command.stale-client" }
      )
    }
    const op = decoded.value
    // Правила схеми операції (`expectedValues` рівно за полями `values`, без
    // ТЧ і `deleteIds`) сервер перевіряє до бази; дріт їх не несе.
    const schema = operationSchema.safeParse(op)
    if (!schema.success) {
      throw new CommandFailure({
        code: "command.invalid",
        path: schema.error.issues[0]!.path.join("."),
        pathKind: "structural",
      })
    }
    const entry = entryOf(op.object)
    const written = "values" in op ? op.values : undefined
    const based = "expectedValues" in op ? op.expectedValues : undefined
    for (const { name } of entry.attributes.filter((a) => a.autotime)) {
      if (DAY.test(String(based?.[name])))
        throw new CommandFailure({
          code: "command.invalid",
          path: `expectedValues.${name}`,
          pathKind: "expectedValues",
        })
      const given = String(written?.[name])
      if (DAY.test(given))
        (written as Record<string, unknown>)[name] = fake.momentOf(given)
    }
    const posting = op.action === "post" || op.action === "unpost"
    if (
      op.action !== "update" &&
      op.action !== "create" &&
      op.action !== "markDeletion" &&
      !(posting && entry.operationFacts?.[op.action] !== undefined)
    )
      throw new Error(`fake: ${op.action} of ${nameOf(entry)} is not served`)
    if (request.kernels[entry.id] !== entry.kernelHash) {
      throw new CommandFailure({ code: "command.stale-client" })
    }
    if (!("tabularSections" in op) || op.tabularSections === undefined)
      return op as ServedOperation
    const tabularSections: Record<string, Values[]> = {}
    // Рядок ТЧ сервер звіряє з ключами вставки (ключ і реквізити з `insert`,
    // `server/compatibility.ts`): інша колонка — застарілий клієнт.
    for (const [name, rows] of Object.entries(op.tabularSections)) {
      const section = entry.tabularSections.find((t) => t.name === name)!
      const allowed = new Set(sectionLineFields(section).map((f) => f.name))
      if (rows.some((line) => Object.keys(line).some((f) => !allowed.has(f))))
        throw new CommandFailure({ code: "command.stale-client" })
      tabularSections[name] = keyedLines(name, section.keyName, rows)
    }
    return { ...op, tabularSections } as ServedOperation
  }

  /**
   * Ключі рядків ТЧ за правилом сервера: форму судить `encodeRows`
   * (`server/values.ts`), повтор — ядро `save` як uuid, а Postgres віддає
   * ключ малими літерами.
   */
  const keyedLines = (
    section: string,
    keyName: string,
    rows: readonly Values[]
  ): Values[] => {
    const refuse = (path: string) =>
      new CommandFailure({
        code: "command.invalid",
        path,
        pathKind: "attribute",
      })
    const keyed = rows.map((line, at) => {
      const key = line[keyName]
      if (typeof key !== "string" || !UUID_TEXT.test(key))
        throw refuse(`${section}.${at}.${keyName}`)
      return { ...line, [keyName]: key.toLowerCase() }
    })
    if (new Set(keyed.map((line) => line[keyName])).size < keyed.length)
      throw refuse(section)
    return keyed
  }

  /** Одна операція пакета: звірка версії й стану, потім запис. */
  const runOne = (
    op: ReturnType<typeof decodeRun>,
    {
      chain,
      owed,
      reposting,
    }: {
      chain: ReadonlyMap<string, number>
      owed: Set<string>
      reposting: ReturnType<typeof repostingOf>
    }
  ) => {
    const entry = entryOf(op.object)
    if (op.action === "create") return runCreate(op)
    const { current } = liveRow(op.object, op.id)
    const currentVersion = current[entry.versionName] as number
    const byFields = judgedByFields(op)
    // Без власної версії — та, яку лишила попередня над ключем; що вона є,
    // доводить `judgeChain`.
    const expectedVersion =
      op.expectedVersion ?? chain.get(`${nameOf(entry)}:${op.id}`)
    if (!byFields && currentVersion !== expectedVersion) {
      throw new CommandFailure({
        code: "command.conflict",
        reason: "version",
        object: op.object,
        currentVersion,
      })
    }
    if (byFields) {
      const { expectedValues } = op as Extract<Operation, { action: "update" }>
      const differs = Object.entries(expectedValues!).some(
        ([name, base]) =>
          JSON.stringify(current[name] ?? null) !== JSON.stringify(base ?? null)
      )
      if (differs) {
        throw new CommandFailure({
          code: "command.conflict",
          reason: "fields",
          object: op.object,
          currentVersion,
        })
      }
    }
    // Стан проведення — за фактами каталогу, як у ядер сервера.
    const { column } = postAction.transition!
    const posts = entry.operationFacts?.post !== undefined
    const posted = posts && current[column] === true
    const { posted: isPosted, notPosted, deletionMarked } = COMMAND_CORE_ERRORS
    const judgeHook = (operation?: "unpost") => {
      if (fake.postingRefuses)
        throw new CommandFailure({
          code: "command.rejected",
          reason: "shortage",
          object: op.object,
          problems: [{ code: "shortage" }],
          ...(operation === undefined ? {} : { operation }),
        })
    }
    if (op.action === "post" || op.action === "unpost") {
      if (op.action === "post" && posted)
        throw invalid(isPosted.reason, op.object)
      if (op.action === "post" && current.deletionMark === true)
        throw invalid(deletionMarked.reason, op.object)
      if (op.action === "unpost" && !posted)
        throw invalid(notPosted.reason, op.object)
      judgeHook()
      const version = write(op.object, op.id, {
        ...current,
        [column]: op.action === "post",
      })
      return answerOf(op.object, op.id, version, op.action, currentVersion)
    }
    if (op.action === "markDeletion") {
      // Зняття позначки проведення не скасовує: проведеному — відмова ядра.
      if (posted && !op.mark) throw invalid(isPosted.reason, op.object)
      // Відмову фази сервер називає її операцією (ADR-0215).
      if (posted) judgeHook("unpost")
      const marked = write(op.object, op.id, {
        ...current,
        ...(posted ? { [column]: false } : {}),
        deletionMark: op.mark,
      })
      return answerOf(op.object, op.id, marked, "markDeletion", currentVersion)
    }
    if (posted && reposting === "refused")
      throw invalid(REOPEN_WITHOUT_POST, op.object)
    const key = `${nameOf(entry)}:${op.id}`
    if (posted && reposting !== "client") owed.add(key)
    const reposts = reposting === "now" && owed.delete(key)
    if (reposts) judgeHook()
    const version = write(op.object, op.id, {
      ...current,
      ...op.values,
      // Повторне відкриття: проводить знову ця операція або пізніша в пакеті.
      ...(posted ? { [column]: false } : {}),
      ...(reposts ? { [column]: true } : {}),
    })
    writeSections(op.object, op.id, version, op.tabularSections)
    return answerOf(
      op.object,
      op.id,
      version,
      "update",
      // Версія рядка до запису, а не `expectedVersion`: за полями вона могла
      // піти вперед, і саме це сервер каже клієнту.
      currentVersion
    )
  }

  /** `run` as the server ends it: a refusal rolls back, {@link FakeSource.afterWrite} — after the commit. */
  const serveRun = (request: RunRequest) => {
    if (fake.breaksBeforeRun)
      throw new Error("fake: the transport broke before the server")
    let value: ReturnType<typeof runWrite>
    rollback = []
    try {
      value = runWrite(request)
    } catch (error) {
      // Лічильник версій назад не йде, як і послідовність бази.
      for (const undo of rollback.reverse()) undo()
      if (error instanceof CommandFailure)
        throw new CommandFailure({ ...error.error, fate: "not_applied" })
      throw error
    }
    switch (fake.afterWrite) {
      case undefined:
        answered({ epoch: value.epoch, reads: [] })
        return value
      case "applied":
        throw new CommandFailure({ code: "command.internal", fate: "applied" })
      case "unknown":
        throw new CommandFailure({
          code: "command.unavailable",
          fate: "unknown",
        })
      case "lost":
        throw new Error("fake: the transport broke after the commit")
    }
  }

  const rightsReads: (string | undefined)[] = []
  const rightsLog: {
    request: number
    known: string | undefined
    response?: unknown
  }[] = []
  const heldRights: Array<() => void> = []
  let answers = 0
  const adapter: ServerFunctionAdapter = {
    capabilities: { include: true },
    read(items, options) {
      return new Promise<WireReadParts>((resolve, reject) => {
        const request = requests.length
        requests.push(items.length)
        const partsHere: FakePart[] = []
        requestParts.push(partsHere)
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        const slots: WireReadParts["items"][number][] = []
        const reads: FakeReadLog[] = []
        let left = items.length
        let rejected = false
        const settle = () => {
          if (rejected || --left > 0) return
          inFlight--
          const order = ++answers
          for (const r of reads) r.answered = { epoch: fake.epoch, order }
          answered({ epoch: fake.epoch, reads })
          resolve({ epoch: fake.epoch, items: slots })
        }
        const fail = (error: unknown) => {
          if (rejected) return
          rejected = true
          inFlight--
          reject(error)
        }
        // Скасований запит сервер більше не виконує: утримані читання йдуть з
        // черги без відповіді, як обірване з'єднання. Відповідь одна на запит,
        // тож і частина, яку вже виконано, відповіді не дала.
        options?.signal?.addEventListener("abort", () => {
          if (rejected || left <= 0) return
          for (let i = pending.length - 1; i >= 0; i--)
            if (reads.includes(pending[i]!.log)) pending.splice(i, 1)
          for (const r of reads) r.error = options.signal!.reason
          fail(options.signal!.reason)
        })
        // Правило сервера: понад межу відмовляє лише зайве читання.
        let foreignReads = 0
        items.forEach((item, slot) => {
          const served = (() => {
            if (item.type !== "query") return undefined
            const part = readPartFromWire<ServerReadQuery>(index, item)
            return part.ok ? part.value.query : undefined
          })()
          // Форми об'єкта й сторінка регістра — різними полями: тести читань
          // об'єктів беруть `query.object`.
          const query =
            served === undefined || "register" in served ? undefined : served
          const register =
            served !== undefined &&
            "register" in served &&
            !("count" in served) &&
            !("groupBy" in served)
              ? { register: served }
              : {}
          partsHere[slot] = { type: item.type, query, ...register }
          if (item.type === "version") {
            // Версія каталогу відповідає сама, не чекаючи читань пакета.
            slots[slot] = {
              ok: true,
              value: {
                snapshotHash: fake.snapshotHash,
                objects: { ...fake.kernelHashes },
                // Як сервер: проєкт без регістрів поля не несе.
                ...(init.registers === undefined
                  ? {}
                  : { registers: { ...fake.registerHashes } }),
              },
            }
            settle()
            return
          }
          if (item.type === "rights") {
            rightsReads.push(item.known)
            const logged: (typeof rightsLog)[number] = {
              request,
              known: item.known,
            }
            rightsLog.push(logged)
            const answer = () => {
              const error = fake.rightsError
              slots[slot] =
                error !== undefined
                  ? { ok: false, error: errorToWire(index, error) }
                  : {
                      ok: true,
                      value:
                        item.known === fake.rightsVersion
                          ? { rightsVersion: fake.rightsVersion }
                          : {
                              rightsVersion: fake.rightsVersion,
                              snapshot: fake.rightsSnapshot,
                            },
                    }
              logged.response = slots[slot]!.ok
                ? (slots[slot] as { value: unknown }).value
                : undefined
              settle()
            }
            if (fake.holdRights) heldRights.push(answer)
            else answer()
            return
          }
          const decoded = readPartFromWire<ServerReadQuery>(index, item)
          const isSpare =
            decoded.ok &&
            // Назва з крапкою — шлях; суду ядра фейк не питає.
            /"attribute":"[^"]*\./.test(JSON.stringify(decoded.value.query)) &&
            ++foreignReads > READ_BATCH_FOREIGN_MAX
          const known = decoded.ok ? decoded.value.known : undefined
          const wire: Record<string, unknown> = { ...item.query }
          delete wire.known
          const entry: FakeReadLog = {
            wire: wire as WireRowsQuery,
            known,
            request,
            query,
            issuedAt: clock,
          }
          log.push(entry)
          reads.push(entry)
          let done = false
          const deliver = (outcome: () => WireReadResult) => {
            if (done) throw new Error("fake: read already delivered")
            done = true
            try {
              entry.response = outcome()
              slots[slot] = { ok: true, value: entry.response }
            } catch (error) {
              entry.error = error
              // Відмова частини — її результат; усе інше ламає запит.
              if (!(error instanceof CommandFailure)) return fail(error)
              slots[slot] = {
                ok: false,
                error: errorToWire(index, error.error),
              }
            }
            settle()
          }
          const read: FakeRead = {
            log: entry,
            object:
              served === undefined
                ? undefined
                : nameOf(
                    "register" in served ? served.register : served.object
                  ),
            query,
            ...register,
            issuedAt: entry.issuedAt,
            answer(at = clock) {
              deliver(() => {
                if (!decoded.ok) {
                  // Чужий для каталогу сервера запит — відмова звірки (`client-data.md` «Звірка сумісності й контракт сесії»).
                  throw new CommandFailure(
                    "invalid" in decoded
                      ? decoded.invalid
                      : { code: "command.stale-client" }
                  )
                }
                if (isSpare)
                  throw new CommandFailure({
                    code: "command.invalid",
                    reason: LIMIT_REASONS.foreignReadsTooMany,
                  })
                const rows = execute(decoded.value.query, at)
                return readResultToWire(
                  index,
                  decoded.value.query,
                  withMarkers(decoded.value.query, rows, known)
                )
              })
            },
            fail(error) {
              deliver(() => {
                throw new CommandFailure(toError(error))
              })
            },
          }
          if (fake.mode === "manual" || fake.hold?.(read) === true) {
            pending.push(read)
            return
          }
          // Стан — на мить виконання, доставка — окремою мікрозадачею, тож
          // одночасні читання одного такту видно в лічильнику.
          const at = clock
          queueMicrotask(() => read.answer(at))
        })
      })
    },
  }

  let epoch = init.epoch ?? null
  let primaryEpoch = epoch
  const fake: FakeSource = {
    index,
    rightsSnapshot: {
      userId: null,
      scopeSets: [],
      rights: [],
      members: [],
      heldContainers: [],
      dimensionValues: [],
    },
    rightsVersion: "0".repeat(64),
    rightsError: undefined,
    afterWrite: undefined,
    breaksBeforeRun: false,
    holdRights: false,
    releaseRights() {
      for (const answer of heldRights.splice(0)) answer()
    },
    get rightsLog() {
      return rightsLog
    },
    get rightsReads() {
      return rightsReads
    },
    get epoch() {
      return epoch
    },
    set epoch(next) {
      epoch = next
      primaryEpoch = next ?? primaryEpoch
    },
    get primaryEpoch() {
      return primaryEpoch
    },
    restore(next, object, key, values, sections = {}) {
      const { current, history } = liveRow(object, key)
      fake.epoch = next
      // Мить історії та сама, тож версія теж: інший лише вміст.
      history[history.length - 1] = {
        ...history.at(-1)!,
        value: { ...current, ...values },
      }
      const { name } = entryOf(object)
      for (const [section, rows] of Object.entries(sections)) {
        const kept = lines.get(linesId(nameOf(entryOf(object)), key, section))
        if (kept === undefined || kept.length === 0)
          throw new Error(`fake: ${name} has no lines of ${section} to restore`)
        kept[kept.length - 1] = {
          ...kept.at(-1)!,
          value: rows.map((line) => ({ ...line })),
        }
      }
      return current[entryOf(object).versionName] as number
    },
    snapshotHash: init.snapshotHash ?? "fake-snapshot",
    kernelHashes: Object.fromEntries(
      init.objects.map((entry) => [entry.id, entry.kernelHash])
    ),
    registerHashes: Object.fromEntries(
      (init.registers ?? []).map((entry) => [entry.id, entry.readHash])
    ),
    server: {
      // Запис і відповідь — мікрозадачею: викликач, як і з транспортом,
      // не бачить результату синхронно.
      run: (request: RunRequest) =>
        Promise.resolve().then(() => serveRun(request)),
      read: adapter.read,
    },
    get requests() {
      return requests
    },
    get requestParts() {
      return requestParts
    },
    get clock() {
      return clock
    },
    postingRefuses: false,
    momentOf: (day) => `${day}T12:00:00.000000Z`,
    responseRows: init.responseRows ?? Infinity,
    mode: init.mode ?? "auto",
    hold: undefined,
    get pending() {
      return pending
    },
    get log() {
      return log
    },
    onAnswer(listener) {
      answerListeners.push(listener)
    },
    get inFlight() {
      return inFlight
    },
    get maxInFlight() {
      return maxInFlight
    },
    resetCounters() {
      maxInFlight = inFlight
    },
    take(which = 0) {
      const at =
        typeof which === "number" ? which : pending.findIndex((r) => which(r))
      const [read] = at < 0 ? [] : pending.splice(at, 1)
      if (read === undefined) throw new Error("fake: no such held read")
      return read
    },
    deliverAll() {
      while (pending.length > 0) pending.shift()!.answer()
    },
    adapter,
    insert(object, values) {
      const entry = entryOf(object)
      const key = values[entry.keyName]
      if (typeof key !== "string") throw new Error("fake: a row needs its key")
      const history = tableOf(object).get(key)
      if (history !== undefined && valueAt(history, clock) !== null) {
        throw new Error(`fake: row ${key} exists`)
      }
      return write(object, key, values)
    },
    edit(object, key, values) {
      const { current } = liveRow(object, key)
      return write(object, key, { ...current, ...values })
    },
    remove(object, key) {
      const { history } = liveRow(object, key)
      const at = ++clock
      history.push({ at, value: null })
      // Рядки ТЧ видаляються з власником тим самим тактом.
      const entry = entryOf(object)
      for (const section of entry.tabularSections) {
        lines
          .get(linesId(nameOf(entry), key, section.name))
          ?.push({ at, value: null })
      }
    },
    setLines(object, owner, section, rows) {
      const { current } = liveRow(object, owner)
      if (!entryOf(object).tabularSections.some((s) => s.name === section)) {
        throw new Error(`fake: unknown section ${section}`)
      }
      // Зміна рядків ТЧ підвищує версію власника (`data-read.md` «Умовне читання й епоха версій»): той самий такт.
      const version = write(object, owner, current)
      const id = linesId(nameOf(entryOf(object)), owner, section)
      const history = lines.get(id) ?? []
      history.push({ at: version, value: rows.map((line) => ({ ...line })) })
      lines.set(id, history)
      return version
    },
    linesOf(object, owner, section, at = clock) {
      const history = lines.get(
        linesId(nameOf(entryOf(object)), owner, section)
      )
      return (history === undefined ? null : valueAt(history, at)) ?? []
    },
    setRegisterRows(register, source, rows) {
      // Хибна пара інакше мовчки лишила б сторінку порожньою.
      sourceOf(register, source)
      const id = registerId(register, source)
      const history = registerRows.get(id) ?? []
      history.push({ at: ++clock, value: rows.map((row) => ({ ...row })) })
      registerRows.set(id, history)
      return clock
    },
    registerRows(register, source) {
      sourceOf(register, source)
      const history = registerRows.get(registerId(register, source)) ?? []
      return valueAt(history, clock) ?? []
    },
    row(object, key, at = clock) {
      const entry = entryOf(object)
      const history = tableOf(object).get(key)
      const values = history === undefined ? null : valueAt(history, at)
      return values === null
        ? undefined
        : {
            key,
            version: values[entry.versionName] as number,
            // Запис історії фейка незмінний: правка кладе новий.
            values: frozenValues(values),
          }
    },
    setObjectScopes(object, scopes) {
      const entry = entryOf(object)
      const name = `${entry.kind}.${entry.name}`
      const at = ++clock
      const history = objectVisibility.get(name) ?? [{ at: 0, value: "all" }]
      history.push({
        at,
        value: scopes === undefined ? "all" : new Set(scopes),
      })
      objectVisibility.set(name, history)
      return at
    },
    setVisibleScopes(scopes) {
      const at = ++clock
      visibility.push({
        at,
        value: scopes === undefined ? "all" : new Set(scopes),
      })
      return at
    },
    oversize(object, key, on = true) {
      const id = `${nameOf(entryOf(object))}\u0000${key}`
      if (on) oversized.add(id)
      else oversized.delete(id)
    },
  }
  return fake
}

/** Шлюз прямих викликів у тестах: польоти не з ядра сесії, сесія не закривається. */
const testGate = createGate({ token: () => ({ valid: true }) })

/**
 * Політ прямого виклику джерела в тесті: код `TEST_SITE` поза інвентарем
 * Додатка Б, тож збирач О1 не сплутає його з читанням ядра.
 */
export const testFlight = (
  cause: ReadCause = { reason: "user" },
  target: ReadTarget = { kind: "keys", object: "test" },
  site: SiteCode | TestSite = TEST_SITE
): Flight => issueTestFlight(cause, target, site)

export const TEST_FLIGHT: Flight = testFlight()

/**
 * A {@link CoreSource} as the store modules see it: `read` carries the sleep
 * the core would pass (the session's). Tests that call a source directly use
 * it; the default sleep is a plain timer.
 */
export function withSleep(
  source: CoreSource,
  sleep: ReadOptions["sleep"] = (ms) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms))
): StoreSource {
  return {
    close: () => source.close(),
    run: (operation) => source.run(operation),
    admit: testGate.admit,
    settledPastBound: testGate.settledPastBound,
    read: (parts) => source.read(parts, { sleep }),
  }
}
