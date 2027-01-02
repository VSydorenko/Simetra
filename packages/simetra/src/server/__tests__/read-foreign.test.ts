import {
  LIMIT_REASONS,
  WireDecodeError,
  runtimeCatalogSchema,
  standardElementId,
  type RuntimeAttribute,
  type RuntimeObject,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import { executeRead, prepareRead, renderKnown } from "../read"
import type { ReadRole } from "../read-foreign"
import {
  ID,
  OTHER,
  SUBJECT,
  attributeOf,
  catalog as base,
  commandObject,
} from "./fixtures"

// Поле через посилання в порядку, відборі й клітинках списку (спека динамічних
// списків §5.1, §6): текст оператора й відмови до нього. Що віддає база під
// політиками — `test/db/foreign-order.db.test.ts`.

let ids = 0
const id = () => `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`
const text = (name: string): RuntimeAttribute => ({
  ...attributeOf("code"),
  ...{ id: id(), name, column: `${name}_col`, castType: "text" },
})
const refTo = (name: string, object: string): RuntimeAttribute => ({
  ...text(name),
  ...{ column: `${name}_id`, type: "Ref", pgType: "uuid", castType: "uuid" },
  ref: { object, constraint: `${name}_fkey` },
})
const object = (
  name: string,
  attributes: RuntimeAttribute[],
  rest: Partial<Omit<RuntimeObject, "table" | "name">> = {}
) =>
  commandObject({ ...{ name, table: name.toLowerCase() }, attributes, ...rest })

const country = object("Country", [text("name")])
const client = object("Client", [
  text("title"),
  { ...text("big"), type: "BigInt", pgType: "bigint", castType: "bigint" },
  {
    ...text("grade"),
    type: "Ref",
    enumValues: [
      { name: "High", label: "high" },
      { name: "Low", label: "low" },
    ],
  },
  refTo("country", country.id),
  { ...SUBJECT, id: id(), name: "payer", column: "payer_id" },
])
const languages = object(
  "Languages",
  [text("description"), text("code"), text("isPrimary")],
  { role: "languages" }
)
const inner = object("Inner", [text("name")], { publicRead: "authenticated" })
const open = object("Open", [text("name"), refTo("inner", inner.id)], {
  publicRead: "anon",
})
const news = object("News", [text("name")], { publicReadPublished: "anon" })
const deal = object("Deal", [
  text("number"),
  refTo("client", client.id),
  refTo("language", languages.id),
  refTo("open", open.id),
  refTo("news", news.id),
  refTo("inner", inner.id),
])
const catalog = runtimeCatalogSchema.parse({
  ...base,
  objects: [country, client, languages, open, news, inner, deal],
})
const DEAL = { kind: "Catalog", name: "Deal" }

const prepare = (query: object, role?: ReadRole, known?: unknown) =>
  prepareRead(catalog, { object: DEAL, ...query }, known, undefined, role)
const planOf = (...args: Parameters<typeof prepare>) => {
  const prepared = prepare(...args)
  if ("error" in prepared) throw new Error(JSON.stringify(prepared.error))
  return prepared.plan
}
const sql = (...args: Parameters<typeof prepare>) =>
  renderKnown(planOf(...args), null)
/** Вибір сторінки: усе після таблиці списку, до проєкції над ним. */
const from = (...args: Parameters<typeof prepare>) =>
  /FROM "public"."deal" t(.*)\) t ORDER BY /.exec(sql(...args).text)![1]!
const by = (attribute: string, rest: object = {}) => ({
  orderBy: [{ attribute, direction: "asc", ...rest }],
  limit: 5,
})
const JOIN = ` LEFT JOIN "public"."client" r0 ON r0."id" = t."client_id"`
const CLIENT = `(t."client_id" IS NOT NULL AND r0."id" IS NULL)`

