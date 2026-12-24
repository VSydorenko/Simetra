import {
  CommandFailure,
  keysetFilter,
  nullableOf,
  type CatalogEntrySection,
  frozenValues,
} from "simetra/model"
import { DataError, count, ident, what } from "../errors"
import type { Form, ObjectState } from "./forms"
import {
  completeIncluded,
  includeKeys,
  includedFrom,
  type IncludeStep,
  type Included,
} from "./include"
import { differentEpochs } from "./epoch"
import {
  scopeOf,
  seated,
  visibleRow,
  type PutResult,
  type RestoredRow,
  type RowEntry,
} from "./object-store"
import {
  sectionConfirmed,
  type OwnerScope,
  type SectionEntry,
} from "./section-store"
import type { Scope, Session } from "./session"
import type { Flight } from "./sync/flight"
import type { Subset } from "./subsets"
import type { ServicePart } from "./sync/vocabulary"
import {
  addRequirement,
  requirementOf,
  type TargetState,
} from "./sync/target-state"
import {
  readKeys,
  readRows,
  readSectionWithHeader,
  rowsOf,
  tracked,
  type BoundSource,
  type StoreSource,
} from "./source"
import {
  EMPTY_WINDOW,
  fetchPage,
  keysOfPages,
  cursorOf,
  type WindowCursor,
  type WindowLower,
  type WindowState,
} from "./window"
import type {
  GenerationToken,
  CoreLimits,
  CoreLogEntry,
  Key,
  ObjectName,
  RowState,
  SectionLine,
  ServerRow,
  Values,
  ViewSpec,
} from "./types"

/*
 * Читачі форм виглядів (`docs/architecture/client-data.md` «Сховища, власність рядка й версія»): кожен читає свою форму без
 * запису й повертає `apply`, який вигляд застосовує одним `commit` з
 * епохою старту першого запиту.
 */

/**
 * Store writes of the core: each keeps the row views and the dirty sections
 * in step with the store, so every write path (views, tail, the writer)
 * goes through them.
 */
export interface StoreOps {
  put(
    scope: Scope,
    o: ObjectState,
    row: ServerRow,
    readEpoch: number,
    lazyRead: boolean
  ): PutResult
  remove(scope: Scope, o: ObjectState, key: Key, readEpoch: number): void
  own(scope: Scope, o: ObjectState, key: Key): void
  disown(scope: Scope, o: ObjectState, key: Key): void
  putSection(
    scope: Scope,
    o: ObjectState,
    owner: Key,
    section: string,
    lines: readonly SectionLine[],
    ownerVersion: number,
    versionEpoch: string | null,
    readEpoch: number,
    ownerScope: OwnerScope,
    /** The pair of the header of the same answer; see `SectionStore.put`. */
    headerScope?: string | null
  ): "written" | "barred" | undefined
  clearOwner(scope: Scope, o: ObjectState, owner: Key): void
  /** Puts a row of a core snapshot (the hydration); see `ObjectStore.restore`. */
  restore(scope: Scope, o: ObjectState, row: RestoredRow, at: number): void
  /** Puts the lines of a core snapshot (the hydration). */
  restoreSection(
    scope: Scope,
    o: ObjectState,
    owner: Key,
    section: string,
    entry: SectionEntry
  ): void
  /**
   * Drops the entries written in this `commit` that are left without an
   * owner (an `apply` that threw half-way): a row never outlives its commit
   * unowned.
   */
  sweep(scope: Scope): void
}

/** What the readers need from the core, but the source. */
export interface ReaderContextBase {
  readonly session: Pick<
    Session,
    "acceptEpoch" | "acceptEpochs" | "epochs" | "versions"
  >
  readonly limits: CoreLimits
  readonly strict: boolean
  readonly log: (entry: CoreLogEntry) => void
  readonly ops: StoreOps
  objectOf(name: ObjectName): ObjectState
  /**
   * Whether the object is marked stale-client
   * (`docs/architecture/client-data.md` «Звірка сумісності й контракт сесії»):
   * nothing of it is written. */
  isStale(object: ObjectName): boolean
}

/**
 * What the readers of one flight see: the source already carries the flight (`readGated`), so a reader cannot read without one.
 */
export interface ReaderContext extends ReaderContextBase {
  readonly source: BoundSource
}

/** What the core holds: the source still wants a flight per read. */
export interface ReaderHost extends ReaderContextBase {
  readonly source: StoreSource
}

/** `C` over another source: the context a flight's readers get from {@link readGated}. */
export type WithSource<C, S> = Omit<C, "source"> & { readonly source: S }

/**
 * The owner of a freshness record (`docs/architecture/client-data.md` «Стан
 * цілі»): a view, or a service part of the core. The static settle guard
 * anchors the record field here, so every owner of a record is held by the same
 * rules.
 */
export interface TargetOwner {
  /**
   * The freshness record of the target (`docs/architecture/client-data.md`
   * «Стан цілі»): requirements, proof, flights, deadline and visibility. Only a
   * transition of `sync/target-state.ts` produces a new value; the owner stores
   * it.
   */
  targetState: TargetState
}

/** The target of a service part (`version`, `rights`): the same record, no view. */
export interface ServiceTarget extends TargetOwner {
  readonly part: ServicePart
}

