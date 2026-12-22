import { describe, expect, it } from "vitest"
import { compile } from "simetra/compiler"
import type { PhysicalSnapshot, PhysicalTable, Project } from "simetra/model"
import { readFiles } from "../stages/files"
import { checkIdentity } from "../stages/identity"
import { buildModel } from "../stages/model"
import { effectiveNumberings } from "../numerators"
import {
  attribute,
  catalog,
  customTable,
  document,
  metaFiles as plainMetaFiles,
  withMovements,
  organization,
  project,
  scopedProject,
  uuid,
} from "./helpers"

/** Реєстратори, названі в `recorderTypes`, пишуть рухи в свої регістри. */
const metaFiles = (entries: Record<string, unknown>) =>
  plainMetaFiles(withMovements(entries))

const PROJECT = "project.meta.json"
const ORG = "catalogs/Organization/Organization.meta.json"
const CP = "catalogs/Counterparty/Counterparty.meta.json"
const CONTRACT = "catalogs/Contract/Contract.meta.json"

const ORG_KIND_ID = uuid(900)

function ref(kind: string, name: string, extra: Record<string, unknown> = {}) {
  return { type: "Ref", ref: { kind, name }, ...extra }
}

/** Проєкт зі стабільним id виду `org`, щоб перевіряти `origin.scopeKindId`. */
function scopedProjectWith(org: Record<string, unknown> = {}) {
  const base = scopedProject()
  const [first, ...rest] = base.scopeKinds
  return {
    ...base,
    scopeKinds: [{ ...first, id: ORG_KIND_ID, ...org }, ...rest],
  }
}

function files(
  entries: Record<string, unknown>,
  projectFile: unknown = scopedProjectWith()
) {
  return metaFiles({
    [PROJECT]: projectFile,
    [ORG]: organization(),
    ...entries,
  })
}

async function compileScoped(
  entries: Record<string, unknown>,
  projectFile?: unknown
): Promise<PhysicalSnapshot> {
  const result = await compile(files(entries, projectFile))
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!.physical
}

/**
 * Лише стадія 3: для моделей, які стадія 4 відкидає, але знімок яких має
 * бути побудований без неможливих FK.
 */
function buildScoped(entries: Record<string, unknown>): PhysicalSnapshot {
  const stage1 = readFiles(files(entries))
  expect(stage1.diagnostics).toEqual([])
  const stage2 = checkIdentity(
    stage1.objects,
    stage1.brokenNames,
    stage1.project,
    stage1.functionsFiles
  )
  return buildModel(
    stage1.objects,
    stage1.project as Project,
    stage2.references,
    effectiveNumberings(stage1.objects, stage2.references)
  ).physical
}

function tableOf(physical: PhysicalSnapshot, name: string): PhysicalTable {
  const table = physical.tables.find((t) => t.name === name)
  expect(table, name).toBeDefined()
  return table!
}

function fkOn(table: PhysicalTable, column: string) {
  return table.foreignKeys.filter((fk) => fk.columns.includes(column))
}

const counterparty = (overrides: Record<string, unknown> = {}) =>
  catalog("Counterparty", { scope: "org", ...overrides })

const contract = (overrides: Record<string, unknown> = {}) =>
  catalog("Contract", {
    scope: "org",
    attributes: [
      attribute("counterparty", {
        physicalName: "counterparty_id",
        ...ref("Catalog", "Counterparty"),
      }),
    ],
    ...overrides,
  })

