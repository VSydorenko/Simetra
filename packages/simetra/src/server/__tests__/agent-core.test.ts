import {
  CommandFailure,
  type Batch,
  runtimeCatalogSchema,
  type RuntimeCatalog,
  type ServerReadQuery,
  type SessionClaims,
} from "simetra/model"
import { buildRuntimeCatalog, compile } from "simetra/compiler"
import { beforeAll, describe, expect, it } from "vitest"
import { kitchenSink } from "../../compiler/__tests__/fixtures/kitchen-sink"
import {
  AgentUnknownObject,
  AgentWriteRefused,
  agentWriteRefusal,
  createAgentCore,
  toJson,
  type AgentAttributeDescription,
  type AgentColumnDescription,
  type AgentRegisterDescription,
  type AgentRegisterSource,
} from "../agent"
import {
  BRANCH,
  CLIENT,
  ORGANIZATION,
  RIGHTS,
  ROLE_ASSIGNMENT,
  TICKET,
  assign,
  create,
  session,
  setup,
  setupRoots,
} from "./harness"
import { ID, catalog, rootCatalog, sample } from "./fixtures"
import {
  DOC,
  RATES,
  STOCK,
  recordsCatalog,
  registerCatalog,
} from "./register-fixtures"

/** Звіти доводить `agent-report.test.ts`. */
const noReport = () => Promise.reject(new Error("no report is expected"))

const OPTED_IN = { rightsWrite: true }
const NO_RIGHTS = { rightsWrite: false }

const update = (object: typeof CLIENT) =>
  ({
    action: "update",
    object,
    id: ID,
    expectedVersion: 1,
    values: { code: "B" },
  }) as const
const mark = (object: typeof CLIENT) =>
  ({
    action: "markDeletion",
    object,
    id: ID,
    expectedVersion: 1,
    mark: true,
  }) as const
const remove = (object: typeof CLIENT) =>
  ({ action: "delete", object, id: ID, expectedVersion: 1 }) as const

/** Ядро над фейковою базою: `calls` — усе, що дійшло до бази. */
async function core(
  permissions?: { rightsWrite?: boolean },
  cat: RuntimeCatalog = catalog
) {
  const env = await setup(undefined, { catalog: cat })
  return {
    ...env,
    core: createAgentCore({ runtime: env.runtime, permissions }),
  }
}

describe("agentWriteRefusal", () => {
  // І-F3-1: запис у довідник прав без дозволу — відмова до бази.
  it.each([
    ["create ролі", { action: "create", object: RIGHTS, id: ID, values: {} }],
    ["update ролі", update(RIGHTS)],
    ["markDeletion ролі", mark(RIGHTS)],
    ["create призначення", assign(ID)],
    ["update призначення", update(ROLE_ASSIGNMENT)],
    ["markDeletion призначення", mark(ROLE_ASSIGNMENT)],
    ["delete призначення", remove(ROLE_ASSIGNMENT)],
  ] as [string, Batch[number]][])("відмовляє: %s", (_, op) => {
    const refusal = agentWriteRefusal(catalog, [op], NO_RIGHTS)
    expect(refusal).toEqual({ object: op.object })
  })

  it("з дозволом пропускає запис прав", () => {
    expect(
      agentWriteRefusal(catalog, [update(RIGHTS), assign(ID)], OPTED_IN)
    ).toBeUndefined()
  })

  it("пропускає звичайний об'єкт і об'єкт поза каталогом", () => {
    expect(
      agentWriteRefusal(
        catalog,
        [update(TICKET), update({ kind: "Catalog", name: "Ghost" })],
        NO_RIGHTS
      )
    ).toBeUndefined()
  })

  // І-F3-2: пакет — одна транзакція, перевіряється кожна операція.
  it("бачить довідник прав не в першій операції пакета", () => {
    expect(
      agentWriteRefusal(catalog, [update(TICKET), update(RIGHTS)], NO_RIGHTS)
    ).toEqual({ object: RIGHTS })
    expect(
      agentWriteRefusal(
        catalog,
        [update(TICKET), update(CLIENT), mark(ROLE_ASSIGNMENT)],
        NO_RIGHTS
      )
    ).toEqual({ object: ROLE_ASSIGNMENT })
  })

  // І-F3-3: корінь із творцем змінює права, корінь без творця — ні.
  it("відмовляє create кореня з творцем, але не корінь без творця", () => {
    const withCreator = {
      action: "create",
      object: ORGANIZATION,
      values: { code: "A" },
    } as const
    const without = { ...withCreator, object: BRANCH }
    expect(agentWriteRefusal(rootCatalog, [withCreator], NO_RIGHTS)).toEqual({
      object: ORGANIZATION,
    })
    expect(agentWriteRefusal(rootCatalog, [without], NO_RIGHTS)).toBeUndefined()
    expect(
      agentWriteRefusal(rootCatalog, [withCreator], OPTED_IN)
    ).toBeUndefined()
  })

  it("update кореня з творцем права не змінює", () => {
    expect(
      agentWriteRefusal(rootCatalog, [update(ORGANIZATION)], NO_RIGHTS)
    ).toBeUndefined()
  })
})

