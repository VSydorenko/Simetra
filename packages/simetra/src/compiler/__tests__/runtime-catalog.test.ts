import { beforeAll, describe, expect, it } from "vitest"
import {
  applyChanges,
  buildClientCatalog,
  buildRuntimeCatalog,
  canonicalSnapshot,
  compile,
  kernelHashOf,
  renameElement,
  type CompileResult,
  type CompiledModel,
} from "simetra/compiler"
import {
  objectColumns,
  clientCatalogSchema,
  runtimeCatalogSchema,
  standardElementId,
  objectTable,
  type ClientCatalog,
  type RuntimeCatalog,
  type RuntimeObject,
} from "simetra/model"
import {
  isSignalObject,
  signalObject,
  type ReadBoundary,
} from "../access-units"
import { modelHash } from "../canonical"
import { hasRightsFunctions, hasVisibleUsers } from "../rights/functions"
import { registerReadHashOf } from "../runtime-catalog"
import {
  BULLETIN_FILE,
  DIMENSION_SQL,
  ORG_KIND_ID,
  PROJECT_ID,
  REGION_DIMENSION_ID,
  adoptedRegionRelation,
  compiledPolicyDomain,
  dimensionFunction,
  signalTopicDomain,
  REGION_FILE,
  GAUGE_LOG_FILE,
  GAUGE_TABLE,
  ROLE_FILE,
  STATUS_FILE,
  TICKET_FILE,
  TICKET_ID,
  adminRoles,
  commandCoreLayer,
  compileRights,
  gaugeLoadLayer,
  gaugeRichTextLayer,
  gaugeMaxBytesLayer,
  gaugeRowRule,
  noteCopyLayer,
  externalScopeKindOnly,
  EVERYONE_ID,
  ORG_ADMIN_ID,
  PROJECT_LEAD_ID,
  SUPPORT_ID,
  TASK_READERS_ID,
  policyDomain,
  refAttribute,
  role,
  rolesAndSets,
  rootCreationDomain,
  runtimeValuesLayer,
  singleTenantRights,
  statusEnumeration,
  ticketNoticeHandler,
  withSql,
  writableRegister,
  writeRoles,
  type Layer,
  adoptedReaderHandler,
  catalog as catalogOf,
  objects,
} from "./fixtures/rights"
import { kitchenSink } from "./fixtures/kitchen-sink"
import { postingK3Layer } from "./fixtures/posting-k3"
import { loadShapeParsers } from "./fixtures/sql-shape"
import { metaFiles, project, uuid } from "./helpers"

/**
 * Значення, яких немає в довідниках фікстури A2: `Numeric` з точністю й
 * посилання на перерахування, де логічне ім'я значення ≠ мітка бази. Таблиця
 * з кінця алфавіту: порядок за таблицями (порядок контрактів ядра) тоді
 * відрізняється від порядку `model.objects`.
 */
const bulletinValues = (): Layer => ({
  [STATUS_FILE]: {
    ...statusEnumeration(),
    values: [
      {
        id: uuid(6101),
        name: "Open",
        physicalName: "open",
        title: { uk: "Відкрито" },
        tone: "success",
      },
    ],
  },
  [BULLETIN_FILE]: {
    physicalName: "zz_bulletin",
    title: { uk: "Оголошення", en: "Bulletin" },
    description: { en: "A notice board entry" },
    standardAttributeOverrides: {
      deletionMark: { title: { en: "Withdrawn" } },
    },
    tabularSections: [
      {
        id: uuid(7303),
        name: "marks",
        physicalName: "zz_bulletin_marks",
        title: { uk: "Позначки" },
        attributes: [
          {
            id: uuid(7304),
            name: "note",
            physicalName: "note",
            type: "String",
            length: 50,
          },
          {
            id: uuid(7308),
            name: "pieces",
            physicalName: "pieces",
            type: "Integer",
            total: true,
          },
        ],
      },
    ],
    attributes: [
      {
        id: uuid(7301),
        name: "weight",
        physicalName: "weight",
        type: "Numeric",
        precision: 12,
        scale: 3,
        title: { uk: "Вага", en: "Weight" },
        description: { en: "In kilograms" },
      },
      refAttribute(7302, "status", "status", {
        kind: "Enumeration",
        name: "Status",
      }),
      {
        id: uuid(7305),
        name: "priority",
        physicalName: "priority",
        type: "Integer",
        defaultValue: 3,
      },
      {
        id: uuid(7306),
        name: "labels",
        physicalName: "labels",
        type: "String",
        length: 20,
        array: true,
        defaultValue: { empty: true },
      },
      {
        id: uuid(7307),
        name: "postedAt",
        physicalName: "posted_at",
        type: "DateTime",
        defaultValue: { fill: "now" },
      },
    ],
  },
})

const files = () =>
  withSql(
    policyDomain(
      writeRoles(),
      adminRoles(),
      commandCoreLayer(),
      ticketNoticeHandler().layer,
      bulletinValues()
    ),
    ticketNoticeHandler()
  )

async function compiled(): Promise<CompiledModel> {
  const { model, diagnostics } = await compileRights(files())
  expect(diagnostics).toEqual([])
  return model!
}

let model: CompiledModel
let catalog: RuntimeCatalog
beforeAll(async () => {
  model = await compiled()
  catalog = buildRuntimeCatalog(model)
})

const objectOf = (name: string): RuntimeObject => {
  const found = catalog.objects.find((o) => o.name === name)
  expect(found, name).toBeDefined()
  return found!
}
const NOTE_FILE = "catalogs/TicketNote/TicketNote.meta.json"
const attributeOf = (object: string, name: string) => {
  const found = objectOf(object).attributes.find((a) => a.name === name)
  expect(found, `${object}.${name}`).toBeDefined()
  return found!
}

describe("CompiledModel.catalogCommands", () => {
  it("is the set the core SQL is generated from", () => {
    const saves = model.sqlUnits
      .filter((u) => u.generator === "catalogCommand" && u.class === "function")
      .map((u) => u.identity)
      .filter((identity) => identity.includes("_save("))
      .sort()
    expect(
      model.catalogCommands
        .map(
          (c) =>
            `function:${c.functions.save.schema}.${c.functions.save.name}(jsonb,int8,jsonb)`
        )
        .sort()
    ).toEqual(saves)
    expect(saves.length).toBeGreaterThan(0)
  })

  // Похідне поле не входить у знімок: інакше хеш залежав би від форми
  // контракту, якої застосування не бачить.
  it("stays outside the canonical snapshot and the hash", async () => {
    expect(canonicalSnapshot(model)).not.toHaveProperty("catalogCommands")
    expect(await modelHash({ ...model, catalogCommands: [] })).toBe(model.hash)
  })
})