/** The part of a subset a reader's `apply` writes. */
export interface ReaderTarget extends TargetOwner {
  readonly form: Form
  owned: Set<Key>
  included: Map<ObjectName, Set<Key>>
  layout: readonly Key[]
  layoutSet: ReadonlySet<Key>
  strategy: "full" | "window" | undefined
  truncated: boolean
  atEnd: boolean
  /**
   * The pages of a `window`, or of a `full` that went over its limit; the
   * layout is their keys in order. Undefined for every other form.
   */
  window: WindowState | undefined
  /**
   * Window pages being read next to an edge: one read per direction, by the
   * generation of the read. A new chain, a purge and a narrowing of rights
   * newer than the read drop them, so the answers in flight write nothing.
   * `epoch` is the start of the attempt in flight; `undefined` in the pause of
   * a discarded answer, whose repeat starts later. Dropped only by
   * `cancelPages`, apart from the end of the read itself.
   */
  readonly paging: Map<"after" | "before", PageRead>
  /**
   * Keys an own `create` put first (`client-write.md`, «`create`»): a system re-read takes them as in
   * place — no `needsRefresh` for their position — until a load composes the
   * list again by the server order (a `full` load, a new window chain).
   */
  placed: ReadonlySet<Key>
  /**
   * `full` and `window` forms: the values each key of the composition was
   * placed by (`Form.placeFields` only). A key without an entry was placed
   * while its values were not known, so its place is not proved. Written by
   * {@link recordPlacement} where a key joins the composition; a key that is
   * already there and arrives again keeps its entry.
   */
  readonly placement: Map<Key, Values>
  /**
   * Section form only: the owner state a snapshot brought for a header the
   * store does not hold; any accepted read of the section drops it.
   */
  headerState: RowState | undefined
  /**
   * The answer being applied rejected a row and raised the requirement
   * «composition not confirmed»
   * (П15). Its reader sets it, a page flight resets it before the write and
   * repeats on it: a page confirms only itself, so only its own rejection
   * repeats it; two pages rejected at the same epoch both see the fact, not a
   * change of the value.
   */
  answerRejected: boolean
}

/**
 * What a write tells its settle point (step 7): the epoch of the section read
 * the store took — a `hide` of the owner after it makes the subset stale. A
 * section rejected by the rights snapshot barrier reports none.
 */
export interface WriteReport {
  sectionRead?: number
  /** The write of a section read carried the header of its owner (row 22). */
  carriedHeader?: true
  /**
   * What the section read itself wrote is a confirmed section (`sectionConfirmed`):
   * the proof of «section confirmed before a write».
   */
  sectionConfirmed?: boolean
}

/** Writes a read result inside one `commit`; `report` collects what step 7 records. */
export type Write = (scope: Scope, report?: WriteReport) => void

/**
 * The answer of one flight before the session judged it: the epochs of its
 * parts and the write it prepared. The settle pass judges the epochs (step 4)
 * and runs the write (step 5), so a point that settles through the pass
 * reads through {@link readGated}.
 */
export interface GatedRead {
  readonly epochs: ReadonlySet<string | null>
  readonly write: Write
}

/** Runs `read` over a source that records the epoch of every answer. */
export async function readGated<C extends ReaderHost>(
  ctx: C,
  read: (ctx: WithSource<C, BoundSource>) => Promise<Write>,
  flight: Flight
): Promise<GatedRead> {
  const { source, epochs } = tracked(ctx.source, flight)
  const write = await read({ ...ctx, source })
  return { epochs, write }
}

function lineOf(
  section: CatalogEntrySection,
  values: Record<string, unknown>
): SectionLine {
  const key = values[section.keyName]
  if (typeof key !== "string")
    throw new CommandFailure({ code: "command.internal" })
  return Object.freeze({ key, values: frozenValues(values) })
}

/** Owns `wanted` keys that have an entry, disowns the rest of `prev`. */
export function diffOwn(
  ops: StoreOps,
  scope: Scope,
  o: ObjectState,
  prev: ReadonlySet<Key>,
  wanted: Iterable<Key>
): Set<Key> {
  const next = new Set<Key>()
  for (const key of wanted) {
    if (next.has(key) || o.rows.get(key) === undefined) continue
    if (!prev.has(key)) ops.own(scope, o, key)
    next.add(key)
  }
  for (const key of prev) if (!next.has(key)) ops.disown(scope, o, key)
  return next
}

/**
 * Правило складу картки: вона бере ключ у власність, коли відповідь
 * (завантаження чи системне перечитування) несе рядок оголошеного ключа — одне
 * правило для обох шляхів (рядок 20). `keys` має інше правило стабільності
 * складу (`client-data.md` «Стани рядка й правило стабільності», «Правило стабільності»): нові ключі лише ставлять `hasNewRows`.
 */
export function ownsDeclaredKeys(s: ReaderTarget): boolean {
  return s.form.spec.kind === "card"
}

export function ownDeclaredKeys(
  ops: StoreOps,
  scope: Scope,
  s: ReaderTarget,
  keys: Iterable<Key> = s.form.keys
): void {
  s.owned = diffOwn(ops, scope, s.form.object, s.owned, keys)
}

/**
 * Records what a key that joins the composition now is placed by: `by` — the
 * row of the answer that decided the place, the stored row when omitted. A slot
 * without visible values, or a `by` of another pair than the slot, records
 * nothing: only values of the pair the user sees are kept.
 */
export function recordPlacement(s: ReaderTarget, key: Key, by?: Values) {
  const { object, placeFields } = s.form
  const e = object.rows.get(key)
  const shown = e === undefined ? undefined : visibleRow(e)
  const values = by ?? shown
  if (
    e === undefined ||
    shown === undefined ||
    values === undefined ||
    scopeOf(object.entry, values) !== e.scope
  ) {
    s.placement.delete(key)
    return
  }
  // Лише поля місця, а не рядок: решта його значень тут не потрібна.
  s.placement.set(
    key,
    Object.fromEntries(placeFields.map((name) => [name, values[name]]))
  )
}

/**
 * How `row` leaves the place the values `by` decided: `order` — the order tells
 * them apart, `filter` — the filter took `by` and refuses `row`; `undefined` —
 * the place is still its own. Compares only: a local filter that disagrees with
 * the server never judges a row the server has just given.
 */
