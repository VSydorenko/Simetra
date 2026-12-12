import { beforeAll, describe, expect, it } from "vitest"
import type { StableId } from "@supabase/pg-delta"
import { loadSqlParser, readSqlUnits, type SqlParser } from "simetra/compiler"
import { grantTarget } from "../pg-delta/map-units"

/**
 * І-5 плану М2p Б2/Б3: зворотна генерація пише лише такі форми `GRANT … ON`,
 * які ворота компілятора (таблиця `objtype`, спека П2 §8.3) пропускають. Обидва
 * переліки — незалежні: очікуваний записано тут із спеки, а не виведено з
 * таблиці воріт.
 */

let parse: SqlParser
beforeAll(async () => {
  parse = await loadSqlParser()
})

/** Види з П2 §8.3, на які оператор гранту є; в'юха, матв'юха, стороння таблиця — `ON TABLE`. */
const EXPECTED_KINDS = [
  "table",
  "view",
  "materializedView",
  "foreignTable",
  "sequence",
  "type",
  "domain",
  "schema",
  "language",
  "fdw",
  "server",
  "function",
  "aggregate",
  "procedure",
].sort()

/** По одній ідентичності на кожен вид факту; тип `Record` за видами факту змушує назвати новий вид. */
const ALL: Record<StableId["kind"], StableId> = {
  schema: { kind: "schema", name: "s" },
  role: { kind: "role", name: "r" },
  extension: { kind: "extension", name: "e" },
  language: { kind: "language", name: "plpgsql" },
  eventTrigger: { kind: "eventTrigger", name: "et" },
  publication: { kind: "publication", name: "p" },
  subscription: { kind: "subscription", name: "sub" },
  fdw: { kind: "fdw", name: "w" },
  server: { kind: "server", name: "srv" },
  table: { kind: "table", schema: "s", name: "t" },
  view: { kind: "view", schema: "s", name: "v" },
  materializedView: { kind: "materializedView", schema: "s", name: "mv" },
  foreignTable: { kind: "foreignTable", schema: "s", name: "ft" },
  sequence: { kind: "sequence", schema: "s", name: "sq" },
  index: { kind: "index", schema: "s", name: "i" },
  collation: { kind: "collation", schema: "s", name: "c" },
  domain: { kind: "domain", schema: "s", name: "d" },
  type: { kind: "type", schema: "s", name: "ty" },
  column: { kind: "column", schema: "s", table: "t", name: "c" },
  constraint: { kind: "constraint", schema: "s", table: "t", name: "k" },
  trigger: { kind: "trigger", schema: "s", table: "t", name: "tg" },
  rule: { kind: "rule", schema: "s", table: "t", name: "ru" },
  policy: { kind: "policy", schema: "s", table: "t", name: "po" },
  default: { kind: "default", schema: "s", table: "t", name: "c" },
  function: { kind: "function", schema: "s", name: "f", args: ["integer"] },
  procedure: { kind: "procedure", schema: "s", name: "pr", args: ["integer"] },
  aggregate: { kind: "aggregate", schema: "s", name: "ag", args: ["integer"] },
  membership: { kind: "membership", role: "r", member: "m" },
  userMapping: { kind: "userMapping", server: "srv", role: "r" },
  typeAttribute: { kind: "typeAttribute", schema: "s", type: "ty", name: "a" },
  publicationRel: {
    kind: "publicationRel",
    publication: "p",
    schema: "s",
    table: "t",
  },
  publicationSchema: {
    kind: "publicationSchema",
    publication: "p",
    schema: "s",
  },
  comment: { kind: "comment", target: { kind: "schema", name: "s" } },
  acl: {
    kind: "acl",
    target: { kind: "schema", name: "s" },
    grantee: "r",
  },
  securityLabel: {
    kind: "securityLabel",
    target: { kind: "schema", name: "s" },
    provider: "p",
  },
  extensionIntent: {
    kind: "extensionIntent",
    ext: "x",
    intentKind: "k",
    key: "a",
  },
  defaultPrivilege: {
    kind: "defaultPrivilege",
    role: "r",
    schema: null,
    objtype: "r",
    grantee: "g",
  },
}

/** Текст `GRANT`/`REVOKE` на форму, що її пише зворотна генерація. */
const grantSql = (form: string) =>
  `GRANT ALL ON ${form} TO app_writer;\nREVOKE ALL ON ${form} FROM app_writer;\n`

function read(sql: string) {
  return readSqlUnits([{ file: "x.sql", text: sql, schema: "" }], parse, [])
}

describe("reverse generation writes only grant forms the compiler gate allows", () => {
  const forms = Object.values(ALL).flatMap((id) => {
    const form = grantTarget(id)
    return form === undefined ? [] : [{ kind: id.kind, form }]
  })

  it("grantTarget has a form for exactly the kinds of spec P2 §8.3", () => {
    expect(forms.map((f) => f.kind).sort()).toEqual(EXPECTED_KINDS)
  })

  it.each(forms)(
    "compile accepts GRANT and REVOKE on $kind ($form)",
    ({ form }) => {
      const read1 = read(grantSql(form))
      expect(
        read1.diagnostics.filter((d) => d.code === "sql.statement-not-allowed")
      ).toEqual([])
      expect(read1.units).toHaveLength(2)
    }
  )

  it("the gate is live: a cluster object form is refused in the same path", () => {
    const refused = read(grantSql("DATABASE app_db"))
    expect(refused.units).toEqual([])
    expect(refused.diagnostics.map((d) => d.code)).toContain(
      "sql.statement-not-allowed"
    )
  })
})
