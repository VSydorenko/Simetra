import { beforeAll, describe, expect, it } from "vitest"
import {
  buildClientCatalog,
  buildRuntimeCatalog,
  compile,
  type CompiledModel,
} from "simetra/compiler"
import {
  clientCatalogSchema,
  objectColumns,
  projectSchema,
  runtimeCatalogSchema,
  type ClientCatalog,
  type RuntimeCatalog,
} from "simetra/model"
import {
  COMMENT_FILE,
  INVITATIONS,
  MEMBER_FILE,
  ORGANIZATION_FILE,
  PROJECT_CATALOG_FILE,
  TASK_FILE,
  PROJECT_FILE,
  REGION_FILE,
  adminRoles,
  commandCoreLayer,
  compileRights,
  gaugeLoadLayer,
  policyDomain,
  rootCreationDomain,
  writeRoles,
} from "./fixtures/rights"
import { postingK3Layer } from "./fixtures/posting-k3"
import { unscopedRegistersK4 } from "./fixtures/registers-k4"
import { expectClean } from "./helpers"

// Домени разом дають усе, що несе спільна частина: `ref` з FK, ТЧ із
// `parentConstraint`, лінивий реквізит, корінь з творцем і регістри.
const domains = {
  core: () =>
    policyDomain(
      writeRoles(),
      adminRoles(),
      commandCoreLayer(),
      gaugeLoadLayer({})
    ),
  roots: rootCreationDomain,
  registers: () =>
    policyDomain(writeRoles(), commandCoreLayer(), postingK3Layer()),
}

async function compiled(
  files: Map<string, string>,
  options?: Parameters<typeof expectClean>[1]
): Promise<CompiledModel> {
  const result = await compileRights(files)
  expectClean(result, options)
  return result.model!
}

const clientOf = (model: CompiledModel) =>
  buildClientCatalog(buildRuntimeCatalog(model), model)

let models: CompiledModel[]
let runtimes: RuntimeCatalog[]
let clients: ClientCatalog[]
beforeAll(async () => {
  models = await Promise.all(
    Object.entries(domains).map(([name, files]) =>
      compiled(
        files(),
        // Фікстура проведення має вид скоупу без читача прав.
        name === "registers" ? { allow: ["rights.scope-kind-unread"] } : {}
      )
    )
  )
  runtimes = models.map(buildRuntimeCatalog)
  clients = runtimes.map((runtime, i) =>
    buildClientCatalog(runtime, models[i]!)
  )
})

// Ключі, яких клієнт не бачить: їх знає лише ядро T3.
const SERVER_ONLY = [
  "operations",
  "admit",
  // Умовне публічне читання клієнту до D2 не передається (Р-D1-12)
  "publicReadPublished",
  "membership",
  "constraints",
  "pgType",
  "castType",
  "function",
  // Реквізит-номер для перевірки префікса в T3
  // (`docs/architecture/numbering.md` «Префікс»): клієнт його не бачить
  "numbering",
  // Опис з метаданих — для каталогу інструментів агента T3
  // (`docs/architecture/metadata-pipeline.md` «Каталог рантайму»)
  "description",
]

/**
 * Нормалізована колонка поля пошуку — лише для читання T3. Те саме ім'я в
 * записі об'єкта — поля пошуку для людини, тож судить не ключ, а його значення.
 */
const isSearchColumn = (key: string, value: unknown) =>
  key === "search" && typeof value === "string"

const keysOf = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.flatMap(keysOf)
    : typeof value === "object" && value !== null
      ? Object.entries(value).flatMap(([key, v]) => [
          isSearchColumn(key, v) ? "searchColumn" : key,
          ...keysOf(v),
        ])
      : []

