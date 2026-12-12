import { objectTable } from "simetra/model"
import { describe, expect, it } from "vitest"
import { compile } from "simetra/compiler"
import {
  expectClean,
  catalog,
  document,
  metaFiles,
  organization,
  project,
  scopedProject,
  uuid,
} from "./helpers"

const WAREHOUSE = "catalogs/Warehouse/Warehouse.meta.json"
const WAREHOUSE_ID = uuid(901)

function warehouse(
  items: Record<string, unknown>[],
  overrides: Record<string, unknown> = {}
) {
  return catalog("Warehouse", {
    id: WAREHOUSE_ID,
    predefinedItems: items,
    ...overrides,
  })
}

async function compileWith(entries: Record<string, unknown>) {
  return await compile(
    metaFiles({ "project.meta.json": project(), ...entries })
  )
}

describe("predefined catalog items", () => {
  it("predefined item needs a label", async () => {
    const result = await compileWith({
      [WAREHOUSE]: warehouse([{ id: uuid(911), name: "Main" }]),
    })
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "identity.physical-name-missing",
        file: WAREHOUSE,
        pointer: "/predefinedItems/0/physicalName",
        hint: expect.stringContaining("simetra fix"),
      }),
    ])
    expect(result.ok).toBe(false)
  })

  it("labels are unique within a catalog", async () => {
    const result = await compileWith({
      [WAREHOUSE]: warehouse([
        { id: uuid(911), name: "Main", physicalName: "main" },
        { id: uuid(912), name: "Spare", physicalName: "main" },
      ]),
      // Та сама мітка в іншому довіднику — не конфлікт: індекс і засів — на
      // таблицю довідника.
      "catalogs/Store/Store.meta.json": catalog("Store", {
        predefinedItems: [
          { id: uuid(913), name: "Main", physicalName: "main" },
        ],
      }),
    })
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "identity.name-duplicate",
        file: WAREHOUSE,
        pointer: "/predefinedItems/1/physicalName",
      }),
    ])
  })

  it("contract carries labels, scope column and lookup function", async () => {
    const result = await compile(
      metaFiles({
        "project.meta.json": scopedProject(),
        "catalogs/Organization/Organization.meta.json": organization(),
        [WAREHOUSE]: warehouse(
          [
            { id: uuid(912), name: "Spare", physicalName: "spare" },
            { id: uuid(911), name: "Main", physicalName: "main" },
          ],
          { scope: "org" }
        ),
        "catalogs/Store/Store.meta.json": catalog("Store", {
          id: uuid(902),
          scope: "none",
          predefinedItems: [
            { id: uuid(913), name: "Central", physicalName: "central" },
          ],
        }),
      })
    )
    expectClean(result, { allow: ["rights.scope-kind-unread"] })
    expect(result.model!.contracts.predefined).toEqual([
      {
        objectId: WAREHOUSE_ID,
        column: "predefined_name",
        scopeColumn: "org_id",
        lookupFunction: { schema: "public", name: "warehouse_predefined" },
        items: [
          { id: uuid(912), name: "Spare", label: "spare" },
          { id: uuid(911), name: "Main", label: "main" },
        ],
      },
      {
        objectId: uuid(902),
        column: "predefined_name",
        lookupFunction: { schema: "public", name: "store_predefined" },
        items: [{ id: uuid(913), name: "Central", label: "central" }],
      },
    ])
  })

  it("renaming a predefined item keeps its label and the physical snapshot", async () => {
    const before = await compileWith({
      [WAREHOUSE]: warehouse([
        { id: uuid(911), name: "Main", physicalName: "main" },
      ]),
    })
    const after = await compileWith({
      [WAREHOUSE]: warehouse([
        { id: uuid(911), name: "Primary", physicalName: "main" },
      ]),
    })
    expect(after.diagnostics).toEqual([])
    expect(after.model!.physical).toEqual(before.model!.physical)
    expect(after.model!.contracts.predefined[0]!.items).toEqual([
      { id: uuid(911), name: "Primary", label: "main" },
    ])
  })

  it("scoped catalog index starts with the scope carrier", async () => {
    const result = await compile(
      metaFiles({
        "project.meta.json": scopedProject(),
        "catalogs/Organization/Organization.meta.json": organization(),
        [WAREHOUSE]: warehouse(
          [{ id: uuid(911), name: "Main", physicalName: "main" }],
          { scope: "org" }
        ),
      })
    )
    expectClean(result, { allow: ["rights.scope-kind-unread"] })
    const table = result.model!.physical.tables.find(
      (t) => t.name === "warehouse"
    )!
    const index = table.indexes.find((i) => i.where !== undefined)!
    expect(index).toMatchObject({
      unique: true,
      keys: [{ column: "org_id" }, { column: "predefined_name" }],
      where: "predefined_name IS NOT NULL",
    })
  })

  it("contract key columns equal the partial unique index key", async () => {
    // Засів П3 бере арбітр конфлікту з контракту: він має збігатися з індексом
    // і в скоупленому, і в глобальному довіднику.
    const result = await compile(
      metaFiles({
        "project.meta.json": scopedProject(),
        "catalogs/Organization/Organization.meta.json": organization(),
        [WAREHOUSE]: warehouse(
          [{ id: uuid(911), name: "Main", physicalName: "main" }],
          { scope: "org" }
        ),
        "catalogs/Store/Store.meta.json": catalog("Store", {
          scope: "none",
          predefinedItems: [
            { id: uuid(913), name: "Central", physicalName: "central" },
          ],
        }),
      })
    )
    expectClean(result, { allow: ["rights.scope-kind-unread"] })
    const model = result.model!
    const keyOf = (name: string) =>
      model.physical.tables
        .find((t) => t.name === name)!
        .indexes.find((i) => i.where !== undefined)!
        .keys.map((key) => ("column" in key ? key.column : key.expression))
    const contractKeyOf = (name: string) => {
      const table = objectTable(
        model.physical.tables.find((t) => t.name === name)!
      )
      const contract = model.contracts.predefined.find(
        (c) => c.objectId === table.origin.objectId
      )!
      return [
        ...(contract.scopeColumn === undefined ? [] : [contract.scopeColumn]),
        contract.column,
      ]
    }
    expect(contractKeyOf("warehouse")).toEqual(keyOf("warehouse"))
    expect(keyOf("warehouse")).toEqual(["org_id", "predefined_name"])
    expect(contractKeyOf("store")).toEqual(keyOf("store"))
    expect(keyOf("store")).toEqual(["predefined_name"])
  })

  it("a function may share its name with a table", async () => {
    // `pg_proc` і `pg_class` — різні простори, а PostgREST розводить `/table`
    // і `/rpc/fn`: функція пошуку предвизначених `warehouse_predefined` і
    // `sale_post` контракту проведення не заважають однойменним таблицям ТЧ.
    // Таблиця ТЧ має власне `physicalName` — тут воно навмисно дорівнює
    // імені функції власника.
    const table = (name: string, physicalName: string, n: number) => ({
      id: uuid(n),
      name,
      physicalName,
      attributes: [],
    })
    const result = await compileWith({
      [WAREHOUSE]: warehouse(
        [{ id: uuid(911), name: "Main", physicalName: "main" }],
        { tabularSections: [table("predefined", "warehouse_predefined", 921)] }
      ),
      "documents/Sale/Sale.meta.json": document("Sale", {
        tabularSections: [table("post", "sale_post", 922)],
      }),
    })
    expect(result.diagnostics).toEqual([])
    const names = result.model!.physical.tables.map((t) => t.name)
    expect(names).toEqual(
      expect.arrayContaining(["warehouse_predefined", "sale_post"])
    )
  })

  // Ключ колізії — ім'я за правилом ідентичності (спека П2 §3): `"public.x".y_predefined`
  // і `public."x.y_predefined"` — різні функції, хоч сире склеювання дало б
  // той самий рядок `public.x.y_predefined`.
  it("a lookup function does not collide across a quoted dot", async () => {
    const result = await compileWith({
      [WAREHOUSE]: warehouse(
        [{ id: uuid(911), name: "Main", physicalName: "main" }],
        { physicalName: "x.y" }
      ),
      "sql/public/misc.sql":
        'CREATE FUNCTION "public.x".y_predefined(a int) RETURNS int LANGUAGE sql STABLE AS $$ select 1 $$;',
    })
    expect(result.diagnostics.map((d) => d.code)).toEqual([])
  })

  // Обидва боки колізії — за одним правилом: ім'я в лапках з одного боку й
  // сире з другого розминулися б, і справжня колізія зникла б.
  it("a lookup function named in quotes collides with a verbatim function", async () => {
    const result = await compileWith({
      [WAREHOUSE]: warehouse(
        [{ id: uuid(911), name: "Main", physicalName: "main" }],
        { physicalName: "Ware" }
      ),
      "sql/public/misc.sql":
        'CREATE FUNCTION public."Ware_predefined"(a int) RETURNS int LANGUAGE sql STABLE AS $$ select 1 $$;',
    })
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "physical.function-duplicate",
        file: WAREHOUSE,
        params: expect.objectContaining({
          name: "Ware_predefined",
          other: "a function in sql/public/misc.sql",
        }),
      }),
    ])
  })

  it("lookup function name collides with a verbatim function", async () => {
    const result = await compileWith({
      [WAREHOUSE]: warehouse([
        { id: uuid(911), name: "Main", physicalName: "main" },
      ]),
      // Інші типи аргументів — не виправдання: функції платформи RPC кличе за
      // іменем, тож перевантаження їхніх імен заборонені.
      "sql/public/misc.sql":
        "CREATE FUNCTION warehouse_predefined(a int, b int) RETURNS int LANGUAGE sql STABLE AS $$ select 1 $$;",
    })
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "physical.function-duplicate",
        file: WAREHOUSE,
        params: expect.objectContaining({
          name: "warehouse_predefined",
          other: "a function in sql/public/misc.sql",
        }),
      }),
    ])
  })
})
