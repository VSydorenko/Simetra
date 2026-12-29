import {
  HOOK_READ_LIMITS,
  READ_COUNT_CAP,
  SOURCE_PARAMETER_UNKNOWN,
  runtimeCatalogSchema,
} from "simetra/model"
import { describe, expect, it } from "vitest"
import {
  executeLevels,
  executeRead,
  prepareRead,
  prepareRegisterLevels,
  type RegisterLevelsQuery,
} from "../read"
import { ID, OTHER } from "./fixtures"
import {
  DOC,
  LINE,
  ORG,
  ITEM,
  OTHER_DOC,
  RECORDER,
  RATES,
  STOCK,
  rates,
  recordsCatalog,
  registerCatalog,
  stock,
} from "./register-fixtures"

/**
 * План читання регістра (`docs/architecture/registers.md` «Серверне читання»):
 * форма джерела, зв'язані параметри, порядок із ключем джерела, лічильник і
 * сторінка, відмови `command.invalid` з `object` регістра. Рівень unit:
 * доводиться текст оператора й параметри, а не те, що їх виконує база.
 */

const statementOf = (query: unknown, known?: unknown) => {
  const prepared = prepareRead(registerCatalog, query, known)
  if ("error" in prepared) return prepared
  const { statement, result } = prepared.plan
  return { ...statement, result }
}

const ROW =
  `jsonb_build_object('org_id', t."org_id", 'recorder_type', t."recorder_type", ` +
  `'recorder_id', t."recorder_id", 'line_number', t."line_number", ` +
  `'item_id', t."item_id", 'qty', t."qty"::text)::text`
const BALANCE_ROW =
  `jsonb_build_object('org_id', t."org_id", 'item_id', t."item_id", ` +
  `'qty', t."qty"::text)::text`
const MOVEMENTS = `FROM "public"."stock" t`
const COLUMNS =
  `t."org_id", t."recorder_type", t."recorder_id", t."line_number", ` +
  `t."item_id", t."qty"`
const RATES_ROW =
  `jsonb_build_object('org_id', t."org_id", 'region_id', t."region_id", ` +
  `'rate', t."rate"::text)::text`
const RATES_COLUMNS = `t."org_id", t."region_id", t."rate"`
const BALANCE_COLUMNS = `t."org_id", t."item_id", t."qty"`
/**
 * Сторінка: межа, відбір і порядок — усередині над колонками поіменно, JSON —
 * над уже відрізаними рядками. Той самий порядок і зовні: порядку підзапиту
 * Postgres не обіцяє, а DB-тест його втрати не побачить.
 */
const pageText = (
  row: string,
  columns: string,
  from: string,
  order: string,
  limit: string
) =>
  `SELECT ${row} AS row FROM (SELECT ${columns} ${from}${order} ${limit}) t${order}`
const KEY = `t."recorder_type", t."recorder_id", t."line_number"`
const AT = "2026-03-01T00:00:00+02:00"
const invalid = (path: string, reason?: string) => ({
  error: {
    code: "command.invalid",
    path,
    pathKind: "structural",
    ...(reason === undefined ? {} : { reason }),
    object: STOCK,
  },
})

