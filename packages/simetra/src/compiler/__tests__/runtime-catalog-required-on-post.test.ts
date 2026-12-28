import { beforeAll, describe, expect, it } from "vitest"
import { PLATFORM_VERSION, runtimeCatalogSchema } from "simetra/model"
import type { CompiledModel } from "simetra/compiler"
import { emitEntityTypes } from "../codegen"
import { buildRuntimeCatalog } from "../runtime-catalog"
import {
  catalog,
  commandCoreLayer,
  compileRights,
  policyDomain,
  withSql,
  writeRoles,
  MEMBER_FILE,
  TASK_REPORT_FILE,
  type Layer,
} from "./fixtures/rights"
import { attribute, uuid } from "./helpers"
import { postingK3Layer } from "./fixtures/posting-k3"

// `platformVersion` і `requiredOnPost` каталогу рантайму (М2p Б1): суддя
// сумісності порівнює каталоги за ними, тож вони йдуть з тих самих фактів, що
// контракт проведення, а не з окремого джерела.

const requiredHeaderLayer = () => {
  const layer = postingK3Layer()
  const attributes = layer[TASK_REPORT_FILE]!.attributes as {
    name: string
    required?: boolean
  }[]
  attributes.find((a) => a.name === "text")!.required = true
  return layer
}

let model: CompiledModel
beforeAll(async () => {
  const { model: compiled, diagnostics } = await compileRights(
    policyDomain(writeRoles(), commandCoreLayer(), requiredHeaderLayer())
  )
  expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
  model = compiled!
})

describe("platformVersion", () => {
  it("is the platform version and passes the T0 schema", () => {
    const catalog = buildRuntimeCatalog(model)
    expect(catalog.platformVersion).toBe(PLATFORM_VERSION)
    expect(runtimeCatalogSchema.safeParse(catalog).success).toBe(true)
  })
})

describe("requiredOnPost", () => {
  const report = () =>
    buildRuntimeCatalog(model).objects.find((o) => o.name === "TaskReport")!

  it("marks the required header attribute and the required row attribute of a section, and no other", () => {
    const header = report().attributes.filter((a) => a.requiredOnPost)
    expect(header.map((a) => a.name)).toEqual(["text"])
    const lines = report().tabularSections.find((s) => s.name === "lines")!
    expect(
      lines.attributes.filter((a) => a.requiredOnPost).map((a) => a.name)
    ).toEqual(["spent"])
  })

  it("matches the posting contract facts column for column", () => {
    const contract = model.contracts.posting.find(
      (p) => p.documentId === report().id
    )!
    const catalog = report()
    const headerColumns = contract.requiredOnPost.header.flatMap(
      (h) => h.columns
    )
    expect(
      catalog.attributes.filter((a) => a.requiredOnPost).map((a) => a.column)
    ).toEqual(headerColumns)
    const rows = contract.requiredOnPost.sections.flatMap((s) =>
      s.columns.flatMap((c) => c.columns)
    )
    expect(
      catalog.tabularSections
        .flatMap((s) => s.attributes)
        .filter((a) => a.requiredOnPost)
        .map((a) => a.column)
    ).toEqual(rows)
  })
})

