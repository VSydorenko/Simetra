import type { Key, RowView, Values, ViewSpec } from "../types"

/*
 * Оракул розміщення рядка в моделі ядра (спека #792 §5.1, §5.3).
 * Тут лише генеричні частини: кортеж полів
 * сортування, фільтр вигляду, власна копія значень розміщення і суд ключа.
 * Звідки береться значення розміщення й коли воно ставиться, вирішує модель
 * (`core-model.ts`) з власної історії, публічного знімка й фейка сервера —
 * не з полів ядра.
 */

/** A tuple of the sort fields of a view, in `orderBy` order. */
export type Tuple = readonly unknown[]

/** The sort fields of a `full` or `window` view; none for other kinds. */
const sortFields = (spec: ViewSpec): readonly string[] =>
  spec.kind === "full" || spec.kind === "window"
    ? (spec.orderBy ?? []).map((o) => o.attribute)
    : []

const tupleOf = (spec: ViewSpec, values: Values): Tuple =>
  sortFields(spec).map((field) => values[field])

/** Equality by fields (`Object.is`), no collation, no neighbours (§5.3, condition 2). */
const sameTuple = (a: Tuple, b: Tuple) =>
  a.length === b.length && a.every((x, i) => Object.is(x, b[i]))

const showTuple = (t: Tuple) => `(${t.map((x) => String(x)).join(", ")})`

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

/** The pair of a row: tasks live in the scope of their organization, an organization is its own. */
const pairOf = (values: Values, key: Key): unknown =>
  Object.hasOwn(values, "org") ? values.org : key

/** Where a placement came from (the table «Місце розміщення», §5.3). */
export type PlacementSource =
  "full-load" | "window-page" | "full-over" | "own-create" | "hydration"

/** Counters of the placement oracle; which must be `> 0` in a pinned run — `assertPlacementJudged`. */
export const placementCounters = {
  /** Keys placed by known values, by the source of the place. */
  sources: {
    "full-load": 0,
    "window-page": 0,
    "full-over": 0,
    "own-create": 0,
    hydration: 0,
  } as Record<PlacementSource, number>,
  /**
   * Demanding judgements by the condition of §5.3: the view had no flag before
   * the step. `filter` counts only where no other condition demands the flag
   * of the view.
   */
  demanded: { unknown: 0, order: 0, filter: 0 } as Record<
    OutOfPlace["cond"],
    number
  >,
  /** Visible views with every key in its place, judged to have no flag. */
  reverse: 0,
  /** Keys out of the filter whose predicate «own mutation or deferred judge» the model only can not deny (`unsure`). */
  unsure: 0,
}

export function resetPlacementCounters() {
  for (const source of Object.keys(placementCounters.sources))
    placementCounters.sources[source as PlacementSource] = 0
  placementCounters.demanded = { unknown: 0, order: 0, filter: 0 }
  placementCounters.reverse = 0
  placementCounters.unsure = 0
}

/** Why the place of a key is not proved (§5.3, condition 1). */
export type UnknownPlace =
  /** Its values were not visible when it was placed. */
  | "not visible when placed"
  /** Its answer row belongs to another pair than the visible row. */
  | "answered in another pair"
  /** The row changed its pair after it was placed. */
  | "moved to another pair"
  /** The donor of the hydrated core showed it out of its place or without values. */
  | "not in place in the donor"

/** The place of a key: the values that decided it, or why they are not known. */
export type Place =
  | { readonly unknown: UnknownPlace }
  | {
      readonly unknown?: undefined
      readonly tuple: Tuple
      /** The filter of the view took the values the key was placed by. */
      readonly accepted: boolean
      readonly pair: unknown
    }

/**
 * The model's own copy of the places of one view (§5.3), a key of the
 * composition → its place. A new subset of the view (evicted and held again)
 * starts with an empty copy; the model keeps the subset itself, opaque.
 */
export type PlacementCopy = Map<Key, Place>

/**
 * Places a key by the values that decide it, `by`; `shown` — the visible
 * values of its slot right after the write, none for `hidden` and `removed`.
 */
export function placeKey(
  copy: PlacementCopy,
  spec: ViewSpec,
  key: Key,
  by: Values,
  shown: Values | undefined,
  source: PlacementSource
) {
  if (shown === undefined) {
    copy.set(key, { unknown: "not visible when placed" })
    return
  }
  const pair = pairOf(by, key)
  if (pair !== pairOf(shown, key)) {
    copy.set(key, { unknown: "answered in another pair" })
    return
  }
  copy.set(key, {
    tuple: tupleOf(spec, by),
    accepted: acceptsFilter(spec, by),
    pair,
  })
  placementCounters.sources[source]++
}

/**
 * What a public snapshot tells about the places: a key that left the
 * composition takes its place with it, a row seen in another pair loses the
 * values it was placed by.
 */