const withoutServerOnly = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(withoutServerOnly)
    : typeof value === "object" && value !== null
      ? Object.fromEntries(
          Object.entries(value)
            .filter(
              ([key, v]) =>
                !SERVER_ONLY.includes(key) && !isSearchColumn(key, v)
            )
            .map(([key, v]) => [
              key,
              // Таблицю об'єкта клієнт має, а таблиці ключа запису — ні.
              key === "recordKeys"
                ? (v as { register: unknown; fields: unknown }[]).map(
                    ({ register, fields }) => ({ register, fields })
                  )
                : withoutServerOnly(v),
            ])
        )
      : value

describe("buildClientCatalog", () => {
  it("passes the T0 schema and keeps the runtime hash", () => {
    clients.forEach((client, index) => {
      expect(clientCatalogSchema.parse(client)).toEqual(client)
      expect(client.snapshotHash).toBe(runtimes[index]!.snapshotHash)
    })
  })

  it("carries the target of a standard header reference", () => {
    const model = models[0]!
    const ticket = clients[0]!.objects.find((o) => o.name === "Ticket")!
    const users = model.objects.find((o) => o.name === "Users")!
    for (const [name, target] of [
      ["parent", ticket.id],
      ["createdBy", users.id],
    ])
      expect(ticket.attributes.find((a) => a.name === name)).toMatchObject({
        type: "Ref",
        ref: { object: target },
      })
  })

  // Без поля — типова мова схеми: без неї екран мовчки став би англійським.
  it.each([
    [undefined, "uk"],
    ["en", "en"],
  ])("defaultLocale %s of the project reads %s", (own, expected) => {
    const model = models[0]!
    const project = projectSchema.parse({
      ...model.project,
      defaultLocale: own,
    })
    const client = clientOf({ ...model, project } as CompiledModel)
    expect(client.defaultLocale).toBe(expected)
  })

  it("is deterministic across compilations", async () => {
    const again = clientOf(await compiled(domains.core()))
    expect(JSON.stringify(again)).toBe(JSON.stringify(clients[0]))
  })

  it("carries the rights snapshot flag of the runtime catalog", () => {
    expect(runtimes[0]!.rightsSnapshot).toBe(true)
    clients.forEach((client, index) => {
      expect(client.rightsSnapshot).toBe(runtimes[index]!.rightsSnapshot)
    })
    const bare = buildClientCatalog(
      { ...runtimes[0]!, rightsSnapshot: undefined },
      models[0]!
    )
    expect(bare).not.toHaveProperty("rightsSnapshot")
    expect(clientCatalogSchema.parse(bare)).toEqual(bare)
  })

  it("keeps the runtime object order", () => {
    clients.forEach((client, index) => {
      expect(client.objects.map((o) => o.id)).toEqual(
        runtimes[index]!.objects.map((o) => o.id)
      )
    })
  })

  it("carries no server-only key anywhere", () => {
    const keys = new Set(clients.flatMap(keysOf))
    // Без цього тест мовчки пройшов би на порожньому дереві.
    expect(keys.has("ref")).toBe(true)
    // Нумерація є в рантайм-каталозі, а клієнтський каталог її не несе
    expect(
      runtimes.some((r) => r.objects.some((o) => o.numbering !== undefined))
    ).toBe(true)
    expect(new Set(runtimes.flatMap(keysOf)).has("searchColumn")).toBe(true)
    expect(
      [...SERVER_ONLY, "searchColumn"].filter((key) => keys.has(key))
    ).toEqual([])
  })

  // Структурна рівність, а не перевірка форми: проєкція не сміє ні
  // загубити спільне поле, ні підмінити його значення.
  it("each entry equals its runtime entry without the server-only keys", () => {
    // Домени несуть кожне необов'язкове поле — інакше рівність мовчки
    // пройшла б і на проєкції, що його губить.
    const keys = new Set(clients.flatMap(keysOf))
    expect(
      [
        "ref",
        "load",
        "maxBytes",
        "requiredOnPost",
        "nonNegative",
        "autonumber",
        "autotime",
        "parentConstraint",
        "creatorMembership",
        "rootCreate",
        "operationFacts",
        "scopeKindId",
        "scopeKindName",
        "publicRead",
        "rights",
        "binding",
        "root",
        "search",
        "author",
        "subject",
        "scopeSet",
        "recordKeys",
      ].filter((key) => !keys.has(key))
    ).toEqual([])
    clients.forEach((client, index) => {
      client.objects.forEach((entry, i) => {
        expect(entry, entry.name).toEqual(
          withoutServerOnly(runtimes[index]!.objects[i]!)
        )
      })
    })
  })

  // Міра регістра буває від'ємною, а номера в нього немає: підказок вводу
  // його поля не несуть.
  it("a register field carries no input hint", () => {
    const fields = clients.flatMap((client) =>
      (client.registers ?? []).flatMap((r) => [
        ...r.fields,
        ...r.virtualTables.flatMap((t) => t.columns),
      ])
    )
    expect(fields.length).toBeGreaterThan(0)
    const hints = ["positive", "nonNegative", "minValue", "maxValue"]
    for (const field of fields)
      expect(Object.keys(field)).not.toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            `^(${[...hints, "autonumber", "autotime"].join("|")})$`
          ),
        ])
      )
  })

  it("each register equals its runtime register without the server-only keys", () => {
    const registers = runtimes.flatMap((r) => r.registers ?? [])
    expect(registers.length).toBeGreaterThan(0)
    expect(
      registers.some((r) => r.virtualTables.length > 0 && r.fields.length > 0)
    ).toBe(true)
    clients.forEach((client, index) => {
      expect(client.registers).toEqual(
        runtimes[index]!.registers?.map((register) => {
          // Таблиця записів чи рухів — лише серверу; у записі об'єкта `table`
          // спільна, тож ключ знято за шляхом, а не переліком `SERVER_ONLY`.
          const source =
            register.records === undefined ? "movements" : "records"
          const { columns, key } = register[source]!
          return withoutServerOnly({ ...register, [source]: { columns, key } })
        })
      )
    })
  })

  // Сервер і клієнт виводять переліки колонок однією функцією T0 (рішення
  // В2): проєкція не сміє загубити поле, від якого вони залежать.
  it("objectColumns of each projected entry equals that of the runtime entry", () => {
    clients.forEach((client, index) => {
      client.objects.forEach((entry, i) => {
        expect(objectColumns(entry), entry.name).toEqual(
          objectColumns(runtimes[index]!.objects[i]!)
        )
      })
    })
  })
})

