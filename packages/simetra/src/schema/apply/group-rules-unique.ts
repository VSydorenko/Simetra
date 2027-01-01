import type { SqlParser } from "simetra/compiler"
import type { KeyFacts } from "./group-rules-facts"
import type { ReplayOutcome } from "./group-rules-replay"
import {
  bareOf,
  columnsOf,
  DEFAULT_OPCLASS,
  desiredObjects,
  ENUM_OPCLASS,
  imageOf,
  keyOf,
  sameMeaning,
  typeChange,
  type Court,
  type Sides,
  type TypeChange,
} from "./group-rules-expressions"

/** Суд унікальності групи (спека промоції §8.1). */

/** Не відкладена — найстрогіша. */
const deferral = (k: KeyFacts): number =>
  k.deferrable ? (k.deferred ? 2 : 1) : 0

/** Тексти виразів ключа й предиката індексу (`readEquivalenceObjects`). */
function indexTexts(
  key: string | undefined
): { keys: readonly string[]; where: string | null } | undefined {
  const parts = key === undefined ? [] : (JSON.parse(key) as unknown[])
  // Ключ обмеження — `[вид, текст]`: виразів і предиката воно не має
  return parts.length < 10
    ? undefined
    : { keys: parts[4] as string[], where: parts[9] as string | null }
}

/** Дерева виразів ключа й предиката старого індексу, у старих назвах. */
function indexTrees(definition: string, parse: SqlParser) {
  const parsed = parse(definition)
  const stmt = parsed.ok ? parsed.statements[0]?.stmt : undefined
  return stmt !== undefined && "IndexStmt" in stmt
    ? {
        keys: (stmt.IndexStmt.indexParams ?? []).map((n) =>
          "IndexElem" in n ? n.IndexElem.expr : undefined
        ),
        where: stmt.IndexStmt.whereClause,
      }
    : { keys: [], where: undefined }
}

/**
 * Чи тримає стару унікальність якась бажана: той самий ключ чи його підмножина
 * без слабшої умови. Обмеження, індекс і первинний ключ взаємозамінні. Стара
 * колонка, якої бажане правило не читає, не заважає: без неї воно строгіше.
 */
export function heldUnique(
  c: Court,
  s: Sides,
  was: KeyFacts,
  variants: readonly ReplayOutcome[]
): boolean {
  const trees = indexTrees(was.definition, c.parse)
  const count = Math.max(
    1,
    ...was.columns.map((name) => bareOf(c, s, name).length)
  )
  return c.desiredRules.rules.some((r) => {
    if (r.schema !== s.table.schema || r.table !== s.table.to) return false
    if (
      r.kind !== "primaryKey" &&
      r.kind !== "index" &&
      !(r.kind === "constraint" && r.facts.type !== "c")
    )
      return false
    const now = r.facts as KeyFacts
    if (
      !now.unique ||
      !now.valid ||
      !now.ready ||
      deferral(now) > deferral(was) ||
      (was.nullsNotDistinct && !now.nullsNotDistinct)
    )
      return false
    const texts = indexTexts(
      desiredObjects(c, s, "index").find((o) => o.name === r.name)?.key
    )
    return Array.from({ length: count }, (_, k) => k).some((k) => {
      const replayed = indexTexts(keyOf(variants[k]))
      if (
        now.predicate !== null &&
        !(
          replayed !== undefined &&
          replayed.where !== null &&
          replayed.where === texts?.where &&
          trees.where !== undefined &&
          sameMeaning(c, s, columnsOf(trees.where), k, trees.where)
        )
      )
        return false
      // Кожен новий ключ — зі свого старого: два реквізити однієї колонки разом
      // пропустили б повтор у кожному з них
      const used = new Set<number>()
      return now.keys.every((key, j) => {
        const i = was.keys.findIndex((old, at) => {
          if (used.has(at)) return false
          if (old.column !== null)
            return (
              key.column !== null &&
              (now.predicate === null
                ? bareOf(c, s, old.column).includes(key.column)
                : imageOf(c, s, old.column, k) === key.column) &&
              sameEquality(old, key, typeChange(c, s, old.column, key.column))
            )
          const tree = trees.keys[at]
          return (
            key.column === null &&
            tree !== undefined &&
            replayed !== undefined &&
            replayed.keys[at] === texts?.keys[j] &&
            old.opclass === key.opclass &&
            old.collation === key.collation &&
            sameMeaning(c, s, columnsOf(tree), k, undefined)
          )
        })
        used.add(i)
        return i >= 0
      })
    })
  })
}

/** Чи рівність ключа-колонки та сама: за індексом, а не за колонкою. */
function sameEquality(
  was: KeyFacts["keys"][number],
  now: KeyFacts["keys"][number],
  change: TypeChange
): boolean {
  switch (change.type) {
    case "same":
      return was.opclass === now.opclass && was.collation === now.collation
    case "wider":
    case "number":
      return (
        was.opclass === DEFAULT_OPCLASS[change.from] &&
        now.opclass === DEFAULT_OPCLASS[change.to]
      )
    case "label":
      return (
        was.opclass === ENUM_OPCLASS &&
        now.opclass === DEFAULT_OPCLASS[change.to]
      )
    case "other":
      return false
  }
}
