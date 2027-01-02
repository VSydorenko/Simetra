import {
  filterWithinLimits,
  type Filter,
  type ObjectFilter,
  type OrderBy,
  type ReadCells,
} from "./read"

/*
 * Keyset-умова сторінки (`docs/architecture/client-data.md` «Публічний API читання»): для порядку
 * `(c1, …, cn, key)` і курсора `(v1, …, vn, k)` —
 *   `c1 ≥ v1 AND OR[ c1 > v1, AND[c1 = v1, c2 > v2], …, AND[…, key > k] ]`.
 * Форма пласка, тож глибина стала (≤ 5 з гілками `nulls`) і не залежить від
 * числа колонок: вкладена форма перевищила б `FILTER_DEPTH_MAX` для
 * `ORDER_BY_MAX` колонок, а межі фільтра — страж від ворожого дерева, їх не
 * послаблюють. Чуже поле (шлях через посилання) має третій стан — «немає
 * доступу»: він на боці порожніх, далі від значень.
 * Провідна межа `c1 ≥ v1` дає Postgres Index Cond діапазону замість читання
 * всього індексу до курсора.
 */

/** Which side of the cursor row a keyset page lies on. */
export type KeysetDirection = "after" | "before"

/**
 * The row a keyset page starts from: the values of its sort columns by attribute
 * name, absent or `null` is NULL. `hidden` names the fields through references
 * the person has no access to in this row; what `values` say of them is ignored.
 */
export interface KeysetCursor extends ReadCells {
  /** The key value of the cursor row. */
  readonly key: string
  readonly direction: KeysetDirection
}

interface Term {
  readonly attribute: string
  readonly desc: boolean
  readonly nullsFirst: boolean
  /** The key is never NULL, so it gets no `isNull` branches. */
  readonly nullable: boolean
  /** A field through references: it may also be hidden. */
  readonly foreign: boolean
}

/**
 * The state «no access» in place of the value of a field through references,
 * for {@link compareRows}: it stands past NULL, farther from the values. Only in
 * memory; a cursor and a cell name such a field in `hidden`.
 */
export const HIDDEN_VALUE = Symbol("no access")

const isNullish = (value: unknown) => value === null || value === undefined

const isNull = (attribute: string): Filter => ({ attribute, op: "isNull" })

const isHidden = (attribute: string): ObjectFilter => ({
  attribute,
  op: "isHidden",
})

const anyOf = (first: ObjectFilter, ...rest: ObjectFilter[]): ObjectFilter =>
  rest.length === 0 ? first : { or: [first, ...rest] }

const noForeign = () => false

/**
 * Whether NULL goes first under one `orderBy` member: `nulls` of the member,
 * else the Postgres default — `asc` last, `desc` first.
 */
export function nullsFirstOf(entry: OrderBy[number]): boolean {
  return (
    (entry.nulls ?? (entry.direction === "asc" ? "last" : "first")) === "first"
  )
}

/**
 * Whether the index of the field does not give this order: the field may hold
 * NULL, and `nulls` puts it on the other side than the default of the direction.
 * The server then reads the page by the index in two passes, when the query
 * names the key last in the direction of the field. An enumeration sorts by an
 * expression and has no index to read by.
 */
export function nullsAgainstIndex(
  entry: OrderBy[number],
  attribute: {
    readonly notNull?: boolean | undefined
    readonly enumValues?: readonly unknown[] | undefined
  }
): boolean {
  const { attribute: name, direction } = entry
  return (
    attribute.notNull !== true &&
    attribute.enumValues === undefined &&
    nullsFirstOf(entry) !== nullsFirstOf({ attribute: name, direction })
  )
}

/** Терми порядку: колонки запиту й ключ останнім (його додає сервер, як `orderClause` T3). */
function termsOf(
  orderBy: OrderBy,
  keyName: string,
  nullable: (attribute: string) => boolean,
  foreign: (attribute: string) => boolean
): Term[] {
  const terms: Term[] = orderBy.map((entry) => ({
    attribute: entry.attribute,
    desc: entry.direction === "desc",
    nullsFirst: nullsFirstOf(entry),
    // Чуже поле порожнє, коли порожнє посилання, хай яка колонка цілі.
    nullable:
      entry.attribute !== keyName &&
      (foreign(entry.attribute) || nullable(entry.attribute)),
    foreign: entry.attribute !== keyName && foreign(entry.attribute),
  }))
  // Порядок, що вже закінчується ключем, ключ удруге не дописує.
  if (terms[terms.length - 1]?.attribute !== keyName) {
    terms.push({
      attribute: keyName,
      desc: false,
      nullsFirst: false,
      nullable: false,
      foreign: false,
    })
  }
  return terms
}

