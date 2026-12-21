import type { Key, RowView, Values, ViewSpec } from "../types"

/*
 * Оракул розміщення рядка в моделі ядра (спека #792 §5.1, §5.3).
 * Тут лише генеричні частини: кортеж полів
 * сортування, фільтр вигляду, власна копія значень розміщення і суд ключа.
 * Звідки береться значення розміщення й коли воно ставиться, вирішує модель
 * (`core-model.ts`) з власної історії, публічного знімка й фейка сервера —
 * не з полів ядра.
 */

/**
 * The exception of an old re-read that did not flag (§5.6 rows 5, 7): row 5
 * covers `full` over the limit too — there the old re-read judges no order,
 * only the keys that dropped out (`moved`).
 */
export const rereadException = (spec: ViewSpec) =>
  spec.kind === "full" ? "5" : "7"

/** A tuple of the sort fields of a view, in `orderBy` order. */
export type Tuple = readonly unknown[]

/** The sort fields of a `full` or `window` view; none for other kinds. */
export const sortFields = (spec: ViewSpec): readonly string[] =>
  spec.kind === "full" || spec.kind === "window"
    ? (spec.orderBy ?? []).map((o) => o.attribute)
    : []

export const tupleOf = (spec: ViewSpec, values: Values): Tuple =>
  sortFields(spec).map((field) => values[field])

/** Equality by fields (`Object.is`), no collation, no neighbours (§5.3, condition 1). */
export const sameTuple = (a: Tuple, b: Tuple) =>
  a.length === b.length && a.every((x, i) => Object.is(x, b[i]))

export const showTuple = (t: Tuple | undefined) =>
  t === undefined ? "none" : `(${t.map((x) => String(x)).join(", ")})`

/** A condition of the read filter tree (`simetra/model` `Filter`). */
interface Condition {
  readonly attribute: string
  readonly op: string
  readonly value?: unknown
}

const compare = (a: unknown, b: unknown) =>
  a === b ? 0 : String(a) < String(b) ? -1 : 1

/**
 * The local filter of a view, computed by the model itself (not
 * `form.test` of the core). The model filters strings and keys only, so
 * plain string order stands for the collation.
 */
const acceptsNode = (node: unknown, values: Values): boolean => {
  const n = node as {
    and?: unknown[]
    or?: unknown[]
    not?: unknown
  } & Partial<Condition>
  if (n.and !== undefined) return n.and.every((x) => acceptsNode(x, values))
  if (n.or !== undefined) return n.or.some((x) => acceptsNode(x, values))
  if (n.not !== undefined) return !acceptsNode(n.not, values)
  const { attribute, op, value } = n as Condition
  const got = values[attribute]
  switch (op) {
    case "eq":
      return got === value
    case "ne":
      return got !== value
    case "lt":
      return got !== null && got !== undefined && compare(got, value) < 0
    case "lte":
      return got !== null && got !== undefined && compare(got, value) <= 0
    case "gt":
      return got !== null && got !== undefined && compare(got, value) > 0
    case "gte":
      return got !== null && got !== undefined && compare(got, value) >= 0
    case "in":
      return (value as unknown[]).includes(got)
    case "isNull":
      return got === null || got === undefined
    case "contains":
      return typeof got === "string" && got.includes(String(value))
    case "startsWith":
      return typeof got === "string" && got.startsWith(String(value))
    default:
      throw new Error(`placement oracle: filter op ${op} not modelled`)
  }
}

/** The filter of a `full` or `window` view accepts the values; no filter accepts all. */
export const acceptsFilter = (spec: ViewSpec, values: Values): boolean => {
  const where =
    spec.kind === "full" || spec.kind === "window" ? spec.where : undefined
  return where === undefined || acceptsNode(where, values)
}

/** The values the snapshot shows for the row: none for `removed` and `hidden`. */
export const shownValues = (row: RowView): Values | undefined =>
  row.state === "removed" ||
  row.state === "hidden" ||
  Object.keys(row.values).length === 0
    ? undefined
    : row.values

/**
 * The closed list of old-code exceptions of the placement oracle, each a row
 * of §5.6 (B2 removes them all). When the list is empty, every placement
 * source must give a demanding judgement in its pinned run: the
 * per-source assertion turns on by itself. The label type stands apart from
 * the list, so the list can become empty while the labels still typecheck.
 */
export type PlacementException = "4" | "5" | "7" | "9" | "12/17" | "13" | "14"
export const PLACEMENT_EXCEPTIONS: readonly PlacementException[] = [
  "4",
  "5",
  "7",
  "9",
  "12/17",
  "13",
  "14",
]