// Екран складає умову з готового запису: чого читання в умові не бере, тут немає.
describe("search of a client entry", () => {
  const searchOf = async (project: Record<string, unknown>) =>
    clientOf(
      await compiled(policyDomain({ [PROJECT_CATALOG_FILE]: project }))
    ).objects.find((o) => o.name === "Project")!.search

  it("default fields: the main presentation and the code", async () => {
    expect(await searchOf({ numbering: { numberLength: 5 } })).toEqual({
      fields: ["description", "code"],
      mode: "contains",
    })
  })

  it("a lazy field and a field neither the mode nor a number can match are left out", async () => {
    const own = (n: number, name: string, over: object) => ({
      id: `00000000-0000-4000-8000-00000000710${n}`,
      ...{ name, physicalName: `own_${n}`, ...over },
    })
    const attributes = [
      own(1, "body", { type: "Text", load: "lazy" }),
      own(2, "due", { type: "Date" }),
      own(3, "floor", { type: "Integer" }),
      own(4, "phone", { type: "String", length: 20 }),
    ]
    const names = attributes.map(({ name }) => name)
    expect(
      await searchOf({
        attributes,
        search: { fields: names, mode: "startsWith" },
      })
    ).toEqual({ fields: ["floor", "phone"], mode: "startsWith" })
    expect(
      await searchOf({ attributes, search: { fields: ["body", "due"] } })
    ).toBeUndefined()
  })
})

