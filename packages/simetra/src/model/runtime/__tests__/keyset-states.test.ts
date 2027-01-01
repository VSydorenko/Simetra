import { describe, expect, it } from "vitest"
import {
  filterFitsPages,
  keysetFilter,
  keysetNodesMax,
  type KeysetCursor,
} from "../keyset"
import type { ObjectFilter, OrderBy } from "../read"

/*
 * Курсор із трьома станами поля: значення, порожньо, «немає доступу» (спека
 * динамічних списків §5.1). Оракул незалежний від `keysetFilter`: порядок — свій
 * компаратор, умова — свій обчислювач, що рахує схований рядок, як сервер.
 */

const KEY = "ref"
const HIDDEN = "hidden"
type State = number | null | typeof HIDDEN
interface Row {
  key: string
  cells: Record<string, State>
}

// Чужі поля звуться інакше за власні: правило судить предикат, а не ім'я.
const isForeign = (attribute: string) => attribute.startsWith("f")
const NULLABLE = () => true
// Так відповідає клієнт: `nullableOf` знає лише власні поля, шляху серед них немає.
const OWN_NULLABLE = (attribute: string) => !isForeign(attribute)

type Truth = boolean | undefined

/** Сервер на схованому рядку: кожен лист, крім `isHidden`, — `NULL`. */
function holds(filter: ObjectFilter, row: Row): Truth {
  if ("not" in filter) {
    const inner = holds(filter.not, row)
    return inner === undefined ? undefined : !inner
  }
  if ("and" in filter) {
    const parts = filter.and.map((f) => holds(f, row))
    return parts.includes(false)
      ? false
      : parts.includes(undefined)
        ? undefined
        : true
  }
  if ("or" in filter) {
    const parts = filter.or.map((f) => holds(f, row))
    return parts.includes(true)
      ? true
      : parts.includes(undefined)
        ? undefined
        : false
  }
  const { attribute, op, value } = filter
  if (attribute === KEY) return compared(op, row.key, value as string)
  const state = row.cells[attribute]
  if (state === undefined) throw new Error(`no field ${attribute}`)
  if (op === "isHidden") {
    if (!isForeign(attribute)) throw new Error("isHidden on an own field")
    return state === HIDDEN
  }
  if (state === HIDDEN) return undefined
  if (op === "isNull") return state === null
  return state === null ? undefined : compared(op, state, value as number)
}

function compared<T extends number | string>(op: string, a: T, b: T): boolean {
  if (b === null || b === undefined) throw new Error("a comparison with NULL")
  switch (op) {
    case "eq":
      return a === b
    case "lt":
      return a < b
    case "lte":
      return a <= b
    case "gt":
      return a > b
    case "gte":
      return a >= b
    default:
      throw new Error(`unexpected operator ${op}`)
  }
}

/** Повний порядок: місця станів — літералами, ключ останній. */
function comparator(orderBy: OrderBy) {
  return (a: Row, b: Row): number => {
    for (const { attribute, direction, nulls } of orderBy) {
      if (attribute === KEY)
        return (a.key < b.key ? -1 : 1) * (direction === "asc" ? 1 : -1)
      const place = nulls ?? { asc: "last", desc: "first" }[direction]
      const rank = (state: State) =>
        (place === "last" ? [0, 1, 2] : [2, 1, 0])[
          state === HIDDEN ? 2 : state === null ? 1 : 0
        ]!
      const [x, y] = [a.cells[attribute]!, b.cells[attribute]!]
      if (rank(x) !== rank(y)) return rank(x) - rank(y)
      if (typeof x === "number" && typeof y === "number" && x !== y)
        return direction === "asc" ? x - y : y - x
    }
    return a.key < b.key ? -1 : 1
  }
}

const cursorAt = (
  row: Row,
  names: readonly string[],
  direction: KeysetCursor["direction"]
): KeysetCursor => {
  const cursor: KeysetCursor = {
    values: Object.fromEntries(
      names.map((n) => [n, row.cells[n] === HIDDEN ? null : row.cells[n]])
    ),
    hidden: names.filter((n) => row.cells[n] === HIDDEN),
    key: row.key,
    direction,
  }
  // Курсор їде в знімок сервера, тож іде крізь JSON.
  return JSON.parse(JSON.stringify(cursor)) as KeysetCursor
}