describe("prepareRead: register sources", () => {
  it("a movements page reads the source columns ordered by its key", () => {
    expect(
      statementOf({ register: STOCK, source: "movements", limit: 50 })
    ).toEqual({
      text: pageText(ROW, COLUMNS, MOVEMENTS, ` ORDER BY ${KEY}`, "LIMIT $1"),
      params: ["50"],
      result: "rows",
    })
  })

  it("the movements of one document: eq on the recorder pair, offset bound", () => {
    expect(
      statementOf({
        register: STOCK,
        source: "movements",
        where: {
          attribute: "recorder",
          op: "eq",
          value: { type: "Document.Doc", id: ID },
        },
        offset: 10,
        limit: 5,
      })
    ).toEqual({
      text: pageText(
        ROW,
        COLUMNS,
        `${MOVEMENTS} WHERE (t."recorder_type" = $1::text` +
          ` AND t."recorder_id" = $2::uuid)`,
        ` ORDER BY ${KEY}`,
        "LIMIT $3 OFFSET $4"
      ),
      params: ["doc", ID, "5", "10"],
      result: "rows",
    })
  })

  it("orderBy terms first, then every key column not named, ascending", () => {
    expect(
      statementOf({
        register: STOCK,
        source: "movements",
        orderBy: [
          { attribute: "lineNumber", direction: "desc" },
          { attribute: "quantity", direction: "asc", nulls: "last" },
        ],
        limit: 5,
      })
    ).toMatchObject({
      // Колонки порядку вже є в проєкції: повтор у переліку підзапиту зробив би
      // їх зовні неоднозначними.
      text: pageText(
        ROW,
        COLUMNS,
        MOVEMENTS,
        ` ORDER BY t."line_number" DESC, t."qty" NULLS LAST,` +
          ` t."recorder_type", t."recorder_id"`,
        "LIMIT $1"
      ),
    })
  })

  it("a key column does not count against ORDER_BY_MAX; five other terms do", () => {
    const term = (attribute: string) => ({ attribute, direction: "asc" })
    expect(
      statementOf({
        register: STOCK,
        source: "movements",
        orderBy: [
          "quantity",
          "quantity",
          "quantity",
          "lineNumber",
          "quantity",
        ].map(term),
        limit: 5,
      })
    ).toHaveProperty("text")
    expect(
      statementOf({
        register: STOCK,
        source: "movements",
        orderBy: Array.from({ length: 5 }, () => "quantity").map(term),
        limit: 5,
      })
    ).toEqual(invalid("orderBy"))
  })

  it("orderBy of a UUID, a pair or a column outside the source is refused", () => {
    expect(
      statementOf({
        register: STOCK,
        source: "movements",
        orderBy: [{ attribute: "org", direction: "asc" }],
        limit: 5,
      })
    ).toEqual(invalid("orderBy.0.attribute", "equality-only"))
    expect(
      statementOf({
        register: STOCK,
        source: "movements",
        orderBy: [{ attribute: "recorder", direction: "asc" }],
        limit: 5,
      })
    ).toEqual(invalid("orderBy.0.attribute", "equality-only"))
    expect(
      statementOf({
        register: STOCK,
        source: { virtualTable: "balance" },
        orderBy: [{ attribute: "lineNumber", direction: "asc" }],
        limit: 5,
      })
    ).toEqual(invalid("orderBy.0.attribute"))
  })

  it("a count caps at READ_COUNT_CAP + 1 inside", () => {
    expect(
      statementOf({
        register: STOCK,
        source: "movements",
        where: { attribute: "item", op: "eq", value: OTHER },
        count: true,
      })
    ).toEqual({
      text: `SELECT count(*) AS n FROM (SELECT 1 ${MOVEMENTS} WHERE t."item_id" = $1::uuid LIMIT $2) c`,
      params: [OTHER, String(READ_COUNT_CAP + 1)],
      result: "count",
    })
  })

  it("balance at a moment with a recorder: named arguments, kindLabel of the document, inclusive", () => {
    expect(
      statementOf({
        register: STOCK,
        source: {
          virtualTable: "balance",
          at: AT,
          recorder: { object: DOC, id: ID },
          inclusive: true,
        },
        limit: 10,
      })
    ).toEqual({
      text: pageText(
        BALANCE_ROW,
        BALANCE_COLUMNS,
        `FROM "public"."stock_balance"(` +
          `p_at => $1::timestamptz, p_recorder_type => $2::text,` +
          ` p_recorder_id => $3::uuid, p_inclusive => $4::boolean) t`,
        ` ORDER BY t."org_id", t."item_id"`,
        "LIMIT $5"
      ),
      params: [AT, "doc", ID, "true", "10"],
      result: "rows",
    })
  })

  it("balance without parameters: every argument is a bound NULL", () => {
    expect(
      statementOf({
        register: STOCK,
        source: { virtualTable: "balance" },
        count: true,
      })
    ).toEqual({
      text:
        `SELECT count(*) AS n FROM (SELECT 1 FROM "public"."stock_balance"(` +
        `p_at => $1::timestamptz, p_recorder_type => $2::text,` +
        ` p_recorder_id => $3::uuid, p_inclusive => $4::boolean) t LIMIT $5) c`,
      params: [null, null, null, null, String(READ_COUNT_CAP + 1)],
      result: "count",
    })
  })

  it("turnovers with an open bound; a filter on the source columns", () => {
    expect(
      statementOf({
        register: STOCK,
        source: { virtualTable: "turnovers", from: null, to: AT },
        where: { attribute: "quantity", op: "gt", value: "0" },
        limit: 10,
      })
    ).toEqual({
      text: pageText(
        BALANCE_ROW,
        BALANCE_COLUMNS,
        `FROM "public"."stock_turnovers"(` +
          `p_from => $1::timestamptz, p_to => $2::timestamptz) t` +
          ` WHERE t."qty" > $3::numeric`,
        ` ORDER BY t."org_id", t."item_id"`,
        "LIMIT $4"
      ),
      params: [null, AT, "0", "10"],
      result: "rows",
    })
  })

  it("an empty key: no ORDER BY without orderBy; the one column is projected by name", () => {
    expect(
      statementOf({
        register: STOCK,
        source: { virtualTable: "balanceAndTurnovers", from: AT, to: null },
        limit: 10,
      })
    ).toEqual({
      text: pageText(
        `jsonb_build_object('qty', t."qty"::text)::text`,
        `t."qty"`,
        `FROM "public"."stock_balance_and_turnovers"(` +
          `p_from => $1::timestamptz, p_to => $2::timestamptz) t`,
        "",
        "LIMIT $3"
      ),
      params: [AT, null, "10"],
      result: "rows",
    })
  })

  it("recorder of a document that does not post into the register is command.invalid", () => {
    expect(
      statementOf({
        register: STOCK,
        source: {
          virtualTable: "balance",
          at: "2026-03-01T10:00:00Z",
          recorder: { object: OTHER_DOC, id: ID },
        },
        limit: 10,
      })
    ).toEqual(invalid("source.recorder.object"))
    expect(
      statementOf({
        register: STOCK,
        source: {
          virtualTable: "balance",
          at: "2026-03-01T10:00:00Z",
          recorder: { object: { kind: "Document", name: "Missing" }, id: ID },
        },
        limit: 10,
      })
    ).toEqual(invalid("source.recorder.object"))
  })

  it("a virtual table the register does not have is command.invalid", () => {
    const register = {
      ...registerCatalog,
      registers: [
        {
          ...stock,
          virtualTables: stock.virtualTables.filter(
            (t) => t.kind !== "turnovers"
          ),
        },
      ],
    }
    expect(
      prepareRead(register, {
        register: STOCK,
        source: { virtualTable: "turnovers", from: null, to: null },
        limit: 10,
      })
    ).toEqual(invalid("source.virtualTable"))
  })

  // Записи — той самий будівник, що й рухи: різні лише таблиця й ключ.
  const recordsOf = (query: object) => {
    const prepared = prepareRead(recordsCatalog, {
      source: "records",
      ...query,
    })
    return "error" in prepared ? prepared : prepared.plan.statement
  }

  // `at` — значення споживача: у тексті оператора його бути не може.
  it.each<[string, object, string | null]>([
    ["at a moment", { at: AT }, AT],
    ["without a moment", {}, null],
  ])("a slice page %s binds p_at and orders by the key", (_, fields, at) => {
    const sliced = {
      ...recordsCatalog,
      registers: [
        {
          ...rates,
          virtualTables: [
            {
              kind: "sliceLast" as const,
              function: { schema: "public", name: "rates_slice_last" },
              parameters: ["at" as const],
              columns: rates.records!.columns,
              key: ["org_id", "region_id"],
            },
          ],
        },
      ],
    }
    const prepared = prepareRead(sliced, {
      register: RATES,
      source: { virtualTable: "sliceLast", ...fields },
      where: { attribute: "region", op: "in", value: [ID, OTHER] },
      limit: 10,
    })
    if ("error" in prepared) throw new Error(JSON.stringify(prepared.error))
    expect(prepared.plan.statement).toEqual({
      text: pageText(
        RATES_ROW,
        RATES_COLUMNS,
        `FROM "public"."rates_slice_last"(p_at => $1::timestamptz) t ` +
          `WHERE t."region_id" = ANY(ARRAY[$2::uuid, $3::uuid])`,
        ` ORDER BY t."org_id", t."region_id"`,
        "LIMIT $4"
      ),
      params: [at, ID, OTHER, "10"],
    })
  })

  // Схема джерела приймає документ для кожного зрізу, а бере його лише регістр
  // з періодом `Recorder`: мовчки пропущений, він дав би зріз без межі.
  it("a slice whose register does not take a document refuses it", () => {
    const catalog = {
      ...recordsCatalog,
      registers: [
        {
          ...rates,
          virtualTables: [
            {
              kind: "sliceLast" as const,
              function: { schema: "public", name: "rates_slice_last" },
              parameters: ["at" as const],
              columns: rates.records!.columns,
              key: ["org_id", "region_id"],
            },
          ],
        },
      ],
    }
    const recorder = { object: { kind: "Document", name: "Receipt" }, id: ID }
    for (const inclusive of [{}, { inclusive: true }])
      expect(
        prepareRead(catalog, {
          register: RATES,
          source: { virtualTable: "sliceLast", at: AT, recorder, ...inclusive },
          limit: 10,
        })
      ).toEqual({
        error: {
          ...invalid("source.recorder", SOURCE_PARAMETER_UNKNOWN).error,
          object: RATES,
        },
      })
  })

  it("a records page is ordered by the record key; an empty key adds no order", () => {
    expect(
      recordsOf({
        register: RATES,
        where: { attribute: "region", op: "isNull" },
        limit: 5,
      })
    ).toEqual({
      text: pageText(
        RATES_ROW,
        RATES_COLUMNS,
        `FROM "public"."rates" t WHERE t."region_id" IS NULL`,
        ` ORDER BY t."org_id", t."region_id"`,
        "LIMIT $1"
      ),
      params: ["5"],
    })
    expect(
      recordsOf({ register: { ...RATES, name: "Banner" }, limit: 5 })
    ).toEqual({
      text: pageText(
        `jsonb_build_object('rate', t."rate"::text)::text`,
        `t."rate"`,
        `FROM "public"."banner" t`,
        "",
        "LIMIT $1"
      ),
      params: ["5"],
    })
  })

  // Мітки переліку — зв'язані параметри: обидва порядки беруть ті самі, а межа
  // й зсув зв'язані після них.
  it("an order by an enumeration binds its labels once for both orders", () => {
    const graded = {
      ...recordsCatalog,
      registers: [
        {
          ...rates,
          records: {
            ...rates.records!,
            columns: [
              ...rates.records!.columns,
              {
                ...rates.records!.columns[1]!,
                name: "grade",
                column: "grade",
                type: "Ref" as const,
                pgType: "text",
                castType: "text" as const,
                enumValues: [
                  { name: "Low", label: "z_low" },
                  { name: "High", label: "a_high" },
                ],
              },
            ],
          },
        },
      ],
    }
    const prepared = prepareRead(graded, {
      register: RATES,
      source: "records",
      orderBy: [{ attribute: "grade", direction: "desc", nulls: "last" }],
      limit: 5,
      offset: 10,
    })
    if ("error" in prepared) throw new Error(JSON.stringify(prepared.error))
    expect(prepared.plan.statement).toEqual({
      text: pageText(
        RATES_ROW.replace(")::text", `, 'grade', t."grade")::text`),
        `${RATES_COLUMNS}, t."grade"`,
        `FROM "public"."rates" t`,
        ` ORDER BY CASE WHEN t."grade" IS NOT NULL THEN` +
          ` coalesce(array_position(ARRAY[$1::text, $2::text]::text[], t."grade"), 3) END` +
          ` DESC NULLS LAST, t."org_id", t."region_id"`,
        "LIMIT $3 OFFSET $4"
      ),
      params: ["z_low", "a_high", "5", "10"],
    })
  })

  it.each([
    ["records of an accumulation register", STOCK, "records"],
    ["movements of an information register", RATES, "movements"],
  ])("%s are command.invalid at source", (_name, register, source) => {
    expect(recordsOf({ register, source, limit: 5 })).toEqual({
      error: {
        code: "command.invalid",
        path: "source",
        pathKind: "structural",
        object: register,
      },
    })
  })

  it("an unknown register is command.invalid at register, without object", () => {
    expect(
      statementOf({
        register: { kind: "AccumulationRegister", name: "Missing" },
        source: "movements",
        limit: 10,
      })
    ).toEqual({
      error: {
        code: "command.invalid",
        path: "register",
        pathKind: "structural",
      },
    })
  })

  it("a filter on a column outside the source names the register", () => {
    expect(
      statementOf({
        register: STOCK,
        source: { virtualTable: "balance" },
        where: { attribute: "lineNumber", op: "eq", value: 1 },
        limit: 10,
      })
    ).toEqual(invalid("where.attribute"))
  })

  it("known on a register form is refused with known-form", () => {
    expect(
      statementOf(
        { register: STOCK, source: "movements", limit: 10 },
        { epoch: "a".repeat(64), keys: [], versions: [] }
      )
    ).toEqual(invalid("known", "known-form"))
  })

  it("a page takes up to 2 000 rows; one more is refused at limit", () => {
    const page = (limit: number) =>
      statementOf({ register: STOCK, source: "movements", limit })
    expect(page(2_000)).toMatchObject({ params: ["2000"] })
    expect(page(2_001)).toEqual(invalid("limit"))
  })

  it("a schema refusal of a register form names the register", () => {
    expect(
      statementOf({
        register: STOCK,
        source: { virtualTable: "balance", at: "2026-03-01" },
        limit: 10,
      })
    ).toMatchObject({
      error: { code: "command.invalid", path: "source.at", object: STOCK },
    })
  })
})