// Представлення посилання — з стандартних колонок виду, а не з імені реквізиту.
describe("presentation of a client entry", () => {
  const custom = {
    id: "00000000-0000-4000-8000-000000007002",
    name: "description",
    physicalName: "custom_description",
    type: "String",
    length: 50,
  }
  it("стандартні колонки дають presentation; власний description без стандартного — ні", async () => {
    const files = policyDomain({
      // Довідник без стандартних найменування й коду, зі своїм `description`.
      [PROJECT_CATALOG_FILE]: {
        numbering: false,
        descriptionLength: 0,
        attributes: [custom],
      },
      [REGION_FILE]: { numbering: false, descriptionLength: 100 },
      // Основне представлення — код; найменування немає.
      [ORGANIZATION_FILE]: {
        numbering: { numberLength: 5 },
        descriptionLength: 0,
        mainPresentation: "Code",
      },
      // Є обидва, основне — код.
      [COMMENT_FILE]: {
        numbering: { numberLength: 5 },
        descriptionLength: 100,
        mainPresentation: "Code",
      },
      // Типове основне — найменування, а його немає: представлення немає.
      [MEMBER_FILE]: { numbering: { numberLength: 5 }, descriptionLength: 0 },
    })
    const client = clientOf(await compiled(files))
    const byName = (name: string) =>
      client.objects.find((o) => o.name === name)!
    expect(byName("Project").attributes.map((a) => a.name)).toContain(
      "description"
    )
    expect(byName("Project").presentation).toBeUndefined()
    expect(byName("Region").presentation).toEqual({
      attribute: "description",
    })
    expect(byName("Organization").presentation).toEqual({ attribute: "code" })
    expect(byName("TaskComment").presentation).toEqual({ attribute: "code" })
    expect(byName("OrgMember").presentation).toBeUndefined()
  })

  // Числовий номер стає текстом у показі, а не в каталозі: тип лишається.
  it.each([
    ["String", 5, "String", undefined],
    ["Number", 5, "Integer", true],
    ["Number", 15, "BigInt", true],
  ])(
    "документ: номер %s(%i) — presentation",
    async (numberType, numberLength, type, identifier) => {
      const files = policyDomain({
        [TASK_FILE]: { numbering: { numberType, numberLength } },
      })
      const client = clientOf(await compiled(files))
      const task = client.objects.find((o) => o.name === "Task")!
      expect(task.presentation).toEqual({ attribute: "number" })
      const number = task.attributes.find((a) => a.name === "number")!
      expect(number.type).toBe(type)
      // Цифри числового номера показ не ділить на розряди.
      expect(number.identifier).toBe(identifier)
    }
  )
})

// Очікування — літерали: оракул на `operationFactsOf` повторив би код збірки.
describe("operationFacts of a client entry", () => {
  const factsOf = (domain: number, name: string) =>
    clients[domain]!.objects.find((o) => o.name === name)!.operationFacts

  it("a posting document: post and unpost", () => {
    expect(factsOf(2, "TaskReport")).toEqual({
      create: { right: "create" },
      update: { right: "update" },
      markDeletion: { right: "markDeletion" },
      post: { right: "post" },
      unpost: { right: "unpost" },
    })
  })

  it("a rights catalog: every command needs administerRights", () => {
    expect(factsOf(0, "OrgRoleAssignments")).toEqual({
      create: { right: "administerRights" },
      update: { right: "administerRights" },
      markDeletion: { right: "administerRights" },
      delete: { right: "administerRights" },
    })
  })

  // Платформні операції не є командами: споживача фактів у них немає, а
  // контекст операцій ключів — не дія прав.
  it("platform operations give no facts", async () => {
    const files = policyDomain(writeRoles(), adminRoles(), INVITATIONS, {
      [PROJECT_FILE]: {
        principals: { keyExpiresInDays: 90, entryKeyExpiresInHours: 24 },
      },
    })
    const model = await compiled(files)
    const runtime = buildRuntimeCatalog(model)
    const client = buildClientCatalog(runtime, model)
    const platform = [
      "issueInvitation",
      "provisionPrincipal",
      "issuePrincipalKey",
      "revokePrincipalKey",
    ]
    const executed = runtime.objects.flatMap((o) =>
      Object.keys(o.operations ?? {})
    )
    expect(platform.filter((o) => !executed.includes(o))).toEqual([])
    const facts = client.objects.flatMap((o) =>
      Object.keys(o.operationFacts ?? {})
    )
    expect(facts).toContain("update")
    expect(platform.filter((o) => facts.includes(o))).toEqual([])
    expect(clientCatalogSchema.safeParse(client).success).toBe(true)
  })
})