describe("buildRuntimeCatalog", () => {
  // `docs/architecture/numbering.md` «Тригери нумерації»: поле виводить
  // компілятор з контракту нумерації, руками його не задають
  it("names the number attribute of every object with numbering, and no other object", () => {
    const numbered = model.contracts.numbering.map((c) => c.objectId)
    expect(numbered.length).toBeGreaterThan(0)
    for (const object of catalog.objects) {
      const contract = model.contracts.numbering.find(
        (c) => c.objectId === object.id
      )
      if (contract === undefined) {
        expect(object.numbering, object.name).toBeUndefined()
        continue
      }
      const attribute = object.attributes.find(
        (a) => a.column === contract.column
      )
      expect(attribute, object.name).toBeDefined()
      expect(object.numbering).toEqual({ attribute: attribute!.name })
    }
  })

  it("passes the T0 schema and carries the model hash", () => {
    expect(runtimeCatalogSchema.parse(catalog)).toEqual(catalog)
    expect(catalog.snapshotHash).toBe(model.hash)
  })

  it("is deterministic across compilations", async () => {
    expect(JSON.stringify(buildRuntimeCatalog(await compiled()))).toBe(
      JSON.stringify(catalog)
    )
  })

  it("lists exactly the catalogs with a command core, in model order", () => {
    const ids = new Set(model.catalogCommands.map((c) => c.objectId))
    expect(catalog.objects.map((o) => o.id)).toEqual(
      model.objects.filter((o) => ids.has(o.id)).map((o) => o.id)
    )
  })

  it.each(["admit", "lock"] as const)(
    "every object names its %s function outside the operations",
    (name) => {
      for (const object of catalog.objects) {
        expect(object[name], object.name).toEqual({
          schema: object.table.schema,
          name: `${object.table.name}_${name}`,
        })
        // Поза операціями: поява функції не робить стару вкладку застарілою.
        expect(JSON.stringify(object.operations)).not.toContain(`_${name}"`)
      }
      // У клієнта імен функцій немає.
      expect(JSON.stringify(buildClientCatalog(catalog, model))).not.toContain(
        `_${name}"`
      )
    }
  )

  // Літерал обчислено до появи `<t>_lock` у довідника: хеш ядер не зрушив, тож
  // відкрита вкладка з довідником лишається чинною.
  it("the lock kernel does not move the kernelHash of a catalog", () => {
    expect(objectOf("Region").kernelHash).toBe(
      "41ffc67d0dec5e8a41b2825cb0629bdf65105e3a7e0f81fca9702f4ee9ef9a0c"
    )
  })

  it("operations come from the contract functions and actions", () => {
    expect(objectOf("OrgRoleAssignments").operations).toEqual({
      create: {
        function: { schema: "public", name: "org_role_assignments_save" },
        context: "administerRights",
      },
      update: {
        function: { schema: "public", name: "org_role_assignments_save" },
        context: "administerRights",
      },
      markDeletion: {
        function: {
          schema: "public",
          name: "org_role_assignments_mark_deletion",
        },
        context: "administerRights",
      },
      delete: {
        function: { schema: "public", name: "org_role_assignments_delete" },
        context: "administerRights",
      },
    })
    // «Користувачів» команда не створює й не позначає (спека П4 §6.6).
    expect(Object.keys(objectOf("Users").operations ?? {})).toEqual(["update"])
  })

  it("keeps the key and the version out of attributes, under logical names", () => {
    const ticket = objectOf("Ticket")
    expect(ticket).toMatchObject({
      key: "id",
      keyName: "ref",
      versionColumn: "version",
      versionName: "version",
      scopeColumn: "org_id",
    })
    const columns = ticket.attributes.map((a) => a.column)
    expect(columns).not.toContain("id")
    expect(columns).not.toContain("version")
    const [section] = ticket.tabularSections
    expect(section).toMatchObject({
      name: "checklist",
      key: "id",
      keyName: "ref",
      parent: "parent_id",
      parentName: "parent",
      lineNumber: "line_number",
      lineNumberName: "lineNumber",
    })
    expect(
      section!.attributes.filter((a) =>
        ["id", "parent_id", "line_number"].includes(a.column)
      )
    ).toEqual([])
  })

  // id ТЧ — її ідентичність у формі передачі: береться з
  // походження фізичної таблиці, а не з імені, яке змінюється; стандартна ТЧ
  // (дельта «Ролей») несе синтетичний id елемента.
  it("a tabular section carries its UUID", () => {
    const sections = catalog.objects.flatMap((o) => o.tabularSections)
    const roles = objectOf("OrgRoles")
    expect(roles.tabularSections.map((s) => s.id)).toContain(
      standardElementId(roles.id, { logicalName: "delta" })
    )
    for (const section of sections) {
      const table = objectTable(
        model.physical.tables.find(
          (t) =>
            t.schema === section.table.schema && t.name === section.table.name
        )!
      )
      expect(table.origin.tabularSectionId, section.table.name).toBeDefined()
      expect(section.id).toBe(table.origin.tabularSectionId)
    }
  })

  it("insert and update flags follow the command grant keys", () => {
    // Скоуп пишеться лише на створенні; колонка поза грантом не пишеться ніколи.
    expect(attributeOf("Ticket", "org")).toMatchObject({
      column: "org_id",
      insert: true,
      update: false,
      required: true,
    })
    // Обов'язковість — лише серед того, що команда вставляє: скоуп рядка ТЧ
    // `NOT NULL` без DEFAULT, але його ставить ядро, а не вхід.
    expect(
      objectOf("Ticket").tabularSections[0]!.attributes.find(
        (a) => a.name === "org"
      )
    ).toMatchObject({ insert: false, update: false, required: false })
    expect(attributeOf("Users", "userKind")).toMatchObject({
      insert: false,
      update: false,
      required: false,
    })
    expect(attributeOf("Ticket", "deletionMark")).toMatchObject({
      insert: false,
      update: false,
    })
  })

  it("labels: object, attribute and section carry title and description from metadata", () => {
    const bulletin = objectOf("Bulletin")
    expect(bulletin.title).toEqual({ uk: "Оголошення", en: "Bulletin" })
    expect(bulletin.description).toEqual({ en: "A notice board entry" })
    expect(attributeOf("Bulletin", "weight")).toMatchObject({
      title: { uk: "Вага", en: "Weight" },
      description: { en: "In kilograms" },
    })
    const marks = bulletin.tabularSections.find((s) => s.name === "marks")
    expect(marks?.title).toEqual({ uk: "Позначки" })
    // Мітки стандартних реквізитів — з перевизначень подання.
    expect(attributeOf("Bulletin", "deletionMark").title).toEqual({
      en: "Withdrawn",
    })
    // Без перевизначення — назва реєстру виду, у шапці й у стандартній колонці
    // табличної частини.
    expect(attributeOf("Bulletin", "createdAt").title).toEqual({
      uk: "Дата створення",
      en: "Created at",
    })
    expect(
      objectOf("OrgRoles")
        .tabularSections.flatMap((s) => s.attributes)
        .filter((a) => a.title === undefined && a.service !== true)
        .map((a) => a.name)
    ).toEqual([])
    // Без міток у метаданих ключа немає, а не `undefined`.
    expect("title" in attributeOf("Bulletin", "status")).toBe(false)
    expect("title" in objectOf("Ticket")).toBe(false)
    expect(runtimeCatalogSchema.safeParse(catalog).success).toBe(true)
  })

  // Заголовок показує інтерфейс, опис лишається каталогу інструментів агента.
  it("the client catalog carries the titles and no description", () => {
    const client = buildClientCatalog(catalog, model)
    const bulletin = client.objects.find((o) => o.name === "Bulletin")!
    const header = (name: string) =>
      bulletin.attributes.find((a) => a.name === name)!
    expect(bulletin.title).toEqual({ uk: "Оголошення", en: "Bulletin" })
    expect(header("weight").title).toEqual({ uk: "Вага", en: "Weight" })
    expect(header("deletionMark").title).toEqual({ en: "Withdrawn" })
    expect(
      bulletin.tabularSections.find((s) => s.name === "marks")!.title
    ).toEqual({ uk: "Позначки" })
    expect(header("status")).not.toHaveProperty("title")
    expect(header("status").enumValues!.map((v) => v.tone)).toEqual(["success"])

    const described: string[] = []
    const walk = (value: unknown, path: string) => {
      if (Array.isArray(value))
        value.forEach((v, i) => walk(v, `${path}[${i}]`))
      else if (typeof value === "object" && value !== null)
        for (const [key, v] of Object.entries(value)) {
          if (key === "description") described.push(`${path}.${key}`)
          walk(v, `${path}.${key}`)
        }
    }
    walk(client, "$")
    expect(described).toEqual([])
  })

  // Проєкція клієнта лічить поля поіменно: без імені смуга підсумку мовчки зникла б.
  it("total: the mark of a section attribute reaches both catalogs", () => {
    const totals = (c: RuntimeCatalog | ClientCatalog) =>
      c.objects
        .find((o) => o.name === "Bulletin")!
        .tabularSections.find((s) => s.name === "marks")!
        .attributes.filter((a) => "total" in a)
        .map((a) => [a.name, a.total])
    expect(totals(catalog)).toEqual([["pieces", true]])
    expect(totals(buildClientCatalog(catalog, model))).toEqual([
      ["pieces", true],
    ])
  })

  // `required` — «обов'язкова при вставці»; `notNull` — факт колонки. NOT NULL
  // DEFAULT '' найменування не обов'язкове, але NULL не вміщає: keyset T4
  // читає саме `notNull`.
  it("notNull is the column fact, apart from required", () => {
    expect(attributeOf("Ticket", "deletionMark")).toMatchObject({
      required: false,
      notNull: true,
    })
    expect(attributeOf("Ticket", "code").notNull).toBeUndefined()
  })

  it("value facts: length, precision, cast type, enumeration labels, pair", () => {
    expect(attributeOf("Ticket", "code")).toMatchObject({
      pgType: "character varying(9)",
      castType: "character varying",
      type: "String",
      maxLength: 9,
    })
    expect(attributeOf("Bulletin", "weight")).toMatchObject({
      castType: "numeric",
      type: "Numeric",
      precision: 12,
      scale: 3,
    })
    expect(attributeOf("Bulletin", "status")).toMatchObject({
      castType: "text",
      type: "Ref",
      enumValues: [
        {
          name: "Open",
          label: "open",
          title: { uk: "Відкрито" },
          tone: "success",
        },
      ],
    })
    expect(attributeOf("Ticket", "watchers")).toMatchObject({
      castType: "uuid[]",
      array: true,
    })
    expect(attributeOf("Ticket", "subject")).toMatchObject({
      column: "subject_id",
      type: "Ref",
      pair: {
        typeColumn: "subject_type",
        targets: [
          { object: { kind: "Catalog", name: "Project" }, label: "project" },
          { object: { kind: "Catalog", name: "Region" }, label: "region" },
        ],
      },
    })
  })

  it("defaultValue: a literal and empty reach both catalogs; fill and no default stay out", () => {
    const clientOf = buildClientCatalog(catalog, model)
    const clientAttribute = (name: string) =>
      clientOf.objects
        .find((o) => o.name === "Bulletin")!
        .attributes.find((a) => a.name === name)!
    expect(attributeOf("Bulletin", "priority").defaultValue).toBe(3)
    expect(clientAttribute("priority").defaultValue).toBe(3)
    expect(attributeOf("Bulletin", "labels").defaultValue).toEqual({
      empty: true,
    })
    expect(clientAttribute("labels").defaultValue).toEqual({ empty: true })
    for (const name of ["postedAt", "weight"]) {
      expect(attributeOf("Bulletin", name)).not.toHaveProperty("defaultValue")
      expect(clientAttribute(name)).not.toHaveProperty("defaultValue")
    }
  })

  it("constraints: primary key, uniques, unique indexes, checks, foreign keys", () => {
    const table = model.physical.tables.find((t) => t.name === "ticket")!
    const constraints = objectOf("Ticket").constraints
    expect(constraints).toContainEqual({
      name: table.primaryKey!.name,
      kind: "primaryKey",
      columns: ["id"],
    })
    for (const unique of table.uniques) {
      expect(constraints).toContainEqual({
        name: unique.name,
        kind: "unique",
        columns: unique.columns,
      })
    }
    const index = table.indexes.find((i) => i.unique)!
    expect(constraints).toContainEqual({
      name: index.name,
      kind: "unique",
      columns: index.keys.map((k) => ("column" in k ? k.column : "")),
    })
    // Колонки CHECK — окремий тест на `Gauge`.
    for (const check of table.checks) {
      expect(constraints).toContainEqual(
        expect.objectContaining({ name: check.name, kind: "check" })
      )
    }
    for (const fk of table.foreignKeys) {
      expect(constraints).toContainEqual({
        name: fk.name,
        kind: "foreignKey",
        columns: fk.columns,
        references: fk.references.columns,
      })
    }
    // Унікальність номера тримає реєстр, а не таблиця: запис синтетичний
    const numbering = model.contracts.numbering.find(
      (c) => c.objectId === objectOf("Ticket").id
    )!
    expect(constraints).toContainEqual({
      name: numbering.uniqueName,
      kind: "unique",
      columns: [numbering.column],
    })
    expect(constraints).toHaveLength(
      1 +
        1 +
        table.uniques.length +
        table.indexes.filter((i) => i.unique).length +
        table.checks.length +
        table.foreignKeys.length
    )
  })
})