/** Ключі всіх сторінок поспіль, у порядку читання. */
function walk(
  sorted: readonly Row[],
  orderBy: OrderBy,
  direction: KeysetCursor["direction"],
  size: number
): string[] {
  const names = orderBy.map((e) => e.attribute).filter((n) => n !== KEY)
  const read = direction === "after" ? sorted : [...sorted].reverse()
  const seen: string[] = []
  let last: Row | undefined
  // Межа замість `while (true)`: хибна умова крутила б сторінку вічно.
  while (seen.length <= sorted.length) {
    const where =
      last === undefined
        ? undefined
        : keysetFilter(
            orderBy,
            cursorAt(last, names, direction),
            KEY,
            OWN_NULLABLE,
            isForeign
          )
    const page = read
      .filter((row) => where === undefined || holds(where, row) === true)
      .slice(0, size)
    if (page.length === 0) break
    seen.push(...page.map((row) => row.key))
    last = page.at(-1)
  }
  return seen
}

const statesOf = (attribute: string): State[] =>
  isForeign(attribute) ? [1, 2, null, HIDDEN] : [1, 2, null]

const product = <T>(lists: readonly (readonly T[])[]): T[][] =>
  lists.reduce<T[][]>(
    (out, list) => out.flatMap((head) => list.map((one) => [...head, one])),
    [[]]
  )

/** Кожен `step`-й із переліку: для трьох і чотирьох полів повний надто великий. */
const everyNth = <T>(list: readonly T[], step: number) =>
  list.filter((_, i) => i % step === 0)

/** По два рядки на поєднання станів: рівні стани розводить лише ключ. */
const rowsOf = (names: readonly string[], step: number): Row[] => {
  const states = everyNth(product(names.map(statesOf)), step)
  return [...states, ...states].map((cells, i) => ({
    // Ключі не за порядком станів: інакше ключ ховав би хибу поля.
    key: `k${String((i * 37) % 997).padStart(3, "0")}`,
    cells: Object.fromEntries(cells.map((state, n) => [names[n]!, state])),
  }))
}

const ENTRIES = [
  { direction: "asc" },
  { direction: "desc" },
  { direction: "asc", nulls: "first" },
  { direction: "asc", nulls: "last" },
  { direction: "desc", nulls: "first" },
  { direction: "desc", nulls: "last" },
] as const

const ordersOf = (names: readonly string[]): OrderBy[] =>
  product(names.map(() => ENTRIES)).map((entries) =>
    entries.map((entry, i) => ({ attribute: names[i]!, ...entry }))
  )

// Ім'я, крок по поєднаннях станів, крок по порядках: 5 і 77 взаємно прості з
// числом варіантів поля, тож кожен варіант кожного поля лишається.
const SETS: [names: string[], rowStep: number, orderStep: number][] = [
  [["f0"], 1, 1],
  [["o0"], 1, 1],
  [["f0", "f1"], 1, 1],
  [["f0", "o1"], 1, 1],
  [["o0", "f1"], 1, 1],
  [["f0", "o1", "f2"], 1, 5],
  [["o0", "f1", "f2"], 1, 5],
  [["f0", "f1", "f2", "f3"], 5, 77],
  [["o0", "f1", "o2", "f3"], 5, 77],
]

describe("pages by a cursor of three states", () => {
  it.each(SETS)("fields %j", (names, rowStep, orderStep) => {
    const rows = rowsOf(names, rowStep)
    // Стан досягнуто: кожне поле має кожен свій стан, ключі різні.
    for (const name of names)
      expect(new Set(rows.map((row) => row.cells[name]))).toEqual(
        new Set(statesOf(name))
      )
    expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length)
    const orders = everyNth(ordersOf(names), orderStep).flatMap(
      (orderBy, i): OrderBy[] => [
        orderBy,
        // Ключ останнім за спаданням — для частини порядків.
        ...(i % 3 === 0
          ? [[...orderBy, { attribute: KEY, direction: "desc" as const }]]
          : []),
      ]
    )
    for (const orderBy of orders) {
      const sorted = [...rows].sort(comparator(orderBy))
      const keys = sorted.map((row) => row.key)
      for (const size of [1, 2, 7]) {
        const label = JSON.stringify({ orderBy, size })
        expect(walk(sorted, orderBy, "after", size), label).toEqual(keys)
        expect(walk(sorted, orderBy, "before", size), label).toEqual(
          [...keys].reverse()
        )
      }
    }
  })
})

