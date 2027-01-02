import type { SqlParser } from "simetra/compiler"
import { quoteIdent } from "simetra/model"
import type { LockedTable } from "../../engine"
import { intentStep, type PlanStep } from "../steps"
import { tableKey } from "../table-key"
import { sameEquivalence } from "./replacements"
import { temporaryNames } from "../group-names"
import type { EquivalenceObject } from "../group-rules-replay"

/** Порівняння кодовими одиницями, як `COLLATE "C"`: не залежить від локалі. */
const byCodeUnit = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0

/** Присутність об'єкта: той самий вид, таблиця й ім'я. */
const identity = (o: EquivalenceObject, name = o.name): string =>
  JSON.stringify([o.kind, o.schema, o.table, name])

/**
 * Простори імен, у яких об'єкт з ім'ям `name` займає ім'я. Індекс і
 * послідовність — відношення схеми (`pg_class`); обмеження — обмеження
 * таблиці, а PK, UNIQUE і EXCLUDE ще й ім'я свого індексу-носія: перейменування
 * обмеження перейменовує й індекс.
 */
function spaces(o: EquivalenceObject, name: string): string[] {
  const relation = JSON.stringify(["relation", o.schema, name])
  if (o.kind !== "constraint") return [relation]
  const own = JSON.stringify(["constraint", o.schema, o.table, name])
  const [contype] = JSON.parse(o.key) as [string]
  return ["p", "u", "x"].includes(contype) ? [own, relation] : [own]
}

const clash = (a: readonly string[], b: readonly string[]): boolean =>
  a.some((s) => b.includes(s))

interface Move {
  of: EquivalenceObject
  from: string
  to: string
}

/**
 * Кроки канонічних імен (спека промоції §5): для кожного об'єкта тіні, чийого імені
 * на копії немає, кандидати — дійсні об'єкти копії того самого виду й
 * таблиці з рівним ключем (`CHECK` переліку — з тією самою множиною міток,
 * `sameEquivalence`), чиїх імен немає в тіні й які ще не зіставлено;
 * дослівно рівний ключ має перевагу.
 * Обмеження й індекс беруть першого за ім'ям; послідовність — лише єдиного
 * кандидата: лічильник — дані, і вибір за ім'ям міг би віддати канонічне ім'я
 * чужому лічильнику. Незіставлене лишається DROP двигуна. Ціль, зайнята
 * об'єктом, що сам не перейменовується, звільняється тимчасовим іменем, яке
 * доживає до кроків двигуна (`tempNames`). `tablesNewToOld` — лише
 * перейменовані таблиці; блокування кроків — у старих іменах.
 */
export function canonicalRenames(
  clone: readonly EquivalenceObject[],
  shadow: readonly EquivalenceObject[],
  tablesNewToOld: ReadonlyMap<string, string>,
  parse: SqlParser
): {
  steps: Omit<PlanStep, "id">[]
  tempNames: ReadonlyMap<string, string>
  /**
   * Канонічне ім'я → прийняте для пар, рівних лише за множиною міток: двигун
   * такий `CHECK` знімає й створює наново, а запис і marker знають його під
   * прийнятим іменем. Ключ — як у `tempNames`.
   */
  relabelled: ReadonlyMap<string, string>
  /**
   * Перейменування в порядку кроків, зокрема відведення вбік: секція плану
   * показує саме їх, а не розбір SQL. Таблиця — у новому
   * імені.
   */
  renames: CanonicalRename[]
} {
  const onClone = new Set(clone.map((o) => identity(o)))
  const inShadow = new Set(shadow.map((o) => identity(o)))
  const used = new Set<EquivalenceObject>()
  const matches: Move[] = []
  const relabelled = new Map<string, string>()

  const ordered = [...shadow].sort(
    (a, b) =>
      byCodeUnit(a.kind, b.kind) ||
      byCodeUnit(a.schema, b.schema) ||
      byCodeUnit(a.table, b.table) ||
      byCodeUnit(a.name, b.name)
  )
  for (const s of ordered) {
    if (onClone.has(identity(s))) continue
    const candidates = clone
      .filter(
        (c) =>
          c.valid &&
          c.kind === s.kind &&
          c.schema === s.schema &&
          c.table === s.table &&
          sameEquivalence(c, s, parse) &&
          !inShadow.has(identity(c)) &&
          !used.has(c)
      )
      .sort(
        (a, b) =>
          Number(a.key !== s.key) - Number(b.key !== s.key) ||
          byCodeUnit(a.name, b.name)
      )
    if (candidates.length === 0) continue
    if (s.kind === "sequence" && candidates.length !== 1) continue
    const c = candidates[0]!
    used.add(c)
    matches.push({ of: c, from: c.name, to: s.name })
    if (c.key !== s.key)
      relabelled.set(JSON.stringify([s.schema, s.table, s.name]), c.name)
  }

  // Тимчасові імена — поза іменами копії: інакше «вільне» ім'я само
  // зайняло б чуже
  const tmp = temporaryNames(new Set(clone.map((o) => o.name)))

  const moves: Move[] = []
  const tempNames = new Map<string, string>()
  for (const m of matches) {
    const target = spaces(m.of, m.to)
    for (const o of clone) {
      if (used.has(o) || !clash(spaces(o, o.name), target)) continue
      const aside = tmp()
      moves.push({ of: o, from: o.name, to: aside })
      used.add(o)
      tempNames.set(JSON.stringify([o.schema, o.table, aside]), o.name)
    }
  }

  // Ім'я, зайняте об'єктом, що сам перейменовується, звільняється раніше;
  // цикл розривається тимчасовим іменем, яке до кінця кроків знову зникає
  const pending = matches.map((m) => ({ ...m }))
  while (pending.length > 0) {
    const free = pending.findIndex(
      (r) =>
        !pending.some(
          (p) => p !== r && clash(spaces(p.of, p.from), spaces(r.of, r.to))
        )
    )
    if (free >= 0) {
      moves.push(pending.splice(free, 1)[0]!)
      continue
    }
    const first = pending[0]!
    const aside = tmp()
    moves.push({ of: first.of, from: first.from, to: aside })
    first.from = aside
  }

  const lockOf = (o: EquivalenceObject): LockedTable[] => {
    const old = tablesNewToOld.get(tableKey(o.schema, o.table))
    if (old === undefined) return [{ schema: o.schema, name: o.table }]
    const [schema, name] = JSON.parse(old) as [string, string]
    return [{ schema, name }]
  }
  const steps = moves.map((m) => intentStep(renameSql(m), lockOf(m.of)))
  const renames = moves.map((m): CanonicalRename => ({
    kind: m.of.kind,
    table: { schema: m.of.schema, name: m.of.table },
    from: m.from,
    to: m.to,
  }))
  return { steps, tempNames, relabelled, renames }
}

/** Одне канонічне перейменування підоб'єкта таблиці одиниці. */
export interface CanonicalRename {
  kind: EquivalenceObject["kind"]
  table: { schema: string; name: string }
  from: string
  to: string
}

function renameSql({ of, from, to }: Move): string {
  const q = (name: string) => `${quoteIdent(of.schema)}.${quoteIdent(name)}`
  switch (of.kind) {
    case "constraint":
      return `ALTER TABLE ${q(of.table)} RENAME CONSTRAINT ${quoteIdent(from)} TO ${quoteIdent(to)}`
    case "index":
      return `ALTER INDEX ${q(from)} RENAME TO ${quoteIdent(to)}`
    case "sequence":
      return `ALTER SEQUENCE ${q(from)} RENAME TO ${quoteIdent(to)}`
  }
}