/**
 * Whether an old-code exception still excuses a misplaced key: only a label
 * on `PLACEMENT_EXCEPTIONS` does. A label off the list is a demanding
 * judgement, so removing a row from the list turns its branch of the oracle
 * on even while the branch itself stays.
 */
export const excused = (
  label: PlacementException | undefined
): label is PlacementException =>
  label !== undefined && PLACEMENT_EXCEPTIONS.includes(label)

/** Where a placement came from (the table «Місце розміщення», §5.3). */
export type PlacementSource =
  | "full-load"
  | "window-page"
  | "full-over"
  | "own-create"
  | "hydration"
  | "made-visible"

/** Counters of the placement oracle; which must be `> 0` in a pinned run — `assertPlacementJudged`. */
export const placementCounters = {
  sources: {
    "full-load": 0,
    "window-page": 0,
    "full-over": 0,
    "own-create": 0,
    hydration: 0,
    "made-visible": 0,
  } as Record<PlacementSource, number>,
  /** Demanding judgements of condition 1 (sort fields) and condition 2 (filter). */
  demanded1: 0,
  demanded2: 0,
  /** Demanding judgements by the source of the key's placement values. */
  demandedBy: {
    "full-load": 0,
    "window-page": 0,
    "full-over": 0,
    "own-create": 0,
    hydration: 0,
    "made-visible": 0,
  } as Record<PlacementSource, number>,
  /** Keys out of the filter whose predicate «own mutation or deferred judge» the model only can not deny (`unsure`). */
  unsure: 0,
  /** Firings of each remaining old-code exception, by its row of §5.6. */
  exceptions: {} as Record<string, number>,
}

export function resetPlacementCounters() {
  for (const source of Object.keys(placementCounters.sources)) {
    placementCounters.sources[source as PlacementSource] = 0
    placementCounters.demandedBy[source as PlacementSource] = 0
  }
  placementCounters.demanded1 = 0
  placementCounters.demanded2 = 0
  placementCounters.unsure = 0
  placementCounters.exceptions = {}
}

/**
 * The model's own copy of the placement values of one view (§5.3): a key of
 * the composition → the tuple it was placed by, `undefined` — placed without
 * visible values. A new subset of the view (evicted and held again) starts
 * with an empty copy; the model keeps the subset itself, opaque.
 */
export interface PlacementCopy {
  readonly keys: Map<Key, Tuple | undefined>
  /** Own creates the core placed first since the last user load (§5.6 row 11). */
  readonly created: Set<Key>
  /**
   * The order mark of each placement; `stale` — the answer row it took was
   * already older than the visible row of the slot (§5.6 rows 12, 17).
   */
  readonly placedAt: Map<
    Key,
    { seq: number; stale: boolean; source: PlacementSource }
  >
  /** The last visible tuple of each key and the order mark of its change. */
  readonly shown: Map<Key, { tuple: Tuple; seq: number }>
  /**
   * A placed key seen without visible values, and why (§5.6 rows 13, 14);
   * `back` — the order mark of its visible tuple when it showed values again.
   * Only the divergence it came back with is the masked one: a later change
   * of the tuple drops the mark.
   */
  readonly masked: Map<
    Key,
    { readonly kind: "hidden" | "removed"; back?: number }
  >
  /** The last system re-read of the view and whether the old judgement flagged it. */
  lastReread: { seq: number; flags: boolean } | undefined
  /** The key left the composition: its placement goes with it (§5.3). */
  forget(key: Key): void
}

export const emptyCopy = (): PlacementCopy => {
  const copy: PlacementCopy = {
    keys: new Map(),
    created: new Set(),
    placedAt: new Map(),
    shown: new Map(),
    masked: new Map(),
    lastReread: undefined,
    forget(key) {
      copy.keys.delete(key)
      copy.created.delete(key)
      copy.placedAt.delete(key)
      copy.shown.delete(key)
      copy.masked.delete(key)
    },
  }
  return copy
}

/** Why a key of the composition is not in its place (§5.3); a key may break both. */
export type OutOfPlace =
  | { readonly cond: 1; readonly placed: Tuple; readonly shown: Tuple }
  | { readonly cond: 2; readonly unsure: boolean }

/**
 * The judgement of one key with visible values (§5.3 «Ознака»): condition 1
 * in a sorted view against the placement values, condition 2 against the
 * filter when `predicate` — «own mutation or deferred judge» (spec #792
 * §5.2) — is not true: `true`, `false` or `unsure` (`unsure` counts as true —
 * the caller counts it and demands nothing).
 */
