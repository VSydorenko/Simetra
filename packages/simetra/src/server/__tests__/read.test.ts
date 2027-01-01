import {
  CommandFailure,
  runtimeCatalogSchema,
  runtimeObjectSchema,
  type RuntimeAttribute,
  type RuntimeObject,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import { executeRead, prepareRead, renderKnown } from "../read"
import {
  ID,
  LINK,
  OTHER,
  SUBJECT,
  attributeOf,
  link,
  region,
  sample,
} from "./fixtures"

const ref = { kind: "Catalog" as const, name: "Sample" }

// Типи приведення каталогу, як їх дає компілятор; у `sample` усі — `text`.
const object: RuntimeObject = runtimeObjectSchema.parse({
  ...sample,
  attributes: [
    attributeOf("code"),
    { ...attributeOf("count"), castType: "integer" },
    attributeOf("amount"),
    attributeOf("bigs"),
    attributeOf("payload"),
    SUBJECT,
    {
      ...attributeOf("code"),
      name: "label",
      column: "label_col",
      pgType: "character varying(10)",
      castType: "character varying",
      maxLength: 10,
    },
  ],
})

const lazy = (attribute: RuntimeAttribute): RuntimeAttribute => ({
  ...attribute,
  load: "lazy",
})
const LAZY = { kind: "Catalog" as const, name: "Lazy" }
const lazyObject = runtimeObjectSchema.parse({
  ...sample,
  id: "00000000-0000-4000-8000-000000000003",
  name: "Lazy",
  attributes: [
    attributeOf("code"),
    lazy(attributeOf("amount")),
    lazy(attributeOf("blob")),
  ],
})

const WIDE = { kind: "Catalog" as const, name: "Wide" }
const wideColumns = Array.from({ length: 60 }, (_, i) => `c${i}`)
const wideObject = runtimeObjectSchema.parse({
  ...sample,
  id: "00000000-0000-4000-8000-000000000004",
  name: "Wide",
  attributes: wideColumns.map((column) => ({
    ...attributeOf("code"),
    name: column,
    column,
  })),
})

// Картка з понад 50 текстовими приведеннями (`bigint`): один
// `jsonb_build_object` отримав би понад 100 аргументів.
const WIDE_TEXT = { kind: "Catalog" as const, name: "WideText" }
const wideTextObject = runtimeObjectSchema.parse({
  ...sample,
  id: "00000000-0000-4000-8000-000000000006",
  name: "WideText",
  attributes: wideColumns.map((column) => ({
    ...attributeOf("big"),
    name: column,
    column,
  })),
})

// ТЧ скоупленого власника: FK рядка — складений `(org_id, parent_id)`.
const SCOPED = { kind: "Catalog" as const, name: "Scoped" }
const [lines] = sample.tabularSections
const scopedObject = runtimeObjectSchema.parse({
  ...sample,
  id: "00000000-0000-4000-8000-000000000005",
  name: "Scoped",
  table: { schema: "public", name: "scoped" },
  attributes: [attributeOf("code")],
  tabularSections: [
    {
      ...lines,
      table: { schema: "public", name: "scoped_lines" },
      parentConstraint: "scoped_lines_parent_fkey",
      constraints: [
        {
          name: "scoped_lines_parent_fkey",
          kind: "foreignKey",
          columns: ["org_id", "parent_id"],
          references: ["org_id", "id"],
        },
      ],
    },
  ],
})

// Копії носія прав (`copy`): звичайна, з текстовим приведенням і лінива.
const COPIED = { kind: "Catalog" as const, name: "Copied" }
const copiedObject = runtimeObjectSchema.parse({
  ...sample,
  id: "00000000-0000-4000-8000-000000000017",
  name: "Copied",
  table: { schema: "public", name: "copied" },
  attributes: [
    attributeOf("code"),
    { ...attributeOf("code"), name: "owner", column: "owner_col", copy: true },
    { ...attributeOf("amount"), copy: true },
    { ...lazy(attributeOf("blob")), copy: true },
  ],
})

const catalog = runtimeCatalogSchema.parse({
  format: 1,
  sortLanguage: "en-US",
  timezone: "UTC",
  platformVersion: "0.0.0-test",
  scopeKinds: false,
  snapshotHash: "hash-1",
  objects: [
    object,
    lazyObject,
    wideObject,
    wideTextObject,
    copiedObject,
    region,
    link,
    scopedObject,
  ],
})

const FROM = `AS row FROM "public"."sample" t`
// Лінивих колонок тут немає, тож рядок картки й списку — той самий вираз.
const ROW =
  `jsonb_build_object('id', t."id", 'version', t."version", ` +
  `'code_col', t."code_col", 'count_col', t."count_col", ` +
  `'amount_col', t."amount_col"::text, 'bigs_col', t."bigs_col"::text[], ` +
  `'payload_col', t."payload_col", 'subject_type', t."subject_type", ` +
  `'subject_col', t."subject_col", 'label_col', t."label_col")::text`
const LIST = `SELECT ${ROW} ${FROM}`
const CARD = LIST

const statementOf = (query: unknown) => {
  const prepared = prepareRead(catalog, query)
  if ("error" in prepared) return prepared
  return { ...renderKnown(prepared.plan, null), result: prepared.plan.result }
}
const where = { attribute: "code", op: "eq", value: "A" }

/** Виконує план на фейку: відповіді по черзі, оператори — з об'єктом фази. */
async function execute(query: unknown, answers: Record<string, unknown>[][]) {
  const prepared = prepareRead(catalog, query)
  if ("error" in prepared) throw new Error(prepared.error.code)
  const calls: unknown[] = []
  const result = await executeRead(
    prepared.object,
    prepared.plan,
    (statement, target) => {
      calls.push({ ...statement, object: target.name })
      return Promise.resolve(answers.shift() ?? [])
    },
    null
  )
  return { calls, result }
}

describe("prepareRead", () => {
  it("a card reads the named columns by key", () => {
    expect(statementOf({ object: ref, id: ID })).toEqual({
      text: `${CARD} WHERE t."id" = $1::uuid LIMIT 1`,
      params: [ID],
      result: "rows",
    })
  })

  it("a page without orderBy lists named columns ordered by key", () => {
    // Без `to_jsonb(t)` і без `COLLATE`: лише перелік колонок.
    expect(statementOf({ object: ref, limit: 200 })).toEqual({
      text: `${LIST} ORDER BY t."id" LIMIT $1`,
      params: ["200"],
      result: "rows",
    })
  })

  it("a page filters, orders with direction and nulls, then the key, and offsets", () => {
    expect(
      statementOf({
        object: ref,
        where,
        orderBy: [{ attribute: "label", direction: "desc", nulls: "last" }],
        offset: 100,
        limit: 50,
      })
    ).toEqual({
      text:
        `${LIST} WHERE t."code_col" = $1::text` +
        ` ORDER BY t."label_col" DESC NULLS LAST, t."id" LIMIT $2 OFFSET $3`,
      params: ["A", "50", "100"],
      result: "rows",
    })
  })

  it("an orderBy ending with the key does not repeat it", () => {
    expect(
      statementOf({
        object: ref,
        orderBy: [
          { attribute: "count", direction: "asc", nulls: "first" },
          { attribute: "ref", direction: "desc" },
        ],
        limit: 1,
      })
    ).toEqual({
      text: `${LIST} ORDER BY t."count_col" NULLS FIRST, t."id" DESC LIMIT $1`,
      params: ["1"],
      result: "rows",
    })
  })

  it("filters by the key and the version with their platform casts", () => {
    expect(
      statementOf({
        object: ref,
        where: {
          and: [
            { attribute: "ref", op: "gt", value: ID },
            { attribute: "version", op: "eq", value: 2 },
          ],
        },
        limit: 1,
      })
    ).toEqual({
      text: `${LIST} WHERE (t."id" > $1::uuid AND t."version" = $2::bigint) ORDER BY t."id" LIMIT $3`,
      params: [ID, "2", "1"],
      result: "rows",
    })
  })

  it("does not truncate where parameters", () => {
    // `$1::character varying(10)` обрізав би довше значення й знайшов би чужий рядок.
    expect(
      statementOf({
        object: ref,
        where: { attribute: "label", op: "eq", value: "abc" },
        limit: 1,
      })
    ).toMatchObject({
      text: `${LIST} WHERE t."label_col" = $1::character varying ORDER BY t."id" LIMIT $2`,
    })
  })

  it("a count is capped one past READ_COUNT_CAP", () => {
    expect(statementOf({ object: ref, where, count: true })).toEqual({
      text: `SELECT count(*) AS n FROM (SELECT 1 FROM "public"."sample" t WHERE t."code_col" = $1::text LIMIT $2) c`,
      params: ["A", "10001"],
      result: "count",
    })
  })

  it("list omits a lazy text-encoded column, the card keeps it", () => {
    const listed = `jsonb_build_object('id', t."id", 'version', t."version", 'code_col', t."code_col")::text`
    const card = listed.replace(
      ")::text",
      `, 'amount_col', t."amount_col"::text, 'blob_col', t."blob_col")::text`
    )
    expect(statementOf({ object: LAZY, limit: 1 })).toMatchObject({
      text: `SELECT ${listed} ${FROM} ORDER BY t."id" LIMIT $1`,
    })
    expect(statementOf({ object: LAZY, id: ID })).toMatchObject({
      text: `SELECT ${card} ${FROM} WHERE t."id" = $1::uuid LIMIT 1`,
    })
  })

  it("a wide object projects in chunks of 50 pairs", () => {
    // `jsonb_build_object` приймає до 100 аргументів.
    const pairs = ["id", "version", ...wideColumns].map(
      (c) => `'${c}', t."${c}"`
    )
    expect(statementOf({ object: WIDE, limit: 1 })).toMatchObject({
      text:
        `SELECT (jsonb_build_object(${pairs.slice(0, 50).join(", ")}) || ` +
        `jsonb_build_object(${pairs.slice(50).join(", ")}))::text ${FROM} ORDER BY t."id" LIMIT $1`,
    })
  })

  it("a card with over 50 columns projects them in chunks of 50 pairs", () => {
    const pairs = [
      ...["id", "version"].map((c) => `'${c}', t."${c}"`),
      ...wideColumns.map((c) => `'${c}', t."${c}"::text`),
    ]
    expect(statementOf({ object: WIDE_TEXT, id: ID })).toMatchObject({
      text:
        `SELECT (jsonb_build_object(${pairs.slice(0, 50).join(", ")}) || ` +
        `jsonb_build_object(${pairs.slice(50).join(", ")}))::text ${FROM} WHERE t."id" = $1::uuid LIMIT 1`,
    })
  })

  const order = (...attributes: string[]) =>
    attributes.map((attribute) => ({ attribute, direction: "asc" }))
  it.each<[string, unknown, string, string?]>([
    [
      "an unknown object",
      { object: { kind: "Catalog", name: "Nope" }, id: ID },
      "object",
    ],
    ["a limit over 200", { object: ref, limit: 201 }, "limit"],
    [
      "an offset over 10 000",
      { object: ref, offset: 10_001, limit: 1 },
      "offset",
    ],
    [
      "an unknown filter attribute",
      {
        object: ref,
        where: { attribute: "nope", op: "eq", value: 1 },
        limit: 1,
      },
      "where.attribute",
    ],
    [
      "a filter by a lazy attribute",
      {
        object: LAZY,
        where: { attribute: "amount", op: "eq", value: "1" },
        count: true,
      },
      "where.attribute",
      "lazy",
    ],
    [
      "a bad filter node",
      { object: ref, where: { and: [where, { search: "x" }] }, limit: 1 },
      "where.and.1",
    ],
    [
      "the key not last",
      { object: ref, orderBy: order("ref", "code"), limit: 1 },
      "orderBy.0",
    ],
    [
      "five attributes without the key",
      {
        object: ref,
        orderBy: order("code", "count", "amount", "label", "version"),
        limit: 1,
      },
      "orderBy",
    ],
    [
      "six orderBy entries",
      { object: ref, orderBy: order("a", "b", "c", "d", "e", "f"), limit: 1 },
      "orderBy",
    ],
    [
      "an orderBy by an unknown attribute",
      { object: ref, orderBy: order("nope"), limit: 1 },
      "orderBy.0.attribute",
    ],
    [
      "an orderBy by an array",
      { object: ref, orderBy: order("bigs"), limit: 1 },
      "orderBy.0.attribute",
      "only-isNull",
    ],
    [
      "an orderBy by Json",
      { object: ref, orderBy: order("payload"), limit: 1 },
      "orderBy.0.attribute",
      "only-isNull",
    ],
    [
      "an orderBy by a pair",
      { object: ref, orderBy: order("subject"), limit: 1 },
      "orderBy.0.attribute",
      "equality-only",
    ],
    [
      "an orderBy by a lazy attribute",
      { object: LAZY, orderBy: order("amount"), limit: 1 },
      "orderBy.0.attribute",
      "lazy",
    ],
    [
      "an include of an unknown attribute",
      { object: LINK, id: ID, include: ["nope"] },
      "include.0",
    ],
    [
      "an include of an attribute without ref",
      { object: LINK, id: ID, include: ["region", "code"] },
      "include.1",
    ],
    [
      "an include of a target outside the catalog",
      { object: LINK, id: ID, include: ["ghost"] },
      "include.0",
    ],
    [
      "a repeated include",
      { object: LINK, id: ID, include: ["region", "region"] },
      "include.1",
    ],
    [
      "an unknown section of a card",
      { object: ref, id: ID, tabularSections: ["lines", "nope"] },
      "tabularSections.1",
    ],
    [
      "an unknown section of an owner",
      { object: ref, tabularSection: "nope", owner: ID },
      "tabularSection",
    ],
    [
      "a section filter by an owner attribute",
      {
        object: ref,
        tabularSection: "lines",
        where: { attribute: "code", op: "eq", value: "A" },
        limit: 1,
      },
      "where.attribute",
    ],
    [
      "a section orderBy with the key not last",
      {
        object: ref,
        tabularSection: "lines",
        orderBy: order("ref", "qty"),
        limit: 1,
      },
      "orderBy.0",
    ],
    [
      "a section orderBy by Json",
      {
        object: ref,
        tabularSection: "lines",
        orderBy: order("extra"),
        limit: 1,
      },
      "orderBy.0.attribute",
      "only-isNull",
    ],
    [
      "an orderBy by the version",
      { object: ref, orderBy: order("version"), limit: 1 },
      "orderBy.0.attribute",
      "equality-only",
    ],
    [
      "a section orderBy by the parent",
      {
        object: ref,
        tabularSection: "lines",
        orderBy: order("parent"),
        limit: 1,
      },
      "orderBy.0.attribute",
      "equality-only",
    ],
    [
      // Колонки немає в проєкції списку: `included` мовчки був би порожнім (В11).
      "an include of a lazy Ref in a page",
      { object: LINK, include: ["archive"], limit: 1 },
      "include.0",
      "lazy",
    ],
  ])(
    "rejects %s as command.invalid with its path",
    (_, query, path, reason) => {
      // Шлях — відносно об'єкта запиту; невідомий об'єкт — без `object`.
      const { object } = query as { object: unknown }
      expect(prepareRead(catalog, query)).toEqual({
        error: {
          code: "command.invalid",
          path,
          pathKind: "structural",
          ...(reason === undefined ? {} : { reason }),
          ...(path === "object" ? {} : { object }),
        },
      })
    }
  )

  // Ключ картки в шляху — `keyName` (`docs/architecture/data-read.md`
  // «Дві форми»): структурне `id` на дроті не відрізнити від колонки ключа
  // `id`. Об'єкт поза каталогом — прив'язати шлях нема до чого: без `object`,
  // шлях структурний.
  it.each<[string, unknown, Record<string, unknown>]>([
    [
      "a card id that is not a UUID",
      { object: ref, id: "nope" },
      { path: "ref", object: ref },
    ],
    [
      "a card id of an unknown object",
      { object: { kind: "Catalog", name: "Nope" }, id: "nope" },
      { path: "id" },
    ],
    [
      "a bad object reference",
      { object: { kind: "Nope", name: "Sample" }, id: ID },
      { path: "object.kind" },
    ],
  ])("refuses %s by the schema", (_, query, fields) => {
    expect(prepareRead(catalog, query)).toEqual({
      error: { code: "command.invalid", ...fields, pathKind: "structural" },
    })
  })
})

describe("executeRead include", () => {
  const R1 = "77777777-7777-4777-8777-777777777777"
  const R2 = "88888888-8888-4888-8888-888888888888"
  const LINK_FROM = `AS row FROM "public"."link" t`
  const LINK_CARD =
    `jsonb_build_object('id', t."id", 'version', t."version", ` +
    `'code', t."code", 'region_id', t."region_id", ` +
    `'backup_id', t."backup_id", 'ghost_id', t."ghost_id", ` +
    `'archive_id', t."archive_id")::text`
  const REGION =
    `SELECT jsonb_build_object('id', t."id", 'version', t."version", ` +
    `'code', t."code")::text AS row FROM "public"."region" t`
  const linkRow = (
    id: string,
    region: string | null,
    backup: string | null
  ) => ({
    row: JSON.stringify({
      id,
      version: 1,
      region_id: region,
      backup_id: backup,
    }),
  })
  const regionRow = (id: string) => ({
    row: JSON.stringify({ id, version: 2, code: "N" }),
  })

  it("reads every target once by the unique ids of the first statement", async () => {
    const { calls, result } = await execute(
      { object: LINK, include: ["region", "backup"], limit: 10 },
      [
        [linkRow(ID, R1, R2), linkRow(OTHER, R1, null)],
        [regionRow(R1), regionRow(R2)],
      ]
    )
    expect(calls).toEqual([
      {
        text:
          `SELECT jsonb_build_object('id', t."id", 'version', t."version", ` +
          `'code', t."code", 'region_id', t."region_id", ` +
          `'backup_id', t."backup_id", 'ghost_id', t."ghost_id")::text ` +
          `${LINK_FROM} ORDER BY t."id" LIMIT $1`,
        params: ["10"],
        object: "Link",
      },
      {
        text: `${REGION} WHERE "id" = ANY(ARRAY[$1::uuid, $2::uuid])`,
        params: [R1, R2],
        object: "Region",
      },
    ])
    expect(result).toEqual({
      rows: [
        { ref: ID, version: 1, region: R1, backup: R2 },
        { ref: OTHER, version: 1, region: R1, backup: null },
      ],
      included: {
        "Catalog.Region": [
          { ref: R1, version: 2, code: "N" },
          { ref: R2, version: 2, code: "N" },
        ],
      },
    })
  })

  it("a card includes a lazy Ref: the card carries lazy columns", async () => {
    const { calls } = await execute(
      { object: LINK, id: ID, include: ["archive"] },
      [[{ row: JSON.stringify({ id: ID, version: 1, archive_id: R1 }) }]]
    )
    expect(calls).toEqual([
      {
        text: `SELECT ${LINK_CARD} ${LINK_FROM} WHERE t."id" = $1::uuid LIMIT 1`,
        params: [ID],
        object: "Link",
      },
      {
        text: `${REGION} WHERE "id" = ANY(ARRAY[$1::uuid])`,
        params: [R1],
        object: "Region",
      },
    ])
  })

  it("without ids sends no include statement and includes an empty list", async () => {
    const { calls, result } = await execute(
      { object: LINK, id: ID, include: ["region"] },
      [[linkRow(ID, null, R2)]]
    )
    expect(calls).toHaveLength(1)
    expect(result).toEqual({
      rows: [{ ref: ID, version: 1, region: null, backup: R2 }],
      included: { "Catalog.Region": [] },
    })
  })
})

describe("tabular sections", () => {
  const line = (a: string) =>
    `jsonb_build_object('id', ${a}."id", 'parent_id', ${a}."parent_id", ` +
    `'line_number', ${a}."line_number", 'qty_col', ${a}."qty_col", ` +
    `'firstOnly_col', ${a}."firstOnly_col", 'extra_col', ${a}."extra_col", ` +
    `'copy_id_col', ${a}."copy_id_col")`
  const LINE_COLUMNS =
    `s."id", s."parent_id", s."line_number", s."qty_col", ` +
    `s."firstOnly_col", s."extra_col", s."copy_id_col"`
  const lineAgg = (table: string, corr: string, k: number) =>
    `(SELECT coalesce(jsonb_agg(${line("l")} ORDER BY l."line_number", l."id"), '[]')` +
    ` FROM (SELECT ${LINE_COLUMNS} FROM "public"."${table}" s WHERE ${corr}` +
    ` ORDER BY s."line_number", s."id" LIMIT $${k}) l)`
  const SINGLE = `s."parent_id" = t."id"`
  // Складений FK — кореляція за всіма колонками: інакше індекс `(org_id, parent_id)` не працює.
  const COMPOSITE = `s."org_id" = t."org_id" AND s."parent_id" = t."id"`
  const PAGE = (
    where: string,
    order = `t."line_number", t."id"`,
    tail = "LIMIT $3"
  ) =>
    `FROM (SELECT ${line("t")} AS r, row_number() OVER (ORDER BY ${order}) AS n` +
    ` FROM "public"."sample_lines" t WHERE ${where} ORDER BY ${order} ${tail}) x`
  const AGG = `jsonb_build_object('sample_lines', coalesce(jsonb_agg(x.r ORDER BY x.n), '[]'))::text AS tabular`
  const parentEq = { attribute: "parent", op: "eq", value: OTHER }

  it.each<[string, unknown, string, string]>([
    [
      "a card with every section",
      { object: ref, id: ID, tabularSections: true },
      ROW,
      `jsonb_build_object('sample_lines', ${lineAgg("sample_lines", SINGLE, 2)})::text AS tabular FROM "public"."sample" t`,
    ],
    [
      "a card of a scoped owner",
      { object: SCOPED, id: ID, tabularSections: ["lines"] },
      `jsonb_build_object('id', t."id", 'version', t."version", 'code_col', t."code_col")::text`,
      `jsonb_build_object('scoped_lines', ${lineAgg("scoped_lines", COMPOSITE, 2)})::text AS tabular FROM "public"."scoped" t`,
    ],
  ])("%s is one statement with a tabular column", (_, query, head, rest) => {
    expect(statementOf(query)).toEqual({
      text: `SELECT ${head} AS row, ${rest} WHERE t."id" = $1::uuid LIMIT 1`,
      params: [ID, "5001"],
      result: "rows",
    })
  })

  it("the lines of an owner read the owner version by the same statement", () => {
    expect(
      statementOf({ object: ref, tabularSection: "lines", owner: ID })
    ).toEqual({
      text:
        `SELECT t."version"::text AS owner_version, jsonb_build_object('sample_lines', ` +
        `${lineAgg("sample_lines", SINGLE, 2)})::text AS tabular` +
        ` FROM "public"."sample" t WHERE "id" = $1::uuid LIMIT 1`,
      params: [ID, "5001"],
      result: "lines",
    })
  })

  it("a page of one owner aggregates numbered lines and reads the owner version", () => {
    expect(
      statementOf({
        object: ref,
        tabularSection: "lines",
        where: { and: [parentEq, { attribute: "qty", op: "gt", value: 1 }] },
        limit: 10,
      })
    ).toEqual({
      text:
        `SELECT (SELECT o."version"::text FROM "public"."sample" o WHERE o."id" = $3::uuid)` +
        ` AS owner_version, ${AGG} ` +
        PAGE(
          `(t."parent_id" = $1::uuid AND t."qty_col" > $2::text)`,
          undefined,
          "LIMIT $4"
        ),
      params: [OTHER, "1", OTHER, "10"],
      result: "lines",
    })
  })

  it("a page of a scoped owner adds the owner scope from the same subquery", () => {
    const text = (
      statementOf({
        object: SCOPED,
        tabularSection: "lines",
        where: parentEq,
        limit: 10,
      }) as { text: string }
    ).text
    expect(text).toContain(
      `FROM "public"."scoped_lines" t WHERE t."parent_id" = $1::uuid AND ` +
        `"org_id" = (SELECT o."org_id" FROM "public"."scoped" o WHERE o."id" = $2::uuid) ORDER BY`
    )
    expect(text).toMatch(
      /^SELECT \(SELECT o\."version"::text FROM "public"\."scoped" o WHERE o\."id" = \$2::uuid\) AS owner_version, /
    )
  })

  it("a page without one owner orders by orderBy, then the key, and has no owner version", () => {
    expect(
      statementOf({
        object: ref,
        tabularSection: "lines",
        where: { or: [parentEq, { attribute: "parent", op: "eq", value: ID }] },
        orderBy: [{ attribute: "lineNumber", direction: "desc" }],
        offset: 5,
        limit: 10,
      })
    ).toEqual({
      text:
        `SELECT ${AGG} ` +
        PAGE(
          `(t."parent_id" = $1::uuid OR t."parent_id" = $2::uuid)`,
          `t."line_number" DESC, t."id"`,
          "LIMIT $3 OFFSET $4"
        ),
      params: [OTHER, ID, "10", "5"],
      result: "lines",
    })
  })

  const COUNT_FROM = `FROM "public"."sample_lines" t WHERE`
  it.each<[string, unknown, string, string[]]>([
    [
      "one owner — uncapped",
      { and: [parentEq] },
      `SELECT count(*) AS n ${COUNT_FROM} (t."parent_id" = $1::uuid)`,
      [OTHER],
    ],
    [
      "or over owners — capped",
      { or: [parentEq, parentEq] },
      `SELECT count(*) AS n FROM (SELECT 1 ${COUNT_FROM} (t."parent_id" = $1::uuid OR t."parent_id" = $2::uuid) LIMIT $3) c`,
      [OTHER, OTHER, "10001"],
    ],
    [
      "in over owners — capped",
      { attribute: "parent", op: "in", value: [OTHER] },
      `SELECT count(*) AS n FROM (SELECT 1 ${COUNT_FROM} t."parent_id" = ANY(ARRAY[$1::uuid]) LIMIT $2) c`,
      [OTHER, "10001"],
    ],
    [
      "not over an owner — capped",
      { not: parentEq },
      `SELECT count(*) AS n FROM (SELECT 1 ${COUNT_FROM} NOT (t."parent_id" = $1::uuid) LIMIT $2) c`,
      [OTHER, "10001"],
    ],
  ])("a section count of %s", (_, filter, text, params) => {
    expect(
      statementOf({
        object: ref,
        tabularSection: "lines",
        where: filter,
        count: true,
      })
    ).toEqual({ text, params, result: "count" })
  })

  const lineRow = (n: number) => ({
    id: OTHER,
    parent_id: ID,
    line_number: n,
    qty_col: 2,
  })
  const tabular = (rows: unknown[]) => JSON.stringify({ sample_lines: rows })

  it("decodes the sections of a card into tabularSections", async () => {
    const { result } = await execute(
      { object: ref, id: ID, tabularSections: true },
      [
        [
          {
            row: JSON.stringify({ id: ID, version: 1 }),
            tabular: tabular([lineRow(1)]),
          },
        ],
      ]
    )
    expect(result).toEqual({
      rows: [
        {
          ref: ID,
          version: 1,
          tabularSections: {
            lines: [{ ref: OTHER, parent: ID, lineNumber: 1, qty: 2 }],
          },
        },
      ],
    })
  })

  it.each<[string, unknown]>([
    ["a card", { object: ref, id: ID, tabularSections: ["lines"] }],
    [
      "the lines of an owner",
      { object: ref, tabularSection: "lines", owner: ID },
    ],
  ])(
    "refuses %s over TABULAR_LINES_MAX lines without truncating",
    async (_, query) => {
      const many = Array.from({ length: 5001 }, (_, i) => lineRow(i + 1))
      const { result } = await execute(query, [
        [
          {
            row: JSON.stringify({ id: ID, version: 1 }),
            owner_version: "1",
            tabular: tabular(many),
          },
        ],
      ])
      expect(result).toEqual({
        error: {
          code: "command.invalid",
          reason: "tabular-too-large",
          path: "lines",
          pathKind: "attribute",
          object: ref,
        },
      })
    }
  )

  it.each<[string, unknown, Record<string, unknown>[], unknown]>([
    [
      "an invisible owner",
      { object: ref, tabularSection: "lines", owner: ID },
      [],
      { rows: [] },
    ],
    [
      "a visible owner with no lines",
      { object: ref, tabularSection: "lines", owner: ID },
      [{ owner_version: "3", tabular: tabular([]) }],
      { rows: [], ownerVersion: 3 },
    ],
    [
      "a page of an invisible owner",
      { object: ref, tabularSection: "lines", where: parentEq, limit: 1 },
      [{ owner_version: null, tabular: tabular([]) }],
      { rows: [] },
    ],
    [
      "a page of a visible owner",
      { object: ref, tabularSection: "lines", where: parentEq, limit: 1 },
      [{ owner_version: "4", tabular: tabular([lineRow(1)]) }],
      {
        rows: [{ ref: OTHER, parent: ID, lineNumber: 1, qty: 2 }],
        ownerVersion: 4,
      },
    ],
    [
      "an uncapped section count",
      { object: ref, tabularSection: "lines", where: parentEq, count: true },
      [{ n: "20000" }],
      { count: 20_000 },
    ],
  ])("reads %s", async (_, query, rows, expected) => {
    const { result } = await execute(query, [rows])
    expect(result).toEqual(expected)
  })
})

describe("ORDER BY names table columns, not output columns", () => {
  // Голе ім'я в `ORDER BY` Postgres спершу шукає серед вихідних колонок:
  // колонка `row` списку чи `r` сторінки ТЧ сортувала б за текстом jsonb.
  const [section] = sample.tabularSections
  const shadowing = runtimeObjectSchema.parse({
    ...sample,
    id: "00000000-0000-4000-8000-000000000006",
    name: "Shadow",
    table: { schema: "public", name: "shadow" },
    attributes: [{ ...attributeOf("code"), name: "row", column: "row" }],
    tabularSections: [
      {
        ...section,
        attributes: [{ ...attributeOf("code"), name: "r", column: "r" }],
      },
    ],
  })
  const SHADOW = { kind: "Catalog" as const, name: "Shadow" }
  const shadowCatalog = runtimeCatalogSchema.parse({
    format: 1,
    sortLanguage: "en-US",
    timezone: "UTC",
    platformVersion: "0.0.0-test",
    scopeKinds: false,
    snapshotHash: "hash-1",
    objects: [shadowing],
  })
  const textOf = (query: unknown) => {
    const prepared = prepareRead(shadowCatalog, query)
    if ("error" in prepared) throw new Error(prepared.error.code)
    return renderKnown(prepared.plan, null).text
  }

  it("a list column named row", () => {
    expect(
      textOf({
        object: SHADOW,
        orderBy: [{ attribute: "row", direction: "desc" }],
        limit: 10,
      })
    ).toBe(
      `SELECT jsonb_build_object('id', t."id", 'version', t."version", 'row', t."row")::text` +
        ` AS row FROM "public"."shadow" t ORDER BY t."row" DESC, t."id" LIMIT $1`
    )
  })

  it("a section page column named r, by orderBy and by default", () => {
    const line =
      `jsonb_build_object('id', t."id", 'parent_id', t."parent_id", ` +
      `'line_number', t."line_number", 'r', t."r")`
    const page = (order: string) =>
      `SELECT jsonb_build_object('sample_lines', coalesce(jsonb_agg(x.r ORDER BY x.n), '[]'))::text` +
      ` AS tabular FROM (SELECT ${line} AS r, row_number() OVER (ORDER BY ${order}) AS n` +
      ` FROM "public"."sample_lines" t WHERE t."r" = $1::text ORDER BY ${order} LIMIT $2) x`
    const where = { attribute: "r", op: "eq", value: "A" }
    expect(
      textOf({
        object: SHADOW,
        tabularSection: "lines",
        where,
        orderBy: [{ attribute: "r", direction: "asc" }],
        limit: 10,
      })
    ).toBe(page(`t."r", t."id"`))
    expect(
      textOf({ object: SHADOW, tabularSection: "lines", where, limit: 10 })
    ).toBe(page(`t."line_number", t."id"`))
  })
})

describe("conditional read with known", () => {
  const EPOCH = "a".repeat(64)
  const OTHER_EPOCH = "b".repeat(64)
  const known = { epoch: EPOCH, keys: [ID, OTHER], versions: ["3", "7"] }
  const JOIN =
    `LEFT JOIN unnest($KEYS::uuid[], $VERSIONS::bigint[]) WITH ORDINALITY` +
    ` AS simetra_known(simetra_known_key, simetra_known_version, simetra_known_position)` +
    ` ON simetra_known.simetra_known_key = t."id"`
  const join = (keys: number) =>
    JOIN.replace("KEYS", String(keys)).replace("VERSIONS", String(keys + 1))
  const MARKER = `(simetra_known.simetra_known_position - 1)::text`
  // Обидві гілки `CASE` — `text`: інакше Postgres відхилив би оператор.
  const conditional = (row: string, marker = MARKER) =>
    `CASE WHEN t."version" = simetra_known.simetra_known_version` +
    ` THEN ${marker} ELSE ${row} END AS row`
  const LIST_ROW = LIST.slice("SELECT ".length, -` ${FROM}`.length)
  const CARD_ROW = CARD.slice("SELECT ".length, -` ${FROM}`.length)
  const ARRAYS = [`{${ID},${OTHER}}`, "{3,7}"]

  const planOf = (query: unknown, withKnown: unknown) => {
    const prepared = prepareRead(catalog, query, withKnown)
    if ("error" in prepared) throw new Error(prepared.error.code)
    return prepared.plan
  }
  const knownPlanOf = (query: unknown) => planOf(query, known)
  const plainOf = (query: unknown) =>
    renderKnown(planOf(query, undefined), null)

  it("a list with known of the database epoch marks unchanged rows", () => {
    const query = { object: ref, where, limit: 10 }
    expect(renderKnown(knownPlanOf(query), EPOCH)).toEqual({
      text:
        `SELECT ${conditional(LIST_ROW)} FROM "public"."sample" t ${join(3)}` +
        ` WHERE t."code_col" = $1::text ORDER BY t."id" LIMIT $2`,
      params: ["A", "10", ...ARRAYS],
    })
  })

  it("a read by keys (in by the key) with known", () => {
    const query = {
      object: ref,
      where: { attribute: "ref", op: "in", value: [ID, OTHER] },
      limit: 2,
    }
    expect(renderKnown(knownPlanOf(query), EPOCH)).toEqual({
      text:
        `SELECT ${conditional(LIST_ROW)} FROM "public"."sample" t ${join(4)}` +
        ` WHERE t."id" = ANY(ARRAY[$1::uuid, $2::uuid]) ORDER BY t."id" LIMIT $3`,
      params: [ID, OTHER, "2", ...ARRAYS],
    })
  })

  it("a card with known keeps its key condition qualified", () => {
    expect(renderKnown(knownPlanOf({ object: ref, id: ID }), EPOCH)).toEqual({
      text:
        `SELECT ${conditional(CARD_ROW)} FROM "public"."sample" t ${join(2)}` +
        ` WHERE t."id" = $1::uuid LIMIT 1`,
      params: [ID, ...ARRAYS],
    })
  })

  it.each([
    ["another epoch", OTHER_EPOCH],
    ["a database without epoch", null],
  ])("known of %s renders the plain statement", (_, epoch) => {
    for (const query of [
      { object: ref, where, limit: 10 },
      { object: ref, id: ID },
    ]) {
      expect(renderKnown(knownPlanOf(query), epoch)).toEqual(plainOf(query))
    }
  })

  it("a plan without known renders the statement it always had", () => {
    const plan = planOf({ object: ref, where, limit: 10 }, undefined)
    expect(renderKnown(plan, EPOCH)).toEqual({
      text: `${LIST} WHERE t."code_col" = $1::text ORDER BY t."id" LIMIT $2`,
      params: ["A", "10"],
    })
  })

  it("an object with copies marks with exactly $known and its copy columns", () => {
    const listed =
      `jsonb_build_object('$known', simetra_known.simetra_known_position - 1,` +
      ` 'owner_col', t."owner_col", 'amount_col', t."amount_col"::text)::text`
    expect(
      renderKnown(knownPlanOf({ object: COPIED, limit: 5 }), EPOCH).text
    ).toContain(` THEN ${listed} ELSE `)
    // Картка віддає й ліниві колонки, тож і копію лінивої — теж.
    const card =
      `jsonb_build_object('$known', simetra_known.simetra_known_position - 1,` +
      ` 'owner_col', t."owner_col", 'amount_col', t."amount_col"::text,` +
      ` 'blob_col', t."blob_col")::text`
    expect(
      renderKnown(knownPlanOf({ object: COPIED, id: ID }), EPOCH).text
    ).toContain(` THEN ${card} ELSE `)
  })

  it("a copy column named $known reads full rows: it would overwrite the position", () => {
    const clash = runtimeObjectSchema.parse({
      ...copiedObject,
      attributes: [
        { ...attributeOf("code"), name: "clash", column: "$known", copy: true },
      ],
    })
    const clashCatalog = runtimeCatalogSchema.parse({
      format: 1,
      sortLanguage: "en-US",
      timezone: "UTC",
      platformVersion: "0.0.0-test",
      scopeKinds: false,
      snapshotHash: "hash-1",
      objects: [clash],
    })
    const prepare = (withKnown: unknown) => {
      const prepared = prepareRead(
        clashCatalog,
        { object: COPIED, limit: 5 },
        withKnown
      )
      if ("error" in prepared) throw new Error(prepared.error.code)
      return prepared.plan
    }
    expect(renderKnown(prepare(known), EPOCH)).toEqual(
      renderKnown(prepare(undefined), null)
    )
  })

  it.each([
    [
      "a card with tabularSections",
      { object: ref, id: ID, tabularSections: true },
    ],
    ["a count", { object: ref, count: true }],
    ["a section page", { object: ref, tabularSection: "lines", limit: 10 }],
    [
      "section lines of an owner",
      { object: ref, tabularSection: "lines", owner: ID },
    ],
  ])("known with %s is known-form", (_, query) => {
    expect(prepareRead(catalog, query, known)).toEqual({
      error: {
        code: "command.invalid",
        path: "known",
        pathKind: "structural",
        reason: "known-form",
        object: (query as { object: { kind: string; name: string } }).object,
      },
    })
  })

  it.each([
    [
      "versions not one to one",
      { ...known, versions: ["3"] },
      "known.versions",
    ],
    [
      "a key that is not a UUID",
      { ...known, keys: ["x", OTHER] },
      "known.keys.0",
    ],
    [
      "a version that is not an integer",
      { ...known, versions: ["3", "1,2"] },
      "known.versions.1",
    ],
    ["a repeated key", { ...known, keys: [ID, ID] }, "known.keys.1"],
  ])("refuses known with %s", (_, bad, path) => {
    expect(prepareRead(catalog, { object: ref, limit: 10 }, bad)).toMatchObject(
      {
        error: {
          code: "command.invalid",
          path,
          pathKind: "structural",
          object: ref,
        },
      }
    )
  })

  async function executeKnown(
    query: unknown,
    epoch: string | null,
    rows: Record<string, unknown>[]
  ) {
    const prepared = prepareRead(catalog, query, known)
    if ("error" in prepared) throw new Error(prepared.error.code)
    return executeRead(
      prepared.object,
      prepared.plan,
      () => Promise.resolve(rows),
      epoch
    )
  }
  const full = (id: string) => ({
    row: JSON.stringify({ id, version: 9, code_col: "A" }),
  })

  it("decodes markers and partial markers into KnownMarker", async () => {
    await expect(
      executeKnown({ object: ref, limit: 10 }, EPOCH, [{ row: "1" }, full(ID)])
    ).resolves.toEqual({
      rows: [{ known: 1 }, { ref: ID, version: 9, code: "A" }],
    })
    await expect(
      executeKnown({ object: COPIED, limit: 10 }, EPOCH, [
        {
          row: JSON.stringify({ $known: 0, owner_col: "X", amount_col: "1.5" }),
        },
        { row: JSON.stringify({ $known: 1 }) },
      ])
    ).resolves.toEqual({
      rows: [{ known: 0, copies: { owner: "X", amount: "1.5" } }, { known: 1 }],
    })
  })

  describe("with include", () => {
    const R1 = "77777777-7777-4777-8777-777777777777"
    const R2 = "88888888-8888-4888-8888-888888888888"
    const KNOWN_REF = `'$known', simetra_known.simetra_known_position - 1`
    const textOf = (query: unknown) => {
      const prepared = prepareRead(catalog, query, known)
      if ("error" in prepared) throw new Error(prepared.error.code)
      return renderKnown(prepared.plan, EPOCH).text
    }

    it("a list marker of an object without copies carries the reference columns", () => {
      expect(
        textOf({ object: LINK, include: ["region", "backup"], limit: 10 })
      ).toContain(
        ` THEN jsonb_build_object(${KNOWN_REF}, 'region_id', t."region_id",` +
          ` 'backup_id', t."backup_id")::text ELSE `
      )
    })

    it("a card marker carries a lazy reference column", () => {
      expect(textOf({ object: LINK, id: ID, include: ["archive"] })).toContain(
        ` THEN jsonb_build_object(${KNOWN_REF}, 'archive_id', t."archive_id")::text ELSE `
      )
    })

    it("a marker of an object with copies carries the copies and the reference columns once", () => {
      const withRef = runtimeObjectSchema.parse({
        ...copiedObject,
        attributes: [
          ...copiedObject.attributes.filter((a) => a.name !== "blob"),
          { ...link.attributes[1]!, copy: true },
        ],
      })
      const own = runtimeCatalogSchema.parse({
        format: 1,
        sortLanguage: "en-US",
        timezone: "UTC",
        platformVersion: "0.0.0-test",
        scopeKinds: false,
        snapshotHash: "hash-1",
        objects: [withRef, region],
      })
      const prepared = prepareRead(
        own,
        { object: COPIED, include: ["region"], limit: 5 },
        known
      )
      if ("error" in prepared) throw new Error(prepared.error.code)
      expect(renderKnown(prepared.plan, EPOCH).text).toContain(
        ` THEN jsonb_build_object(${KNOWN_REF}, 'owner_col', t."owner_col",` +
          ` 'amount_col', t."amount_col"::text, 'region_id', t."region_id")::text ELSE `
      )
    })

    it("takes the target ids from marker rows and full rows, one statement per target", async () => {
      const prepared = prepareRead(
        catalog,
        { object: LINK, include: ["region", "backup"], limit: 10 },
        known
      )
      if ("error" in prepared) throw new Error(prepared.error.code)
      const calls: unknown[] = []
      const answers = [
        [
          { row: JSON.stringify({ $known: 0, region_id: R1, backup_id: R2 }) },
          {
            row: JSON.stringify({ $known: 1, region_id: R1, backup_id: null }),
          },
        ],
        [
          { row: JSON.stringify({ id: R1, version: 2, code: "N" }) },
          { row: JSON.stringify({ id: R2, version: 2, code: "N" }) },
        ],
      ]
      const result = await executeRead(
        prepared.object,
        prepared.plan,
        (statement, target) => {
          calls.push({ params: statement.params, object: target.name })
          return Promise.resolve(answers.shift() ?? [])
        },
        EPOCH
      )
      // Сторінка з одних маркерів: цілі читаються лише за їхніми колонками.
      expect(calls.slice(1)).toEqual([{ params: [R1, R2], object: "Region" }])
      expect(result).toMatchObject({
        rows: [
          { known: 0, copies: { region: R1, backup: R2 } },
          { known: 1, copies: { region: R1, backup: null } },
        ],
        included: {
          "Catalog.Region": [
            { ref: R1, version: 2, code: "N" },
            { ref: R2, version: 2, code: "N" },
          ],
        },
      })
    })

    it("a marker without the reference columns reads no target", async () => {
      const prepared = prepareRead(
        catalog,
        { object: LINK, include: ["region"], limit: 10 },
        known
      )
      if ("error" in prepared) throw new Error(prepared.error.code)
      const calls: unknown[] = []
      const result = await executeRead(
        prepared.object,
        prepared.plan,
        (statement) => {
          calls.push(statement)
          return Promise.resolve([{ row: "0" }])
        },
        EPOCH
      )
      expect(calls).toHaveLength(1)
      expect(result).toEqual({
        rows: [{ known: 0 }],
        included: { "Catalog.Region": [] },
      })
    })
  })

  it("a row with the key and a $known column is a row", async () => {
    const row = { id: ID, version: 9, code_col: "A", $known: 0 }
    await expect(
      executeKnown({ object: ref, limit: 10 }, EPOCH, [
        { row: JSON.stringify(row) },
      ])
    ).resolves.toEqual({ rows: [{ ref: ID, version: 9, code: "A" }] })
  })

  it.each([
    ["past known", EPOCH, "2"],
    ["negative", EPOCH, "-1"],
    ["fractional", EPOCH, "0.5"],
    ["partial past known", EPOCH, JSON.stringify({ $known: 2 })],
    ["in a read of another epoch", OTHER_EPOCH, "0"],
    ["in a read without epoch", null, JSON.stringify({ $known: 0 })],
  ])("a marker %s is command.internal", async (_, epoch, row) => {
    const thrown = await executeKnown({ object: ref, limit: 10 }, epoch, [
      { row },
    ]).catch((error: unknown) => error)
    expect(thrown).toBeInstanceOf(CommandFailure)
    expect((thrown as CommandFailure).error).toEqual({
      code: "command.internal",
    })
  })
})

// Нормалізована колонка поля пошуку (спека П2 §5, «Поля пошуку») — не поле
// рядка: її не називають ні картка, ні список.
describe("prepareRead: the normalized search column", () => {
  const SEARCHED = { kind: "Catalog" as const, name: "Searched" }
  const searched = runtimeCatalogSchema.parse({
    format: 1,
    sortLanguage: "en-US",
    timezone: "UTC",
    platformVersion: "0.0.0-test",
    scopeKinds: false,
    snapshotHash: "hash-1",
    objects: [
      runtimeObjectSchema.parse({
        ...sample,
        id: "00000000-0000-4000-8000-000000000018",
        name: "Searched",
        table: { schema: "public", name: "searched" },
        attributes: [
          { ...attributeOf("code"), search: "code_search" },
          { ...attributeOf("code"), name: "label", column: "label_col" },
        ],
      }),
    ],
  })
  const read = (query: unknown) => {
    const prepared = prepareRead(searched, query)
    if ("error" in prepared) throw new Error(prepared.error.code)
    return renderKnown(prepared.plan, null).text
  }

  it("the card does not name it", () => {
    expect(read({ object: SEARCHED, id: ID })).toBe(
      `SELECT jsonb_build_object('id', t."id", 'version', t."version", 'code_col', t."code_col", 'label_col', t."label_col")::text AS row FROM "public"."searched" t WHERE t."id" = $1::uuid LIMIT 1`
    )
  })

  it("the list does not name it", () => {
    expect(read({ object: SEARCHED, limit: 10 })).not.toContain("code_search")
  })
})

describe("groups of an object", () => {
  const GROUPED = { kind: "Catalog" as const, name: "Grouped" }
  const grouped = runtimeObjectSchema.parse({
    ...sample,
    id: "00000000-0000-4000-8000-000000000018",
    name: "Grouped",
    table: { schema: "public", name: "grouped" },
    attributes: [
      attributeOf("code"),
      attributeOf("status"),
      attributeOf("amount"),
      attributeOf("big"),
      { ...attributeOf("count"), pgType: "integer", castType: "integer" },
      attributeOf("small"),
      attributeOf("payload"),
      attributeOf("bigs"),
      SUBJECT,
      lazy({ ...attributeOf("count"), name: "body", column: "body_col" }),
    ],
  })
  const groupedCatalog = runtimeCatalogSchema.parse({
    ...catalog,
    objects: [grouped],
  })
  const FROM_GROUPED = `FROM "public"."grouped" t`
  const by = (...names: string[]) => names.map((attribute) => ({ attribute }))
  const prepare = (query: object, known?: unknown) =>
    prepareRead(groupedCatalog, { object: GROUPED, ...query }, known)
  const refusal = (path: string, reason?: string) => ({
    error: {
      code: "command.invalid",
      path,
      pathKind: "structural",
      ...(reason === undefined ? {} : { reason }),
      object: GROUPED,
    },
  })
  const statement = (query: object) => {
    const prepared = prepare(query)
    if ("error" in prepared) return prepared
    return prepared.plan.statement
  }

  it("groups by the raw columns, a pair by both, sums as text, one group past the limit", () => {
    expect(
      statement({
        where,
        groupBy: by("amount", "subject"),
        sum: ["big", "amount"],
      })
    ).toEqual({
      text:
        `SELECT jsonb_build_object('amount_col', t."amount_col"::text,` +
        ` 'subject_type', t."subject_type", 'subject_col', t."subject_col")::text AS key,` +
        ` count(*) AS n, jsonb_build_object('big_col', sum(t."big_col")::text,` +
        ` 'amount_col', sum(t."amount_col")::text)::text AS sum` +
        ` ${FROM_GROUPED} WHERE t."code_col" = $1::text` +
        ` GROUP BY t."amount_col", t."subject_col", t."subject_type" LIMIT $2`,
      params: ["A", "1001"],
    })
  })

  it("an empty groupBy is one total row: no GROUP BY, its key a literal", () => {
    expect(statement({ groupBy: [] })).toEqual({
      text: `SELECT '{}' AS key, count(*) AS n ${FROM_GROUPED} LIMIT $1`,
      params: ["1001"],
    })
  })

  it.each<[string, object, string, string?]>([
    [
      "a lazy attribute",
      { groupBy: by("body") },
      "groupBy.0.attribute",
      "lazy",
    ],
    ["a Json attribute", { groupBy: by("payload") }, "groupBy.0.attribute"],
    ["an array", { groupBy: by("code", "bigs") }, "groupBy.1.attribute"],
    ["the key", { groupBy: by("ref") }, "groupBy.0.attribute"],
    ["the version", { groupBy: by("version") }, "groupBy.0.attribute"],
    ["an unknown name", { groupBy: by("nope") }, "groupBy.0.attribute"],
    ["a lazy sum", { groupBy: [], sum: ["body"] }, "sum.0", "lazy"],
    ["a sum of a String", { groupBy: [], sum: ["count", "code"] }, "sum.1"],
    ["a sum of an array", { groupBy: [], sum: ["bigs"] }, "sum.0"],
    ["a sum of the version", { groupBy: [], sum: ["version"] }, "sum.0"],
    ["a sum of an unknown name", { groupBy: [], sum: ["nope"] }, "sum.0"],
  ])("refuses %s before the database", (_, query, path, reason) => {
    expect(prepare(query)).toEqual(refusal(path, reason))
  })

  it("refuses known with known-form", () => {
    expect(
      prepare(
        { groupBy: [] },
        { epoch: "a".repeat(64), keys: [], versions: [] }
      )
    ).toEqual(refusal("known", "known-form"))
  })

  const answer = (query: object, rows: Record<string, unknown>[]) => {
    const prepared = prepare(query)
    if ("error" in prepared) throw new Error(prepared.error.code)
    return executeRead(
      prepared.object,
      prepared.plan,
      () => Promise.resolve(rows),
      null
    )
  }
  const byStatus = { groupBy: by("status"), sum: ["big", "amount"] }
  const group = (key: object, n: unknown, sum: object) => ({
    key: JSON.stringify(key),
    n,
    sum: JSON.stringify(sum),
  })

  it("decodes keys and sums; the count of a group is not capped", async () => {
    expect(
      await answer(byStatus, [
        group({ status_col: "open" }, "10001", {
          big_col: "18446744073709551617",
          amount_col: "1.50",
        }),
        group({ status_col: null }, "1", { big_col: null, amount_col: null }),
      ])
    ).toEqual({
      groups: [
        {
          key: { status: "Open" },
          count: 10_001,
          sum: { big: 18446744073709551617n, amount: "1.50" },
        },
        {
          key: { status: null },
          count: 1,
          sum: { big: null, amount: null },
        },
      ],
    })
  })

  it("decodes the total of an empty set without sums", async () => {
    expect(await answer({ groupBy: [] }, [{ key: "{}", n: "0" }])).toEqual({
      groups: [{ key: {}, count: 0 }],
    })
  })

  it.each<[string, Record<string, unknown>, string]>([
    [
      "an unknown enumeration label",
      group({ status_col: "archived" }, "1", { big_col: "1", amount_col: "1" }),
      "malformed wire value in status_col",
    ],
    [
      "a NaN sum",
      group({ status_col: "open" }, "1", { big_col: "1", amount_col: "NaN" }),
      "malformed wire value in amount_col",
    ],
    [
      "a count that is not an integer",
      group({ status_col: "open" }, null, { big_col: "1", amount_col: "1" }),
      "command.internal",
    ],
    [
      "a missing key column",
      group({}, "1", { big_col: "1", amount_col: "1" }),
      "malformed wire value in status_col",
    ],
  ])("throws on %s", async (_, row, message) => {
    await expect(answer(byStatus, [row])).rejects.toThrow(message)
  })

  it("1 000 groups pass whole, one more is too-many-groups", async () => {
    const rows = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        key: JSON.stringify({ code_col: `c${i}` }),
        n: "1",
      }))
    const query = { groupBy: by("code") }
    const full = (await answer(query, rows(1000))) as { groups: unknown[] }
    expect(full.groups).toHaveLength(1000)
    expect(await answer(query, rows(1001))).toEqual(
      refusal("groupBy", "too-many-groups")
    )
  })
})

