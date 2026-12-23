import { beforeAll, describe, expect, it } from "vitest"
import { compile } from "simetra/compiler"
import { functionBodyText } from "../sql/plpgsql"
import { kitchenSink } from "./fixtures/kitchen-sink"
import { markPropagationLayer } from "./fixtures/mark-propagation"
import { postingK3Layer } from "./fixtures/posting-k3"
import { registersK4WithRoles } from "./fixtures/registers-k4"
import {
  INVITATIONS,
  adminRoles,
  commandCoreLayer,
  policyDomain,
  rootCreationDomain,
  writeRoles,
} from "./fixtures/rights"
import { bodyShape, loadShapeParsers, tree } from "./fixtures/sql-shape"

/**
 * Рядок цілком — `<псевдонім>.*`: голе ім'я Postgres спершу шукає серед
 * колонок, тож поле застосунку з іменем псевдоніма підмінило б документ рядка
 * своїм значенням без жодної помилки. Правило судить форму, а не перелік місць.
 */

type Node = Record<string, unknown>
const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null

/** Псевдоніми відношень і підзапитів рівня; скалярна функція — не рядок таблиці. */
function rowAliases(from: unknown): string[] {
  if (Array.isArray(from)) return from.flatMap(rowAliases)
  if (!isNode(from)) return []
  if (isNode(from.JoinExpr))
    return [from.JoinExpr.larg, from.JoinExpr.rarg].flatMap(rowAliases)
  const item = from.RangeVar ?? from.RangeSubselect ?? from
  if (!isNode(item)) return []
  const alias = isNode(item.alias) ? item.alias.aliasname : item.relname
  return typeof alias === "string" ? [alias] : []
}

/** Голі посилання, що збігаються з псевдонімом рядка в області видимості. */
function bareRows(value: unknown, outer: ReadonlySet<string>): string[] {
  if (Array.isArray(value)) return value.flatMap((v) => bareRows(v, outer))
  if (!isNode(value)) return []
  if (isNode(value.ColumnRef)) {
    const fields = value.ColumnRef.fields as { String?: { sval: string } }[]
    const name = fields[0]?.String?.sval
    return fields.length === 1 && name !== undefined && outer.has(name)
      ? [name]
      : []
  }
  const scope = new Set([
    ...outer,
    ...rowAliases(value.fromClause),
    ...rowAliases(value.usingClause),
    ...rowAliases(value.relation),
  ])
  return Object.values(value).flatMap((v) => bareRows(v, scope))
}

/** Оператори функції: тіло plpgsql, рядкове тіло SQL чи дерево одиниці. */
function statements(sql: string): unknown[] {
  if (/\bLANGUAGE plpgsql\b/.test(sql))
    return bodyShape(sql).flatMap((s) => s.expressions.map((e) => e.tree))
  const body = functionBodyText(sql)
  return [tree(body ?? sql)]
}

describe("generated SQL reads a whole row as <alias>.*", () => {
  beforeAll(loadShapeParsers)

  it.each([
    ["SELECT to_jsonb(l) FROM app.item l", ["l"]],
    ["SELECT (SELECT to_jsonb(l)) FROM app.item l", ["l"]],
    ["SELECT to_jsonb(n) FROM (SELECT 1 AS a) n", ["n"]],
    ["SELECT to_jsonb(l.*), l.id FROM app.item l", []],
    ["SELECT e FROM jsonb_array_elements('[]') e", []],
  ])("%s", (sql, found) => {
    expect(bareRows(tree(sql), new Set())).toEqual(found)
  })

  it("in every function of the projects", async () => {
    const projects = [
      kitchenSink(),
      registersK4WithRoles(),
      rootCreationDomain(),
      policyDomain(
        writeRoles(),
        adminRoles(),
        commandCoreLayer(),
        postingK3Layer(),
        INVITATIONS
      ),
      policyDomain(
        writeRoles(),
        adminRoles(),
        commandCoreLayer(),
        markPropagationLayer()
      ),
    ]
    const seen = new Set<string>()
    const found: string[] = []
    for (const files of projects) {
      const { model } = await compile(files)
      for (const unit of model!.sqlUnits) {
        if (unit.class !== "function") continue
        seen.add(unit.identity.replace(/\(.*$/, ""))
        for (const statement of statements(unit.sql))
          for (const name of bareRows(statement, new Set()))
            found.push(`${unit.identity}: ${name}`)
      }
    }
    expect([...new Set(found)]).toEqual([])
    // Порожній чи звужений перелік одиниць зробив би правило сліпим.
    expect([...seen]).toEqual(
      expect.arrayContaining([
        "function:simetra.rights_tx_check",
        "function:simetra.invitation_put",
        "function:public.ticket_save",
      ])
    )
  }, 60_000)
})