export function placeLeft(
  { compare, placeFields, test }: Form,
  by: Values,
  row: Values
): "order" | "filter" | undefined {
  // Тотожні поля — без колації. Не за версією: копія реквізиту носія
  // змінюється без неї (`object-store.ts::holdsMarked`).
  if (placeFields.every((name) => Object.is(by[name], row[name])))
    return undefined
  if (compare !== undefined && compare(by, row) !== 0) return "order"
  return test(by) && !test(row) ? "filter" : undefined
}

function setLayout(s: ReaderTarget, layout: readonly Key[]) {
  s.layout = layout
  s.layoutSet = new Set(layout)
}

/**
 * Читання за ключем не знайшло рядка: з шапкою — `removed` на місці; без
 * шапки — надгробок ключа зі свіжою епохою, щоб старше читання не посадило
 * рядка, якого сервер суб'єкту вже не показує. Обидва шляхи прибирають і
 * рядки ТЧ цього власника (вигляд ТЧ писав їх за невідомим скоупом): вони
 * показали б власника, якого сервер не повертає (Р36).
 */
function missed(
  ops: StoreOps,
  scope: Scope,
  o: ObjectState,
  key: Key,
  readEpoch: number
) {
  ops.remove(scope, o, key, readEpoch)
}

/**
 * Writes the read targets of `include` and moves the view's target ownership
 * to them; `keep` only adds (the page of a window joins the held ones).
 */
export function applyIncluded(
  ctx: ReaderContext,
  scope: Scope,
  s: ReaderTarget,
  included: Included,
  readEpoch: number,
  keep = false
) {
  const { ops } = ctx
  const next = new Map<ObjectName, Set<Key>>()
  for (const [name, { keys, rows }] of included) {
    // Несумісна ціль (ядро даних «Звірка сумісності й контракт сесії») — на
    // мить застосування, а не лише запиту: вона могла стати такою, поки
    // відповідь летіла. Нічого не пишемо, ключі не стають `removed`, утримане
    // лишається за виглядом.
    if (ctx.isStale(name)) {
      next.set(name, s.included.get(name) ?? new Set<Key>())
      continue
    }
    const target = ctx.objectOf(name)
    const got = new Set<Key>()
    for (const row of rows) {
      // Відкинута ціль без запису (доказ відсутності новіший за читання)
      // вигляду не дістанеться: `diffOwn` ключа без запису не бере, тож
      // вигляд чекає її, як рядок свого складу (П15).
      const put = ops.put(scope, target, row, readEpoch, false)
      requireDropped(s, target, row.key, put)
      got.add(row.key)
    }
    // Зникла ціль — `removed` на місці; `refs` на неї — `null`.
    for (const key of keys) {
      if (!got.has(key)) missed(ops, scope, target, key, readEpoch)
    }
    const prev = s.included.get(name) ?? new Set<Key>()
    next.set(
      name,
      diffOwn(ops, scope, target, prev, keep ? [...prev, ...keys] : keys)
    )
  }
  for (const [name, keys] of s.included) {
    if (next.has(name)) continue
    if (keep) {
      next.set(name, keys)
      continue
    }
    const target = ctx.objectOf(name)
    for (const key of keys) ops.disown(scope, target, key)
  }
  s.included = next
}

/**
 * Лишає з прочитаних цілей лише ті, що потрібні живим рядкам читання; ключі —
 * ті з них, на які читання відповідало.
 */
export function aliveIncluded(
  included: Included,
  wanted: ReadonlyMap<ObjectName, readonly Key[]>
): Included {
  return new Map(
    [...included].map(([name, { keys, rows }]) => {
      const alive = new Set(wanted.get(name))
      return [
        name,
        {
          keys: keys.filter((key) => alive.has(key)),
          rows: rows.filter((r) => alive.has(r.key)),
        },
      ]
    })
  )
}

/** Склад `full`: локальний фільтр і порядок; `removed` тримає позицію. */
function fullLayout(s: ReaderTarget, fetched: ReadonlyMap<Key, Values>): Key[] {
  const { form } = s
  const live: { key: Key; values: Values }[] = []
  const removed: Key[] = []
  for (const key of s.owned) {
    const e = form.object.rows.get(key)
    if (e === undefined) continue
    if (e.removed !== undefined) {
      removed.push(key)
      continue
    }
    // Сховані горизонтом значення не показуються, але місце рядок бере за
    // значеннями цього ж читання.
    const values = visibleRow(e) ?? fetched.get(key)
    if (values !== undefined && form.test(values)) live.push({ key, values })
  }
  if (form.compare !== undefined) {
    const compare = form.compare
    live.sort((a, b) => compare(a.values, b.values))
  }
  const layout = live.map((r) => r.key)
  const at = new Map(s.layout.map((key, i) => [key, i]))
  removed
    .filter((key) => at.has(key))
    .sort((a, b) => at.get(a)! - at.get(b)!)
    .forEach((key) =>
      layout.splice(Math.min(at.get(key)!, layout.length), 0, key)
    )
  return layout
}

const NOTHING: Write = () => {}

/**
 * The keyset fetch of a `full` form (`client-data.md` «Сховища, власність рядка й версія», «Стратегія списку»): pages in the view's order up to
 * `fullLimit`; `over` — the visible set is larger. `undefined` once `token`
 * is invalid: a released or re-requested view reads no further page. `own`
 * — the keys the view holds (`client-data.md` «Швидкодія», «`known`»): each page carries the `known` of those
 * the earlier pages did not answer, the view's order first, so a page
 * without changes comes back as markers.
 */