describe("roles and rights sets of the catalog", () => {
  const ADMIN_TITLE = { en: "Organization administrator", uk: "Адміністратор" }

  async function catalogOf(layer: Layer) {
    const result = await compile(policyDomain(layer))
    expect(result.diagnostics).toEqual([])
    return {
      model: result.model!,
      runtime: buildRuntimeCatalog(result.model!),
    }
  }

  it("lists roles by order then name with levels by id, without a title when none is set", async () => {
    const { model, runtime } = await catalogOf(rolesAndSets())
    const scopeKind = model.project.scopeKinds?.find((k) => k.name === "org")
    expect(runtime.roles?.map((r) => r.name)).toEqual([
      "Everyone",
      "OrgAdmin",
      "OrgMember",
      "ProjectLead",
      "Support",
    ])
    const byName = new Map(runtime.roles!.map((r) => [r.name, r]))
    expect(byName.get("Support")).toEqual({
      id: SUPPORT_ID,
      name: "Support",
      level: "global",
      assignable: true,
      fullAccess: false,
    })
    expect(byName.get("Everyone")?.level).toBe("everyUser")
    expect(byName.get("OrgAdmin")).toMatchObject({
      id: ORG_ADMIN_ID,
      level: { scopeKind: scopeKind?.id },
      fullAccess: true,
    })
    expect(byName.get("ProjectLead")?.level).toEqual({
      container: expect.any(String),
    })
    expect(runtime.roles!.some((r) => "title" in r)).toBe(false)
    expect(runtime.rightsSets).toEqual([
      { id: expect.any(String), name: "TaskEditors" },
      { id: TASK_READERS_ID, name: "TaskReaders" },
    ])
    expect(EVERYONE_ID).not.toBe(PROJECT_LEAD_ID)
  })

  it("sorts by order first, roles without order last, then by name", async () => {
    const files = rolesAndSets()
    // `order` і ім'я розходяться: Support (0) і Everyone (1) раніше за решту
    files[ROLE_FILE("Support")] = role(SUPPORT_ID, "Support", "global", {
      order: 0,
    })
    files[ROLE_FILE("Everyone")] = role(EVERYONE_ID, "Everyone", "everyUser", {
      order: 1,
    })
    const { runtime } = await catalogOf(files)
    expect(runtime.roles?.map((r) => [r.name, r.order])).toEqual([
      ["Support", 0],
      ["Everyone", 1],
      ["OrgAdmin", undefined],
      ["OrgMember", undefined],
      ["ProjectLead", undefined],
    ])
  })

  it("carries titles; the client catalog has the same sections; kernelHash and the objects do not change", async () => {
    const plain = await catalogOf(rolesAndSets())
    const files = rolesAndSets()
    files[ROLE_FILE("OrgAdmin")] = role(
      ORG_ADMIN_ID,
      "OrgAdmin",
      { scopeKind: "org" },
      { fullAccess: true, title: ADMIN_TITLE }
    )
    const titled = await catalogOf(files)
    expect(
      titled.runtime.roles?.find((r) => r.name === "OrgAdmin")?.title
    ).toEqual(ADMIN_TITLE)
    // Назва — метадані проєкту: з нею знімок інший, без неї — той самий, що
    // й до появи поля (`kernelHash` об'єктів і розділи каталогу не залежать)
    expect(titled.model.hash).not.toBe(plain.model.hash)
    expect(plain.model.hash).toBe(plain.runtime.snapshotHash)
    const client = buildClientCatalog(titled.runtime, titled.model)
    expect(client.roles).toEqual(titled.runtime.roles)
    expect(client.rightsSets).toEqual(titled.runtime.rightsSets)
    expect(runtimeCatalogSchema.parse(titled.runtime)).toBeDefined()
    expect(titled.runtime.objects.map((o) => o.kernelHash)).toEqual(
      plain.runtime.objects.map((o) => o.kernelHash)
    )
  })

  it("has no sections in a project without roles and sets", async () => {
    const result = await compile(
      metaFiles({
        "project.meta.json": project(),
        "catalogs/Item/Item.meta.json": {
          id: uuid(9901),
          kind: "Catalog",
          name: "Item",
          physicalName: "item",
          kindLabel: "item",
          publicRead: "authenticated",
        },
      })
    )
    expect(result.diagnostics).toEqual([])
    expect(result.model!.contracts.roles).toEqual([])
    const runtime = buildRuntimeCatalog(result.model!)
    expect(runtime.roles).toBeUndefined()
    expect(runtime.rightsSets).toBeUndefined()
    expect(buildClientCatalog(runtime, result.model!)).not.toHaveProperty(
      "roles"
    )
  })
})

describe("constraints: unique ignoreCase", () => {
  it("an expression key contributes the column it reads, after the scope carrier", async () => {
    const values = runtimeValuesLayer()
    const file = Object.keys(values).find((f) => f.includes("/Gauge/"))!
    const gauge = values[file] as { attributes: unknown[] }
    const result = await compile(
      policyDomain(
        {
          ...values,
          [file]: {
            ...gauge,
            attributes: [
              ...gauge.attributes,
              // Колонка з ім'ям функції виразу не має чіпляти чужий індекс
              {
                id: uuid(7571),
                name: "lower",
                physicalName: "lower",
                type: "String",
                length: 40,
              },
              {
                id: uuid(7570),
                name: "tag",
                physicalName: "tag",
                type: "String",
                length: 40,
                unique: "ignoreCase",
              },
            ],
          },
        },
        {}
      )
    )
    expect(result.diagnostics).toEqual([])
    const object = buildRuntimeCatalog(result.model!).objects.find(
      (o) => o.name === "Gauge"
    )!
    const index = result
      .model!.physical.tables.find((t) => t.name === GAUGE_TABLE)!
      .indexes.find((i) => i.keys.some((k) => "expression" in k))!
    expect(object.constraints).toContainEqual({
      name: index.name,
      kind: "unique",
      columns: ["org_id", "tag"],
    })
  })
})

/**
 * Ціль одноцільового `Ref` і FK власника ТЧ (`docs/architecture/client-data.md` «Клієнтський каталог»): за ними
 * будівник читання робить `include` і корелює ТЧ з власником. FK скоупленої
 * таблиці на ціль того самого виду — складений `(скоуп, колонка)`.
 */
describe("objectColumns of a compiled entry", () => {
  it("a scoped catalog lists no column twice and reads key, version, scope and pair type", () => {
    const { tabularSections, ...header } = objectColumns(objectOf("Ticket"))
    const lists = [header, ...tabularSections.values()].flatMap((l) =>
      Object.values(l)
    )
    for (const list of lists) expect(new Set(list).size).toBe(list.length)
    expect(header.read).toEqual(
      expect.arrayContaining(["id", "version", "org_id", "subject_type"])
    )
  })
})

describe("signalObject", () => {
  it.each<[string, boolean, ReadBoundary[], boolean]>([
    ["a single uuid key under the tenant boundary", true, ["tenant"], true],
    ["a single uuid key without boundaries", true, [], true],
    ["a key that is not a single uuid column", false, [], false],
    ["the Users boundary", true, ["users"], false],
    ["the boundary of own rows", true, ["own"], false],
    ["the tenant and the Users boundaries", true, ["tenant", "users"], false],
  ])("%s", (_, keyIsSingleUuid, boundaries, expected) => {
    expect(signalObject(keyIsSingleUuid, boundaries)).toBe(expected)
  })
})

// Р-F4-4: прапорець видів скоупу — від видів проєкту тією самою умовою, що й
// читач закріплення, а не від об'єктів каталогу.
describe("buildRuntimeCatalog: scopeKinds", () => {
  const marked = (c: RuntimeCatalog) =>
    c.objects.some(
      (o) => o.scopeKindId !== undefined || o.rights?.root !== undefined
    )

  it("is set in a project with scope kinds and absent without", async () => {
    expect(catalog.scopeKinds).toBe(true)
    const single = await compileRights(singleTenantRights())
    expect(single.diagnostics).toEqual([])
    expect(buildRuntimeCatalog(single.model!).scopeKinds).toBe(false)
  })

  it("is set for an external-root scope kind with no scoped object", async () => {
    const { model: kinds, diagnostics } = await compileRights(
      externalScopeKindOnly()
    )
    expect(diagnostics).toEqual([])
    const built = buildRuntimeCatalog(kinds!)
    // Передумова: ознак виду в об'єктах немає, тож прапорець — лише з проєкту
    expect(marked(built)).toBe(false)
    expect(built.scopeKinds).toBe(true)
  })
})

describe("buildRuntimeCatalog: signal", () => {
  it("Users is not a signal object once its boundary is generated", () => {
    // Передумова: без видимих користувачів межі «Користувачів» немає, і кейс
    // нічого б не доводив.
    expect(hasVisibleUsers(model.contracts)).toBe(true)
    expect(objectOf("Users").signal).toBe(false)
  })

  it.each(["Project", "OrgRoleAssignments", "GlobalRoles"])(
    "%s is a signal object",
    (name) => {
      expect(objectOf(name).signal).toBe(true)
    }
  )

  it("a scope root is a signal object", async () => {
    const { model: roots } = await compileRights(rootCreationDomain())
    const organization = buildRuntimeCatalog(roots!).objects.find(
      (o) => o.name === "Organization"
    )
    expect(organization?.signal).toBe(true)
    // Пара `invalidate` кореня в T3 (`docs/architecture/realtime.md`
    // «Ядро команди») — колонка скоупу каталогу; носій сигналу ядра — та сама
    // колонка з `origin.scopeKindId`: ключ.
    expect(organization?.scopeColumn).toBe(organization?.key)
  })

  // Ознака не залежить від набору операцій запису: генератор ядра
  // читає її тим самим входом.
  it("every entry follows isSignalObject", () => {
    for (const object of catalog.objects) {
      expect(object.signal, object.name).toBe(isSignalObject(model, object.id))
    }
  })
})