describe("stage 3: scope", () => {
  it("root has no scope column", async () => {
    const physical = await compileScoped({ [CP]: counterparty() })
    const root = tableOf(physical, "organization")
    expect(root.columns.map((c) => c.name)).not.toContain("org_id")
    // Ключ кореня і є значенням скоупу.
    expect(root.columns[0]).toMatchObject({
      name: "id",
      origin: { standard: "ref", scopeKindId: ORG_KIND_ID },
    })
    expect(root.uniques).toEqual([])
    expect(root.foreignKeys).toEqual([])
  })

  it("scoped catalog", async () => {
    const physical = await compileScoped({ [CP]: counterparty() })
    const cp = tableOf(physical, "counterparty")
    expect(cp.columns.slice(0, 3).map((c) => c.name)).toEqual([
      "id",
      "org_id",
      "code",
    ])
    expect(cp.columns[1]).toEqual({
      name: "org_id",
      type: "uuid",
      notNull: true,
      origin: { scopeKindId: ORG_KIND_ID },
    })
    expect(fkOn(cp, "org_id")).toEqual([
      {
        name: "counterparty_org_id_fkey",
        columns: ["org_id"],
        references: {
          schema: "public",
          table: "organization",
          columns: ["id"],
        },
        onDelete: "restrict",
        onUpdate: "noAction",
        deferrable: "no",
      },
    ])
    // Унікальність коду — у реєстрі номерів, а не в таблиці
    expect(cp.uniques).toEqual([
      {
        name: "counterparty_org_id_id_key",
        columns: ["org_id", "id"],
        nullsNotDistinct: false,
      },
    ])
  })

  it("onRootDelete cascade", async () => {
    const physical = await compileScoped(
      { [CP]: counterparty() },
      scopedProjectWith({ onRootDelete: "cascade" })
    )
    expect(fkOn(tableOf(physical, "counterparty"), "org_id")).toEqual([
      expect.objectContaining({ onDelete: "cascade" }),
    ])
  })

  describe("onRootDelete cascade only for a root of a kind (спека П2 §6)", () => {
    // Каскад від кореня-`CustomTable` чи зовнішнього кореня видаляв би рядки
    // таблиць виду боргом повз Правило 1.
    const TENANT = "custom-tables/Tenant/Tenant.meta.json"
    const withKinds = (
      user: Record<string, unknown>,
      org: Record<string, unknown> = {}
    ) => {
      const base = scopedProjectWith(org)
      return {
        ...base,
        scopeKinds: [base.scopeKinds[0], { ...base.scopeKinds[1], ...user }],
      }
    }
    const tenantRoot = {
      root: { object: { kind: "CustomTable", name: "Tenant" } },
    }
    const rootErrors = async (projectFile: unknown, tenant: boolean) => {
      // Корінь-`CustomTable` оголошує власний вид скоупу, як будь-який корінь.
      const entries = tenant
        ? {
            [TENANT]: customTable("Tenant", {
              scope: "user",
              primaryKey: { columns: ["id"] },
            }),
          }
        : {}
      const result = await compile(files(entries, projectFile))
      return result.diagnostics
        .filter((d) => d.severity === "error")
        .map((d) => [d.code, d.file, d.pointer, d.params])
    }
    const refused = (root: string) => [
      [
        "scope.root-cascade-not-kind",
        PROJECT,
        "/scopeKinds/1/onRootDelete",
        { kind: "user", root },
      ],
    ]
    it.each([
      {
        name: "external root, cascade",
        project: withKinds({ onRootDelete: "cascade" }),
        expected: refused("better_auth.user"),
      },
      {
        name: "custom table root, cascade",
        project: withKinds({ ...tenantRoot, onRootDelete: "cascade" }),
        expected: refused("Tenant"),
      },
      {
        name: "catalog root, cascade",
        project: withKinds({}, { onRootDelete: "cascade" }),
        expected: [],
      },
      {
        name: "external root, restrict",
        project: withKinds({ onRootDelete: "restrict" }),
        expected: [],
      },
      {
        name: "custom table root, restrict",
        project: withKinds({ ...tenantRoot, onRootDelete: "restrict" }),
        expected: [],
      },
    ])("$name", async ({ project, expected }) => {
      const tenant = "object" in (project.scopeKinds[1]!.root as object)
      expect(await rootErrors(project, tenant)).toEqual(expected)
    })
  })

  it("external root", async () => {
    const physical = await compileScoped({
      "catalogs/Draft/Draft.meta.json": catalog("Draft", { scope: "user" }),
    })
    const draft = tableOf(physical, "draft")
    expect(draft.columns[1]).toMatchObject({ name: "user_id", notNull: true })
    expect(fkOn(draft, "user_id")).toEqual([
      expect.objectContaining({
        name: "draft_user_id_fkey",
        columns: ["user_id"],
        references: { schema: "better_auth", table: "user", columns: ["id"] },
        onDelete: "restrict",
      }),
    ])
    expect(draft.uniques.map((u) => u.columns)).toContainEqual([
      "user_id",
      "id",
    ])
  })

  it("tabular section inherits scope", async () => {
    const physical = await compileScoped({
      "documents/Invoice/Invoice.meta.json": document("Invoice", {
        scope: "org",
        tabularSections: [
          {
            id: uuid(901),
            name: "lines",
            physicalName: "invoice_lines",
            attributes: [attribute("qty", { type: "Integer" })],
          },
        ],
      }),
    })
    const invoice = tableOf(physical, "invoice")
    expect(invoice.uniques.map((u) => u.name)).toContain(
      "invoice_org_id_id_key"
    )
    const lines = tableOf(physical, "invoice_lines")
    expect(lines.columns.map((c) => c.name)).toEqual([
      "id",
      "org_id",
      "parent_id",
      "line_number",
      "qty",
    ])
    expect(lines.columns[1]).toMatchObject({
      notNull: true,
      origin: { scopeKindId: ORG_KIND_ID },
    })
    expect(fkOn(lines, "parent_id")).toEqual([
      expect.objectContaining({
        name: "invoice_lines_org_id_parent_id_fkey",
        columns: ["org_id", "parent_id"],
        references: {
          schema: "public",
          table: "invoice",
          columns: ["org_id", "id"],
        },
        onDelete: "cascade",
      }),
    ])
    // Скоуп-колонка рядка ТЧ посилається на корінь, як у будь-якого об'єкта.
    expect(fkOn(lines, "org_id").map((fk) => fk.name)).toEqual([
      "invoice_lines_org_id_fkey",
      "invoice_lines_org_id_parent_id_fkey",
    ])
  })

  it("same-kind reference is composite", async () => {
    const physical = await compileScoped({
      [CP]: counterparty(),
      [CONTRACT]: contract(),
    })
    expect(fkOn(tableOf(physical, "contract"), "counterparty_id")).toEqual([
      {
        name: "contract_org_id_counterparty_id_fkey",
        columns: ["org_id", "counterparty_id"],
        references: {
          schema: "public",
          table: "counterparty",
          columns: ["org_id", "id"],
        },
        onDelete: "noAction",
        onUpdate: "noAction",
        deferrable: "no",
      },
    ])
  })

  it("hierarchy parent is composite", async () => {
    const physical = await compileScoped({
      [CP]: counterparty({ hierarchyType: "ItemsOnly" }),
    })
    expect(fkOn(tableOf(physical, "counterparty"), "parent_id")).toEqual([
      expect.objectContaining({
        name: "counterparty_org_id_parent_id_fkey",
        columns: ["org_id", "parent_id"],
        references: {
          schema: "public",
          table: "counterparty",
          columns: ["org_id", "id"],
        },
        onDelete: "noAction",
      }),
    ])
  })

  it("scoped to global is plain", async () => {
    const physical = await compileScoped({
      "catalogs/Currency/Currency.meta.json": catalog("Currency", {
        scope: "none",
      }),
      [CP]: counterparty({
        attributes: [
          attribute("currency", {
            physicalName: "currency_id",
            ...ref("Catalog", "Currency"),
          }),
        ],
      }),
    })
    const currency = tableOf(physical, "currency")
    expect(currency.columns.map((c) => c.name)).not.toContain("org_id")
    expect(currency.uniques).toEqual([])
    expect(fkOn(tableOf(physical, "counterparty"), "currency_id")).toEqual([
      expect.objectContaining({
        columns: ["currency_id"],
        references: { schema: "public", table: "currency", columns: ["id"] },
      }),
    ])
  })

  it("crossScope is plain", async () => {
    const physical = await compileScoped({
      "catalogs/Draft/Draft.meta.json": catalog("Draft", { scope: "user" }),
      [CP]: counterparty({
        attributes: [
          attribute("draft", {
            physicalName: "draft_id",
            ...ref("Catalog", "Draft", { crossScope: true }),
          }),
        ],
      }),
    })
    expect(fkOn(tableOf(physical, "counterparty"), "draft_id")).toEqual([
      expect.objectContaining({
        columns: ["draft_id"],
        references: { schema: "public", table: "draft", columns: ["id"] },
      }),
    ])
  })

  it("crossScope is plain even within one kind", async () => {
    const physical = await compileScoped({
      [CP]: counterparty(),
      [CONTRACT]: contract({
        attributes: [
          attribute("counterparty", {
            physicalName: "counterparty_id",
            ...ref("Catalog", "Counterparty", { crossScope: true }),
          }),
        ],
      }),
    })
    expect(fkOn(tableOf(physical, "contract"), "counterparty_id")).toEqual([
      expect.objectContaining({ columns: ["counterparty_id"] }),
    ])
  })

  it("reference to custom table is plain", async () => {
    const physical = await compileScoped({
      "custom-tables/Log/Log.meta.json": logTable(),
      [CP]: counterparty({
        attributes: [
          attribute("log", {
            physicalName: "log_id",
            ...ref("CustomTable", "Log"),
          }),
        ],
      }),
    })
    const log = tableOf(physical, "log")
    expect(log.columns.map((c) => c.name)).toEqual(["id", "org_id"])
    expect(log.uniques).toEqual([])
    // Єдиний FK — носій скоупу на корінь (спека П2 §6); складеного ключа до Log нема.
    expect(log.foreignKeys).toEqual([
      expect.objectContaining({ columns: ["org_id"] }),
    ])
    expect(fkOn(tableOf(physical, "counterparty"), "log_id")).toEqual([
      expect.objectContaining({
        columns: ["log_id"],
        references: { schema: "public", table: "log", columns: ["id"] },
      }),
    ])
  })

  it("scoped constant", async () => {
    const physical = await compileScoped({
      [CP]: counterparty(),
      "constants/MainCounterparty/MainCounterparty.meta.json": {
        id: uuid(902),
        kind: "Constant",
        name: "MainCounterparty",
        physicalName: "main_counterparty",
        kindLabel: "main_counterparty",
        scope: "org",
        ...ref("Catalog", "Counterparty"),
      },
    })
    const constant = tableOf(physical, "main_counterparty")
    expect(constant.columns.map((c) => c.name)).toEqual(["org_id", "value"])
    expect(constant.columns[0]).toMatchObject({
      notNull: true,
      origin: { scopeKindId: ORG_KIND_ID },
    })
    expect(constant.primaryKey).toEqual({
      name: "main_counterparty_pkey",
      columns: ["org_id"],
    })
    expect(constant.checks).toEqual([])
    expect(constant.uniques).toEqual([])
    expect(constant.foreignKeys).toEqual([
      expect.objectContaining({
        name: "main_counterparty_org_id_fkey",
        columns: ["org_id"],
        references: {
          schema: "public",
          table: "organization",
          columns: ["id"],
        },
      }),
      expect.objectContaining({
        name: "main_counterparty_org_id_value_fkey",
        columns: ["org_id", "value"],
        references: {
          schema: "public",
          table: "counterparty",
          columns: ["org_id", "id"],
        },
      }),
    ])
  })

  it("scoped constant keeps defaultValue on the value column", async () => {
    const physical = await compileScoped({
      [CP]: counterparty(),
      "constants/Greeting/Greeting.meta.json": {
        id: uuid(904),
        kind: "Constant",
        name: "Greeting",
        physicalName: "greeting",
        kindLabel: "greeting",
        scope: "org",
        type: "String",
        length: 20,
        defaultValue: "it's",
      },
    })
    const value = tableOf(physical, "greeting").columns.find(
      (c) => c.name === "value"
    )
    expect(value?.default).toBe("'it''s'")
  })

  it("scoped constant with crossScope is plain", async () => {
    const physical = await compileScoped({
      [CP]: counterparty(),
      "constants/MainCounterparty/MainCounterparty.meta.json": {
        id: uuid(902),
        kind: "Constant",
        name: "MainCounterparty",
        physicalName: "main_counterparty",
        kindLabel: "main_counterparty",
        scope: "org",
        ...ref("Catalog", "Counterparty", { crossScope: true }),
      },
    })
    expect(
      tableOf(physical, "main_counterparty").foreignKeys.map((fk) => [
        fk.columns,
        fk.references.columns,
      ])
    ).toEqual([
      [["org_id"], ["id"]],
      [["value"], ["id"]],
    ])
  })

  it("register gets scope column only", async () => {
    const physical = await compileScoped({
      [CP]: counterparty(),
      "documents/Sale/Sale.meta.json": document("Sale", { scope: "org" }),
      "accumulation-registers/Stock/Stock.meta.json": {
        id: uuid(903),
        kind: "AccumulationRegister",
        name: "Stock",
        physicalName: "stock",
        kindLabel: "stock",
        scope: "org",
        recorderTypes: [{ kind: "Document", name: "Sale" }],
        dimensions: [
          attribute("counterparty", {
            physicalName: "counterparty_id",
            ...ref("Catalog", "Counterparty"),
          }),
        ],
        resources: [attribute("qty", { type: "Integer" })],
      },
    })
    const stock = tableOf(physical, "stock")
    expect(stock.columns[0]).toMatchObject({
      name: "org_id",
      notNull: true,
      origin: { scopeKindId: ORG_KIND_ID },
    })
    expect(stock.uniques).toEqual([])
    // Пара реєстратора FK не має; FK на шапку документа ставить лише
    // `rec_<мітка>` (`docs/architecture/posting.md` «Інваріант реєстратора»).
    expect(stock.foreignKeys).toEqual([
      expect.objectContaining({
        name: "stock_org_id_counterparty_id_fkey",
        columns: ["org_id", "counterparty_id"],
        references: {
          schema: "public",
          table: "counterparty",
          columns: ["org_id", "id"],
        },
      }),
      expect.objectContaining({
        name: "stock_org_id_fkey",
        columns: ["org_id"],
        references: {
          schema: "public",
          table: "organization",
          columns: ["id"],
        },
      }),
      expect.objectContaining({
        name: "stock_rec_sale_recorder_posted_fkey",
        columns: ["rec_sale", "recorder_posted"],
        references: {
          schema: "public",
          table: "sale",
          columns: ["id", "posted"],
        },
      }),
    ])
  })

  it("physical name collision with scope column", async () => {
    const result = await compile(
      files({
        [CP]: counterparty({
          attributes: [attribute("orgCode", { physicalName: "org_id" })],
        }),
      })
    )
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "physical.column-duplicate",
        file: CP,
        pointer: "/attributes/0/physicalName",
      }),
    ])
  })

  it("root tabular section keeps plain parent key", async () => {
    const physical = await compileScoped({
      [CP]: counterparty(),
      [ORG]: organization({
        tabularSections: [
          {
            id: uuid(904),
            name: "partners",
            physicalName: "organization_partners",
            attributes: [
              attribute("counterparty", {
                physicalName: "counterparty_id",
                ...ref("Catalog", "Counterparty"),
              }),
            ],
          },
        ],
      }),
    })
    const rows = tableOf(physical, "organization_partners")
    expect(rows.columns.map((c) => c.name)).toEqual([
      "id",
      "parent_id",
      "line_number",
      "counterparty_id",
    ])
    // parent_id рядка кореня і є значенням скоупу.
    expect(rows.columns[1]!.origin).toEqual({
      standard: "parent",
      scopeKindId: ORG_KIND_ID,
    })
    expect(rows.foreignKeys).toEqual([
      expect.objectContaining({
        name: "organization_partners_parent_id_counterparty_id_fkey",
        columns: ["parent_id", "counterparty_id"],
        references: {
          schema: "public",
          table: "counterparty",
          columns: ["org_id", "id"],
        },
      }),
      expect.objectContaining({
        name: "organization_partners_parent_id_fkey",
        columns: ["parent_id"],
        references: {
          schema: "public",
          table: "organization",
          columns: ["id"],
        },
        onDelete: "cascade",
      }),
    ])
  })

  it("root reference to own-kind target carries scope in its key", async () => {
    const physical = await compileScoped({
      [CP]: counterparty(),
      [CONTRACT]: contract(),
      "custom-tables/Log/Log.meta.json": logTable(),
      [ORG]: organization({
        attributes: [
          attribute("mainContract", {
            physicalName: "main_contract_id",
            ...ref("Catalog", "Contract"),
          }),
          attribute("log", {
            physicalName: "log_id",
            ...ref("CustomTable", "Log"),
          }),
        ],
      }),
    })
    const root = tableOf(physical, "organization")
    expect(fkOn(root, "main_contract_id")).toEqual([
      {
        name: "organization_id_main_contract_id_fkey",
        columns: ["id", "main_contract_id"],
        references: {
          schema: "public",
          table: "contract",
          columns: ["org_id", "id"],
        },
        onDelete: "noAction",
        onUpdate: "noAction",
        deferrable: "no",
      },
    ])
    expect(fkOn(root, "log_id")).toEqual([
      expect.objectContaining({
        columns: ["log_id"],
        references: { schema: "public", table: "log", columns: ["id"] },
      }),
    ])
  })

  it("reference to a root is plain, even from its own kind", () => {
    // Стадія 4 відкидає посилання на корінь власного виду; стадія 3 все одно
    // будує лише можливий FK — у кореня немає UNIQUE (scope, id).
    const physical = buildScoped({
      [CP]: counterparty({
        attributes: [
          attribute("organization", {
            physicalName: "organization_id",
            ...ref("Catalog", "Organization"),
          }),
        ],
      }),
      [ORG]: organization({ hierarchyType: "ItemsOnly" }),
    })
    expect(fkOn(tableOf(physical, "counterparty"), "organization_id")).toEqual([
      expect.objectContaining({
        columns: ["organization_id"],
        references: {
          schema: "public",
          table: "organization",
          columns: ["id"],
        },
      }),
    ])
    expect(fkOn(tableOf(physical, "organization"), "parent_id")).toEqual([
      expect.objectContaining({
        columns: ["parent_id"],
        references: {
          schema: "public",
          table: "organization",
          columns: ["id"],
        },
      }),
    ])
  })

  it("single-tenant project has no scope columns", async () => {
    const strip = (o: Record<string, unknown>) => {
      const rest = { ...o }
      delete rest.scope
      return rest
    }
    const result = await compile(
      metaFiles({
        [PROJECT]: project(),
        [ORG]: strip(organization()),
        [CP]: strip(counterparty({ hierarchyType: "ItemsOnly" })),
        [CONTRACT]: strip(contract()),
      })
    )
    expect(result.diagnostics).toEqual([])
    const tables = result.model!.physical.tables
    const columns = tables.flatMap((t) => t.columns)
    expect(columns.filter((c) => c.origin.scopeKindId !== undefined)).toEqual(
      []
    )
    expect(columns.map((c) => c.name)).not.toContain("org_id")
    expect(
      tables.flatMap((t) => t.foreignKeys.map((fk) => fk.columns))
    ).toEqual([["counterparty_id"], ["parent_id"]])
  })
})