describe("a cursor with a hidden field", () => {
  const orderBy: OrderBy = [
    { attribute: "f0", direction: "asc", nulls: "last" },
  ]
  const at = (hidden: string[]): KeysetCursor => ({
    values: { f0: null },
    hidden,
    key: "k",
    direction: "after",
  })
  const filterOf = (cursor: KeysetCursor) =>
    keysetFilter(orderBy, cursor, KEY, NULLABLE, isForeign)

  it("goes on by the key alone and says nothing of the value", () => {
    const isHidden = { attribute: "f0", op: "isHidden" }
    expect(filterOf(at(["f0"]))).toEqual({
      and: [
        isHidden,
        { and: [isHidden, { attribute: KEY, op: "gt", value: "k" }] },
      ],
    })
  })

  it("takes no value a hidden field came with", () => {
    expect(filterOf({ ...at(["f0"]), values: { f0: 5 } })).toEqual(
      filterOf(at(["f0"]))
    )
  })

  it("minds only the fields of the order", () => {
    expect(filterOf(at(["f9"]))).toEqual(filterOf(at([])))
  })

  it("refuses an own field: the server has no such state for it", () => {
    expect(() =>
      keysetFilter(
        [{ attribute: "o0", direction: "asc" }],
        { ...at(["o0"]), values: {} },
        KEY,
        NULLABLE,
        isForeign
      )
    ).toThrow(TypeError)
  })
})

const nodes = (filter: ObjectFilter): number =>
  "and" in filter
    ? filter.and.reduce((n, f) => n + nodes(f), 1)
    : "or" in filter
      ? filter.or.reduce((n, f) => n + nodes(f), 1)
      : "not" in filter
        ? 1 + nodes(filter.not)
        : 1

const depth = (filter: ObjectFilter): number =>
  "and" in filter
    ? 1 + Math.max(...filter.and.map(depth))
    : "or" in filter
      ? 1 + Math.max(...filter.or.map(depth))
      : "not" in filter
        ? 1 + depth(filter.not)
        : 1

/** Усі умови порядку: кожен стан кожного поля, обидва боки. */
const trees = (orderBy: OrderBy): ObjectFilter[] => {
  const names = orderBy.map((e) => e.attribute)
  return product(names.map(statesOf)).flatMap((states) => {
    const row: Row = {
      key: "k",
      cells: Object.fromEntries(states.map((s, i) => [names[i]!, s])),
    }
    return (["after", "before"] as const).map((direction) =>
      keysetFilter(
        orderBy,
        cursorAt(row, names, direction),
        KEY,
        NULLABLE,
        isForeign
      )
    )
  })
}

describe("the size of a condition with three states", () => {
  const listOrder = (names: string[]): OrderBy =>
    names.map((attribute) => ({ attribute, direction: "asc", nulls: "last" }))

  it.each([
    [["f0", "f1", "f2", "f3"], 37],
    [["o0", "o1", "o2", "o3"], 32],
    [["f0", "o1", "o2", "o3"], 34],
    [["o0", "o1", "o2", "f3"], 33],
  ])("the most nodes of a list by %j", (names, most) => {
    expect(keysetNodesMax(listOrder(names), isForeign)).toBe(most)
  })

  // Межа запиту — 64 вузли: 1 спільний `and`, 37 курсора, 26 лишається відбору.
  it("leaves a filter less room under an order by foreign fields", () => {
    const orderBy = listOrder(["f0", "f1", "f2", "f3"])
    const where = (count: number): ObjectFilter => ({
      and: Array.from({ length: count - 1 }, () => ({
        attribute: "o0",
        op: "isNull" as const,
      })),
    })
    const fits = (count: number) =>
      filterFitsPages(where(count), orderBy, KEY, isForeign)
    expect([fits(26), fits(27)]).toEqual([true, false])
    expect(filterFitsPages(where(27), orderBy, KEY)).toBe(true)
  })

  it("is the largest tree the condition really takes, at depth 5 at most", () => {
    const orders = SETS.flatMap(([names, , step]) =>
      everyNth(ordersOf(names), step)
    )
    for (const orderBy of orders) {
      const all = trees(orderBy)
      expect(keysetNodesMax(orderBy, isForeign), JSON.stringify(orderBy)).toBe(
        Math.max(...all.map(nodes))
      )
      expect(Math.max(...all.map(depth))).toBeLessThanOrEqual(5)
    }
  })
})