describe("agent core execute", () => {
  it.each([
    ["create ролі", { action: "create", object: RIGHTS, id: ID, values: {} }],
    ["update ролі", update(RIGHTS)],
    ["markDeletion призначення", mark(ROLE_ASSIGNMENT)],
    ["delete призначення", remove(ROLE_ASSIGNMENT)],
  ] as [string, Batch[number]][])(
    "без дозволу відмовляє до бази: %s",
    async (_, op) => {
      const { core: c, db } = await core()
      const error = await c.execute(session, [op]).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(AgentWriteRefused)
      expect((error as AgentWriteRefused).object).toEqual(op.object)
      expect(db.calls).toEqual([])
    }
  )

  it("відмовляє пакет «звичайний об'єкт, потім довідник прав» до бази", async () => {
    const { core: c, db } = await core()
    await expect(
      c.execute(session, [update(TICKET), update(RIGHTS)])
    ).rejects.toBeInstanceOf(AgentWriteRefused)
    expect(db.calls).toEqual([])
  })

  it("create кореня з творцем без дозволу відмовляє до бази", async () => {
    const env = await setupRoots(undefined, {})
    const c = createAgentCore({ runtime: env.runtime })
    await expect(
      c.execute(session, [
        { action: "create", object: ORGANIZATION, values: { code: "A" } },
      ])
    ).rejects.toBeInstanceOf(AgentWriteRefused)
    expect(env.db.calls).toEqual([])
  })

  it("з дозволом доходить до бази й повертає JSON без bigint", async () => {
    const { core: c, db } = await core({ rightsWrite: true })
    const result = (await c.execute(session, [
      { action: "create", object: RIGHTS, id: ID, values: { code: "R" } },
    ])) as { operations: unknown[] }
    expect(db.calls.length).toBeGreaterThan(0)
    expect(result.operations).toHaveLength(1)
    expect(() => JSON.stringify(result)).not.toThrow()
  })

  it("звичайний пакет проходить без дозволу прав", async () => {
    const { core: c, db } = await core()
    await c.execute(session, [create])
    expect(db.calls.length).toBeGreaterThan(0)
  })
})

describe("agent core read", () => {
  it("помилка читання лишається CommandFailure", async () => {
    const { core: c } = await core()
    const anonymous = { ...session, sub: "" } as SessionClaims
    const error = await c
      .read(anonymous, {
        object: { kind: "Catalog", name: "Ghost" },
        limit: 1,
      })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CommandFailure)
  })

  // Форма регістра йде тим самим входом серверного читання, що й
  // форма об'єкта, — будівником T3 під правами користувача; bigint — текстом.
  it("a register form reaches the T3 builder and returns its rows in JSON form", async () => {
    const env = await setup(
      (text) =>
        text.includes('"public"."stock_balance"(')
          ? {
              rows: [
                {
                  row: JSON.stringify({
                    org_id: ID,
                    item_id: ID,
                    qty: "9007199254740993",
                  }),
                },
              ],
            }
          : undefined,
      { catalog: registerCatalog }
    )
    const result = await createAgentCore({ runtime: env.runtime }).read(
      session,
      { register: STOCK, source: { virtualTable: "balance" }, limit: 5 }
    )
    expect(result).toEqual({
      rows: [{ org: ID, item: ID, quantity: "9007199254740993" }],
    })
    expect(
      env.db.calls.some(
        (c) => "text" in c && c.text.includes('"public"."stock_balance"(')
      )
    ).toBe(true)
  })
})

describe("toJson", () => {
  it("bigint — десятковий рядок на будь-якій глибині", () => {
    expect(toJson({ a: [1n, { b: 2n }], c: 3, d: null })).toEqual({
      a: ["1", { b: "2" }],
      c: 3,
      d: null,
    })
  })
})