/** «До» — дзеркало «після»: усі напрямки й місця порожніх і схованих міняються. */
const mirrored = (term: Term): Term => ({
  ...term,
  desc: !term.desc,
  nullsFirst: !term.nullsFirst,
})

/** Стани після значень, коли порожні в кінці: порожні, за ними сховані. */
const emptyAfter = ({
  attribute,
  nullsFirst,
  nullable,
  foreign,
}: Term): ObjectFilter[] =>
  nullsFirst
    ? []
    : [
        ...(nullable ? [isNull(attribute)] : []),
        ...(foreign ? [isHidden(attribute)] : []),
      ]

/** Строго після `v` у порядку терма; `undefined` — після нього нічого. */
function strict(term: Term, v: unknown): ObjectFilter | undefined {
  const { attribute, nullsFirst, foreign } = term
  // Сховані на початку — після них решта; у кінці — нічого.
  if (v === HIDDEN_VALUE)
    return nullsFirst ? { not: isHidden(attribute) } : undefined
  if (isNullish(v)) {
    // NULL на початку — після нього всі непорожні: схованого рядка
    // `not isNull` на сервері не приймає. NULL у кінці — лише сховані.
    if (nullsFirst) return { not: isNull(attribute) }
    return foreign ? isHidden(attribute) : undefined
  }
  const cmp: Filter = { attribute, op: term.desc ? "lt" : "gt", value: v }
  return anyOf(cmp, ...emptyAfter(term))
}

/**
 * Не раніше `v` у порядку терма (провідна межа); `undefined` — межа
 * порожня, тобто підходить усе: тавтологію не емітять.
 */
function atOrAfter(term: Term, v: unknown): ObjectFilter | undefined {
  const { attribute, nullsFirst, foreign } = term
  if (v === HIDDEN_VALUE) return nullsFirst ? undefined : isHidden(attribute)
  if (isNullish(v)) {
    if (nullsFirst) return foreign ? { not: isHidden(attribute) } : undefined
    return anyOf(isNull(attribute), ...(foreign ? [isHidden(attribute)] : []))
  }
  const cmp: Filter = { attribute, op: term.desc ? "lte" : "gte", value: v }
  return anyOf(cmp, ...emptyAfter(term))
}

const equalTo = (attribute: string, v: unknown): ObjectFilter =>
  v === HIDDEN_VALUE
    ? isHidden(attribute)
    : isNullish(v)
      ? isNull(attribute)
      : { attribute, op: "eq", value: v }

function build(
  terms: readonly Term[],
  values: readonly unknown[]
): ObjectFilter {
  const branches: ObjectFilter[] = []
  terms.forEach((term, i) => {
    const after = strict(term, values[i])
    if (after === undefined) return
    const equal = terms
      .slice(0, i)
      .map((prev, j) => equalTo(prev.attribute, values[j]))
    branches.push(equal.length === 0 ? after : { and: [...equal, after] })
  })
  // Ключ ніколи не NULL, тож його гілка є завжди.
  const body = branches.length === 1 ? branches[0]! : { or: branches }
  // Єдиний терм — сам ключ: межа `key ≥ k` до `key > k` нічого не додає.
  if (terms.length === 1) return body
  const bound = atOrAfter(terms[0]!, values[0])
  return bound === undefined ? body : { and: [bound, body] }
}

/**
 * The keyset condition of a page next to a cursor row, in the order of
 * `orderBy` plus the key (ascending, appended last unless `orderBy` already
 * ends with it): a leading bound on the first column and a flat `OR` of
 * per-column branches, of constant depth. `before` is the mirror of `after`.
 * A NULL leading-column value yields the exact bound for where `nulls` puts
 * NULL, or no bound when every row qualifies. `nullable` says which
 * attributes may hold NULL: only those get `isNull` branches, so the leading
 * bound of a required column stays a plain range the database can use as an
 * index condition. The key is never nullable. `foreign` says which attributes
 * are fields through references: such a field may always be NULL, whatever
 * `nullable` says, and may also be hidden; hidden rows stand past NULL, farther
 * from the values, in either order. Throws
 * `TypeError` when the cursor has no key or hides a field that is not foreign.
 */