describe("a page in passes", () => {
  const PAGED = { kind: "Catalog" as const, name: "Paged" }
  const paged = runtimeObjectSchema.parse({
    ...sample,
    id: "00000000-0000-4000-8000-000000000019",
    name: "Paged",
    table: { schema: "public", name: "paged" },
    attributes: [
      attributeOf("code"),
      { ...attributeOf("count"), castType: "integer" },
      { ...attributeOf("small"), notNull: true },
      attributeOf("status"),
    ],
  })
  const pagedCatalog = runtimeCatalogSchema.parse({
    ...catalog,
    objects: [paged],
  })
  const EPOCH = "a".repeat(64)
  const known = { epoch: EPOCH, keys: [OTHER], versions: ["3"] }
  const last = [
    { attribute: "count", direction: "desc", nulls: "last" },
    { attribute: "ref", direction: "desc" },
  ]
  const first = [
    { attribute: "count", direction: "asc", nulls: "first" },
    { attribute: "ref", direction: "asc" },
  ]
  const prepare = (query: object, withKnown?: unknown) =>
    prepareRead(pagedCatalog, { object: PAGED, limit: 3, ...query }, withKnown)
  const planOf = (query: object, withKnown?: unknown) => {
    const prepared = prepare(query, withKnown)
    if ("error" in prepared) throw new Error(JSON.stringify(prepared.error))
    return prepared
  }
  const rowOf = (n: number) => ({
    row: JSON.stringify({
      id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
      version: n,
    }),
  })
  /** Виконує сторінку проходами: відповіді по черзі, оператори — без проєкції. */
  async function run(query: object, answers: number[][], inPasses = true) {
    const { object: target, plan } = planOf(query)
    const calls: { tail: string; params: unknown[] }[] = []
    const result = await executeRead(
      target,
      plan,
      ({ text, params }) => {
        calls.push({ tail: text.split('"public"."paged" t')[1]!, params })
        return Promise.resolve((answers.shift() ?? []).map(rowOf))
      },
      null,
      inPasses
    )
    if (!("rows" in result)) throw new Error("not rows")
    return {
      calls,
      versions: result.rows.map((r) => (r as { version: number }).version),
    }
  }
  const VALUES = ` WHERE NOT (t."count_col" IS NULL)`
  const NULLS = ` WHERE t."count_col" IS NULL`
  const DOWN = ` ORDER BY t."count_col" DESC, t."id" DESC LIMIT $1`
  const UP = ` ORDER BY t."count_col", t."id" LIMIT $1`

  it("reads the values, then the empty ones for the rest of the page", async () => {
    expect(await run({ orderBy: last }, [[7, 5], [9]])).toEqual({
      calls: [
        { tail: VALUES + DOWN, params: ["3"] },
        { tail: NULLS + DOWN, params: ["1"] },
      ],
      versions: [7, 5, 9],
    })
  })

  it("reads the empty ones first in the mirrored order", async () => {
    expect(await run({ orderBy: first }, [[9], [5, 7]])).toEqual({
      calls: [
        { tail: NULLS + UP, params: ["3"] },
        { tail: VALUES + UP, params: ["2"] },
      ],
      versions: [9, 5, 7],
    })
  })

  it("sends no second statement when the first fills the page", async () => {
    const { calls, versions } = await run({ orderBy: last }, [[7, 5, 3], [9]])
    expect(calls).toHaveLength(1)
    expect(versions).toEqual([7, 5, 3])
  })

  it("narrows the condition of each pass and keeps its parameters apart", async () => {
    const where = {
      and: [
        { attribute: "code", op: "eq", value: "A" },
        {
          or: [
            { attribute: "count", op: "lt", value: 5 },
            { attribute: "count", op: "isNull" },
          ],
        },
      ],
    }
    const order = ` ORDER BY t."count_col" DESC, t."id" DESC LIMIT`
    expect((await run({ orderBy: last, where }, [[4], []])).calls).toEqual([
      {
        tail: ` WHERE ((t."code_col" = $1::text AND t."count_col" < $2::integer) AND NOT (t."count_col" IS NULL))${order} $3`,
        params: ["A", "5", "3"],
      },
      {
        tail: ` WHERE (t."code_col" = $1::text AND t."count_col" IS NULL)${order} $2`,
        params: ["A", "2"],
      },
    ])
  })

  it.each<[string, object, string[]]>([
    [
      "only values can match",
      { not: { attribute: "count", op: "gt", value: 5 } },
      [
        ` WHERE (NOT (t."count_col" > $1::integer) AND NOT (t."count_col" IS NULL)) ORDER BY t."count_col" DESC, t."id" DESC LIMIT $2`,
      ],
    ],
    [
      "only empty ones can match",
      { attribute: "count", op: "isNull" },
      [NULLS + DOWN],
    ],
    [
      "nothing can match",
      {
        and: [
          { attribute: "count", op: "isNull" },
          { attribute: "count", op: "eq", value: 1 },
        ],
      },
      [],
    ],
  ])(
    "a pass that can hold no row sends nothing: %s",
    async (_, where, tails) => {
      const { calls } = await run({ orderBy: last, where }, [])
      expect(calls.map((c) => c.tail)).toEqual(tails)
    }
  )

  it("stays one statement unless the caller asks for passes", async () => {
    expect(await run({ orderBy: last }, [[7, 5], [9]], false)).toEqual({
      calls: [
        {
          tail: ` ORDER BY t."count_col" DESC NULLS LAST, t."id" DESC LIMIT $1`,
          params: ["3"],
        },
      ],
      versions: [7, 5],
    })
  })

  const key = (direction: string) => ({ attribute: "ref", direction })
  it.each<[string, object]>([
    ["the default order", {}],
    [
      "a field that is never empty",
      { orderBy: [{ ...last[0], attribute: "small" }, key("desc")] },
    ],
    [
      "an enumeration",
      { orderBy: [{ ...last[0], attribute: "status" }, key("desc")] },
    ],
    [
      "the place the index gives, desc",
      { orderBy: [{ ...last[0], nulls: "first" }, key("desc")] },
    ],
    [
      "the place the index gives, asc",
      { orderBy: [{ ...first[0], nulls: "last" }, key("asc")] },
    ],
    [
      "no named place",
      { orderBy: [{ attribute: "count", direction: "desc" }, key("desc")] },
    ],
    ["the key not named", { orderBy: [last[0]] }],
    ["the key in the other direction", { orderBy: [last[0], key("asc")] }],
    [
      "two fields",
      {
        orderBy: [
          last[0],
          { attribute: "code", direction: "desc" },
          key("desc"),
        ],
      },
    ],
    ["an offset", { orderBy: last, offset: 0 }],
  ])("has no passes: %s", (_, query) => {
    expect(planOf(query).plan.passes).toBeUndefined()
  })

  it("refuses by the whole condition, also in a part a pass drops", () => {
    expect(
      prepare({
        orderBy: last,
        where: {
          and: [
            { attribute: "count", op: "isNull" },
            {
              or: [
                { attribute: "count", op: "isNull" },
                { attribute: "code", op: "eq", value: null },
              ],
            },
          ],
        },
      })
    ).toMatchObject({
      error: {
        code: "command.invalid",
        path: "where.and.1.or.1.value",
        reason: "use-isNull",
      },
    })
  })

  it("renders known in every pass, its arrays after the limit", () => {
    const { passes } = planOf({ orderBy: last }, known).plan
    const statements = passes!.plans.map((pass) => renderKnown(pass(2), EPOCH))
    expect(statements.map((s) => s.params)).toEqual([
      ["2", `{${OTHER}}`, "{3}"],
      ["2", `{${OTHER}}`, "{3}"],
    ])
    for (const { text } of statements) {
      expect(text).toContain("unnest($2::uuid[], $3::bigint[])")
      expect(text).toMatch(/ LIMIT \$1$/)
    }
  })

  it("reads an include target once, over the rows of both passes", async () => {
    const R1 = "77777777-7777-4777-8777-777777777777"
    const R2 = "88888888-8888-4888-8888-888888888888"
    const prepared = prepareRead(catalog, {
      object: LINK,
      include: ["region"],
      orderBy: [
        { attribute: "code", direction: "desc", nulls: "last" },
        key("desc"),
      ],
      limit: 5,
    })
    if ("error" in prepared) throw new Error(JSON.stringify(prepared.error))
    const answers = [R1, R2].map((region_id) => [
      { row: JSON.stringify({ id: ID, version: 1, region_id }) },
    ])
    const calls: [string, unknown[]][] = []
    await executeRead(
      prepared.object,
      prepared.plan,
      ({ params }, target) => {
        calls.push([target.name, params])
        return Promise.resolve(answers.shift() ?? [])
      },
      null,
      true
    )
    expect(calls).toEqual([
      ["Link", ["5"]],
      ["Link", ["4"]],
      ["Region", [R1, R2]],
    ])
  })
})