describe("executeRead: register rows", () => {
  const run = (query: unknown, answer: Record<string, unknown>[]) => {
    const prepared = prepareRead(registerCatalog, query)
    if ("error" in prepared) throw new Error(prepared.error.code)
    const targets: unknown[] = []
    const result = executeRead(
      prepared.object,
      prepared.plan,
      (_statement, target) => {
        targets.push(target)
        return Promise.resolve(answer)
      },
      null
    )
    return { result, targets }
  }

  it("decodes the source columns strictly, by logical names; the phase is the register", async () => {
    const { result, targets } = run(
      { register: STOCK, source: { virtualTable: "balance" }, limit: 10 },
      [
        {
          row: JSON.stringify({
            org_id: OTHER,
            item_id: ID,
            qty: "9007199254740993.1200",
          }),
        },
      ]
    )
    expect(await result).toEqual({
      rows: [{ org: OTHER, item: ID, quantity: "9007199254740993.1200" }],
    })
    expect(targets).toEqual([stock])
  })

  it("a row with a value outside the catalog is an anomaly, not a dropped field", async () => {
    // Мітка виду реєстратора поза ціллю пари: нестрогий декодер мовчки
    // відкинув би поле `recorder`.
    const { result } = run(
      { register: STOCK, source: "movements", limit: 10 },
      [
        {
          row: JSON.stringify({
            org_id: OTHER,
            recorder_type: "unknown",
            recorder_id: ID,
            line_number: 1,
            item_id: ID,
            qty: "1.0000",
          }),
        },
      ]
    )
    await expect(result).rejects.toThrow("recorder_type")
  })

  it("a value of the wrong form is an anomaly", async () => {
    const { result } = run(
      { register: STOCK, source: { virtualTable: "balance" }, limit: 10 },
      [{ row: JSON.stringify({ org_id: OTHER, item_id: ID, qty: 12.5 }) }]
    )
    await expect(result).rejects.toThrow()
  })

  it("a count is capped like an object count", async () => {
    const { result } = run(
      { register: STOCK, source: "movements", count: true },
      [{ n: String(READ_COUNT_CAP + 1) }]
    )
    expect(await result).toEqual({ count: READ_COUNT_CAP, capped: true })
  })
})