export function observeCopy(copy: PlacementCopy, rows: readonly RowView[]) {
  const composition = new Set(rows.map((row) => row.key))
  for (const key of [...copy.keys()])
    if (!composition.has(key)) copy.delete(key)
  for (const row of rows) {
    const shown = shownValues(row)
    const place = copy.get(row.key)
    if (shown === undefined || place === undefined) continue
    if (place.unknown === undefined && place.pair !== pairOf(shown, row.key))
      copy.set(row.key, { unknown: "moved to another pair" })
  }
}

/** Why a key of the composition is not in its place (§5.3). */
export type OutOfPlace =
  | { readonly cond: "unknown"; readonly why: UnknownPlace }
  | { readonly cond: "order"; readonly placed: Tuple; readonly shown: Tuple }
  | { readonly cond: "filter"; readonly unsure: boolean }

/**
 * The judgement of one key with visible values (§5.3 «Ознака»): its place is
 * unknown, the order tells the placed values from the visible ones, or the
 * filter took the placed ones and refuses the visible ones while `predicate` —
 * «own mutation or deferred judge» (spec #792 §5.2) — is not true (`unsure` —
 * the model can not tell). A key may break both of the last two.
 */
export function judgeKey(
  spec: ViewSpec,
  place: Place,
  values: Values,
  predicate: boolean | "unsure"
): OutOfPlace[] {
  if (place.unknown !== undefined)
    return [{ cond: "unknown", why: place.unknown }]
  const out: OutOfPlace[] = []
  const shown = tupleOf(spec, values)
  if (!sameTuple(shown, place.tuple))
    out.push({ cond: "order", placed: place.tuple, shown })
  if (place.accepted && !acceptsFilter(spec, values) && predicate !== true)
    out.push({ cond: "filter", unsure: predicate === "unsure" })
  return out
}

/** One view to judge: its places, its public snapshot and what the model knows of it. */
export interface PlacementSight {
  readonly spec: ViewSpec
  readonly copy: PlacementCopy
  readonly snap: { readonly rows: readonly RowView[]; needsRefresh: boolean }
  readonly predicateOf: (key: Key) => boolean | "unsure"
  /**
   * The view is visible on a visible tab and nothing set its stored flag: only
   * a key out of its place may give `needsRefresh`.
   */
  readonly strict: boolean
  /** A definite judgement of a key out of its place. */
  readonly onDemand?: (out: OutOfPlace) => void
}

const showOut = (out: OutOfPlace) => {
  if (out.cond === "unknown") return `place unknown (${out.why})`
  return out.cond === "order"
    ? `placed by ${showTuple(out.placed)}, shows ${showTuple(out.shown)}`
    : "out of the filter without an own write"
}

/**
 * The judgement of a view, two-sided: a key out of its place demands
 * `needsRefresh`, and `needsRefresh` of a visible view demands such a key.
 * Returns the violation. A key the model is `unsure` about demands nothing and
 * takes the reverse side from its view.
 */
export function judgePlacement(sight: PlacementSight): string | undefined {
  const { spec, copy, snap, predicateOf, strict, onDemand } = sight
  const demands: OutOfPlace[] = []
  let unsure = false
  for (const row of snap.rows) {
    const place = copy.get(row.key)
    if (place === undefined)
      return `${row.key} in the composition by a path the model does not place`
    const shown = shownValues(row)
    if (shown === undefined) continue
    for (const out of judgeKey(spec, place, shown, predicateOf(row.key))) {
      if (out.cond === "filter" && out.unsure) {
        placementCounters.unsure++
        unsure = true
        continue
      }
      demands.push(out)
      if (!snap.needsRefresh)
        return `${row.key} ${showOut(out)}, no needsRefresh`
    }
  }
  // Поруч з іншою умовою фільтр ознаки не доводить: її дала б і вона.
  const onlyFilter = demands.every((out) => out.cond === "filter")
  for (const out of demands)
    if (out.cond !== "filter" || onlyFilter) onDemand?.(out)
  if (demands.length > 0 || unsure || !strict) return undefined
  if (snap.needsRefresh) return "needsRefresh with every key in its place"
  // Вигляд без видимого рядка зворотного боку нічим не судить.
  if (snap.rows.some((row) => shownValues(row) !== undefined))
    placementCounters.reverse++
  return undefined
}

/**
 * The places of a view in the core hydrated from this one, judged at the
 * moment of `dehydrate`: a key out of its place or without visible values
 * goes there without values, the rest — by the values shown.
 */
export function handOver(
  sight: Pick<PlacementSight, "spec" | "copy" | "snap" | "predicateOf">
): PlacementCopy {
  const { spec, copy, snap, predicateOf } = sight
  const next: PlacementCopy = new Map()
  for (const row of snap.rows) {
    const place = copy.get(row.key)
    const shown = shownValues(row)
    if (
      place === undefined ||
      shown === undefined ||
      judgeKey(spec, place, shown, predicateOf(row.key)).length > 0
    )
      next.set(row.key, { unknown: "not in place in the donor" })
    else placeKey(next, spec, row.key, shown, shown, "hydration")
  }
  return next
}