describe("the statement of a list with fields through references", () => {
  it("joins the target, orders by the flag and the value, and carries the cells", () => {
    const { text, params } = sql(
      by("client.title", { direction: "desc", nulls: "last" })
    )
    expect(from(by("client.title", { direction: "desc", nulls: "last" }))).toBe(
      `${JOIN} CROSS JOIN LATERAL (SELECT r0."title_col" AS f0, (${CLIENT}) AS f0_hidden) f` +
        ` ORDER BY f."f0_hidden", f."f0" DESC NULLS LAST, t."id" LIMIT $1`
    )
    expect(text).toContain(
      `::text AS row, jsonb_build_object('values', jsonb_build_object('f0', t."f0"), 'hidden', jsonb_build_object('client.title', t."f0_hidden"))::text AS cells FROM (SELECT t."id", t."version", t."number_col", t."client_id", t."language_id", t."open_id", t."news_id", t."inner_id", f."f0", f."f0_hidden" FROM `
    )
    expect(params).toEqual(["5"])
  })

  it.each([
    ["asc", undefined, `f."f0_hidden", f."f0" NULLS LAST`],
    ["desc", undefined, `f."f0_hidden" DESC, f."f0" DESC NULLS FIRST`],
    ["asc", "first", `f."f0_hidden" DESC, f."f0" NULLS FIRST`],
    ["desc", "last", `f."f0_hidden", f."f0" DESC NULLS LAST`],
  ])(
    "places no access past the empty: %s, nulls %s",
    (direction, nulls, terms) => {
      expect(
        from(
          by("client.title", {
            direction,
            ...(nulls === undefined ? {} : { nulls }),
          })
        )
      ).toContain(` ORDER BY ${terms}, t."id" LIMIT`)
    }
  )

  it("sorts an enumeration by the place of its value", () => {
    expect(from(by("client.grade"))).toContain(
      ` ORDER BY f."f0_hidden", CASE WHEN f."f0" IS NOT NULL THEN coalesce(array_position(ARRAY[$1::text, $2::text]::text[], f."f0"), 3) END NULLS LAST,`
    )
  })

  it("builds no JSON until the page is selected", () => {
    const { text } = sql({
      limit: 5,
      offset: 10,
      orderBy: [
        { attribute: "client.grade", direction: "desc", nulls: "last" },
        { attribute: "number", direction: "asc" },
        { attribute: "ref", direction: "desc" },
      ],
    })
    const [projection, page, order] = text.split(
      / FROM \((?=SELECT)|(?<=\$4)\) t/
    )
    expect(projection).toContain("jsonb_build_object")
    expect(page).not.toContain("json")
    expect(page).toMatch(/ LIMIT \$3 OFFSET \$4$/)
    // Віконна функція сортувала б увесь відбір.
    expect(text).not.toContain("OVER")
    // Місце значення пораховано зі сторінкою, а над нею той самий порядок.
    expect(page).toContain(`, 3) END AS "f_order1" FROM `)
    expect(order).toBe(
      ` ORDER BY t."f0_hidden", t."f_order1" DESC NULLS LAST, t."number_col", t."id" DESC`
    )
  })

  it("names its columns apart from those of the object", () => {
    const odd = object("Odd", [
      refTo("client", client.id),
      { ...text("first"), column: "f0" },
      { ...text("second"), column: "_f0_hidden" },
    ])
    const prepared = prepareRead(
      { ...catalog, objects: [client, country, odd] },
      { object: { kind: "Catalog", name: "Odd" }, ...by("client.title") }
    )
    if ("error" in prepared) throw new Error(JSON.stringify(prepared.error))
    expect(renderKnown(prepared.plan, null).text).toContain(
      `SELECT t."id", t."version", t."client_id", t."f0", t."_f0_hidden", f."__f0", f."__f0_hidden" FROM`
    )
  })

  it("joins a shared beginning once, and the own target of a reference", () => {
    const tail = from({
      ...by("client.country.name"),
      where: { attribute: "client.country", op: "eq", value: ID },
    })
    const COUNTRY = `(r0."country_id" IS NOT NULL AND r1."id" IS NULL)`
    expect(tail).toBe(
      `${JOIN} LEFT JOIN "public"."country" r1 ON r1."id" = r0."country_id"` +
        ` CROSS JOIN LATERAL (SELECT r1."name_col" AS f0, ((${CLIENT} OR ${COUNTRY})) AS f0_hidden,` +
        // Значення — ключ рядка цілі, а не посилання на неї.
        ` r1."id" AS f1, NULL::text AS f1_name, ((${CLIENT} OR ${COUNTRY})) AS f1_hidden) f` +
        ` WHERE (CASE WHEN NOT f."f1_hidden" THEN f."f1" = $1::uuid ELSE NULL END)` +
        ` ORDER BY f."f0_hidden", f."f0" NULLS LAST, t."id" LIMIT $2`
    )
  })

  it("a hidden row satisfies isHidden alone", () => {
    const leaf = { attribute: "client.title", op: "startsWith", value: "A" }
    const hidden = { attribute: "client.title", op: "isHidden" }
    const { text } = sql({
      count: true,
      where: { or: [hidden, { not: hidden }, { not: leaf }] },
    })
    expect(text).toContain(
      `WHERE (f."f0_hidden" OR NOT (f."f0_hidden") OR NOT ((CASE WHEN NOT f."f0_hidden" THEN starts_with(`
    )
    expect(text).not.toContain("search")
  })

  it("a count joins only what its condition names, and has no cells", () => {
    const plan = planOf({
      count: true,
      where: { attribute: "client.title", op: "isNull" },
    })
    expect(renderKnown(plan, null).text).toBe(
      `SELECT count(*) AS n FROM (SELECT 1 FROM "public"."deal" t${JOIN}` +
        ` CROSS JOIN LATERAL (SELECT r0."title_col" AS f0, (${CLIENT}) AS f0_hidden) f` +
        ` WHERE (CASE WHEN NOT f."f0_hidden" THEN f."f0" IS NULL ELSE NULL END) LIMIT $1) c`
    )
  })

  it("carries the cells of markers too", () => {
    const epoch = "a".repeat(64)
    const known = { epoch, keys: [OTHER], versions: ["3"] }
    const { text } = renderKnown(
      planOf(by("client.title"), undefined, known),
      epoch
    )
    expect(text).toMatch(
      / END AS row, jsonb_build_object\('values', .* AS cells FROM /
    )
    // Відоме рядка — над вибраною сторінкою, не над усім відбором.
    expect(text).toMatch(
      / LIMIT \$1\) t LEFT JOIN unnest\(.* ORDER BY t."f0_hidden", t."f0" NULLS LAST, t."id"$/
    )
  })

  it("reads no page in passes", () => {
    const orderBy = [
      { attribute: "number", direction: "desc", nulls: "last" },
      { attribute: "ref", direction: "desc" },
    ]
    expect(planOf({ orderBy, limit: 5 }).passes).toBeDefined()
    const where = { attribute: "client.title", op: "isNull" }
    expect(planOf({ orderBy, limit: 5, where }).passes).toBeUndefined()
    const foreign = [{ ...orderBy[0], attribute: "client.title" }, orderBy[1]]
    expect(planOf({ orderBy: foreign, limit: 5 }).passes).toBeUndefined()
  })
})

describe("what the role of the request does not read", () => {
  const CLOSED = `CROSS JOIN LATERAL (SELECT NULL::text AS f0, (t."`
  it.each([
    ["an object without publicRead", "client.title", "client"],
    ["an object open to signed-in users", "inner.name", "inner"],
  ])("%s stays out of the statement of a guest", (_, path, name) => {
    const { text } = sql(by(path), "guest")
    expect(text).not.toContain(`"public"."${name}"`)
    expect(text).toContain(`${CLOSED}${name}_id" IS NOT NULL) AS f0_hidden)`)
    expect(sql(by(path), "user").text).toContain(`"public"."${name}"`)
  })

  // Обрив не на першому кроці: відкриту ціль приєднано, а непорожнє посилання
  // з неї на закриту ховає поле так само.
  it("a path closed past its first target stays closed to a guest", () => {
    expect(from(by("open.inner.name"), "guest")).toBe(
      ` LEFT JOIN "public"."open" r0 ON r0."id" = t."open_id"` +
        ` CROSS JOIN LATERAL (SELECT NULL::text AS f0, ((t."open_id" IS NOT NULL AND r0."id" IS NULL) OR r0."inner_id" IS NOT NULL) AS f0_hidden) f` +
        ` ORDER BY f."f0_hidden", f."f0" NULLS LAST, t."id" LIMIT $1`
    )
  })

  it("a guest reads the columns open by the kind, and no other", () => {
    const code = sql(by("language.code"), "guest").text
    expect(code).toContain(`SELECT r0."code_col" AS f0`)
    const primary = sql(by("language.isPrimary"), "guest").text
    expect(primary).not.toContain("isPrimary_col")
    expect(primary).toContain(
      `${CLOSED}language_id" IS NOT NULL) AS f0_hidden)`
    )
  })

  it.each(["open.name", "news.name"])("a guest reads %s whole", (path) => {
    expect(sql(by(path), "guest").text).toBe(sql(by(path), "user").text)
  })
})

describe("refusals before the database", () => {
  const error = (path: string, reason?: string) => ({
    error: {
      code: "command.invalid",
      path,
      ...{ pathKind: "structural", object: DEAL },
      ...(reason === undefined ? {} : { reason }),
    },
  })
  it.each<[string, object, string, string?]>([
    ["an unknown step", by("client.nope"), "orderBy.0.attribute", "field-path"],
    [
      "a step after a value",
      by("number.x"),
      "orderBy.0.attribute",
      "field-path",
    ],
    [
      "an end of several kinds",
      { limit: 5, where: { not: { attribute: "client.payer", op: "isNull" } } },
      "where.not.attribute",
      "field-path",
    ],
    [
      "the order by a reference",
      by("client.country"),
      "orderBy.0.attribute",
      "equality-only",
    ],
    ["an unknown own name", by("nope"), "orderBy.0.attribute"],
    [
      "isHidden of an own field",
      { limit: 5, where: { attribute: "client", op: "isHidden" } },
      "where.op",
      "field-path",
    ],
    [
      "a path in groups",
      { groupBy: [{ attribute: "client.title" }] },
      "groupBy.0.attribute",
    ],
    [
      "a path in the condition of groups",
      {
        groupBy: [{ attribute: "number" }],
        where: { attribute: "client.title", op: "isNull" },
      },
      "where.attribute",
    ],
  ])("%s", (_, query, path, reason) => {
    expect(prepare(query)).toEqual(error(path, reason))
  })

  it("a seventeenth field, and no sooner", () => {
    const names = Array.from({ length: 17 }, (_, i) => `n${i}`)
    const wide = object("Wide", names.map(text))
    const list = object("List", [refTo("wide", wide.id)])
    const wideCatalog = { ...catalog, objects: [wide, list] }
    const read = (n: number) =>
      prepareRead(wideCatalog, {
        object: { kind: "Catalog", name: "List" },
        count: true,
        where: {
          and: [
            // Те саме поле вдруге — не друге поле.
            { attribute: "wide.n0", op: "isHidden" },
            ...names.slice(0, n).map((name) => ({
              attribute: `wide.${name}`,
              op: "isNull",
            })),
          ],
        },
      })
    expect(read(16)).toHaveProperty("plan.result", "count")
    expect(read(17)).toMatchObject({
      error: {
        code: "command.invalid",
        path: "where.and.17.attribute",
        reason: LIMIT_REASONS.foreignFieldsTooMany,
      },
    })
  })
})

describe("the statement of values by keys", () => {
  const firm = object("Firm", [text("name")], {
    ...{ presentation: { attribute: "name" }, publicRead: "anon" },
  })
  const PAPER = "00000000-0000-4000-8000-00000000f001"
  const standard = (logicalName: string) => ({
    ...text(logicalName),
    id: standardElementId(PAPER, { logicalName }),
  })
  const paper = object("Paper", [standard("number"), standard("date")], {
    ...{ id: PAPER, kind: "Document", publicRead: "anon" },
    presentation: { attribute: "number" },
  })
  const kindOf = ({ kind, name, kindLabel }: RuntimeObject) => ({
    ...{ object: { kind, name }, label: kindLabel },
  })
  const severalOf = (name: string, ...kinds: RuntimeObject[]) => ({
    ...text(name),
    ...{ column: `${name}_id`, type: "Ref" as const },
    ...{ pgType: "uuid", castType: "uuid" },
    pair: {
      ...{ typeColumn: `${name}_type` },
      targets: kinds.map(kindOf),
    },
  })
  const closed = object("Closed", [text("name")])
  const tag = object(
    "Tag",
    [
      ...[refTo("firm", firm.id), refTo("paper", paper.id), text("title")],
      severalOf("payer", firm, paper, closed),
    ],
    { publicRead: "anon" }
  )
  const board = object("Board", [refTo("tag", tag.id)], { publicRead: "anon" })
  const model = { ...catalog, objects: [firm, paper, closed, tag, board] }
  const BOARD = { kind: "Catalog", name: "Board" }
  const read = (values: string[], role?: ReadRole, from: object = model) => {
    const prepared = prepareRead(
      from as typeof model,
      { object: BOARD, keys: [ID, OTHER], values },
      undefined,
      undefined,
      role
    )
    if ("error" in prepared) return prepared.error
    return renderKnown(prepared.plan, null)
  }
  const textOf = (...args: Parameters<typeof read>) => {
    const statement = read(...args)
    if (!("text" in statement)) throw new Error(JSON.stringify(statement))
    return statement.text
  }

  it("takes every row by its key and names its columns", () => {
    const statement = read(["tag.title", "tag.paper"])
    expect(statement).toMatchObject({ params: [`{${ID},${OTHER}}`] })
    expect((statement as { text: string }).text).toBe(
      `SELECT jsonb_build_object('id', t."id", 'version', t."version")::text AS row,` +
        ` jsonb_build_object('values', jsonb_build_object('f0', f."f0",` +
        ` 'f1', CASE WHEN f."f1" IS NOT NULL THEN jsonb_build_object('id', f."f1", 'name', f."f1_name", 'date', f."f1_date") END),` +
        ` 'hidden', jsonb_build_object('tag.title', f."f0_hidden", 'tag.paper', f."f1_hidden"))::text AS cells` +
        ` FROM unnest($1::uuid[]) AS k(id)` +
        ` CROSS JOIN LATERAL (SELECT s."id", s."version", s."tag_id" FROM "public"."board" s WHERE s."id" = k.id LIMIT 1) t` +
        // Спільний крок бере колонки обох шляхів.
        ` LEFT JOIN LATERAL (SELECT s."id", s."title_col", s."paper_id" FROM "public"."tag" s WHERE s."id" = t."tag_id" LIMIT 1) r0 ON true` +
        ` LEFT JOIN LATERAL (SELECT s."id", s."number_col", s."date_col" FROM "public"."paper" s WHERE s."id" = r0."paper_id" LIMIT 1) r1 ON true` +
        ` CROSS JOIN LATERAL (SELECT r0."title_col" AS f0, ((t."tag_id" IS NOT NULL AND r0."id" IS NULL)) AS f0_hidden,` +
        ` r1."id" AS f1, r1."number_col"::text AS f1_name, r1."date_col" AS f1_date,` +
        ` (((t."tag_id" IS NOT NULL AND r0."id" IS NULL) OR (r0."paper_id" IS NOT NULL AND r1."id" IS NULL))) AS f1_hidden) f`
    )
  })

  it("joins a kind by its label and its key, and hides all the others alike", () => {
    const all = textOf(["tag.payer"])
    expect(all).toContain(
      `"public"."firm" s WHERE r0."payer_type" = 'firm' AND s."id" = r0."payer_id" LIMIT 1) r1`
    )
    const guest = textOf(["tag.payer"], "guest")
    expect(guest).not.toContain('"public"."closed"')
    expect(guest).toContain(
      `(r0."payer_id" IS NOT NULL AND r1."id" IS NULL AND r2."id" IS NULL)) AS f0_hidden`
    )
  })

  // Роль `languages` відкриває гостеві колонки за іменем: такий номер без дати
  // згенеровані гранти не дають, тож каталог складено вручну.
  it.each([
    ["the name", "closedNumber", "code"],
    ["the date", "code", "closedDate"],
  ])("hides a document when the role does not read %s", (_, number, date) => {
    const partial = object(
      "Paper",
      [
        { ...standard("number"), name: number },
        { ...standard("date"), name: date },
      ],
      { id: PAPER, role: "languages", presentation: { attribute: number } }
    )
    const from = { ...model, objects: [firm, partial, closed, tag, board] }
    expect(textOf(["tag.paper"], "user", from)).toContain(`'date', f."f0_date"`)
    const guest = textOf(["tag.paper"], "guest", from)
    expect(guest).not.toContain('"public"."paper"')
    expect(guest).toContain(`NULL::uuid AS f0, NULL::text AS f0_name,`)
    expect(guest).toContain(`r0."paper_id" IS NOT NULL) AS f0_hidden`)
  })

  it.each<[string, unknown]>([
    ["a kind", { type: "new", id: ID, name: null }],
    ["a label", "new"],
  ])("%s the catalog does not know is a defect of the answer", (what, cell) => {
    const field = what === "a kind" ? "tag.payer" : "client.grade"
    const prepared = prepareRead(what === "a kind" ? model : catalog, {
      ...{ object: what === "a kind" ? BOARD : DEAL, keys: [ID] },
      values: [field],
    })
    if ("error" in prepared) throw new Error(JSON.stringify(prepared.error))
    const cells = { values: { f0: cell }, hidden: { [field]: false } }
    const row = JSON.stringify({ id: ID, version: 1 })
    return expect(
      executeRead(
        prepared.object,
        prepared.plan,
        () => Promise.resolve([{ row, cells: JSON.stringify(cells) }]),
        null
      )
    ).rejects.toThrow(WireDecodeError)
  })

  it("refuses an own field and fields over the weight, at their place", () => {
    const refusal = (path: string, reason: string) => ({
      ...{ code: "command.invalid", path, pathKind: "structural" },
      ...{ object: BOARD, reason },
    })
    expect(read(["tag.title", "tag"])).toEqual(
      refusal("values.1", LIMIT_REASONS.fieldPath)
    )
    const kinds = Array.from({ length: 16 }, (_, i) => object(`K${i}`, []))
    const wide = object("Tag", [
      severalOf("one", ...kinds),
      severalOf("two", ...kinds),
      text("title"),
    ])
    const from = {
      ...model,
      objects: [...kinds, wide, object("Board", [refTo("tag", wide.id)])],
    }
    expect(read(["tag.one", "tag.two"], "user", from)).toHaveProperty("text")
    expect(read(["tag.one", "tag.two", "tag.title"], "user", from)).toEqual(
      refusal("values.2", LIMIT_REASONS.listValuesTooMany)
    )
  })
})

describe("the cells of the answer", () => {
  const run = (cells: unknown) => {
    const prepared = prepare({
      ...by("client.title"),
      where: { attribute: "client.big", op: "isNull" },
    })
    if ("error" in prepared) throw new Error("refused")
    return executeRead(
      prepared.object,
      prepared.plan,
      () =>
        Promise.resolve([
          {
            row: JSON.stringify({ id: ID, version: 1 }),
            cells: JSON.stringify(cells),
          },
        ]),
      null
    )
  }
  const flags = (title: unknown, big: unknown) => ({
    "client.title": title,
    "client.big": big,
  })

  it("stand beside the rows, decoded as own attributes", async () => {
    expect(
      await run({
        values: { f0: null, f1: "9007199254740993" },
        hidden: flags(true, false),
      })
    ).toMatchObject({
      rows: [{ ref: ID }],
      cells: [
        {
          values: { "client.title": null, "client.big": 9007199254740993n },
          hidden: ["client.title"],
        },
      ],
    })
  })

  it("have no list of hidden when nothing is", async () => {
    const values = { f0: "A", f1: null }
    expect(await run({ values, hidden: flags(false, false) })).toMatchObject({
      cells: [{ values: { "client.title": "A", "client.big": null } }],
    })
    const answer = await run({ values, hidden: flags(false, false) })
    expect(answer).not.toHaveProperty("cells.0.hidden")
  })

  it("of a wrong form are a defect", async () => {
    const values = { f0: "A", f1: null }
    await expect(run({ values, hidden: flags("yes", false) })).rejects.toThrow()
    await expect(run({ values: null, hidden: {} })).rejects.toThrow()
  })
})