describe("agent core describe", () => {
  it("перелічує всі об'єкти каталогу з дієсловами й операціями", async () => {
    const { core: c } = await core()
    const { objects } = c.describe() as {
      objects: {
        object: { name: string }
        verbs: string[]
        operations: string[]
      }[]
    }
    expect(objects.map((o) => o.object.name)).toEqual(
      catalog.objects.map((o) => o.name)
    )
    const client = objects.find((o) => o.object.name === "Client")!
    expect(client.verbs).toEqual(["write", "remove"])
    expect(client.operations).toEqual([
      "create",
      "update",
      "markDeletion",
      "delete",
    ])
    // Без `delete` дієслово `remove` лишається завдяки `markDeletion`
    const role = objects.find((o) => o.object.name === "RightsRole")!
    expect(role.operations).toEqual(["create", "update", "markDeletion"])
    expect(role.verbs).toEqual(["write", "remove"])
  })

  // #673: дію пропонує лише об'єкт, чия операція є в каталозі рантайму.
  it("post показує лише документ, що проводиться", async () => {
    const { core: c } = await core(undefined, registerCatalog)
    const entries = c.describe().objects
    const operations = (name: string) =>
      entries.find((o) => o.object.name === name)!.operations
    expect(operations("Doc")).toContain("post")
    expect(operations("Client")).not.toContain("post")
    expect(c.describe(DOC).operations).toContain("post")
  })

  it("описує об'єкт явним переліком полів без внутрішніх фактів", async () => {
    const { core: c } = await core()
    const d = c.describe(CLIENT)
    expect(Object.keys(d).sort()).toEqual(
      [
        "attributes",
        "key",
        "kindLabel",
        "object",
        "operations",
        "tabularSections",
        "verbs",
      ].sort()
    )
    expect(d.object).toEqual(CLIENT)
    const code = d.attributes.find((a) => a.name === "code")!
    expect(code).toEqual({
      name: "code",
      type: "String",
      required: false,
      maxLength: 10,
      insert: true,
      update: true,
    })
    // Фізика й внутрішній контракт не виходять назовні
    const text = JSON.stringify(d)
    for (const secret of ["pgType", "castType", "constraints", "function"])
      expect(text).not.toContain(secret)
  })

  it("невідомий об'єкт — AgentUnknownObject з об'єктом", async () => {
    const { core: c } = await core()
    const ghost = { kind: "Catalog", name: "Ghost" } as const
    expect(() => c.describe(ghost)).toThrow(AgentUnknownObject)
    try {
      c.describe(ghost)
    } catch (e) {
      expect((e as AgentUnknownObject).object).toEqual(ghost)
    }
  })

  it("describe не торкається бази", async () => {
    const { core: c, db } = await core()
    c.describe()
    c.describe(CLIENT)
    expect(db.calls).toEqual([])
  })
})

describe("agent core JSON values", () => {
  // Понад 2^53: `Number` її не вмістить, тож лише рядок зберігає значення.
  const BIG = 9007199254740993n
  const stub = () =>
    createAgentCore({
      permissions: OPTED_IN,
      runtime: {
        catalog,
        read: async () => ({ rows: [{ big: BIG, bigs: [BIG, 1n] }] }),
        report: noReport,
        run: async () => ({
          operations: [
            { row: { big: BIG }, previousVersion: null, writtenVersion: 1 },
          ],
          changes: [],
          epoch: "e",
        }),
      },
    })

  it("read віддає bigint точним десятковим рядком", async () => {
    expect(await stub().read(session, { object: CLIENT, id: ID })).toEqual({
      rows: [{ big: "9007199254740993", bigs: ["9007199254740993", "1"] }],
    })
  })

  it("execute віддає bigint точним десятковим рядком", async () => {
    expect(await stub().execute(session, [create])).toEqual({
      operations: [
        {
          row: { big: "9007199254740993" },
          previousVersion: null,
          writtenVersion: 1,
        },
      ],
      changes: [],
      epoch: "e",
    })
  })

  // `run` повернув значення — запис стоїть; виняток перетворення —
  // `applied`, без тексту винятку.
  it("виняток після run — command.internal з fate applied", async () => {
    const c = createAgentCore({
      runtime: {
        catalog,
        read: async () => ({ rows: [] }),
        report: noReport,
        run: async () => ({
          operations: [
            {
              row: {
                get big(): never {
                  throw new Error("boom secret")
                },
              },
              previousVersion: null,
              writtenVersion: 1,
            },
          ],
          changes: [],
          epoch: "e",
        }),
      },
    })
    const error = await c.execute(session, [create]).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CommandFailure)
    expect((error as CommandFailure).error).toEqual({
      code: "command.internal",
      fate: "applied",
    })
  })
})