describe("buildRuntimeCatalog: ref and parentConstraint", () => {
  const fkOf = (table: string, columns: string[]) => {
    const found = model.physical.tables
      .find((t) => t.name === table)!
      .foreignKeys.find((f) => f.columns.join() === columns.join())
    expect(found, `${table}(${columns.join()})`).toBeDefined()
    return found!.name
  }
  const idOf = (name: string) => model.objects.find((o) => o.name === name)!.id

  it.each([
    [
      "a composite same-scope FK",
      "Ticket",
      "region",
      "Region",
      ["org_id", "region_id"],
    ],
    [
      "a simple FK to an unscoped target",
      "OrgMember",
      "user",
      "Users",
      ["user_id"],
    ],
    // Ціль поза каталогом (документ) — та сама: `object` — id моделі.
    [
      "a target outside the catalog",
      "TaskComment",
      "task",
      "Task",
      ["org_id", "task_id"],
    ],
    // Стандартні посилання шапки: реєстр дає їм тип `UUID` і факт `ref`.
    ["the author", "Ticket", "createdBy", "Users", ["created_by_id"]],
    [
      "the author of the change",
      "Ticket",
      "updatedBy",
      "Users",
      ["updated_by_id"],
    ],
    ["the parent", "Ticket", "parent", "Ticket", ["org_id", "parent_id"]],
    [
      "the subject of a role assignment",
      "OrgRoleAssignments",
      "subject",
      "OrgMember",
      ["org_id", "subject"],
    ],
  ])(
    "a single-target Ref has its target and FK: %s",
    (_, object, name, target, columns) => {
      const table = objectOf(object).table.name
      expect(attributeOf(object, name)).toMatchObject({
        type: "Ref",
        pgType: "uuid",
        castType: "uuid",
        ref: { object: idOf(target), constraint: fkOf(table, columns) },
      })
    }
  )

  it.each([
    // Колонка скоупу має FK на корінь, але її тип — `UUID`.
    ["the scope column", "Ticket", "org", "UUID"],
    [
      "a standard attribute without an FK",
      "OrgRoleAssignments",
      "archetype",
      "UUID",
    ],
    ["an enumeration reference", "Bulletin", "status", "Ref"],
    ["a reference array", "Ticket", "watchers", "Ref"],
    ["a polymorphic pair", "Ticket", "subject", "Ref"],
  ])("%s has no ref", (_, object, name, type) => {
    const attribute = attributeOf(object, name)
    expect(attribute).not.toHaveProperty("ref")
    expect(attribute.type).toBe(type)
  })

  it.each([
    ["one kind of owner is a Ref", ["Project"]],
    ["several kinds of owner stay a pair of UUID", ["Project", "Region"]],
  ])("%s", async (_, owners) => {
    const { model: owned, diagnostics } = await compileRights(
      policyDomain(writeRoles(), commandCoreLayer(), {
        [TICKET_FILE]: {
          owners: owners.map((name) => ({ kind: "Catalog", name })),
        },
      })
    )
    expect(
      diagnostics.flatMap((d) => (d.severity === "error" ? [d.code] : []))
    ).toEqual([])
    const owner = buildRuntimeCatalog(owned!)
      .objects.find((o) => o.name === "Ticket")!
      .attributes.find((a) => a.name === "owner")!
    if (owners.length === 1) {
      expect(owner.type).toBe("Ref")
      expect(owner.ref!.object).toBe(
        owned!.objects.find((o) => o.name === "Project")!.id
      )
      expect(owner).not.toHaveProperty("pair")
    } else {
      expect(owner.type).toBe("UUID")
      expect(owner).not.toHaveProperty("ref")
      expect(owner.pair!.targets.map((t) => t.object.name).sort()).toEqual(
        owners
      )
    }
  })

  it("a standard Ref attribute and a tabular section attribute have a ref", async () => {
    const { model: roots } = await compileRights(rootCreationDomain())
    const organization = buildRuntimeCatalog(roots!).objects.find(
      (o) => o.name === "Organization"
    )!
    expect(
      organization.attributes.find((a) => a.name === "owner")!.ref
    ).toEqual({
      object: roots!.objects.find((o) => o.name === "Users")!.id,
      constraint: "organization_owner_id_fkey",
    })
    const related = objectOf("Ticket").tabularSections[0]!.attributes.find(
      (a) => a.column === "related_id"
    )
    expect(related!.ref).toEqual({
      object: idOf("Ticket"),
      constraint: fkOf("ticket_checklist", ["org_id", "related_id"]),
    })
  })

  // Обидва боки — з одного домену: різниця лише в позначці.
  it("crossScope: true is a mark of the ref; kernelHash stays the same", async () => {
    const noteOf = async (crossScope: boolean) => {
      const layer = noteCopyLayer()
      const file = layer[NOTE_FILE] as { attributes: Record<string, unknown>[] }
      const attributes = file.attributes.map((attribute) => {
        const copy = { ...attribute }
        if (!crossScope) delete copy.crossScope
        return copy
      })
      const { model: m, diagnostics } = await compileRights(
        policyDomain(writeRoles(), adminRoles(), commandCoreLayer(), {
          ...layer,
          [NOTE_FILE]: { ...file, attributes },
        })
      )
      expect(diagnostics).toEqual([])
      const runtime = buildRuntimeCatalog(m!)
      const client = buildClientCatalog(runtime, m!)
      const entries = [runtime.objects, client.objects].map((objects) =>
        objects.find((o) => o.name === "TicketNote")!
      )
      return {
        kernelHash: entries[0]!.kernelHash,
        refs: entries.map((entry) =>
          Object.fromEntries(
            entry.attributes.flatMap((a) =>
              a.ref === undefined ? [] : [[a.name, a.ref]]
            )
          )
        ),
      }
    }
    const marked = await noteOf(true)
    const plain = await noteOf(false)
    for (const refs of marked.refs) {
      expect(refs.site).toStrictEqual({
        object: idOf("Region"),
        constraint: "ticket_note_site_id_fkey",
        crossScope: true,
      })
      // Позначка — реквізиту, а не об'єкта: сусіднє посилання її не має.
      expect(refs.ticket).not.toHaveProperty("crossScope")
    }
    for (const refs of plain.refs) {
      expect(refs.site).toMatchObject({ object: idOf("Region") })
      expect(refs.site).not.toHaveProperty("crossScope")
    }
    expect(marked.kernelHash).toBe(plain.kernelHash)
  })

  it.each([
    [
      "a composite scoped parent",
      "Ticket",
      "ticket_checklist",
      ["org_id", "parent_id"],
    ],
    ["a simple unscoped parent", "Users", "users_devices", ["parent_id"]],
  ])(
    "a tabular section names its owner FK: %s",
    (_, object, table, columns) => {
      const [section] = objectOf(object).tabularSections
      expect(section!.parentConstraint).toBe(fkOf(table, columns))
      expect(
        section!.constraints.find((c) => c.name === section!.parentConstraint)
      ).toMatchObject({
        kind: "foreignKey",
        columns,
        references: [...columns.slice(0, -1), "id"],
      })
    }
  )

  it("the T0 schema rejects a section whose parentConstraint has no references", () => {
    const broken = {
      ...catalog,
      objects: catalog.objects.map((o) => ({
        ...o,
        tabularSections: o.tabularSections.map((s) => ({
          ...s,
          constraints: s.constraints.map((c) =>
            c.name === s.parentConstraint ? { ...c, references: undefined } : c
          ),
        })),
      })),
    }
    expect(runtimeCatalogSchema.safeParse(broken).success).toBe(false)
  })
})

/**
 * Значення рантайму на справжньому каталозі (`runtimeValuesLayer()`): факти,
 * за якими T3 кодує вхід і декодує рядок ядра, — з метаданих, а не з рукою
 * зібраного об'єкта unit-тестів T3.
 */
describe("buildRuntimeCatalog on runtime values", () => {
  let values: RuntimeCatalog
  beforeAll(async () => {
    const { model: m, diagnostics } = await compileRights(
      policyDomain(runtimeValuesLayer())
    )
    expect(diagnostics).toEqual([])
    values = buildRuntimeCatalog(m!)
  })
  const gauge = () => values.objects.find((o) => o.name === "Gauge")!
  const attribute = (name: string) =>
    gauge().attributes.find((a) => a.name === name)

  it("Numeric(30,10), BigInt, Json, Bytes and a BigInt array", () => {
    expect(attribute("amount")).toMatchObject({
      pgType: "numeric(30,10)",
      castType: "numeric",
      type: "Numeric",
      precision: 30,
      scale: 10,
    })
    expect(attribute("counter")).toMatchObject({
      castType: "bigint",
      type: "BigInt",
    })
    expect(attribute("payload")).toMatchObject({
      castType: "jsonb",
      type: "Json",
    })
    expect(attribute("blob")).toMatchObject({
      castType: "bytea",
      type: "Bytes",
    })
    expect(attribute("marks")).toMatchObject({
      pgType: "bigint[]",
      castType: "bigint[]",
      type: "BigInt",
      array: true,
    })
  })

  // Логічне ім'я значення — на вході й виході T3, мітку знає лише база.
  it("an enumeration reference carries names and labels, cast as text", () => {
    expect(attribute("level")).toMatchObject({
      castType: "text",
      type: "Ref",
      enumValues: [
        { name: "Low", label: "lvl_low" },
        { name: "High", label: "lvl_high" },
      ],
    })
  })

  it("a polymorphic pair lists its targets with their labels", () => {
    expect(attribute("subject")).toMatchObject({
      column: "subject_id",
      castType: "uuid",
      pair: {
        typeColumn: "subject_type",
        targets: [
          { object: { kind: "Catalog", name: "Project" }, label: "project" },
          { object: { kind: "Catalog", name: "Region" }, label: "region" },
        ],
      },
    })
  })

  it("a scoped tabular section names its composite owner FK", () => {
    const [lines] = gauge().tabularSections
    expect(lines!.parentConstraint).toBe("gauge_lines_org_id_parent_id_fkey")
    expect(
      lines!.constraints.find((c) => c.name === lines!.parentConstraint)
    ).toMatchObject({
      columns: ["org_id", "parent_id"],
      references: ["org_id", "id"],
    })
  })

  it("a custom String attribute has maxLength, also in a tabular section", () => {
    const log = values.objects.find((o) => o.name === "GaugeLog")!
    expect(log.attributes.find((a) => a.name === "note")).toMatchObject({
      pgType: "character varying(40)",
      castType: "character varying",
      type: "String",
      maxLength: 40,
    })
    const [lines] = gauge().tabularSections
    expect(lines!.name).toBe("lines")
    expect(lines!.attributes.find((a) => a.name === "note")).toMatchObject({
      castType: "character varying",
      maxLength: 40,
    })
    expect(lines!.attributes.find((a) => a.name === "qty")).toMatchObject({
      castType: "numeric",
      precision: 30,
      scale: 10,
    })
  })

  // Каталог рантайму не знає енам-типів (`castTypeOf` їх не приводить):
  // на `PgEnum` посилається лише колонка `CustomTable`, а каталог містить
  // лише види ядра команд. Тест тримає цей факт: коли довідник зможе
  // посилатися на `PgEnum`, він почервоніє й вимагатиме типу приведення.
  it("a catalog attribute cannot reference a PgEnum, so no quoted cast type comes from a catalog", async () => {
    const { diagnostics } = await compileRights(
      policyDomain(runtimeValuesLayer(), {
        "pg-enums/Mood/Mood.meta.json": {
          id: uuid(7590),
          kind: "PgEnum",
          name: "Mood",
          physicalName: "mood",
          values: ["calm"],
        },
        [GAUGE_LOG_FILE]: {
          attributes: [
            refAttribute(7591, "mood", "mood", {
              kind: "PgEnum",
              name: "Mood",
            }),
          ],
        },
      })
    )
    expect(diagnostics.map((d) => d.code)).toEqual([
      "reference.not-referenceable",
    ])
  })
})

/**
 * Лінивий атрибут (`docs/architecture/data-read.md` «Запит читання», В3): у
 * каталозі лише ефективно лінивий реквізит
 * шапки — явний `load: "lazy"` чи `Bytes` або `RichText` без `load`
 * (Р-B7-10); у ТЧ лінивих немає.
 */
describe("buildRuntimeCatalog: lazy attributes", () => {
  const gaugeOf = async (loads: Record<string, "eager" | "lazy">) => {
    const { model: m, diagnostics } = await compileRights(
      policyDomain(gaugeLoadLayer(loads))
    )
    expect(diagnostics).toEqual([])
    return buildRuntimeCatalog(m!).objects.find((o) => o.name === "Gauge")!
  }
  const loadOf = (object: RuntimeObject, name: string) =>
    object.attributes.find((a) => a.name === name)!.load

  it("Bytes of the header defaults to lazy; load overrides it", async () => {
    const defaults = await gaugeOf({ amount: "lazy" })
    expect(loadOf(defaults, "blob")).toBe("lazy")
    expect(loadOf(defaults, "amount")).toBe("lazy")
    expect(loadOf(defaults, "counter")).toBeUndefined()
    const eager = await gaugeOf({ blob: "eager" })
    expect(eager.attributes.find((a) => a.name === "blob")).not.toHaveProperty(
      "load"
    )
    const scan = defaults.tabularSections[0]!.attributes.find(
      (a) => a.name === "scan"
    )
    expect(scan).toMatchObject({ type: "Bytes" })
    expect(scan).not.toHaveProperty("load")
  })

  it("RichText of the header defaults to lazy, eager overrides it; in a section it is eager", async () => {
    const richTextGauge = async (loads: Record<string, "eager" | "lazy">) => {
      const { model: m, diagnostics } = await compileRights(
        policyDomain(gaugeRichTextLayer(loads))
      )
      expect(diagnostics).toEqual([])
      return buildRuntimeCatalog(m!).objects.find((o) => o.name === "Gauge")!
    }
    const defaults = await richTextGauge({})
    const article = defaults.attributes.find((a) => a.name === "article")
    expect(article).toMatchObject({ type: "RichText", load: "lazy" })
    const remark = defaults.tabularSections[0]!.attributes.find(
      (a) => a.name === "remark"
    )
    expect(remark).toMatchObject({ type: "RichText" })
    expect(remark).not.toHaveProperty("load")
    const eager = await richTextGauge({ article: "eager" })
    const explicit = eager.attributes.find((a) => a.name === "article")
    expect(explicit).toMatchObject({ type: "RichText" })
    expect(explicit).not.toHaveProperty("load")
  })
})