// Хто заповнить порожнє замість людини: за цими фактами T3 не називає його
// незаповненим (`isFilledByDatabase`).
describe("filledByHandler and filledByDefault", () => {
  let facts: Record<string, string[]>
  beforeAll(async () => {
    const layer = postingK3Layer()
    const report = layer[TASK_REPORT_FILE]! as {
      attributes: Record<string, unknown>[]
      tabularSections: { attributes: Record<string, unknown>[] }[]
    }
    const required = true
    report.attributes = [
      attribute("text", { type: "String", length: 300, required }),
      attribute("title", { type: "String", length: 50, required }),
      attribute("memo", { type: "Text" }),
      attribute("about", {
        type: "Ref",
        required,
        allowedTypes: [
          { kind: "Catalog", name: "Region" },
          { kind: "Catalog", name: "Project" },
        ],
      }),
      attribute("day", {
        type: "Date",
        required,
        defaultValue: { fill: "today" },
      }),
      attribute("stage", { type: "Integer", required, defaultValue: 1 }),
      attribute("tags", {
        type: "Text",
        array: true,
        required,
        defaultValue: { empty: true },
      }),
      // `task` потрібен носіям прав домену.
      ...report.attributes.filter((a) => a.name === "task"),
    ]
    report.tabularSections[0]!.attributes.push(
      attribute("mark", {
        type: "UUID",
        required,
        defaultValue: { fill: "newUuid" },
      })
    )
    const { model: compiled, diagnostics } = await compileRights(
      withSql(
        policyDomain(writeRoles(), commandCoreLayer(), layer, {
          "event-subscriptions/ReportFill/ReportFill.meta.json": {
            id: uuid(9910),
            kind: "EventSubscription",
            name: "ReportFill",
            physicalName: "report_fill",
            sources: [{ kind: "Document", name: "TaskReport" }],
            event: "beforeWrite",
            handler: { schema: "public", name: "report_fill" },
          },
        }),
        {
          layer: {},
          sql: {
            "sql/public/report-fill.sql":
              "CREATE FUNCTION public.report_fill() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ BEGIN NEW.text := 'x'; NEW.memo := 'x'; NEW.about_id := NULL; RETURN NEW; END $$;",
          },
        }
      )
    )
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const entry = buildRuntimeCatalog(compiled!).objects.find(
      (o) => o.name === "TaskReport"
    )!
    const named = (key: "filledByHandler" | "filledByDefault") =>
      [entry, ...entry.tabularSections].flatMap((o) =>
        o.attributes.filter((a) => a[key]).map((a) => a.name)
      )
    facts = {
      handler: named("filledByHandler"),
      byDefault: named("filledByDefault"),
    }
  })

  // `memo` обробник теж присвоює, але її ніхто не вимагає; у пари досить однієї
  // колонки з двох.
  it("names the obligatory attributes a handler of the header assigns", () => {
    expect(facts.handler).toEqual(["text", "about"])
  })

  // Поза проведенням: той самий реквізит у довіднику без груп має `required`, а з
  // групами — `requiredForItem`; обох разом власний реквізит не має.
  it.each([
    ["required", {}],
    ["requiredForItem", { hierarchyType: "FoldersAndItems" }],
  ] as const)("names the %s attributes of a catalog", async (key, folders) => {
    const { model: compiled, diagnostics } = await compileRights(
      withSql(
        policyDomain(writeRoles(), commandCoreLayer(), {
          "catalogs/Ware/Ware.meta.json": catalog(uuid(9920), "Ware", "ware", {
            numbering: { autonumber: false },
            ...folders,
            attributes: [
              attribute("sku", { type: "String", length: 20, required: true }),
              attribute("label", {
                type: "String",
                length: 20,
                required: true,
              }),
              attribute("memo", { type: "Text" }),
            ],
          }),
          "event-subscriptions/WareFill/WareFill.meta.json": {
            id: uuid(9921),
            kind: "EventSubscription",
            name: "WareFill",
            physicalName: "ware_fill",
            sources: [{ kind: "Catalog", name: "Ware" }],
            event: "beforeWrite",
            handler: { schema: "public", name: "ware_fill" },
          },
        }),
        {
          layer: {},
          sql: {
            "sql/public/ware-fill.sql":
              "CREATE FUNCTION public.ware_fill() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ BEGIN NEW.sku := 'x'; NEW.memo := 'x'; RETURN NEW; END $$;",
          },
        }
      )
    )
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const { attributes } = buildRuntimeCatalog(compiled!).objects.find(
      (o) => o.name === "Ware"
    )!
    const names = (flag: "required" | "requiredForItem" | "filledByHandler") =>
      attributes.filter((a) => a[flag] && a.name !== "org").map((a) => a.name)
    // Найменування вимагає налаштування довідника, і групи теж.
    expect({
      required: names("required"),
      requiredForItem: names("requiredForItem"),
      filled: names("filledByHandler"),
    }).toEqual({
      required: [
        "description",
        ...(key === "required" ? ["sku", "label"] : []),
      ],
      requiredForItem: key === "requiredForItem" ? ["sku", "label"] : [],
      filled: ["sku"],
    })
  })

  // Літерал і порожній масив каталог несе сам (`defaultValue`).
  it("names the attributes with a default only the database computes, also in a row", () => {
    expect(facts.byDefault).toEqual(["day", "mark"])
  })
})

