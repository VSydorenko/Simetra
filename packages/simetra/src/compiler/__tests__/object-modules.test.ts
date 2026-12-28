import { describe, expect, it } from "vitest"
import {
  buildClientCatalog,
  buildRuntimeCatalog,
  compile,
  emitObjectModules,
} from "simetra/compiler"
import {
  catalog,
  customTable,
  document,
  expectClean,
  metaFiles,
  project,
  uuid,
} from "./helpers"

const MODULE = "export default {}"

// Без цих ролей немає функцій прав, а з ними жодного запису каталогу рантайму.
const RIGHTS: Record<string, unknown> = {
  ...Object.fromEntries(
    Object.entries({
      Users: "users",
      GlobalRoles: "rightsRoles",
      GlobalRoleAssignments: "roleAssignments",
    }).map(([name, role]) => [
      `catalogs/${name}/${name}.meta.json`,
      catalog(name, { role }),
    ])
  ),
  "roles/Administrator/Administrator.meta.json": {
    id: uuid(1),
    kind: "Role",
    name: "Administrator",
    assignedOn: "global",
    fullAccess: true,
  },
}

const OBJECTS = {
  "documents/Invoice/Invoice.meta.json": document("Invoice"),
  "catalogs/Party/Party.meta.json": catalog("Party"),
  "catalogs/Unit/Unit.meta.json": catalog("Unit"),
}
const MODULES = {
  "documents/Invoice/Invoice.module.ts": MODULE,
  "catalogs/Party/Party.module.ts": MODULE,
}

const compiled = (entries: Record<string, unknown>) =>
  compile(metaFiles({ "project.meta.json": project(), ...entries }))

async function modelOf(entries: Record<string, unknown>) {
  const result = await compiled(entries)
  expectClean(result)
  return result.model!
}

describe("object-modules.server.ts", () => {
  it("imports the module of each object that has one, ordered by the object", async () => {
    const model = await modelOf({ ...RIGHTS, ...OBJECTS, ...MODULES })
    const file = emitObjectModules(model)
    // Без цього ключа збірка застосунку не знайде жодного шляху.
    expect(file).toContain('"imports": { "#metadata/*": "./metadata/*" }')
    expect(file.split("\n").filter((l) => /module\d/.test(l))).toEqual([
      'import module0 from "#metadata/catalogs/Party/Party.module.ts"',
      'import module1 from "#metadata/documents/Invoice/Invoice.module.ts"',
      '  "Catalog.Party": module0,',
      '  "Document.Invoice": module1,',
    ])
    // Старт хоста звіряє мапу саме з цією ознакою.
    const runtime = buildRuntimeCatalog(model)
    expect(
      runtime.objects.filter((o) => o.hasModule).map((o) => o.name)
    ).toEqual(["Party", "Invoice"])
  })

  it("is an empty map without modules", async () => {
    const file = emitObjectModules(await modelOf({ ...RIGHTS, ...OBJECTS }))
    expect(file).not.toContain("#metadata/catalogs")
    expect(file).toContain(
      "export const objectModules: Readonly<Record<string, ObjectModule<object>>> = {}\n"
    )
  })

  // Без функцій прав каталог порожній, і компілятор мовчить: мапа з модулем
  // зупинила б хоста на невідомому об'єкті.
  it("is an empty map while the project has no rights roles", async () => {
    const model = await modelOf({ ...OBJECTS, ...MODULES })
    expect(buildRuntimeCatalog(model).objects).toEqual([])
    expect(emitObjectModules(model)).toContain("ObjectModule<object>>> = {}\n")
  })

  // Модуль — код хоста: ні база, ні клієнт про нього не знають.
  it("changes no hash and nothing in the client catalog", async () => {
    const plain = await modelOf({ ...RIGHTS, ...OBJECTS })
    const withModules = await modelOf({ ...RIGHTS, ...OBJECTS, ...MODULES })
    expect(withModules.hash).toBe(plain.hash)
    const [before, after] = [plain, withModules].map((model) => {
      const runtime = buildRuntimeCatalog(model)
      return { runtime, client: buildClientCatalog(runtime, model) }
    })
    expect(after!.client).toEqual(before!.client)
    expect(after!.runtime.objects.map((o) => o.kernelHash)).toEqual(
      before!.runtime.objects.map((o) => o.kernelHash)
    )
  })

  it.each([
    [
      "enumerations/Size/Size",
      {
        kind: "Enumeration",
        values: [{ id: uuid(7702), name: "Small", physicalName: "small" }],
      },
    ],
    // Прийнятий, але не таблиця: промоція його модуля не переносить
    [
      "pg-enums/Size/Size",
      { kind: "PgEnum", schema: "app", values: ["small"] },
    ],
  ])("names a module without a runtime object: %s", async (path, data) => {
    const result = await compiled({
      ...RIGHTS,
      ...OBJECTS,
      ...MODULES,
      [`${path}.meta.json`]: {
        ...{ id: uuid(7701), name: "Size", physicalName: "size" },
        ...data,
      },
      [`${path}.module.ts`]: MODULE,
    })
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "module.object-without-hooks",
        file: `${path}.module.ts`,
      }),
    ])
  })

  // Команд прийнята таблиця не має, а її модуль промоція переносить до нового
  // об'єкта: відмова тут зупинила б саму промоцію.
  it("accepts a module beside an adopted table and leaves it out of the map", async () => {
    const model = await modelOf({
      ...RIGHTS,
      "custom-tables/Legacy/Legacy.meta.json": customTable("Legacy"),
      "custom-tables/Legacy/Legacy.module.ts": MODULE,
    })
    expect(emitObjectModules(model)).not.toContain("Legacy")
  })
})