describe("agent core describe allow-list", () => {
  const labelled = runtimeCatalogSchema.parse({
    ...catalog,
    objects: [
      {
        ...sample,
        title: { en: "Sample" },
        description: { en: "A sample" },
        attributes: [
          ...sample.attributes,
          {
            ...sample.attributes[0]!,
            name: "stage",
            type: "Ref",
            enumValues: [
              { name: "Won", label: "won", title: { en: "Won" }, tone: "info" },
            ],
          },
        ],
        tabularSections: [
          {
            ...sample.tabularSections[0],
            title: { en: "Lines" },
            // Ознака екрана: агент її не бачить.
            attributes: sample.tabularSections[0]!.attributes.map((a) => ({
              ...a,
              type: "Integer",
              total: true,
            })),
          },
        ],
      },
    ],
  })
  const labelledCore = () =>
    createAgentCore({
      runtime: {
        catalog: labelled,
        read: async () => ({ rows: [] }),
        report: noReport,
        run: async () => ({
          operations: [],
          changes: [],
          epoch: "e",
        }),
      },
    })

  it("рядок переліку має рівно свої поля", () => {
    const [entry] = labelledCore().describe().objects
    expect(Object.keys(entry!).sort()).toEqual([
      "description",
      "object",
      "operations",
      "title",
      "verbs",
    ])
  })

  it("значення переліку — ім'я, мітка й назва, без тону", () => {
    const d = labelledCore().describe({ kind: "Catalog", name: "Sample" })
    expect(d.attributes.find((a) => a.name === "stage")!.enumValues).toEqual([
      { name: "Won", label: "won", title: { en: "Won" } },
    ])
  })

  it("умова вибору йде в опис реквізиту", () => {
    const choice = [
      { attribute: "owner", from: "client", header: true as const },
    ]
    const [object, ...rest] = labelled.objects
    const [attribute, ...others] = object!.attributes
    const core = createAgentCore({
      runtime: {
        catalog: {
          ...labelled,
          objects: [
            { ...object!, attributes: [{ ...attribute!, choice }, ...others] },
            ...rest,
          ],
        },
        read: async () => ({ rows: [] }),
        report: noReport,
        run: async () => ({ operations: [], changes: [], epoch: "e" }),
      },
    })
    const { attributes } = core.describe({
      kind: object!.kind,
      name: object!.name,
    })
    expect(attributes[0]!.choice).toEqual(choice)
    expect(attributes.slice(1).some((a) => "choice" in a)).toBe(false)
  })

  it("ТЧ і її реквізит мають рівно свої поля", () => {
    const d = labelledCore().describe({ kind: "Catalog", name: "Sample" })
    const [section] = d.tabularSections
    expect(Object.keys(section!).sort()).toEqual([
      "attributes",
      "name",
      "title",
    ])
    expect(Object.keys(section!.attributes[0]!).sort()).toEqual([
      "insert",
      "name",
      "required",
      "type",
      "update",
    ])
  })
})