export async function fetchFull(
  ctx: ReaderContext,
  form: Form,
  token: GenerationToken,
  own?: Pick<ReaderTarget, "owned" | "layout">,
  include: readonly IncludeStep[] = [],
  prefix: readonly ServerRow[] = []
): Promise<
  { rows: ServerRow[]; over: boolean; included: Included } | undefined
> {
  const { source, limits } = ctx
  const o = form.object
  const spec = form.spec as Extract<ViewSpec, { kind: "full" }>
  const orderBy = spec.orderBy ?? []
  // `prefix` — страницы, які вже прочитано й прийнято: вибірка продовжується
  // keyset-ом від останнього рядка.
  const pages: ServerRow[] = [...prefix]
  const answered = new Set<Key>(prefix.map((r) => r.key))
  // Цілі `include` просить лише перша сторінка (`client-data.md` «Швидкодія», «`include` тим самим запитом»): наступні дочитує
  // частина `keys` наступного пакета.
  let included: Included = includedFrom(include, [], undefined, null)
  let last: Record<string, unknown> | undefined = prefix.at(-1)?.values
  // Сторінки — поза сховищем до кінця вибірки; зупинка лише на сторінці
  // без `more` і коротшій за `limit` (`client-data.md` «Сховища, власність рядка й версія», «Стратегія списку»).
  for (;;) {
    const where =
      last === undefined
        ? undefined
        : keysetFilter(
            orderBy,
            {
              values: last,
              key: last[o.entry.keyName] as string,
              direction: "after",
            },
            o.entry.keyName,
            nullableOf(o.info)
          )
    const waiting =
      own === undefined
        ? []
        : [...own.layout, ...own.owned].filter((key) => !answered.has(key))
    const page = await readRows(
      source,
      o.entry,
      {
        object: o.ref,
        ...(orderBy.length === 0 ? {} : { orderBy }),
        ...(where === undefined ? {} : { where }),
        limit: limits.fullPageSize,
        ...(last === undefined && include.length > 0
          ? { include: include.map((step) => step.attribute) }
          : {}),
      },
      own === undefined
        ? undefined
        : o.rows.knownFor(waiting, { owned: own.owned, form: "list" })
    )
    // Звільнений чи перезапитаний вигляд далі не читає: наступна сторінка
    // була б запитом, результат якого нікуди не запишеться.
    if (!token.valid) return undefined
    if (last === undefined)
      included = includedFrom(
        include,
        page.rows.map((r) => r.values),
        page.included,
        page.epoch
      )
    pages.push(...page.rows)
    for (const row of page.rows) answered.add(row.key)
    if (pages.length > limits.fullLimit) break
    const tail = page.rows.at(-1)
    if (tail === undefined) break
    if (!page.more && page.rows.length < limits.fullPageSize) break
    last = tail.values
  }
  return { rows: pages, over: pages.length > limits.fullLimit, included }
}

/**
 * The system re-read of a `full` view (`client-data.md` «Швидкодія», «Системне перечитування вікна й `full`»): the pages go as parts of
 * ONE package, each from the stored bound of the composition (the stored last
 * row of the previous page, in the view's order) and with the `known` of its
 * own stored keys, so an unchanged list is one request of markers. A page
 * counts only while the last row of the answer is the stored bound of the
 * page: otherwise the answers of the pages after it are dropped (their
 * boundaries are stale — a gap or a duplicate) and the read goes on
 * sequentially from the last row of the page that did not match, as
 * {@link fetchFull} does. A short page ends the read.
 */
export async function fetchFullAgain(
  ctx: ReaderContext,
  form: Form,
  token: GenerationToken,
  own: Pick<ReaderTarget, "owned" | "layout">
): ReturnType<typeof fetchFull> {
  const { source, limits } = ctx
  const o = form.object
  const size = limits.fullPageSize
  const spec = form.spec as Extract<ViewSpec, { kind: "full" }>
  const orderBy = spec.orderBy ?? []
  // Склад у серверному порядку: лише рядки, чиї значення відомі.
  const stored: { key: Key; values: Values }[] = []
  for (const key of own.owned) {
    const e = o.rows.get(key)
    const values = e === undefined ? undefined : visibleRow(e)
    if (values !== undefined) stored.push({ key, values })
  }
  if (form.compare === undefined || stored.length <= size)
    return fetchFull(ctx, form, token, own)
  const compare = form.compare
  stored.sort((a, b) => compare(a.values, b.values))
  const pages = Array.from(
    { length: Math.ceil(stored.length / size) },
    (_, i) => stored.slice(i * size, (i + 1) * size)
  )
  const snapshots = pages.map((page) =>
    o.rows.knownFor(
      page.map((r) => r.key),
      { owned: own.owned, form: "list" }
    )
  )
  const { items } = await source.read(
    pages.map((_, i) => {
      const bound = i === 0 ? undefined : stored[i * size - 1]!.values
      const where =
        bound === undefined
          ? undefined
          : keysetFilter(
              orderBy,
              {
                ...cursorOf(orderBy, o.entry.keyName, bound),
                direction: "after",
              },
              o.entry.keyName,
              nullableOf(o.info)
            )
      return {
        type: "query" as const,
        query: {
          object: o.ref,
          ...(orderBy.length === 0 ? {} : { orderBy }),
          ...(where === undefined ? {} : { where }),
          limit: size,
        },
        ...(snapshots[i] === undefined ? {} : { known: snapshots[i]!.known }),
      }
    })
  )
  if (!token.valid) return undefined
  const accepted: ServerRow[] = []
  let ended = false
  for (const [i, item] of items.entries()) {
    if (!item.ok) throw new CommandFailure(item.error)
    if (!("rows" in item))
      throw new CommandFailure({ code: "command.internal" })
    const got = rowsOf(o.entry, item.rows.rows, item.epoch, snapshots[i])
    accepted.push(...got)
    if (!(item.rows.more === true) && got.length < size) {
      ended = true
      break
    }
    // Не остання сторінка: її кінець мусить бути збереженою межею.
    if (i < pages.length - 1 && got.at(-1)?.key !== pages[i]!.at(-1)!.key) {
      break
    }
  }
  if (ended)
    return {
      rows: accepted,
      over: accepted.length > limits.fullLimit,
      included: includedFrom([], [], undefined, null),
    }
  return fetchFull(ctx, form, token, own, [], accepted)
}