export function keysetFilter(
  orderBy: OrderBy,
  cursor: KeysetCursor,
  keyName: string,
  nullable: (attribute: string) => boolean
): Filter
export function keysetFilter(
  orderBy: OrderBy,
  cursor: KeysetCursor,
  keyName: string,
  nullable: (attribute: string) => boolean,
  foreign: (attribute: string) => boolean
): ObjectFilter
export function keysetFilter(
  orderBy: OrderBy,
  cursor: KeysetCursor,
  keyName: string,
  nullable: (attribute: string) => boolean,
  foreign: (attribute: string) => boolean = noForeign
): ObjectFilter {
  if (isNullish(cursor.key)) throw new TypeError("keyset cursor has no key")
  const forward = termsOf(orderBy, keyName, nullable, foreign)
  const terms =
    cursor.direction === "after" ? forward : forward.map((t) => mirrored(t))
  const values = forward.map((term) => {
    const { attribute } = term
    if (attribute === keyName) return cursor.key
    if (cursor.hidden?.includes(attribute) !== true)
      return cursor.values[attribute]
    // Мовчки взяте за порожнє, воно обірвало б список на цьому рядку.
    if (!term.foreign)
      throw new TypeError(
        `keyset cursor hides ${attribute}, which is not a field through references`
      )
    return HIDDEN_VALUE
  })
  return build(terms, values)
}

const nodesOf = (filter: ObjectFilter): number =>
  "and" in filter
    ? 1 + filter.and.reduce((n, child) => n + nodesOf(child), 0)
    : "or" in filter
      ? 1 + filter.or.reduce((n, child) => n + nodesOf(child), 0)
      : "not" in filter
        ? 1 + nodesOf(filter.not)
        : 1

/**
 * The most nodes a keyset condition of this order can have, over both
 * directions and every pattern of states of the cursor row: a value, NULL and,
 * for a `foreign` field, hidden. The window checks a user filter against this
 * worst case, so a page never fails on the server for the cursor it happens to
 * hold (`docs/architecture/client-data.md` «Публічний API читання»). Assumes every column nullable, so it bounds the tree of any
 * nullability. `orderBy` is the query order without the key.
 */
export function keysetNodesMax(
  orderBy: OrderBy,
  foreign: (attribute: string) => boolean = noForeign
): number {
  const key = "\u0000key"
  const terms = termsOf(orderBy, key, () => true, foreign)
  // Ключ — останній терм і завжди значення.
  const patterns = terms.reduce<unknown[][]>(
    (heads, term) =>
      heads.flatMap((head) =>
        [
          0,
          ...(term.nullable ? [null] : []),
          ...(term.foreign ? [HIDDEN_VALUE] : []),
        ].map((state) => [...head, state])
      ),
    [[]]
  )
  return Math.max(
    ...[terms, terms.map(mirrored)].flatMap((used) =>
      patterns.map((values) => nodesOf(build(used, values)))
    )
  )
}

/**
 * Whether a view of `where` in this order can be read page by page: the filter
 * and the worst keyset condition of the order ({@link keysetNodesMax}) stay
 * together within the limits of a read. `orderBy` may end with the key;
 * `foreign` names its fields through references, whose condition is larger.
 */
// За найгіршою умовою, а не за курсором першої сторінки: інакше сторінка з
// іншим курсором відмовила б на сервері. Умова глибиною ≤ 5 не обмежує `and` над
// `where`, тож досить заглушки з тим самим числом вузлів.
export function filterFitsPages(
  where: ObjectFilter,
  orderBy: OrderBy,
  keyName: string,
  foreign?: (attribute: string) => boolean
): boolean {
  const keyset =
    orderBy.at(-1)?.attribute === keyName ? orderBy.slice(0, -1) : orderBy
  return filterWithinLimits({
    and: [
      where,
      {
        or: Array.from({ length: keysetNodesMax(keyset, foreign) - 1 }, () => ({
          attribute: keyName,
          op: "isNull" as const,
        })),
      },
    ],
  })
}