describe("agent core describe: limits of an object (#1617)", () => {
  let cat: RuntimeCatalog
  beforeAll(async () => {
    const { model } = await compile(kitchenSink())
    cat = buildRuntimeCatalog(model!)
  })

  const LIMITS = [
    "requiredOnPost",
    "precision",
    "scale",
    "positive",
    "nonNegative",
    "minValue",
    "maxValue",
    "autonumber",
    "autotime",
  ] as const
  /** Обмеження кожного реквізиту, що має хоч одне: зайве поле теж видно. */
  const limitsOf = (attributes: AgentAttributeDescription[]) =>
    Object.fromEntries(
      attributes.flatMap((a) => {
        const own = LIMITS.filter((key) => key in a)
        return own.length === 0
          ? []
          : [[a.name, Object.fromEntries(own.map((key) => [key, a[key]]))]]
      })
    )
  const describeOf = async (kind: "Catalog" | "Document", name: string) =>
    (await core(undefined, cat)).core.describe({ kind, name })

  it("шапка й рядок ТЧ називають обмеження лише там, де їх оголошено", async () => {
    const d = await describeOf("Document", "Sale")
    const declared = (prefix: string) => ({
      [`${prefix}Rating`]: { positive: true, minValue: 1, maxValue: 5 },
      [`${prefix}Note`]: { requiredOnPost: true },
      [`${prefix}Amount`]: {
        precision: 15,
        scale: 2,
        nonNegative: true,
        maxValue: "1000000",
      },
    })
    expect(limitsOf(d.attributes)).toEqual({
      ...declared("sale"),
      date: { autotime: true },
    })
    const goods = d.tabularSections.find((s) => s.name === "goods")!
    expect(limitsOf(goods.attributes)).toEqual({
      qty: { precision: 15, scale: 3 },
      ...declared("goods"),
    })
  })

  // Окремо від `LIMITS`: межу байтів має кожен `Text`, `Json` і масив, також
  // без оголошеної.
  it("межа байтів — оголошена чи типова, а в короткого рядка її немає", async () => {
    const d = await describeOf("Document", "Sale")
    const goods = d.tabularSections.find((s) => s.name === "goods")!
    const bytes = (attributes: AgentAttributeDescription[], name: string) =>
      attributes.find((a) => a.name === name)!.maxBytes
    expect(bytes(d.attributes, "salePayload")).toBe(2048)
    expect(bytes(goods.attributes, "goodsPayload")).toBe(2048)
    expect(bytes(d.attributes, "saleTags")).toBe(65536)
    expect(d.attributes.find((a) => a.name === "saleNote")).not.toHaveProperty(
      "maxBytes"
    )
  })

  it("автоматичний номер — лише за `autonumber`", async () => {
    const receipt = await describeOf("Document", "Receipt")
    expect(limitsOf(receipt.attributes)).toEqual({
      number: { autonumber: true },
      date: { autotime: true },
    })
    // Дату можна не давати, тож агент не сміє вважати її обов'язковою
    expect(receipt.attributes.find((a) => a.name === "date")!.required).toBe(
      false
    )
  })

  // Проводиться кожен документ, тож без `post` — інший вид: той самий
  // обов'язковий реквізит у довіднику при проведенні не питають.
  it("об'єкт без `post` не каже про обов'язкове для проведення", async () => {
    const item = await describeOf("Catalog", "Item")
    expect(item.operations).not.toContain("post")
    expect(limitsOf(item.attributes)).toEqual({
      itemRating: { positive: true, minValue: 1, maxValue: 5 },
      itemAmount: {
        precision: 15,
        scale: 2,
        nonNegative: true,
        maxValue: "1000000",
      },
    })
  })

  it("об'єкт називає поля й режим пошуку, а перелік — ні", async () => {
    expect((await describeOf("Document", "Sale")).search).toEqual({
      fields: ["number"],
      mode: "startsWith",
    })
    expect((await describeOf("Catalog", "Item")).search).toEqual({
      fields: ["code", "description"],
      mode: "contains",
    })
    const { core: c } = await core(undefined, cat)
    for (const entry of c.describe().objects)
      expect(entry).not.toHaveProperty("search")
  })
})

/**
 * Агент, що знає лише відповіді `describe`: назви, форми значень і джерела —
 * з опису, жодної назви каталогу тут немає (`recorder` — параметр зі схеми
 * запиту). Невідома форма значення — виняток.
 */
const MOMENT = "2026-03-01T00:00:00Z"
function valueOf(column: AgentColumnDescription): unknown {
  const [target] = column.allowedTypes ?? []
  if (target !== undefined)
    return { type: `${target.kind}.${target.name}`, id: ID }
  if (column.type === "UUID") return ID
  if (column.type === "Integer") return 1
  throw new Error(`no value for ${column.name}: ${column.type}`)
}
function sourceValue(
  d: AgentRegisterDescription,
  { source, parameters }: AgentRegisterSource
): unknown {
  if (typeof source === "string") return source
  const recorder = d.sources
    .flatMap((s) => s.columns)
    .find((c) => c.name === "recorder")?.allowedTypes?.[0]
  const values: Record<string, unknown> = {
    at: MOMENT,
    recorder: { object: recorder, id: ID },
    inclusive: true,
    from: MOMENT,
    to: null,
  }
  return {
    ...source,
    ...Object.fromEntries(parameters.map((p) => [p, values[p]])),
  }
}
/** Запит джерела з умовою за кожним його виміром і кожним полем ключа. */
function queryOf(
  d: AgentRegisterDescription,
  s: AgentRegisterSource
): ServerReadQuery {
  const dimensions = d.fields
    .filter((f) => f.role === "dimension")
    .map((f) => f.name)
  const named = s.columns.filter((c) => dimensions.includes(c.name))
  const and = [
    ...named,
    ...s.key.map((name) => {
      const column = s.columns.find((c) => c.name === name)
      if (column === undefined) throw new Error(`key ${name} is not a column`)
      return column
    }),
  ].map((c) => ({ attribute: c.name, op: "eq", value: valueOf(c) }))
  return {
    register: d.register,
    source: sourceValue(d, s),
    ...(and.length === 0 ? {} : { where: { and } }),
    limit: 5,
  } as ServerReadQuery
}