describe("clientCatalogSchema", () => {
  // У спільній частині — лише факти, без імен функцій і вільних рядків.
  it.each<[string, unknown, boolean]>([
    ["a standard action", { update: { right: "update" } }, true],
    [
      "a fact besides the right",
      { unpost: { right: "unpost", reopen: true } },
      false,
    ],
    ["a word outside the actions", { update: { right: "anything" } }, false],
    [
      "a function name",
      {
        update: {
          right: "update",
          function: { schema: "public", name: "task_save" },
        },
      },
      false,
    ],
    ["a platform operation", { issueInvitation: { right: "update" } }, false],
  ])("operationFacts: %s", (_, operationFacts, ok) => {
    const client = clients[0]!
    const changed = {
      ...client,
      objects: client.objects.map((o, i) =>
        i === 0 ? { ...o, operationFacts } : o
      ),
    }
    expect(clientCatalogSchema.safeParse(changed).success).toBe(ok)
  })

  it("rejects a creatorMembership outside the catalog", () => {
    const client = clients[1]!
    const membership = client.objects.find(
      (o) => o.creatorMembership !== undefined
    )!.creatorMembership
    const broken = {
      ...client,
      objects: client.objects.filter((o) => o.id !== membership),
    }
    const root = broken.objects.findIndex(
      (o) => o.creatorMembership !== undefined
    )
    const result = clientCatalogSchema.safeParse(broken)
    expect(result.success).toBe(false)
    expect(result.error!.issues.map((i) => i.path)).toEqual([
      ["objects", root, "creatorMembership"],
    ])
  })
})

// Без ролей ядра команд немає, тож і документ-реєстратор не є записом каталогу:
// параметр `recorder` не мав би цілі, і такий каталог не прийняв би ніхто.
describe("a register whose recorders are not in the catalog", () => {
  it("has no entry, and both catalogs of the project parse", async () => {
    const result = await compile(unscopedRegistersK4())
    expectClean(result)
    const model = result.model!
    expect(model.contracts.registers).toHaveLength(2)
    const runtime = buildRuntimeCatalog(model)
    expect(runtime).not.toHaveProperty("registers")
    expect(runtimeCatalogSchema.safeParse(runtime).error).toBeUndefined()
    expect(buildClientCatalog(runtime, model)).not.toHaveProperty("registers")
  })

  // `turnovers` параметра `recorder` не бере: запис дійсний і без реєстратора.
  it("keeps the entry of a turnover register", async () => {
    const files = unscopedRegistersK4()
    const edit = (file: string, change: (data: never) => void) => {
      const data = JSON.parse(files.get(file)!) as never
      change(data)
      files.set(file, JSON.stringify(data))
    }
    edit(
      "accumulation-registers/Stock/Stock.meta.json",
      (stock: { registerType?: string }) => {
        stock.registerType = "Turnover"
      }
    )
    // Рух в оборотний регістр виду руху не має.
    edit(
      "documents/Sale/Sale.meta.json",
      (sale: { posting: { movements: { movementType?: string }[] } }) => {
        delete sale.posting.movements[0]!.movementType
      }
    )
    const result = await compile(files)
    expectClean(result)
    const model = result.model!
    const runtime = buildRuntimeCatalog(model)
    expect(runtime.registers?.map((r) => r.name)).toEqual(["Stock"])
    expect(runtimeCatalogSchema.safeParse(runtime).error).toBeUndefined()
    expect(
      buildClientCatalog(runtime, model).registers?.map((r) => r.name)
    ).toEqual(["Stock"])
  })
})