/**
 * Межа входу (`docs/architecture/server-command.md` «Межі входу», П1): у
 * каталозі — ефективне `maxBytes` кожного `Text`,
 * `Json`, `Bytes` і масиву, шапки й ТЧ, явне чи типове за типом; у решти
 * типів і в стандартних атрибутів без такого типу межі немає.
 */
describe("buildRuntimeCatalog: maxBytes", () => {
  const gaugeOf = async (maxBytes: Record<string, number>) => {
    const { model: m, diagnostics } = await compileRights(
      policyDomain(gaugeMaxBytesLayer(maxBytes))
    )
    expect(diagnostics).toEqual([])
    return buildRuntimeCatalog(m!).objects.find((o) => o.name === "Gauge")!
  }
  const KIB = 1024
  const limits = (attributes: readonly { name: string; maxBytes?: number }[]) =>
    Object.fromEntries(attributes.map((a) => [a.name, a.maxBytes]))

  it("defaults by type: Json and Bytes 1 MiB, Text and arrays 64 KiB", async () => {
    const gauge = await gaugeOf({})
    expect(limits(gauge.attributes)).toMatchObject({
      payload: 1024 * KIB,
      blob: 1024 * KIB,
      body: 64 * KIB,
      marks: 64 * KIB,
      amount: undefined,
      level: undefined,
      subject: undefined,
    })
    // Стандартний `Text` (`predefinedName`) теж має типову межу: явної
    // стандартному не задати; ключ, версія й скоуп межі не мають.
    expect(
      gauge.attributes
        .filter((a) => a.maxBytes !== undefined)
        .map((a) => a.name)
        .sort()
    ).toEqual(["blob", "body", "marks", "payload", "predefinedName"])
    expect(limits(gauge.tabularSections[0]!.attributes)).toEqual({
      qty: undefined,
      note: undefined,
      memo: 64 * KIB,
    })
  })

  it("an explicit maxBytes wins in the header and in a section", async () => {
    const gauge = await gaugeOf({ body: 300 * KIB, marks: 10, memo: 7 })
    expect(limits(gauge.attributes)).toMatchObject({
      body: 300 * KIB,
      marks: 10,
      payload: 1024 * KIB,
    })
    expect(limits(gauge.tabularSections[0]!.attributes).memo).toBe(7)
  })
})

/**
 * Колонка CHECK — побічний результат компілятора за фактично
 * призначеним іменем, а не розбір імені обмеження: Postgres повертає лише ім'я,
 * і мапінг `23514` на реквізит (спека П4 §6.10) бере колонку звідси.
 */
describe("buildRuntimeCatalog: CHECK columns", () => {
  const checksOf = async (files: Map<string, string>) => {
    const { model: m, diagnostics } = await compileRights(files)
    expect(diagnostics).toEqual([])
    return {
      model: m!,
      checks: buildRuntimeCatalog(m!)
        .objects.find((o) => o.name === "Gauge")!
        .constraints.filter((c) => c.kind === "check"),
    }
  }

  // Спека П4 §6.10 (`command.constraint`): правило рядка — колонки, які воно читає, у порядку колонок таблиці
  // (`num_nonnulls(amount, reading)`; порядок виразу тут збігається з таблицею,
  // тож порядок таблиці доводить наступний кейс).
  it("bounds, an enumeration label and a pair type name their column; a row rule names the columns it reads", async () => {
    const { checks } = await checksOf(
      withSql(policyDomain(runtimeValuesLayer()), gaugeRowRule())
    )
    expect(checks).toEqual([
      { name: "gauge_level_check", kind: "check", columns: ["level"] },
      { name: "gauge_reading_bounds", kind: "check", columns: ["reading"] },
      { name: "gauge_span", kind: "check", columns: ["amount", "reading"] },
      {
        name: "gauge_subject_type_check",
        kind: "check",
        columns: ["subject_type"],
      },
    ])
  })

  it("a row rule lists its columns in table order, each once", async () => {
    const { checks } = await checksOf(
      withSql(policyDomain(runtimeValuesLayer()), {
        layer: {},
        sql: {
          "catalogs/Gauge/Gauge.sql": `ALTER TABLE public.${GAUGE_TABLE} ADD CONSTRAINT gauge_order CHECK (counter IS NOT NULL OR (reading = 1 AND amount IS NULL) OR counter <> 2);`,
        },
      })
    )
    expect(checks.find((c) => c.name === "gauge_order")).toEqual({
      name: "gauge_order",
      kind: "check",
      columns: ["amount", "counter", "reading"],
    })
  })

  // Ім'я CHECK довгої таблиці обрізане до 63 байтів: мапа йде за призначеним
  // іменем, а не за перерахованим «таблиця_колонка_мітка».
  it("follows the assigned name of a truncated CHECK", async () => {
    const table = "gauge_log_" + "x".repeat(50)
    const files = policyDomain(runtimeValuesLayer(), {
      [GAUGE_LOG_FILE]: {
        physicalName: table,
        attributes: [
          {
            id: uuid(7517),
            name: "level",
            physicalName: "level",
            type: "Integer",
            positive: true,
          },
        ],
      },
    })
    const { model: m, diagnostics } = await compileRights(files)
    expect(diagnostics).toEqual([])
    const [check] = m!.physical.tables.find((t) => t.name === table)!.checks
    expect(check!.name).not.toBe(`${table}_level_bounds`)
    expect(
      buildRuntimeCatalog(m!)
        .objects.find((o) => o.name === "GaugeLog")!
        .constraints.filter((c) => c.kind === "check")
    ).toEqual([{ name: check!.name, kind: "check", columns: ["level"] }])
  })

  // Порядок значень — лише в метаданих (#1023): він міняє сортування, а не базу.
  it("another order of the values changes the catalog and no table", async () => {
    const files = policyDomain(runtimeValuesLayer())
    const { model: before } = await checksOf(files)
    const path = [...files.keys()].find((name) =>
      files.get(name)!.includes('"lvl_low"')
    )!
    const meta = JSON.parse(files.get(path)!) as { values: unknown[] }
    expect(meta.values.length).toBeGreaterThan(1)
    meta.values.reverse()
    const { model: after } = await checksOf(
      new Map(files).set(path, JSON.stringify(meta))
    )
    const valuesOf = (m: typeof before) =>
      buildRuntimeCatalog(m)
        .objects.find((o) => o.name === "Gauge")!
        .attributes.find((a) => a.name === "level")!
        .enumValues!.map((v) => v.name)
    expect(valuesOf(after)).toEqual(valuesOf(before).reverse())
    expect(after.physical).toEqual(before.physical)
  })

  // Мапа — не частина знімка: хеш фікстури той самий, що до появи мапи
  // (обчислений на коміті до неї). Літерал хешу змінює будь-яка нова чи
  // змінена згенерована одиниця, зміна фікстури, платформних таблиць знімка,
  // контрактів чи правила ідентичності одиниць (`sql/identity.ts`).
  it("stays outside the canonical snapshot and the hash", async () => {
    const { model: m } = await checksOf(policyDomain(runtimeValuesLayer()))
    expect(m.checkColumns.length).toBeGreaterThan(0)
    expect(canonicalSnapshot(m)).not.toHaveProperty("checkColumns")
    expect(await modelHash({ ...m, checkColumns: [] })).toBe(m.hash)
    expect(m.hash).toBe(
      "515ead889b72a8ef7a4a76e15e2055deb4f21b2cd1fc0bf1a799b2acb4abf426"
    )
  })
})

/**
 * Позначка `copy`: копія носія прав змінюється без версії рядка, тож
 * частковий маркер `known` мусить нести її поточною. Позначка лежить у
 * `CompiledModel.copyColumns`, не у фізичному знімку, тож `snapshotHash` не
 * змінюється.
 */
describe("buildRuntimeCatalog: copy", () => {
  const sectionAttributes = (catalog: RuntimeCatalog | ClientCatalog) =>
    catalog.objects.flatMap((o) =>
      o.tabularSections.flatMap((s) =>
        s.attributes.map((a) => [`${o.name}.${s.name}.${a.name}`, a] as const)
      )
    )
  const headerAttributes = (catalog: RuntimeCatalog | ClientCatalog) =>
    catalog.objects.flatMap((o) =>
      o.attributes.map((a) => [`${o.name}.${a.name}`, a] as const)
    )
  const copies = (catalog: RuntimeCatalog | ClientCatalog) =>
    [...headerAttributes(catalog), ...sectionAttributes(catalog)]
      .filter(([, a]) => a.copy === true)
      .map(([name]) => name)
      .sort()
  const expected = [
    "Task.checklist.assignee_id",
    "Task.checklist.project_id",
    "Task.checklist.region_id",
    "TaskComment.attachments.task_id_assignee_id",
    "TaskComment.task_id_assignee_id",
    "TaskReport.task_id_assignee_id",
    "Ticket.checklist.assignee_id",
    "Ticket.checklist.project_id",
    "Ticket.checklist.region_id",
  ]

  it("a header and a tabular section copy carry copy: true in the runtime and client catalogs", () => {
    expect(copies(catalog)).toEqual(expected)
    expect(copies(buildClientCatalog(catalog, model))).toEqual(expected)
  })

  it("an ordinary attribute has no copy field", () => {
    const client = buildClientCatalog(catalog, model)
    const ordinary = [catalog, client]
      .flatMap((c) => [...headerAttributes(c), ...sectionAttributes(c)])
      .filter(([name]) => !expected.includes(name))
    expect(ordinary.length).toBeGreaterThan(0)
    for (const [name, attribute] of ordinary) {
      expect(attribute, name).not.toHaveProperty("copy")
    }
  })

  it("changes neither kernelHash nor snapshotHash", async () => {
    expect(canonicalSnapshot(model)).not.toHaveProperty("copyColumns")
    expect(await modelHash({ ...model, copyColumns: new Map() })).toBe(
      model.hash
    )
    const bare = buildRuntimeCatalog({ ...model, copyColumns: new Map() })
    expect(copies(bare)).toEqual([])
    expect(bare.snapshotHash).toBe(catalog.snapshotHash)
    expect(bare.objects.map((o) => [o.name, o.kernelHash])).toEqual(
      catalog.objects.map((o) => [o.name, o.kernelHash])
    )
  })
})