// Частковий унікальний індекс імені предвизначеного елемента перевіряє
// stage-model.test.ts; тут — лише похідні пошукові індекси.
function indexesOf(table: PhysicalTable) {
  return table.indexes
    .filter((index) => index.where === undefined)
    .map((index) => ({
      name: index.name,
      keys: index.keys.map((key) =>
        "column" in key ? key.column : key.expression
      ),
    }))
}

function uniquesOf(table: PhysicalTable) {
  return table.uniques.map((unique) => unique.columns)
}

const uniqueText = (name: string, physicalName: string) =>
  attribute(name, { physicalName, type: "String", length: 20, unique: true })

describe("stage 3: numbering uniqueness in scope", () => {
  // `docs/architecture/numbering.md` «Лічильник і реєстр номерів»: унікальність
  // номера й коду тримає реєстр номерів, на таблиці шапки в скоупі лишається
  // лише `UNIQUE (org_id, id)` складених FK (і `UNIQUE (id, posted)` документа
  // — ціль FK рухів)
  it.each([
    [
      "document",
      "invoice",
      {
        "documents/Invoice/Invoice.meta.json": document("Invoice", {
          scope: "org",
        }),
      },
    ],
    ["catalog", "counterparty", { [CP]: counterparty() }],
  ])(
    "scoped %s has no unique over its number or code",
    async (_, table, entries) => {
      const physical = await compileScoped(entries)
      expect(uniquesOf(tableOf(physical, table))).toEqual(
        table === "invoice"
          ? // Документ ще й `UNIQUE (id, posted)` — ціль FK рухів (проведення «Інваріант реєстратора»).
            [
              ["id", "posted"],
              ["org_id", "id"],
            ]
          : [["org_id", "id"]]
      )
    }
  )
})