/** A window page being read (`ReaderTarget.paging`). */
export interface PageRead {
  readonly generation: number
  epoch: number | undefined
  /** Settles the attempt in flight as lost; no attempt, or a settled one — nothing. */
  settleLost: () => void
}

/**
 * Скасовує читання сторінок: пізня відповідь нічого не пише, а спроба осідає
 * для діагностики зараз, а не з відповіддю, якої вже ніхто не чекає. Єдине
 * місце скасування: інакше спостерігач мусив би вгадувати його причини.
 */
export function cancelPages(
  s: Pick<ReaderTarget, "paging">,
  directions: readonly ("after" | "before")[] = [...s.paging.keys()]
) {
  for (const direction of directions) {
    const page = s.paging.get(direction)
    s.paging.delete(direction)
    page?.settleLost()
  }
}

/**
 * Raises the view's requirement «composition not confirmed since `since`»
 * (`client-data.md` «Ціль і вимога»): never lowers a newer one.
 */
export function requireConfirmation(s: ReaderTarget, since: number) {
  const stands = requirementOf(s.targetState, "composition-unconfirmed")
  s.targetState = addRequirement(s.targetState, {
    kind: "composition-unconfirmed",
    since: Math.max(stands?.since ?? 0, since),
  })
}

/**
 * The epoch a rejected row of a load answer waits for (П15): of the mark a
 * later read passes. A pair tombstone gives none: the pair is gone for this
 * view (purge, rights). A purge of the object also re-runs the loads in flight
 * (П12), so the key tombstones of a pair purge never judge their answers.
 */
const sinceOf = (put: PutResult): number | undefined =>
  put.result === "rejected" ? put.since : undefined

/** П15: the answer being applied cut the composition. */
function requireSince(s: ReaderTarget, since: number | undefined) {
  if (since === undefined) return
  requireConfirmation(s, since)
  s.answerRejected = true
}

/**
 * A row or an `include` target the store rejected and holds no slot of: the
 * view drops it from its composition, so it waits as in `full` (П15). A
 * rejected row with a `removed` slot stays in the composition, and the tail
 * re-read of the slot restores it. A card holds no slot before its first
 * answer lands, so an absence proof applied meanwhile leaves it only the key
 * tombstone.
 */
function requireDropped(
  s: ReaderTarget,
  o: ObjectState,
  key: Key,
  put: PutResult
) {
  if (o.rows.get(key) === undefined) requireSince(s, sinceOf(put))
}

async function readFull(
  ctx: ReaderContext,
  s: ReaderTarget,
  readEpoch: number,
  token: GenerationToken
): Promise<Write> {
  const { limits, ops } = ctx
  const { form } = s
  const o = form.object
  const fetched = await fetchFull(ctx, form, token, s, form.include)
  if (fetched === undefined) return NOTHING
  const { rows, over } = fetched
  if (over && ctx.strict)
    throw new DataError(
      "data.full-too-large",
      what`The full form of ${ident(o.name)} exceeds ${count(limits.fullLimit)} rows`
    )
  // Понад межу — перша сторінка вікна в серверному порядку (П5).
  const kept = over
    ? rows.filter((r) => form.test(r.values)).slice(0, limits.windowPage)
    : rows
  // Цілі — з усіх відфільтрованих рядків читання, зокрема з тих, чий слот
  // зараз `removed`: це читання може його воскресити в тій самій пачці
  // застосування, а цілі, прочитані пізніше, вже не доберуться.
  const shown = over ? kept : kept.filter((r) => form.test(r.values))
  const wanted = includeKeys(
    form.include,
    shown.map((r) => r.values)
  )
  if (!token.valid) return NOTHING
  const included = await completeIncluded(
    ctx.source,
    form.include,
    wanted,
    fetched.included,
    limits.keysPerRequest
  )
  const values = new Map(kept.map((r) => [r.key, r.values] as const))
  return (scope) => {
    // Понад межу `full` стає справжнім вікном: перша сторінка — початок
    // серверного порядку, далі читають `loadAfter`/`loadBefore`.
    if (over) {
      writePage(ctx, scope, s, {
        rows: kept,
        included,
        position: "replace",
        lower: () => ({ kind: "start" }),
        end: false,
        readEpoch,
      })
      s.truncated = true
      ctx.log({
        kind: "full-truncated",
        object: o.name,
        limit: limits.fullLimit,
      })
      return
    }
    for (const row of kept) {
      const since = sinceOf(ops.put(scope, o, row, readEpoch, false))
      const e = o.rows.get(row.key)
      // Живий рядок під надгробком ключа стоїть у складі: гоїть його хвіст.
      if (e !== undefined && e.removed === undefined) continue
      if (form.test(row.values)) requireSince(s, since)
    }
    s.owned = diffOwn(ops, scope, o, s.owned, values.keys())
    // Рядок, чий `put` відхилено, лишається `removed` або без запису зовсім
    // (надгробок ключа з доказу відсутності): його цілі не беремо (`client-data.md` «Сховища, власність рядка й версія»,
    // «Відсутній рядок»). Рядок, якого це читання щойно відновило, тут уже живий.
    const alive = shown.filter((r) => seated(o.rows.get(r.key)))
    applyIncluded(
      ctx,
      scope,
      s,
      aliveIncluded(
        included,
        includeKeys(
          form.include,
          alive.map((r) => r.values)
        )
      ),
      readEpoch
    )
    s.strategy = "full"
    s.truncated = false
    s.atEnd = true
    s.window = undefined
    s.placed = new Set()
    setLayout(s, fullLayout(s, values))
    s.placement.clear()
    for (const key of s.layout) recordPlacement(s, key)
  }
}