/**
 * Факти створення тенанта (спека П4 §6.3, §6.13): ядро кореня й довідник
 * членства, з яких T3 генерує id і перевіряє `creatorMember`.
 */
describe("buildRuntimeCatalog: scope root creation", () => {
  let roots: RuntimeCatalog
  const compiledRoots = async () => {
    const { model: m, diagnostics } = await compileRights(rootCreationDomain())
    expect(diagnostics).toEqual([])
    return buildRuntimeCatalog(m!)
  }
  beforeAll(async () => {
    roots = await compiledRoots()
  })
  const object = (name: string) => roots.objects.find((o) => o.name === name)!

  it("a root with a creator names its membership catalog; a root without one has none", () => {
    expect(object("Organization").operations?.create).toEqual({
      function: { schema: "public", name: "organization_create_root" },
      context: "create",
      root: { membership: object("OrgMember").id },
    })
    expect(object("Branch").operations?.create).toEqual({
      function: { schema: "public", name: "branch_create_root" },
      context: "create",
      root: {},
    })
    expect(object("OrgMember").operations?.create).not.toHaveProperty("root")
    expect(object("OrgRoleAssignments").operations?.create).not.toHaveProperty(
      "root"
    )
  })

  // Клієнт мапить `creatorMember` записом довідника членства без
  // `operations` (В8): UUID той самий, що в ядра кореня.
  it("creatorMembership: a root with a creator names its membership catalog", () => {
    expect(object("Organization").creatorMembership).toBe(
      object("Organization").operations?.create?.root?.membership
    )
    expect(object("Organization").creatorMembership).toBe(
      object("OrgMember").id
    )
    expect(object("Branch")).not.toHaveProperty("creatorMembership")
    expect(object("OrgMember")).not.toHaveProperty("creatorMembership")
  })

  // Клієнт не має `operations`: ознаку кореня з ядром створення дає
  // `rootCreate` (`docs/architecture/client-write.md`, вступ), той самий факт, що й `operations.create.root`.
  it("rootCreate: only a root with its own create core", () => {
    expect(object("Organization").rootCreate).toBe(true)
    expect(object("Branch").rootCreate).toBe(true)
    for (const name of ["OrgMember", "OrgRoleAssignments"])
      expect(object(name)).not.toHaveProperty("rootCreate")
  })

  it("a membership catalog names its user column", () => {
    expect(object("OrgMember").membership).toEqual({ userColumn: "user_id" })
    expect(object("BranchMember").membership).toEqual({
      userColumn: "user_id",
    })
    expect(object("OrgRoleAssignments")).not.toHaveProperty("membership")
  })

  it("is deterministic and passes the T0 schema", async () => {
    expect(runtimeCatalogSchema.parse(roots)).toEqual(roots)
    expect(JSON.stringify(await compiledRoots())).toBe(JSON.stringify(roots))
  })

  it.each<[string, (catalog: RuntimeCatalog) => RuntimeCatalog]>([
    [
      "a membership outside the catalog",
      (c) => ({
        ...c,
        objects: c.objects.filter((o) => o.name !== "OrgMember"),
      }),
    ],
    [
      "a membership object without its membership facts",
      (c) => ({
        ...c,
        objects: c.objects.map((o) =>
          o.name === "OrgMember" ? { ...o, membership: undefined } : o
        ),
      }),
    ],
  ])("the T0 schema rejects %s", (_, broken) => {
    expect(runtimeCatalogSchema.safeParse(broken(roots)).success).toBe(false)
  })
})

/**
 * Контракт ядра (`docs/architecture/client-data.md`
 * «Звірка сумісності й контракт сесії», В5): `kernelHash` — хеш лише функцій
 * і контекстів операцій. Сумісна зміна метаданих не робить стару збірку застарілою, а
 * зміна форми ядра — робить.
 */
describe("kernelHash", () => {
  type Json = Record<string, unknown>
  type Files = Map<string, string>
  const edit =
    (path: string, change: (meta: Json) => void) =>
    (files: Files): Files => {
      const meta = JSON.parse(files.get(path)!) as Json
      change(meta)
      return new Map(files).set(path, JSON.stringify(meta))
    }
  const renamed =
    (element: string[], newName: string) =>
    async (files: Files): Promise<Files> => {
      const result = await renameElement(files, {
        target: { kind: "Catalog", name: "Ticket", element },
        newName,
      })
      expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual(
        []
      )
      return applyChanges(files, result.changes)
    }
  const optional = (id: number, name: string) => ({
    id: uuid(id),
    name,
    physicalName: name,
    type: "String",
    length: 20,
  })
  const attributesOf = (meta: Json) => meta.attributes as Json[]
  const checklistOf = (meta: Json) =>
    (meta.tabularSections as Json[]).find((s) => s.name === "checklist")!

  it("every entry hashes its operations", () => {
    for (const entry of catalog.objects) {
      expect(entry.kernelHash, entry.name).toBe(kernelHashOf(entry.operations))
    }
  })

  // Кожен довідник ядра має `update`, тож запису без `operations` у
  // скомпільованому каталозі немає: хеш порожньої форми перевіряємо прямо.
  // Літерал — sha256 тексту `{}`: від середовища й компіляції не залежить.
  it("an entry without operations hashes the empty canonical form", () => {
    expect(kernelHashOf(undefined)).toBe(kernelHashOf({}))
    expect(kernelHashOf(undefined)).toBe(
      "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"
    )
  })

  it.each<[string, (files: Files) => Files | Promise<Files>]>([
    [
      "renaming the object",
      async (f) => {
        const result = await renameElement(f, {
          target: { kind: "Catalog", name: "Ticket" },
          newName: "Issue",
        })
        expect(result.ok).toBe(true)
        return applyChanges(f, result.changes)
      },
    ],
    ["renaming an attribute", renamed(["watchers"], "followers")],
    ["renaming a tabular section", renamed(["checklist"], "todo")],
    [
      "a new optional header attribute",
      edit(TICKET_FILE, (m) => {
        m.attributes = [...attributesOf(m), optional(6990, "memo")]
      }),
    ],
    [
      "a new optional tabular section attribute",
      edit(TICKET_FILE, (m) => {
        const section = checklistOf(m)
        section.attributes = [
          ...(section.attributes as Json[]),
          optional(6991, "memo"),
        ]
      }),
    ],
    [
      "a presentation change",
      edit(TICKET_FILE, (m) => {
        m.standardAttributeOverrides = {
          deletionMark: { description: { en: "Archived" } },
        }
      }),
    ],
    [
      "a role's action grant",
      edit(ROLE_FILE("TicketOwnWriter"), (m) => {
        const [first] = m.grants as { grant: { actions: string[] } }[]
        first!.grant.actions = ["read", "create", "update"]
      }),
    ],
    [
      "another object",
      edit(BULLETIN_FILE, (m) => {
        m.attributes = [...attributesOf(m), optional(6992, "memo")]
      }),
    ],
    [
      "a load change",
      edit(TICKET_FILE, (m) => {
        m.attributes = attributesOf(m).map((a) =>
          a.name === "watchers" ? { ...a, load: "lazy" } : a
        )
      }),
    ],
  ])("%s keeps the catalog's kernelHash", async (_, change) => {
    const { model: changed, diagnostics } = await compileRights(
      await change(files())
    )
    expect(
      diagnostics.flatMap((d) => (d.severity === "error" ? [d.code] : []))
    ).toEqual([])
    // Без цього кейс нічого б не доводив: зміна мусить дійти до моделі.
    expect(changed!.hash).not.toBe(model.hash)
    const ticket = buildRuntimeCatalog(changed!).objects.find(
      (o) => o.id === TICKET_ID
    )
    expect(ticket?.kernelHash).toBe(objectOf("Ticket").kernelHash)
  })

  // Хеш покриває форму `operations`, а з нею — довідник членства кореня з
  // творцем: без `rootCreator` контракт створення кореня інший.
  it("adding rootCreator to a role changes the root's kernelHash", async () => {
    const rootOf = async (files: Files) => {
      const { model: m, diagnostics } = await compileRights(files)
      expect(
        diagnostics.flatMap((d) => (d.severity === "error" ? [d.code] : []))
      ).toEqual([])
      return buildRuntimeCatalog(m!).objects
    }
    const withCreator = await rootOf(rootCreationDomain())
    const root = withCreator.find((o) => o.creatorMembership !== undefined)!
    const without = await rootOf(
      edit(ROLE_FILE("TenantOwner"), (m) => {
        delete m.rootCreator
      })(rootCreationDomain())
    )
    const before = without.find((o) => o.id === root.id)!
    expect(before.creatorMembership).toBeUndefined()
    expect(root.kernelHash).not.toBe(before.kernelHash)
  })

  it("other functions, contexts or actions give other hashes", () => {
    const operations = objectOf("OrgRoleAssignments").operations!
    const update = operations.update!
    const variants = [
      operations,
      { ...operations, update: { ...update, context: "update" as const } },
      {
        ...operations,
        update: {
          ...update,
          function: { ...update.function, name: "other_save" },
        },
      },
      { ...operations, delete: undefined },
    ]
    expect(new Set(variants.map(kernelHashOf)).size).toBe(variants.length)
  })
})