describe("groups of a register", () => {
  const by = (...names: string[]) => names.map((attribute) => ({ attribute }))
  const movements = { register: STOCK, source: "movements" }
  const balance = { register: STOCK, source: { virtualTable: "balance" } }
  const BALANCE =
    `FROM "public"."stock_balance"(p_at => $1::timestamptz,` +
    ` p_recorder_type => $2::text, p_recorder_id => $3::uuid,` +
    ` p_inclusive => $4::boolean) t`

  it("groups movements by a pair and a dimension with a filter and sums", () => {
    expect(
      statementOf({
        ...movements,
        where: { attribute: "item", op: "eq", value: OTHER },
        groupBy: by("recorder", "item"),
        sum: ["quantity", "lineNumber"],
      })
    ).toEqual({
      text:
        `SELECT jsonb_build_object('recorder_type', t."recorder_type",` +
        ` 'recorder_id', t."recorder_id", 'item_id', t."item_id")::text AS key,` +
        ` count(*) AS n, jsonb_build_object('qty', sum(t."qty")::text,` +
        ` 'line_number', sum(t."line_number")::text)::text AS sum` +
        ` ${MOVEMENTS} WHERE t."item_id" = $1::uuid` +
        ` GROUP BY t."recorder_id", t."recorder_type", t."item_id" LIMIT $2`,
      params: [OTHER, "1001"],
      result: "groups",
    })
  })

  it("groups a virtual table after its bound arguments and the filter", () => {
    expect(
      statementOf({
        register: STOCK,
        source: {
          virtualTable: "balance",
          at: AT,
          recorder: { object: DOC, id: ID },
          inclusive: true,
        },
        where: { attribute: "quantity", op: "gt", value: "0" },
        groupBy: by("item"),
        sum: ["quantity"],
      })
    ).toEqual({
      text:
        `SELECT jsonb_build_object('item_id', t."item_id")::text AS key,` +
        ` count(*) AS n, jsonb_build_object('qty', sum(t."qty")::text)::text AS sum` +
        ` ${BALANCE} WHERE t."qty" > $5::numeric GROUP BY t."item_id" LIMIT $6`,
      params: [AT, "doc", ID, "true", "0", "1001"],
      result: "groups",
    })
  })

  it.each<[string, object, string, unknown[]]>([
    ["movements", movements, `${MOVEMENTS} LIMIT $1`, ["1001"]],
    [
      "a virtual table",
      balance,
      `${BALANCE} LIMIT $5`,
      [null, null, null, null, "1001"],
    ],
  ])("the total of %s has no GROUP BY", (_, query, tail, params) => {
    expect(statementOf({ ...query, groupBy: [], sum: ["quantity"] })).toEqual({
      text:
        `SELECT '{}' AS key, count(*) AS n,` +
        ` jsonb_build_object('qty', sum(t."qty")::text)::text AS sum ${tail}`,
      params,
      result: "groups",
    })
  })

  it.each<[string, object, string]>([
    [
      "groupBy outside the source",
      { ...balance, groupBy: by("lineNumber") },
      "groupBy.0.attribute",
    ],
    [
      "a sum of a UUID",
      { ...movements, groupBy: [], sum: ["quantity", "item"] },
      "sum.1",
    ],
  ])(
    "refuses %s before the database, naming the register",
    (_, query, path) => {
      expect(statementOf(query)).toEqual(invalid(path))
    }
  )

  it("refuses an attribute no filter can compare: Json in groupBy", () => {
    const withJson = {
      ...registerCatalog,
      registers: [
        {
          ...stock,
          movements: {
            ...stock.movements!,
            columns: stock.movements!.columns.map((c) =>
              c.name === "item" ? { ...c, type: "Json" as const } : c
            ),
          },
        },
      ],
    }
    expect(
      prepareRead(withJson, { ...movements, groupBy: by("item") })
    ).toEqual(invalid("groupBy.0.attribute"))
  })

  it("known is refused with known-form", () => {
    expect(
      statementOf(
        { ...movements, groupBy: [] },
        { epoch: "a".repeat(64), keys: [], versions: [] }
      )
    ).toEqual(invalid("known", "known-form"))
  })

  const run = (query: unknown, rows: Record<string, unknown>[]) => {
    const prepared = prepareRead(registerCatalog, query)
    if ("error" in prepared) throw new Error(prepared.error.code)
    return executeRead(
      prepared.object,
      prepared.plan,
      () => Promise.resolve(rows),
      null
    )
  }
  const recorded = (label: string) => ({
    key: JSON.stringify({ recorder_type: label, recorder_id: ID }),
    n: "10001",
    sum: JSON.stringify({ qty: "9007199254740993.1200" }),
  })
  const byRecorder = {
    ...movements,
    groupBy: by("recorder"),
    sum: ["quantity"],
  }

  it("decodes a pair key, an uncapped count and a numeric sum", async () => {
    expect(await run(byRecorder, [recorded("doc")])).toEqual({
      groups: [
        {
          key: { recorder: { type: "Document.Doc", id: ID } },
          count: 10_001,
          sum: { quantity: "9007199254740993.1200" },
        },
      ],
    })
  })

  it("an unknown recorder label is an anomaly, not a group without its key", async () => {
    await expect(run(byRecorder, [recorded("unknown")])).rejects.toThrow(
      "recorder_type"
    )
  })

  it("1 001 groups are too-many-groups with the register", async () => {
    const rows = Array.from({ length: 1001 }, () => recorded("doc"))
    expect(await run(byRecorder, rows)).toEqual(
      invalid("groupBy", "too-many-groups")
    )
  })

  // Мутація: план груп регістра бере межу мережі й для хука.
  it("a hook asks a register for its own bound of groups", () => {
    const prepared = prepareRead(
      registerCatalog,
      byRecorder,
      undefined,
      HOOK_READ_LIMITS
    )
    if ("error" in prepared) throw new Error("the read was refused")
    expect(prepared.plan.groups?.max).toBe(HOOK_READ_LIMITS.groups)
    expect(prepared.plan.statement.params).toContain("5001")
  })
})

