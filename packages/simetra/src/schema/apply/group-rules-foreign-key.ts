import { isObjectTable } from "simetra/model"
import { keyColumnOf } from "simetra/compiler"
import { tableKey } from "./table-key"
import type { ActionChange } from "./group-rules"
import type {
  ForeignKeyAction,
  ForeignKeyFacts,
  GroupRule,
} from "./group-rules-facts"
import {
  bareOf,
  lost,
  REPLACED,
  required,
  tableAt,
  unclaimed,
  UNCLAIMED,
  type Court,
  type Fate,
  type Sides,
} from "./group-rules-expressions"
import { constraintNode, sameAction, strings } from "./promotion/replacements"

/** Суд зовнішнього ключа групи: зв'язок і його дії (спека промоції §8.1, §9.5). */

export function judgeForeignKey(
  c: Court,
  r: GroupRule,
  was: ForeignKeyFacts
): Fate {
  const from = c.sides.get(tableKey(r.schema, r.table))
  const to = c.sides.get(tableKey(r.toSchema!, r.toTable!))
  if (
    from === undefined &&
    !c.scope.schemas.includes(r.schema) &&
    r.onPrimaryKey === true &&
    to !== undefined &&
    to.table.primaryKey.to !== null
  )
    return sameAction(was.onDelete, "a") && sameAction(was.onUpdate, "a")
      ? { in: "silent", why: "outsideKeyStays" }
      : { in: "outsideKeys" }
  // Таблицю ключа видаляє той самий план: згоди на це просить крок `DROP TABLE`.
  // Модель цілі бачить лише таблиці межі плану: поза нею таблиця лишається
  const own = { schema: r.schema, table: r.table }
  if (
    from === undefined &&
    tableAt(c.source.tables, own) !== undefined &&
    tableAt(c.desired.tables, own) === undefined
  )
    return { in: "silent", why: "tableDropped" }
  // Каскад над нічиєю колонкою видаляє рядок, який лишається
  if (
    from !== undefined &&
    was.onDelete !== "c" &&
    unclaimed(
      from,
      was.pairs.map((p) => p.from)
    )
  )
    return UNCLAIMED

  const images = (s: Sides | undefined, column: string) =>
    s === undefined ? [column] : bareOf(c, s, column)
  const at = { schema: r.schema, table: from?.table.to ?? r.table }
  const target = {
    schema: r.toSchema!,
    table: to?.table.to ?? r.toTable!,
  }
  const now = tableAt(c.desired.tables, at)
  const mandatory = (column: string): boolean =>
    from === undefined
      ? now?.columns.find((x) => x.name === column)?.notNull === true
      : required(c, from, column)

  /** Бажані ключі, що покривають усі старі пари. */
  const keys = c.desiredRules.rules.flatMap((d): CoveringKey[] => {
    if (
      d.kind !== "foreignKey" ||
      d.schema !== at.schema ||
      d.table !== at.table ||
      d.toSchema !== target.schema ||
      d.toTable !== target.table
    )
      return []
    const { facts } = d
    const pairs = was.pairs.map((p) =>
      facts.pairs.find(
        (n) =>
          images(from, p.from).includes(n.from) &&
          images(to, p.to).includes(n.to)
      )
    )
    const covered = pairs.filter((p) => p !== undefined)
    if (covered.length !== was.pairs.length) return []
    const added = facts.pairs.filter((n) => !covered.includes(n))
    return [
      {
        facts,
        covered,
        holds:
          // Порожня додана колонка вимикає `MATCH SIMPLE` цілком
          added.every((n) => mandatory(n.from)) &&
          (was.match === "s" ||
            was.pairs.length === 1 ||
            facts.match !== "s" ||
            facts.pairs.every((n) => mandatory(n.from))),
      },
    ]
  })
  const link = {
    columns: was.pairs.map((p) => p.from),
    to: { schema: r.toSchema!, table: r.toTable! },
  }
  if (!keys.some((k) => k.holds)) return lost({ consequence: "linkLost", link })
  const changes = actionChanges(c, was, keys, target)
  return changes.length === 0
    ? REPLACED
    : lost({ consequence: "actionChanged", link, changes })
}

interface CoveringKey {
  facts: ForeignKeyFacts
  /** `covered[i]` — нова пара старої `i`. */
  covered: readonly ForeignKeyFacts["pairs"][number][]
  /** Тримає зв'язок сам; дію свою має й той, що не тримає. */
  holds: boolean
}

/** Дії, що стали іншими: над рядком діють усі ключі разом. */
function actionChanges(
  c: Court,
  was: ForeignKeyFacts,
  keys: readonly CoveringKey[],
  target: { schema: string; table: string }
): ActionChange[] {
  const change = (
    on: ActionChange["on"],
    old: ForeignKeyAction,
    acts: readonly { now: ForeignKeyAction; same: boolean }[]
  ): ActionChange[] => {
    const held =
      old === "c"
        ? // Каскад сам забирає рядок, якого інші ключі не відпустили б;
          // `RESTRICT` його випередить
          acts.some((a) => a.same) && acts.every((a) => a.now !== "r")
        : acts.every((a) => a.same)
    if (held) return []
    // Каталог порядку ключів не обіцяє, а рядок переліку входить у хеш плану.
    // Каскад — перший: він один забирає рядки
    const rank = ({ now }: { now: ForeignKeyAction }) =>
      now === "c" ? "" : now
    const [worst] = acts
      .filter((a) => !a.same)
      .sort((a, b) => (rank(a) < rank(b) ? -1 : 1))
    return [{ on, was: old, now: worst!.now }]
  }
  return [
    ...change(
      "delete",
      was.onDelete,
      keys.map(({ facts, covered }) => ({
        now: facts.onDelete,
        same:
          sameAction(was.onDelete, facts.onDelete) &&
          sameClearing(c, was, facts, covered),
      }))
    ),
    ...change(
      "update",
      was.onUpdate,
      keys.map(({ facts, covered }) => ({
        now: facts.onUpdate,
        same:
          sameAction(was.onUpdate, facts.onUpdate) ||
          // Зміну ключа виду забороняє його тригер, тож дія вже не спрацює
          covered.every((p) => isKindKey(c, target, p.to)),
      }))
    ),
  ]
}

/** `SET NULL` і `SET DEFAULT` скидають ті самі колонки ключа. */
function sameClearing(
  c: Court,
  was: ForeignKeyFacts,
  now: ForeignKeyFacts,
  covered: readonly ForeignKeyFacts["pairs"][number][]
): boolean {
  if (was.onDelete !== "n" && was.onDelete !== "d") return true
  const cleared = (f: ForeignKeyFacts) => {
    const own = strings(constraintNode(f.definition, c.parse)?.fk_del_set_cols)
    return own.length > 0 ? own : f.pairs.map((p) => p.from)
  }
  const old = cleared(was)
  const expected = covered.flatMap((p, i) =>
    old.includes(was.pairs[i]!.from) ? [p.from] : []
  )
  const actual = cleared(now)
  return (
    expected.length === actual.length &&
    expected.every((name) => actual.includes(name))
  )
}

/** Ключ `id` довідника, документа чи рядка ТЧ (`buildKeyUnits`). */
function isKindKey(
  c: Court,
  at: { schema: string; table: string },
  column: string
): boolean {
  const table = tableAt(c.physical.tables, at)
  return (
    table !== undefined &&
    isObjectTable(table) &&
    keyColumnOf(table, c.attributeCase) === column
  )
}
