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

  /** Бажані ключі того самого зв'язку. */
  const keys = c.desiredRules.rules.flatMap((d): ActingKey[] => {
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
    if (!sameLink(c, facts, pairs, target)) return []
    const added = facts.pairs.filter((n) => !pairs.includes(n))
    return [
      {
        facts,
        pairs,
        holds:
          pairs.every((p) => p !== undefined) &&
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

interface ActingKey {
  facts: ForeignKeyFacts
  /** `pairs[i]` — нова пара старої `i`; частини пар ключ може не брати. */
  pairs: readonly (ForeignKeyFacts["pairs"][number] | undefined)[]
  /** Тримає зв'язок сам; дію свою має й той, що не тримає. */
  holds: boolean
}

/**
 * Чи бажаний ключ на ту саму таблицю — той самий зв'язок. Спільної пари замало:
 * у складених ключах це буває сама колонка скоупу, а власник і аналог рядка ТЧ —
 * два різні посилання на один довідник, кожне зі своєю дією.
 */
const sameLink = (
  c: Court,
  facts: ForeignKeyFacts,
  pairs: ActingKey["pairs"],
  target: { schema: string; table: string }
): boolean =>
  pairs.every((p) => p !== undefined) ||
  facts.pairs.every((n) => pairs.includes(n)) ||
  pairs.some((p) => p !== undefined && isKindKey(c, target, p.to))

/**
 * Дії, що стали іншими. Над рядком діють усі ключі, а котрий спрацює першим,
 * каже порядок їх створення, якого факти не несуть: `NO ACTION`, створений
 * раніше, каскаду не пустить. Тож дію тримають лише всі разом.
 */
function actionChanges(
  c: Court,
  was: ForeignKeyFacts,
  keys: readonly ActingKey[],
  target: { schema: string; table: string }
): ActionChange[] {
  // Каталог порядку ключів не обіцяє, а рядок переліку входить у хеш плану.
  // Каскад — перший: він один забирає рядки
  const rank = (action: ForeignKeyAction) => (action === "c" ? "" : action)
  const change = (
    on: ActionChange["on"],
    old: ForeignKeyAction,
    others: readonly ForeignKeyAction[]
  ): ActionChange[] =>
    [...others]
      .sort((a, b) => (rank(a) < rank(b) ? -1 : 1))
      .slice(0, 1)
      .map((now) => ({ on, was: old, now }))
  // Зміну ключа виду забороняє його тригер, тож дія над ним не спрацює
  const still = (columns: readonly (string | undefined)[]): boolean =>
    columns.every(
      (column) => column !== undefined && isKindKey(c, target, column)
    )
  return [
    ...change(
      "delete",
      was.onDelete,
      keys
        .filter(
          ({ facts, pairs }) =>
            !sameAction(was.onDelete, facts.onDelete) ||
            !sameClearing(c, was, facts, pairs)
        )
        .map((k) => k.facts.onDelete)
    ),
    ...change(
      "update",
      was.onUpdate,
      keys
        .filter(
          ({ facts, pairs }) =>
            !sameAction(was.onUpdate, facts.onUpdate) &&
            !still(facts.pairs.map((p) => p.to)) &&
            // Стара дія була над самим ключем виду, а нова не діє взагалі
            !(sameAction(facts.onUpdate, "a") && still(pairs.map((p) => p?.to)))
        )
        .map((k) => k.facts.onUpdate)
    ),
  ]
}

/** `SET NULL` і `SET DEFAULT` скидають ті самі колонки ключа. */
function sameClearing(
  c: Court,
  was: ForeignKeyFacts,
  now: ForeignKeyFacts,
  pairs: ActingKey["pairs"]
): boolean {
  if (was.onDelete !== "n" && was.onDelete !== "d") return true
  const cleared = (f: ForeignKeyFacts) => {
    const own = strings(constraintNode(f.definition, c.parse)?.fk_del_set_cols)
    return own.length > 0 ? own : f.pairs.map((p) => p.from)
  }
  const old = cleared(was)
  const expected = pairs.flatMap((p, i) =>
    p !== undefined && old.includes(was.pairs[i]!.from) ? [p.from] : []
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