describe("agent core describe: registers (#1155)", () => {
  it("an agent that knows no names finds every register and reads every source of it", async () => {
    const env = await setup(
      (text) =>
        text.includes("jsonb_build_object") ? { rows: [] } : undefined,
      { catalog: recordsCatalog }
    )
    const c = createAgentCore({ runtime: env.runtime })
    const found = c.describe().registers
    expect(found.map((r) => r.register.name)).toEqual([
      "Stock",
      "Rates",
      "Banner",
    ])
    const read: string[] = []
    for (const { register } of found) {
      const d = c.describe({ register })
      for (const s of d.sources) {
        expect(await c.read(session, queryOf(d, s))).toEqual({ rows: [] })
        read.push(
          `${register.name}: ${typeof s.source === "string" ? s.source : s.source.virtualTable} by ${s.key.join(", ")}`
        )
      }
    }
    expect(read).toEqual([
      "Stock: movements by recorder, lineNumber",
      "Stock: balance by org, item",
      "Stock: turnovers by org, item",
      "Stock: balanceAndTurnovers by ",
      "Rates: records by org, region",
      "Banner: records by ",
    ])
    // Кожне джерело дійшло до бази власним оператором, а не відмовою.
    const statements = env.db.calls.flatMap((q) =>
      "text" in q && q.text.includes("jsonb_build_object") ? [q.text] : []
    )
    expect(
      statements.map((text) => /FROM "public"\."(\w+)"/.exec(text)?.[1])
    ).toEqual([
      "stock",
      "stock_balance",
      "stock_turnovers",
      "stock_balance_and_turnovers",
      "rates",
      "banner",
    ])
  })

  // Явний перелік полів: функції, таблиці, колонки бази, хеш форми й ознаки
  // запису назовні не виходять.
  it("describes a register by logical names only", async () => {
    const { core: c } = await core(undefined, registerCatalog)
    const org = { name: "org", type: "UUID" }
    const item = { name: "item", type: "UUID" }
    const quantity = { name: "quantity", type: "Numeric" }
    // Рухи пише проведення: жодного поля регістра вхід не приймає.
    const readOnly = { required: false, insert: false, update: false }
    expect(c.describe({ register: STOCK })).toEqual({
      register: STOCK,
      kindLabel: "stock",
      registerType: "Balance",
      fields: [
        { ...item, ...readOnly, role: "dimension" },
        { ...quantity, ...readOnly, role: "resource" },
      ],
      sources: [
        {
          source: "movements",
          parameters: [],
          columns: [
            org,
            { name: "recorder", type: "Ref", allowedTypes: [DOC] },
            { name: "lineNumber", type: "Integer" },
            item,
            quantity,
          ],
          key: ["recorder", "lineNumber"],
        },
        {
          source: { virtualTable: "balance" },
          parameters: ["at", "recorder", "inclusive"],
          columns: [org, item, quantity],
          key: ["org", "item"],
        },
        {
          source: { virtualTable: "turnovers" },
          parameters: ["from", "to"],
          columns: [org, item, quantity],
          key: ["org", "item"],
        },
        {
          source: { virtualTable: "balanceAndTurnovers" },
          parameters: ["from", "to"],
          columns: [quantity],
          key: [],
        },
      ],
    })
  })

  it("a catalog without registers lists none; an unknown register is refused with its name", async () => {
    const { core: c } = await core()
    expect(c.describe().registers).toEqual([])
    const { core: other } = await core(undefined, registerCatalog)
    let thrown: unknown
    try {
      other.describe({ register: RATES })
    } catch (e) {
      thrown = e
    }
    expect(thrown).toBeInstanceOf(AgentUnknownObject)
    expect((thrown as AgentUnknownObject).object).toEqual(RATES)
  })
})