// Поля прав клієнтського каталогу (`docs/architecture/client-data.md` «Кеш прав клієнта»): публічне читання, контракт прав і прапорець каталогу.
describe("buildRuntimeCatalog: rights snapshot fields", () => {
  it("publicRead follows access.publicRead: authenticated for the user role only", () => {
    expect(objectOf("Bulletin").publicRead).toBe("authenticated")
    expect(objectOf("Project").publicRead).toBeUndefined()
    expect(objectOf("Project")).not.toHaveProperty("publicRead")
  })

  // Р-D1-12: `publicRead` каталогу — лише за `opensEveryRow`; умовний клієнт
  // вважав би відкритими й чернетки. `published` будівник контрактів ще не
  // заповнює (Р-D1-2), тож контракт — вручну.
  it("a conditional publicRead is not the publicRead of the catalog", () => {
    const bulletin = model.objects.find((o) => o.name === "Bulletin")!
    const conditional = buildRuntimeCatalog({
      ...model,
      contracts: {
        ...model.contracts,
        access: model.contracts.access.map((a) =>
          a.objectId === bulletin.id
            ? {
                ...a,
                published: { column: "published", mark: "deletion_mark" },
              }
            : a
        ),
      },
    }).objects.find((o) => o.name === "Bulletin")
    expect(conditional).toBeDefined()
    expect(conditional).not.toHaveProperty("publicRead")
  })

  it("anon public read, which opens both request roles, is `anon`", async () => {
    const { model: anon, diagnostics } = await compileRights(
      policyDomain(writeRoles(), adminRoles(), commandCoreLayer(), {
        [REGION_FILE]: { publicRead: "anon" },
      })
    )
    expect(diagnostics).toEqual([])
    const region = buildRuntimeCatalog(anon!).objects.find(
      (o) => o.name === "Region"
    )
    expect(region?.publicRead).toBe("anon")
  })

  it("rights is present exactly on the objects with a rights contract", () => {
    const withContract = new Set(model.contracts.rights.map((r) => r.objectId))
    expect(withContract.size).toBeGreaterThan(0)
    for (const object of catalog.objects) {
      expect(object.rights !== undefined, object.name).toBe(
        withContract.has(object.id)
      )
    }
    // Фікстура дає контракт кожному довіднику: відсутність перевіряємо на
    // моделі без контракту одного з них.
    const first = catalog.objects[0]!
    const stripped = buildRuntimeCatalog({
      ...model,
      contracts: {
        ...model.contracts,
        rights: model.contracts.rights.filter((r) => r.objectId !== first.id),
      },
    })
    const entry = stripped.objects.find((o) => o.id === first.id)!
    expect(entry).not.toHaveProperty("rights")
  })

  it("selfSignUp is carried only when the project sets it", () => {
    const withFlag = (selfSignUp: boolean) =>
      buildRuntimeCatalog({
        ...model,
        project: { ...model.project, selfSignUp },
      })
    expect(withFlag(true).selfSignUp).toBe(true)
    expect(withFlag(false)).not.toHaveProperty("selfSignUp")
  })

  it("carries the sort language of the project into both catalogs", () => {
    const languages = (sortLanguage?: string) => {
      const changed = {
        ...model,
        project: { ...model.project, sortLanguage },
      }
      const runtime = buildRuntimeCatalog(changed)
      return [
        runtime.sortLanguage,
        buildClientCatalog(runtime, changed).sortLanguage,
      ]
    }
    expect(languages("uk")).toEqual(["uk", "uk"])
    expect(languages()).toEqual(["en-US", "en-US"])
  })

  it("carries the time zone of the project into both catalogs", () => {
    const changed = {
      ...model,
      project: { ...model.project, timezone: "Europe/Kyiv" },
    }
    const runtime = buildRuntimeCatalog(changed)
    expect([
      runtime.timezone,
      buildClientCatalog(runtime, changed).timezone,
    ]).toEqual(["Europe/Kyiv", "Europe/Kyiv"])
    // Каталог, зібраний до появи поля, — явна відмова, а не тихий UTC.
    for (const [schema, built] of [
      [runtimeCatalogSchema, runtime],
      [clientCatalogSchema, buildClientCatalog(runtime, changed)],
    ] as const) {
      const old: Record<string, unknown> = { ...built }
      delete old.timezone
      expect(
        schema.safeParse(old).error?.issues.map((issue) => issue.path)
      ).toEqual([["timezone"]])
    }
  })

  it("rightsSnapshot is set when the project has rights functions", () => {
    expect(hasRightsFunctions(model.contracts)).toBe(true)
    expect(catalog.rightsSnapshot).toBe(true)
  })

  it("without rights functions the catalog flag is absent, the entry fields stay", () => {
    const bare = buildRuntimeCatalog({
      ...model,
      contracts: { ...model.contracts, roles: [] },
    })
    expect(bare).not.toHaveProperty("rightsSnapshot")
    // Поля запису — з доступу й контрактів, а не з прапорця проєкту.
    expect(bare.objects.map((o) => o.publicRead)).toEqual(
      catalog.objects.map((o) => o.publicRead)
    )
  })

  it("does not change kernelHash", () => {
    for (const object of catalog.objects) {
      expect(object.kernelHash, object.name).toBe(
        kernelHashOf(object.operations)
      )
    }
  })
})

describe("buildRuntimeCatalog: publicRead moves snapshotHash only", () => {
  it("another publicRead changes snapshotHash, not kernelHash", async () => {
    const withRegion = async (layer: Layer) => {
      const { model: m, diagnostics } = await compileRights(
        policyDomain(writeRoles(), adminRoles(), commandCoreLayer(), layer)
      )
      expect(diagnostics).toEqual([])
      return buildRuntimeCatalog(m!)
    }
    const open = await withRegion({ [REGION_FILE]: { publicRead: "anon" } })
    const closed = await withRegion({ [REGION_FILE]: {} })
    expect(open.snapshotHash).not.toBe(closed.snapshotHash)
    const hashes = (c: RuntimeCatalog) =>
      c.objects.map((o) => [o.name, o.kernelHash])
    expect(hashes(open)).toEqual(hashes(closed))
  })
})

// Контракт прав запису (`docs/architecture/client-data.md` «Кеш прав клієнта»).
describe("buildRuntimeCatalog: rights contract", () => {
  const dimension = { form: "dimension", dimensionId: REGION_DIMENSION_ID }
  const actions = (names: readonly string[], extents: readonly unknown[]) =>
    names.map((action) => ({ action, extents }))
  const WRITES = ["read", "create", "update", "markDeletion", "delete"]
  const member = { scopeKind: ORG_KIND_ID }

  it("any, own by a member, a dimension relation and a container binding", () => {
    expect(objectOf("Ticket").rights).toEqual({
      actions: actions(WRITES, [{ form: "any" }, { form: "own" }, dimension]),
      ownership: [{ carrier: { attribute: "assignee" }, owner: member }],
      access: [
        {
          dimensionId: REGION_DIMENSION_ID,
          carrier: { attribute: "region" },
          fresh: true,
          subject: member,
        },
      ],
      binding: { containerId: PROJECT_ID, carrier: { attribute: "project" } },
      readBoundary: ["tenant"],
      scopeSet: "membership",
    })
  })

  it("a path carrier is its copy attribute", () => {
    const rights = objectOf("TaskComment").rights!
    expect(rights.ownership).toEqual([
      { carrier: { attribute: "task_id_assignee_id" }, owner: member },
    ])
    expect(attributeOf("TaskComment", "task_id_assignee_id")).toMatchObject({
      type: "Raw",
      copy: true,
    })
  })

  it("the Users catalog: the key carrier and the users read boundary", () => {
    expect(objectOf("Users").rights).toEqual({
      actions: actions(WRITES, [{ form: "any" }, { form: "own" }]),
      ownership: [{ carrier: { key: true }, owner: { users: true } }],
      access: [],
      readBoundary: ["users"],
    })
  })

  // Рівність цілого значення: перелік колонок дії (шапка, наслідки) сюди не
  // потрапляє, а з ним і ключ запису.
  it("an independent register: append, write and the extents of its contract in both catalogs", async () => {
    const { model: m, diagnostics } = await compileRights(
      policyDomain(writableRegister(), postingK3Layer())
    )
    expect(
      diagnostics.flatMap((d) => (d.severity === "error" ? [d.code] : []))
    ).toEqual([])
    const runtime = buildRuntimeCatalog(m!)
    const rights = {
      actions: actions(
        ["read", "append", "write"],
        [{ form: "any" }, dimension]
      ),
      ownership: [],
      access: [
        {
          dimensionId: REGION_DIMENSION_ID,
          carrier: { attribute: "region" },
          fresh: true,
          subject: member,
        },
      ],
      readBoundary: ["tenant"],
      scopeSet: "membership",
    }
    for (const { registers } of [runtime, buildClientCatalog(runtime, m!)]) {
      const of = (name: string) => registers!.find((r) => r.name === name)!
      expect(of("RegionNotes").rights).toEqual(rights)
      // Рухи пише проведення, хоч контракт прав регістр накопичення має.
      expect(of("TaskHours")).not.toHaveProperty("rights")
      expect(of("TaskTurnover")).not.toHaveProperty("rights")
    }
    expect(m!.contracts.rights.map((r) => r.kindLabel)).toContain("task_hours")
    const notes = runtime.registers!.find((r) => r.name === "RegionNotes")!
    expect(registerReadHashOf(notes)).toBe(notes.readHash)
  })

  it("publicRead lifts the tenant boundary, the scope set stays", () => {
    expect(objectOf("Bulletin").rights).toMatchObject({
      readBoundary: [],
      scopeSet: "membership",
    })
  })

  it("a scope root: an author carrier only when createdBy owns it", async () => {
    expect(objectOf("Organization").rights).toMatchObject({ root: {} })
    expect(objectOf("Ticket").rights).not.toHaveProperty("root")
    const { model: roots, diagnostics } =
      await compileRights(rootCreationDomain())
    expect(diagnostics).toEqual([])
    const organization = buildRuntimeCatalog(roots!).objects.find(
      (o) => o.name === "Organization"
    )!
    expect(organization.rights).toMatchObject({
      ownership: [
        { carrier: { attribute: "createdBy" }, owner: { users: true } },
        { carrier: { attribute: "owner" }, owner: { users: true } },
      ],
      root: { author: { attribute: "createdBy" } },
    })
  })

  // Функція виміру суб'єкта не має: значення дає вона сама.
  it.each<[string, () => Promise<CompileResult>, object]>([
    [
      "a dimension function",
      () =>
        compiledPolicyDomain({ "sql/public/region.sql": DIMENSION_SQL }, [
          writeRoles(),
          adminRoles(),
          commandCoreLayer(),
          dimensionFunction(),
        ]),
      {},
    ],
    [
      "a relation through an adopted CustomTable",
      () =>
        compileRights(
          policyDomain(
            writeRoles(),
            adminRoles(),
            commandCoreLayer(),
            adoptedRegionRelation()
          )
        ),
      { subject: member },
    ],
  ])("%s is not fresh", async (_, build, subject) => {
    const { model: m, diagnostics } = await build()
    expect(diagnostics).toEqual([])
    const ticket = buildRuntimeCatalog(m!).objects.find(
      (o) => o.name === "Ticket"
    )!
    expect(ticket.rights!.access).toEqual([
      {
        dimensionId: REGION_DIMENSION_ID,
        carrier: { attribute: "region" },
        fresh: false,
        ...subject,
      },
    ])
  })

  it("a verbatim set function of the scope kind gives scopeSet verbatim", async () => {
    const { model: m, diagnostics } = await compileRights(signalTopicDomain())
    expect(diagnostics).toEqual([])
    const scoped = buildRuntimeCatalog(m!).objects.filter(
      (o) => o.scopeKindId === ORG_KIND_ID
    )
    expect(scoped.length).toBeGreaterThan(0)
    for (const object of scoped) {
      // Ім'я виду — ключ, яким застосунок називає вибраний скоуп.
      expect(object.scopeKindName, object.name).toBe("org")
      expect(object.rights?.scopeSet, object.name).toBe("verbatim")
    }
  })

  it("a carrier that is neither an attribute nor the key fails the compiler", () => {
    const ticket = model.contracts.rights.find((r) => r.objectId === TICKET_ID)!
    const broken = {
      ...ticket,
      ownership: [
        { ...ticket.ownership[0]!, column: "version", value: "version" },
      ],
    }
    expect(() =>
      buildRuntimeCatalog({
        ...model,
        contracts: {
          ...model.contracts,
          rights: model.contracts.rights.map((r) =>
            r === ticket ? broken : r
          ),
        },
      })
    ).toThrow(
      /rights carrier version of ticket is neither an attribute nor the key/
    )
  })

  it("another contract changes snapshotHash, not kernelHash", async () => {
    const withTicket = async (layer: Layer) => {
      const { model: m, diagnostics } = await compileRights(
        policyDomain(writeRoles(), adminRoles(), commandCoreLayer(), layer)
      )
      expect(diagnostics).toEqual([])
      return buildRuntimeCatalog(m!)
    }
    const owned = await withTicket({})
    // Інший носій власності — факт лише контракту прав, не ядра команд.
    const unowned = await withTicket({
      [TICKET_FILE]: { ownership: ["createdBy"] },
    })
    const ticketOf = (c: RuntimeCatalog) =>
      c.objects.find((o) => o.name === "Ticket")!
    expect(ticketOf(owned).rights).not.toEqual(ticketOf(unowned).rights)
    expect(owned.snapshotHash).not.toBe(unowned.snapshotHash)
    const hashes = (c: RuntimeCatalog) =>
      c.objects.map((o) => [o.name, o.kernelHash])
    expect(hashes(owned)).toEqual(hashes(unowned))
  })
})