/** One page of a window to write inside a `commit`. */
interface PageWrite {
  readonly rows: readonly ServerRow[]
  readonly included: Included
  readonly position: "replace" | "append" | "prepend"
  /** The lower bound of the page, from its first row that joins the window. */
  readonly lower: (first: ServerRow | undefined) => WindowLower
  /** The read went past the order's end in its direction. */
  readonly end: boolean
  readonly readEpoch: number
}

/**
 * Writes a page of a window: the rows and their `include` targets go the
 * store's ordinary ways, the window keeps only the keys and the place.
 * A new chain (`replace`) owns its rows before the old one lets go, in this
 * same `commit`; a page joins the edge with the rows the window does not
 * already hold.
 */
function writePage(
  ctx: ReaderContext,
  scope: Scope,
  s: ReaderTarget,
  page: PageWrite
) {
  const { ops } = ctx
  const { form } = s
  const o = form.object
  const prev = s.window ?? EMPTY_WINDOW
  const replace = page.position === "replace"
  for (const row of page.rows)
    requireDropped(s, o, row.key, ops.put(scope, o, row, page.readEpoch, false))
  // Рядок сторінки, чий `put` відхилено, лишається `removed` або без запису
  // (надгробок ключа з доказу відсутності): його цілей не беремо.
  const alive = page.rows.filter((row) => seated(o.rows.get(row.key)))
  const targets = () =>
    applyIncluded(
      ctx,
      scope,
      s,
      aliveIncluded(
        page.included,
        includeKeys(
          form.include,
          alive.map((row) => row.values)
        )
      ),
      page.readEpoch,
      !replace
    )
  // Сторінка входить у вікно цілою: без відкинутого рядка вона не доводить ні
  // краю, ні кінця, і наступне читання минуло б його. Вікно й курсор лишаються,
  // а те саме читання йде ще раз. Відкинута ціль `include` повторює сторінку так
  // само, тож цілі пишуться до рішення; новий ланцюжок бере свої рядки раніше,
  // ніж відпускає старі цілі.
  if (!replace) {
    if (s.answerRejected) return
    targets()
    if (s.answerRejected) return
  }
  const fresh = replace
    ? [...page.rows]
    : page.rows.filter((row) => !s.layoutSet.has(row.key))
  s.owned = diffOwn(ops, scope, o, s.owned, [
    ...(replace ? [] : s.owned),
    ...fresh.map((row) => row.key),
  ])
  if (replace) targets()
  const keys = fresh.map((row) => row.key).filter((key) => s.owned.has(key))
  const generation = prev.generation + 1
  const added =
    keys.length === 0 ? [] : [{ keys, lower: page.lower(fresh[0]), generation }]
  const pages = replace
    ? added
    : page.position === "append"
      ? [...prev.pages, ...added]
      : [...added, ...prev.pages]
  // Прочитане, що нічого не додало (усі рядки вже у вікні), зсуває курсор
  // напрямку на серверну позицію, інакше наступне читання повторило б запит.
  const direction = page.position === "prepend" ? "before" : "after"
  const orderBy = (form.spec as Extract<ViewSpec, { kind: "full" | "window" }>)
    .orderBy
  const edge = direction === "after" ? page.rows.at(-1) : page.rows[0]
  const frontier = replace
    ? {}
    : keys.length === 0 && edge !== undefined
      ? {
          ...prev.frontier,
          [direction]: cursorOf(orderBy ?? [], o.entry.keyName, edge.values),
        }
      : { ...prev.frontier, [direction]: undefined }
  s.window = {
    frontier,
    pages,
    chain: replace ? prev.chain + 1 : prev.chain,
    target: replace ? "start" : prev.target,
    atStart: replace
      ? true
      : page.position === "prepend"
        ? page.end
        : prev.atStart,
    generation: keys.length === 0 ? prev.generation : generation,
  }
  // Читання сторінок старого ланцюжка вже нічого не напишуть: їхні позначки
  // не мають блокувати читання нового. Новий ланцюжок — серверний порядок:
  // власні створення вже на своїх місцях.
  if (replace) {
    cancelPages(s)
    s.placed = new Set()
    s.placement.clear()
  }
  // Ключ, що вже стояв у вікні, сюди не входить: його місце вирішила інша
  // сторінка. Ключ, який відповідь несе двічі, стоїть за першою появою, тож її
  // записано останньою.
  for (const row of [...fresh].reverse())
    recordPlacement(s, row.key, row.values)
  if (page.position !== "prepend") s.atEnd = page.end
  s.strategy = "window"
  s.truncated = false
  setLayout(s, keysOfPages(pages))
}

async function readWindowIncluded(
  ctx: ReaderContext,
  s: ReaderTarget,
  rows: readonly ServerRow[],
  token: GenerationToken,
  covered: Included,
  skipHeld: boolean
): Promise<Included | undefined> {
  const { form } = s
  // Ціль, яку вигляд уже тримає, не дочитується (`client-data.md` «Швидкодія», «`include` тим самим запитом»): наступна сторінка
  // просить лише відсутні.
  const held = (name: ObjectName) =>
    skipHeld ? s.included.get(name) : undefined
  const wanted = new Map(
    [
      ...includeKeys(
        form.include,
        rows.map((row) => row.values)
      ),
    ].map(([name, keys]) => [name, keys.filter((key) => !held(name)?.has(key))])
  )
  if (!token.valid) return undefined
  return completeIncluded(
    ctx.source,
    form.include,
    wanted,
    covered,
    ctx.limits.keysPerRequest
  )
}