export function judgeKey(
  spec: ViewSpec,
  placed: Tuple | undefined,
  values: Values,
  predicate: boolean | "unsure"
): OutOfPlace[] {
  const out: OutOfPlace[] = []
  if (sortFields(spec).length > 0 && placed !== undefined) {
    const shown = tupleOf(spec, values)
    if (!sameTuple(shown, placed)) out.push({ cond: 1, placed, shown })
  }
  if (!acceptsFilter(spec, values) && predicate !== true)
    out.push({ cond: 2, unsure: predicate === "unsure" })
  return out
}

/** What the old judgement of a system re-read sees at its settle (before B2). */
export interface RereadSight {
  readonly spec: ViewSpec
  /** The rows of the public snapshot right after the re-read's `commit`. */
  readonly rows: readonly RowView[]
  /** The keys the re-read's pages answered (reads by key aside). */
  readonly answered: ReadonlySet<Key>
  readonly created: ReadonlySet<Key>
  readonly placed: ReadonlyMap<Key, Tuple | undefined>
  /** The order of a sorted `full` view (the key last); none for a window. */
  readonly compare: ((a: Values, b: Values) => number) | undefined
  readonly keyName: string
}

/**
 * The old judgement of a system re-read (before B2), replayed by the model on
 * the snapshot of its settle: `full` within the limit flags the view when a
 * visible row of the composition is out of the filter, did not come in the
 * answer pages (`moved`) or stands out of order after the previous visible
 * row (`outOfPlace`); own creates stand outside the judgement. A window flags
 * a key that dropped out of the answer pages with a changed tuple (`inPlace`
 * by the boundary cursor); a key that stayed in the pages is not judged.
 * The model reads only what the snapshot shows: a dropped window key whose
 * tuple stayed is taken as in place, so the replay never flags more than the
 * core does.
 */
export function oldRereadFlags(sight: RereadSight): boolean {
  const { spec, answered, created, placed, compare, keyName } = sight
  let prev: Values | undefined
  for (const row of sight.rows) {
    const shown = shownValues(row)
    if (shown === undefined) continue
    const mine = created.has(row.key)
    if (spec.kind === "window") {
      const at = placed.get(row.key)
      if (
        !answered.has(row.key) &&
        !mine &&
        (at === undefined || !sameTuple(at, tupleOf(spec, shown)))
      )
        return true
      continue
    }
    if (!acceptsFilter(spec, shown)) return true
    if (mine) continue
    if (!answered.has(row.key)) return true
    const values = { ...shown, [keyName]: row.key }
    if (
      compare !== undefined &&
      prev !== undefined &&
      compare(prev, values) > 0
    )
      return true
    prev = values
  }
  return false
}

/**
 * The visible values of a view's composition against the last seen: a changed
 * tuple takes a new order mark; a placed key seen without visible values
 * remembers what masked it until a change after its return (§5.6 rows 13,
 * 14); a key placed without visible
 * values that shows them now takes them as its placement values — the values
 * the read brought (§5.3, the last row of the table). Returns how many keys
 * took their placement so.
 */
export function observeCopy(
  copy: PlacementCopy,
  spec: ViewSpec,
  rows: readonly RowView[],
  mark: () => number
): number {
  let madeVisible = 0
  for (const row of rows) {
    const shown = shownValues(row)
    if (shown === undefined) {
      if (copy.keys.get(row.key) !== undefined)
        copy.masked.set(row.key, {
          kind: row.state === "removed" ? "removed" : "hidden",
        })
      continue
    }
    const tuple = tupleOf(spec, shown)
    if (copy.keys.has(row.key) && copy.keys.get(row.key) === undefined) {
      copy.keys.set(row.key, tuple)
      copy.placedAt.set(row.key, {
        seq: mark(),
        stale: false,
        source: "made-visible",
      })
      copy.masked.delete(row.key)
      madeVisible++
    }
    const last = copy.shown.get(row.key)
    if (last === undefined || !sameTuple(last.tuple, tuple))
      copy.shown.set(row.key, { tuple, seq: mark() })
    const masked = copy.masked.get(row.key)
    const seq = copy.shown.get(row.key)!.seq
    if (masked !== undefined && masked.back === undefined) masked.back = seq
    else if (masked !== undefined && masked.back !== seq)
      copy.masked.delete(row.key)
  }
  return madeVisible
}