// Сховище файлів довідника (ПГ-5 Р9): межа й типи доходять до обох каталогів.
describe("buildRuntimeCatalog: storage", () => {
  const storage = { maxBytes: 2048, mediaTypes: ["application/pdf"] }
  const modelWithRegion = async (layer: Layer) => {
    const { model: m, diagnostics } = await compileRights(
      policyDomain(writeRoles(), adminRoles(), commandCoreLayer(), layer)
    )
    expect(diagnostics).toEqual([])
    return m!
  }
  const withRegion = async (layer: Layer) =>
    buildRuntimeCatalog(await modelWithRegion(layer))

  it("is carried by the entry that declares it, in both catalogs, and only there", async () => {
    const storedModel = await modelWithRegion({ [REGION_FILE]: { storage } })
    const stored = buildRuntimeCatalog(storedModel)
    const region = stored.objects.find((o) => o.name === "Region")
    expect(region?.storage).toEqual(storage)
    expect(runtimeCatalogSchema.safeParse(stored).success).toBe(true)
    for (const o of stored.objects.filter((o) => o.name !== "Region")) {
      expect(o, o.name).not.toHaveProperty("storage")
    }
    expect(
      buildClientCatalog(stored, storedModel).objects.find(
        (o) => o.name === "Region"
      )?.storage
    ).toEqual(storage)
  })

  it("names a row by its file name in both catalogs, with the limit of the name", async () => {
    const storedModel = await modelWithRegion({ [REGION_FILE]: { storage } })
    const stored = buildRuntimeCatalog(storedModel)
    for (const { objects } of [
      stored,
      buildClientCatalog(stored, storedModel),
    ]) {
      const region = objects.find((o) => o.name === "Region")!
      expect(region.presentation?.attribute).toBe("fileName")
      expect(
        region.attributes.find((a) => a.name === "fileName")?.maxBytes
      ).toBe(1024)
    }
    const found = stored.objects.find((o) => o.name === "Region")
    expect(found?.search?.fields).toEqual(["fileName", "code", "description"])
  })

  it("moves snapshotHash, so a client with the old limits is stale", async () => {
    const stored = await withRegion({ [REGION_FILE]: { storage } })
    const bigger = await withRegion({
      [REGION_FILE]: { storage: { ...storage, maxBytes: 4096 } },
    })
    const plain = await withRegion({ [REGION_FILE]: {} })
    expect(
      new Set([stored, bigger, plain].map((c) => c.snapshotHash)).size
    ).toBe(3)
  })
})

// Р-D1-12, інваріант 14: умовний `publicRead` не відкриває об'єкта жодному
// каталогу; роль умови — лише в `publicReadPublished` каталогу рантайму.
// `post` і `unpost` — операції проведення документа, не публікації.
const OLD_OPERATIONS = new Set([
  "create",
  "update",
  "markDeletion",
  "delete",
  "post",
  "unpost",
])
describe("buildRuntimeCatalog: conditional publicRead", () => {
  let sinkModel: CompiledModel
  let sink: RuntimeCatalog
  beforeAll(async () => {
    await loadShapeParsers()
    const result = await compile(kitchenSink())
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    sinkModel = result.model!
    sink = buildRuntimeCatalog(sinkModel)
  })

  const entry = (name: string): RuntimeObject => {
    const found = sink.objects.find((o) => o.name === name)
    expect(found, name).toBeDefined()
    return found!
  }

  // Без нього форма не дала б новому рядку типового значення.
  it("defaultValue of a tabular section attribute reaches the client catalog", () => {
    const [barcodes] = buildClientCatalog(sink, sinkModel).objects.find(
      (o) => o.name === "Item"
    )!.tabularSections
    expect(
      barcodes!.attributes.find((a) => a.name === "barcodeNote")
    ).toMatchObject({ insert: true, defaultValue: "none" })
  })

  it.each(["Partner", "Item"])(
    "%s: the role is publicReadPublished, there is no publicRead",
    (name) => {
      expect(entry(name).publicReadPublished).toBe("anon")
      expect(entry(name)).not.toHaveProperty("publicRead")
    }
  )

  // Р-D1-11: цілі публікації — лише в умовного об'єкта, з дією-іменем операції.
  it("publish and unpublish targets exist on conditional objects only", () => {
    for (const name of ["Partner", "Item"]) {
      const ops = entry(name).operations
      expect(ops?.publish?.context, name).toBe("publish")
      expect(ops?.unpublish?.context, name).toBe("unpublish")
      expect(ops?.publish?.function.name, name).toMatch(/_publish$/)
      expect(ops?.unpublish?.function.name, name).toMatch(/_unpublish$/)
    }
    for (const o of sink.objects.filter(
      (o) => o.publicReadPublished === undefined
    )) {
      expect(o.operations ?? {}, o.name).not.toHaveProperty("publish")
      expect(o.operations ?? {}, o.name).not.toHaveProperty("unpublish")
    }
  })

  // Інваріант §2 плану: об'єкт без умови не змінює ядра — хеш рахується з тих
  // самих чотирьох операцій, нових ключів у нього немає.
  it("keeps the kernel of an unconditional object: no new keys in its hash input", () => {
    for (const o of sink.objects.filter(
      (o) => o.publicReadPublished === undefined
    )) {
      expect(
        Object.keys(o.operations ?? {}).filter((k) => !OLD_OPERATIONS.has(k)),
        o.name
      ).toEqual([])
      expect(o.kernelHash, o.name).toBe(kernelHashOf(o.operations))
    }
    // Умовний хешує й операції публікації: ядро справді інше.
    const { publish, unpublish, ...rest } = entry("Item").operations!
    expect(publish).toBeDefined()
    expect(unpublish).toBeDefined()
    expect(entry("Item").kernelHash).not.toBe(kernelHashOf(rest))
  })

  it("an unconditional publicRead has no publicReadPublished", () => {
    for (const o of sink.objects.filter((o) => o.publicRead !== undefined))
      expect(o, o.name).not.toHaveProperty("publicReadPublished")
    expect(objectOf("Bulletin")).not.toHaveProperty("publicReadPublished")
  })

  it("the client catalog opens no conditional object", () => {
    const client = buildClientCatalog(sink, sinkModel)
    for (const name of ["Partner", "Item"]) {
      const o = client.objects.find((c) => c.name === name)
      expect(o, name).toBeDefined()
      expect(o).not.toHaveProperty("publicRead")
      expect(o).not.toHaveProperty("publicReadPublished")
    }
  })

  it("the condition leaves the kernelHash as it was", () => {
    for (const name of ["Partner", "Item"]) {
      const o = entry(name)
      expect(o.kernelHash).toBe(kernelHashOf(o.operations))
    }
    const bare = buildRuntimeCatalog({
      ...sinkModel,
      contracts: {
        ...sinkModel.contracts,
        access: sinkModel.contracts.access.map((a) => ({
          ...a,
          published: undefined,
        })),
      },
    })
    expect(bare.objects.map((o) => [o.name, o.kernelHash])).toEqual(
      sink.objects.map((o) => [o.name, o.kernelHash])
    )
  })
})

/**
 * Перелік запобіжників агента (`docs/architecture/server-command.md`
 * «Помилки»): за ним T3 називає об'єкт відмови `handler-reads-adopted`.
 */
describe("buildRuntimeCatalog: agent guards", () => {
  const reader = adoptedReaderHandler()
  const guardedFiles = () =>
    withSql(
      policyDomain(postingK3Layer(), reader.layer, {
        "catalogs/Twin/Twin.meta.json": catalogOf(uuid(9941), "Twin", "twin", {
          // Та сама фізична назва, що в `TaskComment`, в іншій схемі
          schema: "audit",
          physicalName: "task_comment",
        }),
        "event-subscriptions/Reads/Reads.meta.json": {
          id: uuid(9942),
          kind: "EventSubscription",
          name: "Reads",
          physicalName: "reads",
          sources: objects(
            ["Catalog", "Twin"],
            ["InformationRegister", "ReportNote"]
          ),
          event: "onWrite",
          handler: { schema: "public", name: "count_comment" },
        },
      }),
      reader
    )

  it("lists every guarded table, also of a register that documents write", async () => {
    const { model: m, diagnostics } = await compileRights(guardedFiles())
    expect(
      diagnostics.flatMap((d) => (d.severity === "error" ? [d.code] : []))
    ).toEqual([])
    const runtime = buildRuntimeCatalog(m!)
    expect(runtime.agentGuards).toEqual([
      {
        table: { schema: "audit", name: "task_comment" },
        object: { kind: "Catalog", name: "Twin" },
      },
      {
        table: { schema: "public", name: "report_note" },
        object: { kind: "InformationRegister", name: "ReportNote" },
      },
      {
        table: { schema: "public", name: "task_comment" },
        object: { kind: "Catalog", name: "TaskComment" },
      },
    ])
    // Рівно ті таблиці, на яких стоїть тригер
    expect(
      m!.sqlUnits
        .filter((u) => u.class === "trigger" && u.name.endsWith("agent_guard"))
        .map((u) => u.identity)
    ).toEqual([
      "trigger:audit.task_comment.task_comment_simetra_agent_guard",
      "trigger:public.report_note.report_note_simetra_agent_guard",
      "trigger:public.task_comment.task_comment_simetra_agent_guard",
    ])
    expect(runtimeCatalogSchema.parse(runtime)).toEqual(runtime)

    // Каталог клієнта переліку не несе, а його схема з ним не пройшла б
    const client = buildClientCatalog(runtime, m!)
    expect(client).not.toHaveProperty("agentGuards")
    expect(
      clientCatalogSchema.safeParse({
        ...client,
        agentGuards: runtime.agentGuards,
      }).success
    ).toBe(false)
  })

  it("a project without guards has no list", () => {
    expect(catalog).not.toHaveProperty("agentGuards")
  })
})