describe("stage 3: scope indexes", () => {
  it("scoped catalog indexes its code within the scope, whatever the unique flag of the numerator", async () => {
    const physical = await compileScoped({ [CP]: counterparty() })
    // `org_id` покриває UNIQUE (org_id, id); код унікальний у реєстрі номерів,
    // а на таблиці має пошуковий індекс у межах скоупу, як і найменування.
    expect(indexesOf(tableOf(physical, "counterparty"))).toEqual([
      {
        name: "counterparty_description_search_idx",
        keys: ["description_search"],
      },
      {
        name: "counterparty_org_id_code_id_idx",
        keys: ["org_id", "code", "id"],
      },
      {
        name: "counterparty_org_id_description_id_idx",
        keys: ["org_id", "description", "id"],
      },
    ])
  })

  it("scoped catalog with a non-unique code indexes code within the scope", async () => {
    const physical = await compileScoped({
      [CP]: counterparty({ numbering: { unique: false } }),
    })
    expect(indexesOf(tableOf(physical, "counterparty"))).toEqual([
      {
        name: "counterparty_description_search_idx",
        keys: ["description_search"],
      },
      {
        name: "counterparty_org_id_code_id_idx",
        keys: ["org_id", "code", "id"],
      },
      {
        name: "counterparty_org_id_description_id_idx",
        keys: ["org_id", "description", "id"],
      },
    ])
  })

  it("scoped document indexes date within the scope; number has no index of its own", async () => {
    const physical = await compileScoped({
      "documents/Invoice/Invoice.meta.json": document("Invoice", {
        scope: "org",
      }),
    })
    expect(indexesOf(tableOf(physical, "invoice"))).toEqual([
      { name: "invoice_number_search_idx", keys: ["number_search"] },
      {
        name: "invoice_org_id_date_id_idx",
        keys: ["org_id", "date", "id"],
      },
    ])
  })

  it("indexed attribute of a scoped object leads with the scope column", async () => {
    const rank = () => attribute("rank", { type: "Integer", indexed: true })
    const physical = await compileScoped({
      [CP]: counterparty({ attributes: [rank()] }),
      "catalogs/Currency/Currency.meta.json": catalog("Currency", {
        scope: "none",
        attributes: [rank()],
      }),
    })
    expect(indexesOf(tableOf(physical, "counterparty"))).toEqual([
      {
        name: "counterparty_description_search_idx",
        keys: ["description_search"],
      },
      {
        name: "counterparty_org_id_code_id_idx",
        keys: ["org_id", "code", "id"],
      },
      {
        name: "counterparty_org_id_description_id_idx",
        keys: ["org_id", "description", "id"],
      },
      {
        name: "counterparty_org_id_rank_id_idx",
        keys: ["org_id", "rank", "id"],
      },
    ])
    expect(indexesOf(tableOf(physical, "currency"))).toEqual([
      { name: "currency_code_id_idx", keys: ["code", "id"] },
      { name: "currency_description_id_idx", keys: ["description", "id"] },
      { name: "currency_description_search_idx", keys: ["description_search"] },
      { name: "currency_rank_id_idx", keys: ["rank", "id"] },
    ])
  })

  it("composite reference gets one index on the full FK", async () => {
    const physical = await compileScoped({
      [CP]: counterparty(),
      [CONTRACT]: contract({
        attributes: [
          attribute("counterparty", {
            physicalName: "counterparty_id",
            // Явний `indexed` посилання задоволено індексом FK — другого немає.
            indexed: true,
            ...ref("Catalog", "Counterparty"),
          }),
        ],
      }),
    })
    expect(indexesOf(tableOf(physical, "contract"))).toEqual([
      { name: "contract_description_search_idx", keys: ["description_search"] },
      {
        name: "contract_org_id_code_id_idx",
        keys: ["org_id", "code", "id"],
      },
      {
        name: "contract_org_id_counterparty_id_id_idx",
        keys: ["org_id", "counterparty_id", "id"],
      },
      {
        name: "contract_org_id_description_id_idx",
        keys: ["org_id", "description", "id"],
      },
    ])
  })

  it("plain reference from a scoped table is indexed on the FK only", async () => {
    // Індекс FK служить перевірці при видаленні валюти — за currency_id.
    const physical = await compileScoped({
      "catalogs/Currency/Currency.meta.json": catalog("Currency", {
        scope: "none",
      }),
      [CP]: counterparty({
        attributes: [
          attribute("currency", {
            physicalName: "currency_id",
            indexed: true,
            ...ref("Catalog", "Currency"),
          }),
        ],
      }),
    })
    expect(indexesOf(tableOf(physical, "counterparty"))).toEqual([
      {
        name: "counterparty_currency_id_id_idx",
        keys: ["currency_id", "id"],
      },
      {
        name: "counterparty_description_search_idx",
        keys: ["description_search"],
      },
      {
        name: "counterparty_org_id_code_id_idx",
        keys: ["org_id", "code", "id"],
      },
      {
        name: "counterparty_org_id_description_id_idx",
        keys: ["org_id", "description", "id"],
      },
    ])
  })

  it("crossScope reference is indexed on the FK only", async () => {
    const physical = await compileScoped({
      "catalogs/Draft/Draft.meta.json": catalog("Draft", { scope: "user" }),
      [CP]: counterparty({
        attributes: [
          attribute("draft", {
            physicalName: "draft_id",
            ...ref("Catalog", "Draft", { crossScope: true }),
          }),
        ],
      }),
    })
    expect(indexesOf(tableOf(physical, "counterparty"))).toEqual([
      {
        name: "counterparty_description_search_idx",
        keys: ["description_search"],
      },
      { name: "counterparty_draft_id_idx", keys: ["draft_id"] },
      {
        name: "counterparty_org_id_code_id_idx",
        keys: ["org_id", "code", "id"],
      },
      {
        name: "counterparty_org_id_description_id_idx",
        keys: ["org_id", "description", "id"],
      },
    ])
  })

  it("scoped tabular section row indexes the composite parent key", async () => {
    const physical = await compileScoped({
      "documents/Invoice/Invoice.meta.json": document("Invoice", {
        scope: "org",
        tabularSections: [
          {
            id: uuid(910),
            name: "lines",
            physicalName: "invoice_lines",
            attributes: [attribute("qty", { type: "Integer" })],
          },
        ],
      }),
    })
    // `org_id` FK на корінь покриває (org_id, parent_id).
    expect(indexesOf(tableOf(physical, "invoice_lines"))).toEqual([
      {
        name: "invoice_lines_org_id_parent_id_idx",
        keys: ["org_id", "parent_id"],
      },
    ])
  })

  it("hierarchy parent is indexed on the composite key", async () => {
    const physical = await compileScoped({
      [CP]: counterparty({ hierarchyType: "ItemsOnly" }),
    })
    expect(indexesOf(tableOf(physical, "counterparty"))).toEqual([
      {
        name: "counterparty_description_search_idx",
        keys: ["description_search"],
      },
      {
        name: "counterparty_org_id_code_id_idx",
        keys: ["org_id", "code", "id"],
      },
      {
        name: "counterparty_org_id_description_id_idx",
        keys: ["org_id", "description", "id"],
      },
      {
        name: "counterparty_org_id_parent_id_idx",
        keys: ["org_id", "parent_id"],
      },
    ])
  })

  it("register indexes lead with the scope column", async () => {
    const physical = await compileScoped({
      [CP]: counterparty(),
      "documents/Sale/Sale.meta.json": document("Sale", { scope: "org" }),
      "accumulation-registers/Stock/Stock.meta.json": {
        id: uuid(911),
        kind: "AccumulationRegister",
        name: "Stock",
        physicalName: "stock",
        kindLabel: "stock",
        scope: "org",
        recorderTypes: [{ kind: "Document", name: "Sale" }],
        dimensions: [
          attribute("counterparty", {
            physicalName: "counterparty_id",
            ...ref("Catalog", "Counterparty"),
          }),
        ],
        resources: [attribute("qty", { type: "Integer" })],
      },
    })
    // Індекс FK `(org_id, counterparty_id)` покриває префікс індексу рухів.
    expect(indexesOf(tableOf(physical, "stock"))).toEqual([
      {
        name: "stock_org_id_counterparty_id_period_recorder_type_recorder__idx",
        keys: [
          "org_id",
          "counterparty_id",
          "period",
          "recorder_type",
          "recorder_id",
        ],
      },
      { name: "stock_org_id_period_idx", keys: ["org_id", "period"] },
      // Код ключа (`docs/architecture/registers.md` «Таблиці й правила
      // компілятора») — носій скоупу першим аргументом.
      {
        name: "stock_stock_simetra_key_code_period_recorder_type_recorder__idx",
        keys: [
          "public.stock_simetra_key_code(org_id, counterparty_id)",
          "period",
          "recorder_type",
          "recorder_id",
        ],
      },
    ])
  })

  it("root and its tabular section rows lead with their own columns", async () => {
    const physical = await compileScoped({
      [ORG]: organization({
        numbering: { unique: false },
        tabularSections: [
          {
            id: uuid(915),
            name: "notes",
            physicalName: "organization_notes",
            attributes: [attribute("rank", { type: "Integer", indexed: true })],
          },
        ],
      }),
    })
    expect(indexesOf(tableOf(physical, "organization"))).toEqual([
      { name: "organization_code_id_idx", keys: ["code", "id"] },
      { name: "organization_description_id_idx", keys: ["description", "id"] },
      {
        name: "organization_description_search_idx",
        keys: ["description_search"],
      },
    ])
    expect(indexesOf(tableOf(physical, "organization_notes"))).toEqual([
      { name: "organization_notes_parent_id_idx", keys: ["parent_id"] },
      { name: "organization_notes_rank_id_idx", keys: ["rank", "id"] },
    ])
  })

  it("global catalog reference keeps its single-column index", async () => {
    const physical = await compileScoped({
      "catalogs/Currency/Currency.meta.json": catalog("Currency", {
        scope: "none",
      }),
      "catalogs/Rate/Rate.meta.json": catalog("Rate", {
        scope: "none",
        attributes: [
          attribute("currency", {
            physicalName: "currency_id",
            ...ref("Catalog", "Currency"),
          }),
        ],
      }),
    })
    // Код має пошуковий індекс: унікальність тримає реєстр номерів.
    expect(indexesOf(tableOf(physical, "rate"))).toEqual([
      { name: "rate_code_id_idx", keys: ["code", "id"] },
      { name: "rate_currency_id_idx", keys: ["currency_id"] },
      { name: "rate_description_id_idx", keys: ["description", "id"] },
      { name: "rate_description_search_idx", keys: ["description_search"] },
    ])
  })
})