/**
 * План груп із рівнями (`docs/superpowers/specs/2026-12-24-reports-design.md`
 * §5.4 «Один оператор»): форма `GROUPING SETS`, рівень рядка за числом
 * `GROUPING(…)` і межа рядків. Порядок бітів доводить DB-кейс
 * `read-groups.db.test.ts`.
 */
describe("groups of a register with levels", () => {
  const by = (...names: string[]) => names.map((attribute) => ({ attribute }))
  // Рівні стоять над двійником без згортання: таблиця з парою й двома мірами.
  const quantity = stock.virtualTables[0]!.columns.at(-1)!
  const leveled = runtimeCatalogSchema.parse({
    ...registerCatalog,
    registers: [
      {
        ...stock,
        virtualTables: [
          ...stock.virtualTables,
          {
            kind: "turnoversByPeriod",
            function: { schema: "public", name: "stock_by_period" },
            rows: { schema: "public", name: "stock_by_period_rows" },
            parameters: ["from", "to", "periodicity"],
            columns: [ORG, ITEM, RECORDER, quantity, LINE],
            key: ["org_id", "item_id", "recorder_type", "recorder_id"],
          },
        ],
      },
    ],
  })
  const query: RegisterLevelsQuery = {
    register: STOCK,
    source: {
      virtualTable: "turnoversByPeriod",
      from: null,
      to: null,
      periodicity: "recorder",
    },
    where: { attribute: "item", op: "eq", value: OTHER },
    groupBy: by("recorder", "item"),
    sum: ["quantity", "lineNumber"],
    levels: [["recorder", "item"], ["item"], []],
    max: 3,
    fold: { measures: ["quantity", "lineNumber"] },
  }
  const planOf = (extra: Partial<RegisterLevelsQuery> = {}) => {
    const prepared = prepareRegisterLevels(leveled, {
      ...query,
      ...extra,
    })
    if ("error" in prepared) throw new Error(prepared.error.code)
    return prepared
  }
  const run = (
    rows: Record<string, unknown>[],
    extra?: Partial<RegisterLevelsQuery>
  ) => {
    const { object, plan } = planOf(extra)
    return executeLevels(object, plan, () => Promise.resolve(rows))
  }
  const row = (level: string | undefined, key: object, qty: string | null) => ({
    key: JSON.stringify({
      recorder_type: null,
      recorder_id: null,
      item_id: null,
      ...key,
    }),
    n: "2",
    sum: JSON.stringify({ qty, line_number: "9007199254740993" }),
    level,
  })

  it("one statement groups by every level and names the level of a row, a pair by one bit", () => {
    const { text, params } = planOf().plan.statement
    const head =
      `SELECT jsonb_build_object('recorder_type', t."recorder_type",` +
      ` 'recorder_id', t."recorder_id", 'item_id', t."item_id")::text AS key,` +
      ` count(*) AS n, jsonb_build_object('qty', sum(t."qty")::text,` +
      ` 'line_number', sum(t."line_number")::text)::text AS sum,` +
      ` GROUPING(t."recorder_id", t."item_id")::text AS level FROM (`
    expect(text.slice(0, head.length)).toBe(head)
    expect(text).toContain(` WHERE t."item_id" = $4::uuid`)
    const tail =
      `) t GROUP BY GROUPING SETS` +
      ` ((t."recorder_id", t."recorder_type", t."item_id"), (t."item_id"), ())` +
      ` LIMIT $6`
    expect(text.slice(-tail.length)).toBe(tail)
    expect(params).toEqual([null, null, "recorder", OTHER, "4", "4"])
  })

  it("the order of names in a level does not matter: it is a subset, not a list", () => {
    expect(planOf({ levels: [["item", "recorder"]] }).plan.statement).toEqual(
      planOf({ levels: [["recorder", "item"]] }).plan.statement
    )
  })

  it.each([
    ["scopes", [ID, OTHER], `{${ID},${OTHER}}`],
    // Порожній перелік — жодного рядка, а не «без звуження».
    ["no scopes", [], "{}"],
  ])("narrows to %s beside the filter, in one array", (_, ids, value) => {
    const narrow = { column: "org_id", ids }
    const where: RegisterLevelsQuery["where"] = {
      or: [
        { attribute: "item", op: "eq", value: OTHER },
        { attribute: "item", op: "isNull" },
      ],
    }
    const { text, params } = planOf({ narrow, where }).plan.statement
    expect(text).toContain(
      ` WHERE (t."item_id" = $4::uuid OR t."item_id" IS NULL) AND t."org_id" = ANY ($5::uuid[])) t GROUP BY`
    )
    expect(params.slice(3, 5)).toEqual([OTHER, value])
    const alone = planOf({ narrow, where: undefined }).plan.statement
    expect(alone.text).toContain(
      ` WHERE t."org_id" = ANY ($4::uuid[])) t GROUP BY`
    )
    expect(alone.params[3]).toBe(value)
  })

  it("the key of a row holds the attributes of its level: a null there is a value", async () => {
    const pair = { recorder_type: "doc", recorder_id: ID }
    expect(
      await run([
        row("0", pair, "1.50"),
        row("2", {}, "9007199254740993.1200"),
        row("3", {}, null),
      ])
    ).toEqual([
      {
        level: ["recorder", "item"],
        key: { recorder: { type: "Document.Doc", id: ID }, item: null },
        count: 2,
        sum: { quantity: "1.50", lineNumber: "9007199254740993" },
      },
      {
        level: ["item"],
        key: { item: null },
        count: 2,
        sum: {
          quantity: "9007199254740993.1200",
          lineNumber: "9007199254740993",
        },
      },
      {
        level: [],
        key: {},
        count: 2,
        sum: { quantity: null, lineNumber: "9007199254740993" },
      },
    ])
  })

  it.each([["1"], [undefined]])(
    "a row of level %s outside the plan is an anomaly",
    async (level) => {
      await expect(run([row(level, {}, "1")])).rejects.toThrow(
        "read level is not in the plan"
      )
    }
  )

  it("rows of all levels up to the bound are an answer, one more is too-many-groups", async () => {
    const rows = [row("0", {}, "1"), row("2", {}, "1"), row("3", {}, "1")]
    expect(await run(rows)).toHaveLength(3)
    expect(await run([...rows, row("0", { item_id: ID }, "1")])).toEqual(
      invalid("groupBy", "too-many-groups")
    )
  })

  it.each<[string, string[][], string]>([
    [
      "a repeated level",
      [["recorder", "item"], ["item"], ["item"]],
      "repeated",
    ],
    [
      "a level outside groupBy",
      [["recorder", "item"], ["lineNumber"]],
      "outside groupBy",
    ],
    ["an attribute no level has", [["item"], []], "in no level"],
    ["no levels", [], "in no level"],
  ])("%s is a defect of the caller", (_, levels, message) => {
    expect(() => planOf({ levels })).toThrow(message)
  })

  it("refuses a filter like a read, naming the register; an unknown group is a defect of the caller", () => {
    const refused = prepareRegisterLevels(leveled, {
      ...query,
      where: { attribute: "unknown", op: "eq", value: OTHER },
    })
    expect(refused).toMatchObject({
      error: { code: "command.invalid", object: STOCK },
    })
    expect(() =>
      planOf({ groupBy: by("unknown"), levels: [["unknown"]] })
    ).toThrow("unknown attribute")
  })

  it.each([
    ["levels", { levels: query.levels }],
    ["a bound", { max: 3 }],
    ["a narrowing", { narrow: { column: "org_id", ids: [ID] } }],
  ])("a request cannot name %s", (_, extra) => {
    const { register, source, groupBy } = query
    const request = { register, source, groupBy }
    expect(prepareRead(leveled, request)).toHaveProperty("plan")
    expect(prepareRead(leveled, { ...request, ...extra })).toEqual({
      error: { code: "command.invalid" },
    })
  })
})