/** The first page of a window: a new chain from the start of the order. */
async function readWindowFirst(
  ctx: ReaderContext,
  s: ReaderTarget,
  readEpoch: number,
  token: GenerationToken
): Promise<Write> {
  const fetched = await fetchPage(
    ctx.source,
    s.form,
    { direction: "after" },
    token,
    ctx.limits.windowPage,
    s.form.include
  )
  if (fetched === undefined) return NOTHING
  const included = await readWindowIncluded(
    ctx,
    s,
    fetched.rows,
    token,
    fetched.included,
    false
  )
  if (included === undefined) return NOTHING
  return (scope) =>
    writePage(ctx, scope, s, {
      rows: fetched.rows,
      included,
      position: "replace",
      lower: () => ({ kind: "start" }),
      end: fetched.end,
      readEpoch,
    })
}

/**
 * The page next to an edge of the window (`loadAfter` / `loadBefore`): read
 * from `cursor`, the visible value of the edge row. A page read backwards
 * knows no previous page, so its lower bound is its own first row.
 */
export async function readWindowMore(
  ctx: ReaderContext,
  s: ReaderTarget,
  readEpoch: number,
  token: GenerationToken,
  direction: "after" | "before",
  cursor: WindowCursor | undefined
): Promise<Write> {
  const { form } = s
  const fetched = await fetchPage(
    ctx.source,
    form,
    { direction, cursor },
    token,
    ctx.limits.windowPage
  )
  if (fetched === undefined) return NOTHING
  const included = await readWindowIncluded(
    ctx,
    s,
    fetched.rows,
    token,
    fetched.included,
    true
  )
  if (included === undefined) return NOTHING
  const spec = form.spec as Extract<ViewSpec, { kind: "full" | "window" }>
  const keyName = form.object.entry.keyName
  return (scope) =>
    writePage(ctx, scope, s, {
      rows: fetched.rows,
      included,
      position: direction === "after" ? "append" : "prepend",
      lower: (first) =>
        first === undefined
          ? { kind: "start" }
          : direction === "after"
            ? cursor === undefined
              ? { kind: "start" }
              : { kind: "after", cursor }
            : {
                kind: "from",
                cursor: cursorOf(spec.orderBy ?? [], keyName, first.values),
              },
      end: fetched.end,
      readEpoch,
    })
}

async function readKeysForm(
  ctx: ReaderContext,
  s: ReaderTarget,
  readEpoch: number
): Promise<Write> {
  const { ops } = ctx
  const { form } = s
  const o = form.object
  const rows = await readKeys(ctx.source, o.entry, form.keys, {
    keysPerRequest: ctx.limits.keysPerRequest,
    known: (keys) => o.rows.knownFor(keys, { owned: s.owned, form: "list" }),
  })
  return (scope) => {
    const got = new Set<Key>()
    for (const row of rows) {
      const put = ops.put(scope, o, row, readEpoch, false)
      requireDropped(s, o, row.key, put)
      got.add(row.key)
    }
    // Перечитування за ключем без рядка — `removed` на місці (`client-data.md` «Сховища, власність рядка й версія», «Відсутній рядок»).
    for (const key of form.keys) {
      if (!got.has(key)) missed(ops, scope, o, key, readEpoch)
    }
    ownDeclaredKeys(ops, scope, s, form.keys)
    setLayout(
      s,
      form.keys.filter((k) => s.owned.has(k))
    )
  }
}

async function readCard(
  ctx: ReaderContext,
  s: ReaderTarget,
  readEpoch: number
): Promise<Write> {
  const { ops, limits } = ctx
  const { form } = s
  const o = form.object
  const key = form.keys[0]!
  // Картка просить `include` тим самим запитом (`client-data.md` «Швидкодія», «`include` тим самим запитом»); читання за id — та сама
  // форма картки, що й читання за ключем.
  const answer = await readRows(
    ctx.source,
    o.entry,
    {
      object: o.ref,
      id: key,
      ...(form.include.length === 0
        ? {}
        : { include: form.include.map((step) => step.attribute) }),
    },
    o.rows.knownFor([key], { owned: s.owned, form: "card" })
  )
  const row = answer.rows.find((r) => r.key === key)
  const included = await completeIncluded(
    ctx.source,
    form.include,
    includeKeys(form.include, row === undefined ? [] : [row.values]),
    includedFrom(
      form.include,
      answer.rows.map((r) => r.values),
      answer.included,
      answer.epoch
    ),
    limits.keysPerRequest
  )
  return (scope) => {
    if (row === undefined) missed(ops, scope, o, key, readEpoch)
    else requireDropped(s, o, key, ops.put(scope, o, row, readEpoch, true))
    ownDeclaredKeys(ops, scope, s, [key])
    if (form.include.length === 0) return
    // Рядок, чий `put` відхилено, лишається `removed` або не посаджений зовсім
    // (надгробок ключа без запису): його цілей не беремо.
    const alive = seated(o.rows.get(key)) && row !== undefined
    applyIncluded(
      ctx,
      scope,
      s,
      aliveIncluded(
        included,
        includeKeys(form.include, alive ? [row.values] : [])
      ),
      readEpoch
    )
  }
}