describe("stage 3: uniqueness within scope", () => {
  it("scoped catalog attribute is unique within the scope", async () => {
    const physical = await compileScoped({
      [CP]: counterparty({ attributes: [uniqueText("taxId", "tax_id")] }),
    })
    const cp = tableOf(physical, "counterparty")
    expect(cp.uniques.map((u) => u.name)).toContain(
      "counterparty_org_id_tax_id_key"
    )
    expect(uniquesOf(cp)).toContainEqual(["org_id", "tax_id"])
    expect(uniquesOf(cp)).not.toContainEqual(["tax_id"])
  })

  it("scoped tabular section attribute is unique within the scope", async () => {
    const physical = await compileScoped({
      "documents/Invoice/Invoice.meta.json": document("Invoice", {
        scope: "org",
        tabularSections: [
          {
            id: uuid(912),
            name: "lines",
            physicalName: "invoice_lines",
            attributes: [uniqueText("sku", "sku")],
          },
        ],
      }),
    })
    expect(uniquesOf(tableOf(physical, "invoice_lines"))).toEqual([
      ["org_id", "sku"],
    ])
  })

  it("root tabular section attribute is unique within its parent", async () => {
    const physical = await compileScoped({
      [ORG]: organization({
        attributes: [uniqueText("taxId", "tax_id")],
        tabularSections: [
          {
            id: uuid(913),
            name: "accounts",
            physicalName: "organization_accounts",
            attributes: [uniqueText("iban", "iban")],
          },
        ],
      }),
    })
    expect(uniquesOf(tableOf(physical, "organization_accounts"))).toEqual([
      ["parent_id", "iban"],
    ])
    // Рядки кореня самі є значеннями скоупу — унікальність глобальна.
    expect(uniquesOf(tableOf(physical, "organization"))).toEqual([["tax_id"]])
  })

  it("register attribute is unique within the scope", async () => {
    const physical = await compileScoped({
      "documents/Sale/Sale.meta.json": document("Sale", { scope: "org" }),
      "accumulation-registers/Stock/Stock.meta.json": {
        id: uuid(914),
        kind: "AccumulationRegister",
        name: "Stock",
        physicalName: "stock",
        kindLabel: "stock",
        scope: "org",
        recorderTypes: [{ kind: "Document", name: "Sale" }],
        resources: [attribute("qty", { type: "Integer" })],
        attributes: [uniqueText("ticket", "ticket")],
      },
    })
    expect(uniquesOf(tableOf(physical, "stock"))).toEqual([
      ["org_id", "ticket"],
    ])
  })

  it("global object keeps plain uniqueness", async () => {
    const physical = await compileScoped({
      "catalogs/Currency/Currency.meta.json": catalog("Currency", {
        scope: "none",
        attributes: [uniqueText("isoCode", "iso_code")],
      }),
    })
    expect(uniquesOf(tableOf(physical, "currency"))).toEqual([["iso_code"]])
  })
})

