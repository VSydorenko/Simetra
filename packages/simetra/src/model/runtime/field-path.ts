import { conditionLeaves } from "../kinds/presentation"
import type { MetadataRef } from "../schemas/metadata-ref"
import type { CatalogEntryAttribute } from "./catalog-attribute"
import { attributeGroupable } from "./filter-operators"
import type { ObjectFilter, OrderBy } from "./read"
import { REPORT_PATH_MAX, reportPathNames } from "./report"

/*
 * Шлях поля через посилання (спека динамічних списків §5.1): один суд кроків для
 * списку й звіту. Корінь дає викликач: у списку це реквізит об'єкта, у звіті —
 * вимір регістра.
 */

/** One step of a path after its root. */
export interface FieldPathStep<A> {
  /** The `id` of the object the step before it refers to. */
  object: string
  /** The attribute of that object, as the catalog has it. */
  attribute: A
}

/** What a field takes, step by step. */
export interface FieldPath<A> {
  /** The attribute of an object or the column of a register the path starts from. */
  root: A
  /** Empty for a field that takes the root itself. */
  steps: readonly FieldPathStep<A>[]
}

/**
 * Why a reference names no field:
 * - `length` — more names than {@link REPORT_PATH_MAX};
 * - `unknown` — the catalog has no such start, object or attribute;
 * - `step` — a step before the last refers to no object, to several kinds, or is
 *   an array;
 * - `type` — nothing can be grouped by the last attribute, or it refers to an
 *   object outside the catalog, which has neither rights nor a name to show.
 */
export type FieldPathRefusal = "length" | "unknown" | "step" | "type"

/** An object of the catalog, as far as a path reads it. */
export type PathObject<A> = MetadataRef & {
  id: string
  attributes: readonly A[]
  presentation?: { attribute: string } | undefined
}

/** How a path names its steps: by `id`, or by logical name. */
type StepNaming = "id" | "name"

/** The object a path goes on to: only a single reference to one kind has it. */
export const pathTarget = ({
  ref,
  array,
}: CatalogEntryAttribute): string | undefined =>
  array === true ? undefined : ref?.object

const lastOf = <A>({ root, steps }: FieldPath<A>): A =>
  steps.at(-1)?.attribute ?? root

// Реквізит без `id` — службовий: шляху через `id` він не має, тож не має його
// й за іменем, інакше дві форми називали б різні поля.
const named = <A extends CatalogEntryAttribute>(
  attributes: readonly A[] | undefined,
  name: string,
  by: StepNaming
): A | undefined =>
  attributes?.find((one) => one.id !== undefined && one[by] === name)

/**
 * The steps after `root` that `names` call, one by one. Whether the last one may
 * end a path is judged apart: {@link pathEndAllowed}.
 */
export function walkPath<A extends CatalogEntryAttribute>(
  root: A,
  names: readonly string[],
  objects: readonly PathObject<A>[],
  by: StepNaming = "id"
): FieldPath<A> | { refused: FieldPathRefusal } {
  const steps: FieldPathStep<A>[] = []
  let from = root
  for (const name of names) {
    const object = pathTarget(from)
    if (object === undefined) return { refused: "step" }
    const attribute = named(
      objects.find(({ id }) => id === object)?.attributes,
      name,
      by
    )
    if (attribute === undefined) return { refused: "unknown" }
    steps.push({ object, attribute })
    from = attribute
  }
  return { root, steps }
}

/**
 * Whether a path may end here: something can be grouped by the last attribute
 * (a lazy one never), and every object it refers to is in the catalog.
 */
export function pathEndAllowed<A extends CatalogEntryAttribute>(
  path: FieldPath<A>,
  objects: readonly PathObject<A>[]
): boolean {
  const { ref, pair, ...last } = lastOf(path)
  return (
    attributeGroupable(last) &&
    (ref === undefined || objects.some(({ id }) => id === ref.object)) &&
    (pair?.targets ?? []).every(({ object }) =>
      objects.some((o) => o.kind === object.kind && o.name === object.name)
    )
  )
}

/**
 * Реквізит цілі як колонка поля: зветься полем, пара теж. Поля пошуку в ній
 * немає: нормалізована колонка лежить у таблиці цілі.
 */
export function throughColumn<A extends CatalogEntryAttribute>(
  attribute: A,
  name: string,
  column = name
): A {
  const { pair } = attribute
  const own: A & { search?: unknown } = {
    ...attribute,
    name,
    column,
    ...(pair === undefined
      ? {}
      : { pair: { ...pair, typeColumn: `${column}_type` } }),
  }
  delete own.search
  // Порожнім поле буває завжди: порожнім буває посилання.
  delete own.notNull
  return own
}