describe("a required description", () => {
  const FILE = "catalogs/Ware/Ware.meta.json"
  const compiled = async (
    over: Record<string, unknown> = {},
    member: Record<string, unknown> = {},
    events: Layer = {},
    sql: Record<string, string> = {}
  ) => {
    const { model: found, diagnostics } = await compileRights(
      withSql(
        policyDomain(
          writeRoles(),
          commandCoreLayer(),
          {
            [FILE]: catalog(uuid(9930), "Ware", "ware", {
              numbering: { autonumber: false },
              ...over,
            }),
            [MEMBER_FILE]: member,
          },
          events
        ),
        { layer: {}, sql }
      )
    )
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
    return found!
  }
  const descriptionOf = (source: CompiledModel, name = "Ware") => {
    const { required, notNull, blankIsEmpty, ...rest } = buildRuntimeCatalog(
      source
    )
      .objects.find((o) => o.name === name)!
      .attributes.find((a) => a.name === "description")!
    const { filledByDefault, filledByHandler } = rest
    return { required, notNull, filledByDefault, filledByHandler, blankIsEmpty }
  }
  const asked = { required: true, notNull: true, blankIsEmpty: true }
  // Без вимоги порожнє дає `DEFAULT ''`, а явний `null` відхиляє вхід.
  const free = { required: false, notNull: true, filledByDefault: true }

  it.each([
    ["by default", {}, asked],
    ["with folders", { hierarchyType: "FoldersAndItems" }, asked],
    ["switched off", { descriptionRequired: false }, free],
    [
      "of a file",
      { storage: { maxBytes: 10, mediaTypes: ["image/png"] } },
      free,
    ],
  ])("%s", async (_, over, facts) => {
    expect(descriptionOf(await compiled(over))).toEqual(facts)
  })

  it("is not asked where no command inserts, nor of a role assignment", async () => {
    const source = await compiled()
    const { attributes } = buildRuntimeCatalog(source).objects.find(
      ({ role }) => role === "users"
    )!
    const users = attributes.find((a) => a.name === "description")!
    expect(users).toMatchObject({ insert: false, required: false })
    expect(users).not.toHaveProperty("blankIsEmpty")
    expect(descriptionOf(source, "OrgRoleAssignments")).toEqual(free)
    expect(descriptionOf(source, "OrgRoles")).toEqual(asked)
  })

  it("is not asked of a member, whom the user names, unless the file says so", async () => {
    expect(descriptionOf(await compiled(), "OrgMember")).toEqual(free)
    const on = await compiled({}, { descriptionRequired: true })
    expect(descriptionOf(on, "OrgMember")).toEqual(asked)
  })

  // Решту реквізитів, які обробник лишить порожніми, відкине база; цей — ні.
  it("a handler that assigns it does not free the input from it, unlike a guarded attribute", async () => {
    const handled = {
      "event-subscriptions/WareTrim/WareTrim.meta.json": {
        id: uuid(9931),
        kind: "EventSubscription",
        name: "WareTrim",
        physicalName: "ware_trim",
        sources: [{ kind: "Catalog", name: "Ware" }],
        event: "beforeWrite",
        handler: { schema: "public", name: "ware_trim" },
      },
    }
    const attributes = [
      attribute("sku", { type: "String", length: 20, required: true }),
    ]
    const source = await compiled({ attributes }, {}, handled, {
      "sql/public/ware-trim.sql":
        "CREATE FUNCTION public.ware_trim() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ BEGIN NEW.description := pg_catalog.btrim(NEW.description); NEW.sku := pg_catalog.btrim(NEW.sku); RETURN NEW; END $$;",
    })
    expect(descriptionOf(source)).toEqual(asked)
    const filled = buildRuntimeCatalog(source)
      .objects.find((o) => o.name === "Ware")!
      .attributes.filter((a) => a.filledByHandler)
    expect(filled.map((a) => a.name)).toEqual(["sku"])
  })

  // Колонку, що вміщає NULL, дає лише прийнята таблиця, тож знімок тут
  // підмінено: вимога — від налаштування, а не від колонки.
  it.each([
    [true, { required: true, blankIsEmpty: true }],
    [false, { required: false }],
  ])("of an adopted nullable column: %s", async (on, facts) => {
    const source = await compiled({ descriptionRequired: on })
    const nullable = {
      ...source,
      catalogCommands: source.catalogCommands.map((one) => ({
        ...one,
        table: {
          ...one.table,
          columns: one.table.columns.map((column) => {
            if (one.table.name !== "ware" || column.name !== "description")
              return column
            return { ...column, notNull: false, default: undefined }
          }),
        },
      })),
    } as CompiledModel
    expect(descriptionOf(nullable)).toEqual(facts)
  })

  it("stays optional in the type of create, and changes no database object", async () => {
    const [on, off] = [
      await compiled(),
      await compiled({ descriptionRequired: false }),
    ]
    expect(off.physical).toEqual(on.physical)
    expect(off.sqlUnits).toEqual(on.sqlUnits)
    expect(emitEntityTypes(off)).toBe(emitEntityTypes(on))
  })
})

describe("a CustomTable column", () => {
  it("does not change the runtime catalog (I-8)", async () => {
    const table = (extra: boolean) => ({
      "custom-tables/Note/Note.meta.json": {
        id: uuid(9901),
        kind: "CustomTable",
        name: "Note",
        physicalName: "note",
        kindLabel: "note",
        scope: "none",
        columns: [
          {
            id: uuid(9902),
            name: "id",
            physicalName: "id",
            type: "UUID",
            notNull: true,
          },
          ...(extra
            ? [
                {
                  id: uuid(9903),
                  name: "body",
                  physicalName: "body",
                  type: "Text",
                },
              ]
            : []),
        ],
        primaryKey: { name: "note_pk", columns: ["id"] },
      },
    })
    const build = async (extra: boolean) => {
      const { model: m, diagnostics } = await compileRights(
        policyDomain(
          writeRoles(),
          commandCoreLayer(),
          requiredHeaderLayer(),
          table(extra)
        )
      )
      expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
      return m!
    }
    const [without, withColumn] = [await build(false), await build(true)]
    // Знімок моделі інший, решта каталогу — та сама.
    expect(withColumn.hash).not.toBe(without.hash)
    const { snapshotHash: a, ...left } = buildRuntimeCatalog(without)
    const { snapshotHash: b, ...right } = buildRuntimeCatalog(withColumn)
    expect(a).not.toBe(b)
    expect(right).toEqual(left)
  })
})