describe("stage 3: scoped owner", () => {
  it("owner of the same kind is composite", async () => {
    const physical = await compileScoped({
      [CP]: counterparty(),
      [CONTRACT]: catalog("Contract", {
        scope: "org",
        owners: [{ kind: "Catalog", name: "Counterparty" }],
      }),
    })
    const table = tableOf(physical, "contract")
    expect(fkOn(table, "owner_id")).toEqual([
      expect.objectContaining({
        name: "contract_org_id_owner_id_fkey",
        columns: ["org_id", "owner_id"],
        references: {
          schema: "public",
          table: "counterparty",
          columns: ["org_id", "id"],
        },
        onDelete: "noAction",
      }),
    ])
    expect(indexesOf(table)).toEqual([
      { name: "contract_description_search_idx", keys: ["description_search"] },
      {
        name: "contract_org_id_code_id_idx",
        keys: ["org_id", "code", "id"],
      },
      {
        name: "contract_org_id_description_id_idx",
        keys: ["org_id", "description", "id"],
      },
      { name: "contract_org_id_owner_id_idx", keys: ["org_id", "owner_id"] },
    ])
  })

  it("root as owner is plain", () => {
    // Стадія 4 відкидає посилання на корінь власного виду; тут — лише форма.
    const physical = buildScoped({
      [CP]: counterparty({
        owners: [{ kind: "Catalog", name: "Organization" }],
      }),
    })
    expect(fkOn(tableOf(physical, "counterparty"), "owner_id")).toEqual([
      expect.objectContaining({
        columns: ["owner_id"],
        references: {
          schema: "public",
          table: "organization",
          columns: ["id"],
        },
      }),
    ])
  })
})