/**
 * Whether a logical name of a query is a path through references. The name of an
 * attribute has no dot, so the catalog is not asked: where the path leads, and
 * whether anywhere, {@link listField} tells.
 */
export const isPathName = (name: string): boolean => name.includes(".")

/** A field of a list that a path of two or more steps leads to. */
export interface ForeignField<A> extends FieldPath<A> {
  /**
   * The value of the field: `name` is the path in names joined by `.`, `column`
   * the path in ids joined by `/`. It may always be empty.
   */
  attribute: A
  /**
   * The ids of the objects whose rows the person must see, in the order of the
   * steps; one unseen row hides the field. A field that is itself a reference to
   * one object has its own target last, one more than `steps`.
   */
  targets: readonly string[]
}

/** What a list reads of its own object to judge a name. */
type ListObject<A> = PathObject<A> & {
  key: string
  keyName: string
  versionColumn: string
  versionName: string
}

/**
 * The field of a list of `entry` that `ref` names. `form` is the form of the
 * read: `wire` — a physical column or ids joined by `/`; `logical` — a name or
 * names joined by `.`. Both forms give one field.
 *
 * `own` is the logical name of a column of the object itself. An exact name of
 * such a column wins over a path, because a physical name may contain `/`. A path
 * of one step is an own field, so it has no other form.
 *
 * A path has at most {@link REPORT_PATH_MAX} steps, and one more only when it is
 * the presentation attribute of the target: the order by a reference adds it.
 * A path does not end with a reference to several kinds (`type`), unlike in a
 * report.
 */
export function listField<A extends CatalogEntryAttribute>(
  entry: ListObject<A>,
  ref: string,
  form: "logical" | "wire",
  objects: readonly PathObject<A>[]
): { own: string } | ForeignField<A> | { refused: FieldPathRefusal } {
  const isWire = form === "wire"
  const own = [
    { name: entry.keyName, column: entry.key },
    { name: entry.versionName, column: entry.versionColumn },
    ...entry.attributes,
  ].find(({ name, column }) => (isWire ? column : name) === ref)
  if (own !== undefined) return { own: own.name }

  const by = isWire ? "id" : "name"
  const [first = "", ...names] = isWire ? reportPathNames(ref) : ref.split(".")
  // Корінь теж крок: зайвим буває лише один, і його судять після обходу.
  if (names.length > REPORT_PATH_MAX) return { refused: "length" }
  const root = named(entry.attributes, first, by)
  if (root === undefined || names.length === 0) return { refused: "unknown" }
  const path = walkPath(root, names, objects, by)
  if ("refused" in path) return path
  const { object, attribute: last } = path.steps.at(-1)!
  if (names.length === REPORT_PATH_MAX) {
    const target = objects.find(({ id }) => id === object)
    if (target?.presentation?.attribute !== last.name)
      return { refused: "length" }
  }
  // Посилання на кілька видів на кінці шляху — лише у звіті. Список віддав би
  // ключ рядка, якого людина не бачить: своєї цілі такого поля `targets` ще не має.
  if (last.pair !== undefined || !pathEndAllowed(path, objects))
    return { refused: "type" }
  const chain = [root, ...path.steps.map(({ attribute }) => attribute)]
  return {
    ...path,
    attribute: throughColumn(
      last,
      chain.map(({ name }) => name).join("."),
      chain.map(({ id }) => id).join("/")
    ),
    targets: chain.flatMap((one) => pathTarget(one) ?? []),
  }
}

/**
 * The different fields through references that the order and the condition of one
 * read name, each with the path of its first place in the query: `orderBy.0.attribute`,
 * `where.and.1.attribute`. A field named several times counts once. `isForeign`
 * tells such a field from a column of the object. The bound is
 * `READ_FOREIGN_FIELDS_MAX`.
 */
export function foreignFields(
  { orderBy = [], where }: { orderBy?: OrderBy; where?: ObjectFilter },
  isForeign: (attribute: string) => boolean
): ReadonlyMap<string, string> {
  const places = [
    ...orderBy.map(({ attribute }, i) => [attribute, `orderBy.${i}`] as const),
    ...(where === undefined ? [] : conditionLeaves(where, "where")).map(
      ({ leaf, pointer }) =>
        [leaf.attribute, pointer.replaceAll("/", ".")] as const
    ),
  ]
  const found = new Map<string, string>()
  for (const [attribute, at] of places)
    if (!found.has(attribute) && isForeign(attribute))
      found.set(attribute, `${at}.attribute`)
  return found
}