async function readSection(
  ctx: ReaderContext,
  s: ReaderTarget,
  readEpoch: number
): Promise<Write> {
  const { ops } = ctx
  const o = s.form.object
  const spec = s.form.spec as Extract<ViewSpec, { kind: "section" }>
  const section = o.entry.tabularSections.find((t) => t.name === spec.section)!
  // ТЧ — тримачка шапки свого власника (рядок 22): кожне читання ТЧ несе шапку
  // формою картки в тій самій пачці, що й рядки, без додаткового обміну.
  const answer = await readSectionWithHeader(
    ctx.source,
    o.entry,
    { object: o.ref, tabularSection: spec.section, owner: spec.owner },
    { object: o.ref, id: spec.owner },
    o.rows.knownFor([spec.owner], { owned: s.owned, form: "card" })
  )
  const result = answer.section
  const header = answer.header.find((r) => r.key === spec.owner)
  const lines = Object.freeze(
    result.rows.map((values) => lineOf(section, values))
  )
  return (scope, report) => {
    // Читання прийнято (шлюз епохи пройдено), навіть коли сховище відкине
    // рядки: свіжість ТЧ-підмножини міряється епохою цього читання. Крім
    // відмови бар'єра знімка прав: таку ТЧ вигляд ще читатиме (нижче). Епоху
    // записує осідання (крок 7) зі звіту; звіт стоїть і тоді, коли запис далі
    // впаде, як на `main`.
    if (report !== undefined) {
      report.sectionRead = readEpoch
      report.carriedHeader = true
    }
    s.headerState = undefined
    // Шапка — першою, як у картці: рядки ТЧ судяться за свіжою шапкою й її
    // скоупом, а позначку відсутності ставить правило сховища рядків
    // (надгробки, горизонт, `hide`, епоха `removed`).
    if (header === undefined) missed(ops, scope, o, spec.owner, readEpoch)
    // Шапку відкинув доказ відсутності іншого читання, новіший за це: рядки ТЧ
    // того самого читання відкине той самий надгробок, а повтор, що стартує
    // після нього, їх посадить (П15). Власний доказ (`missed`) вимоги не
    // ставить: кожен повтор, що знову не бачить шапки, ставив би новий
    // надгробок, новіший за свій старт, і відкидав би свої рядки по колу.
    else {
      const put = ops.put(scope, o, header, readEpoch, true)
      requireDropped(s, o, spec.owner, put)
    }
    s.owned = diffOwn(ops, scope, o, s.owned, [spec.owner])
    // Невидимий власник — рядків ТЧ не показуємо.
    if (result.ownerVersion === undefined) {
      ops.clearOwner(scope, o, spec.owner)
      return
    }
    // Скоуп власника відомий лише з шапки тієї самої версії, що й версія
    // власника ТЧ, і тієї самої епохи версій: власник міг переїхати в інший
    // скоуп і після версії рядків, і після версії шапки, а версії різних епох
    // не впорядковані, тож інша шапка пари не підтверджує — рядки судяться як
    // без шапки (`client-data.md` «Сховища, власність рядка й версія», «Втрата доступу»). Об'єкт без колонки скоупу має один скоуп, `null`,
    // відомий і без шапки: інакше «невідомий» скоуп обминав би бар'єр
    // знімка й надгробок пари `(об'єкт, null)`, які судять лише скоуплені.
    const held = o.rows.get(spec.owner)
    const ofLines = (row: ServerRow | RowEntry | undefined) =>
      row !== undefined &&
      !differentEpochs(result.epoch, row.versionEpoch) &&
      row.version === result.ownerVersion
    const pair =
      o.entry.scopeColumn === undefined
        ? null
        : held !== undefined && ofLines(held)
          ? held.scope
          : "unknown"
    const put = ops.putSection(
      scope,
      o,
      spec.owner,
      spec.section,
      lines,
      result.ownerVersion,
      result.epoch,
      readEpoch,
      pair,
      // Шапку забороненої пари сховище відкинуло: про пару рядків каже лише
      // сама відповідь.
      pair === "unknown" && header !== undefined && ofLines(header)
        ? scopeOf(o.entry, header.values)
        : undefined
    )
    // ТЧ, відкинута бар'єром знімка, не рухає `sectionRead`: її змонтований
    // вигляд читає її ще раз, уже після знімка (`client-data.md` «Сховища, власність рядка й версія», «Втрата доступу»).
    if (put === "barred" && report !== undefined) report.sectionRead = undefined
    // Доказ вимоги «ТЧ підтверджено перед записом» (спека ядра §5.2) — лише з того, що
    // записало саме це читання, за тим самим предикатом, яким старт дельти
    // рядка судить сховище (`sectionConfirmed`): доказ, що старт відкинув би,
    // зняв би вимогу й дав `conflict` без повтору. Розрив каналу
    // (`disconnect`) шапки не знімає: версію щойно дала відповідь сервера.
    if (report !== undefined)
      report.sectionConfirmed =
        put === "written" &&
        sectionConfirmed(
          o.rows.get(spec.owner),
          o.sections.get(spec.owner, spec.section),
          ctx.session.versions.current()
        )
  }
}

/**
 * Reads the form of `s`; the answer is written by the settle pass after its
 * epochs are judged. A multi-request read stops once `token` is invalid.
 */
export function readForm(
  ctx: ReaderHost,
  s: Subset,
  readEpoch: number,
  token: GenerationToken,
  flight: Flight
): Promise<GatedRead> {
  return readGated(ctx, (c) => readFormWrite(c, s, readEpoch, token), flight)
}

/** {@link readForm} without the epoch gate: the caller gates the whole read. */
export function readFormWrite(
  ctx: ReaderContext,
  s: ReaderTarget,
  readEpoch: number,
  token: GenerationToken
): Promise<Write> {
  switch (s.form.spec.kind) {
    case "keys":
      return readKeysForm(ctx, s, readEpoch)
    case "card":
      return readCard(ctx, s, readEpoch)
    case "section":
      return readSection(ctx, s, readEpoch)
    case "full":
      return readFull(ctx, s, readEpoch, token)
    case "window":
      return readWindowFirst(ctx, s, readEpoch, token)
  }
}