describe("stage 3: scope, reference to a scoped custom table", () => {
  const LEDGER = "custom-tables/Ledger/Ledger.meta.json"
  const SALE = "documents/Sale/Sale.meta.json"

  const ledger = (uniques: unknown[]) => ({
    ...logTable(),
    name: "Ledger",
    physicalName: "ledgers",
    kindLabel: "ledger",
    id: uuid(910),
    uniques,
  })

  const sale = () =>
    document("Sale", {
      scope: "org",
      attributes: [
        attribute("ledger", {
          physicalName: "ledger_id",
          ...ref("CustomTable", "Ledger"),
        }),
      ],
    })

  it("composes a key to a scoped custom table with UNIQUE (scope, id)", async () => {
    // Порядок колонок в обмеженні не важливий.
    for (const columns of [
      ["orgRef", "id"],
      ["id", "orgRef"],
    ]) {
      const physical = await compileScoped({
        [LEDGER]: ledger([{ columns }]),
        [SALE]: sale(),
      })
      expect(fkOn(tableOf(physical, "sale"), "ledger_id")).toEqual([
        expect.objectContaining({
          columns: ["org_id", "ledger_id"],
          references: {
            schema: "public",
            table: "ledgers",
            columns: ["org_id", "id"],
          },
        }),
      ])
    }
  })

  it("keeps a plain key to a scoped custom table without UNIQUE (scope, id)", async () => {
    const physical = await compileScoped({
      [LEDGER]: ledger([]),
      [SALE]: sale(),
    })
    expect(fkOn(tableOf(physical, "sale"), "ledger_id")).toEqual([
      expect.objectContaining({
        columns: ["ledger_id"],
        references: { schema: "public", table: "ledgers", columns: ["id"] },
      }),
    ])
  })
})

/** Скоуплена прийнята таблиця називає власну uuid-колонку скоупу. */
function logTable() {
  return customTable("Log", {
    scope: "org",
    scopeColumn: "orgRef",
    columns: [
      {
        id: uuid(905),
        name: "id",
        physicalName: "id",
        type: "UUID",
        notNull: true,
      },
      {
        id: uuid(906),
        name: "orgRef",
        physicalName: "org_id",
        type: "UUID",
        notNull: true,
      },
    ],
    primaryKey: { columns: ["id"] },
  })
}
