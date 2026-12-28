import { beforeAll, describe, expect, it } from "vitest"
import { compile, type CompiledModel } from "simetra/compiler"
import type { RuntimeCatalog } from "simetra/model"
import { buildClientCatalog } from "../client-catalog"
import { buildRuntimeCatalog } from "../runtime-catalog"
import { postingK3Layer } from "./fixtures/posting-k3"
import {
  SUBJECT_PRICE_FILE,
  periodicRegister,
  policyDomain,
  singletonRegisters,
  writableRegister,
  writeRoles,
} from "./fixtures/rights"
import { uuid } from "./helpers"

// Регістри з кожною формою ключа: порожній (одинак без скоупу), лише носій,
// виміри з порожніми значеннями, поліморфна пара й період; поруч — регістри
// накопичення, які пише проведення.
const domain = () =>
  policyDomain(
    writeRoles(),
    writableRegister(),
    periodicRegister(),
    singletonRegisters(),
    postingK3Layer()
  )

async function compiled(files: Map<string, string>): Promise<CompiledModel> {
  const result = await compile(files)
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics))
  return result.model!
}

let model: CompiledModel
let catalog: RuntimeCatalog
beforeAll(async () => {
  model = await compiled(domain())
  catalog = buildRuntimeCatalog(model)
}, 60_000)

const registerOf = (name: string, from = catalog) =>
  from.registers!.find((r) => r.name === name)!

const WRITABLE = [
  "GlobalBanner",
  "MemberRegion",
  "OrgBanner",
  "RegionNotes",
  "SubjectPrice",
]

describe("the write operation of a register in the catalog", () => {
  // Літерали зняті до появи запису: хеш читання бачить лише форму читання, а
  // інакше кожна відкрита вкладка перестала б читати регістри.
  it("does not move readHash", () => {
    expect(
      Object.fromEntries(catalog.registers!.map((r) => [r.name, r.readHash]))
    ).toMatchObject({
      MemberRegion:
        "43a7a00aee47f0f21b83c683b15b7d5c3c6167bf598ebf3bff9aa9c5490c776e",
      TaskHours:
        "4419f35a72c29ca42e115f3181886393899caab5f9525c6b459f037fb9a04e4d",
      RegionNotes:
        "f0f2555ae4081765de301e3103039f1c0e5ad71c64ff83b850ace615e9959ba8",
      OrgBanner:
        "ce13e20cec9cd22b852e4237798dfd39d83af89a308ae58ea1da5f7afb19ca18",
      GlobalBanner:
        "2aa3a4d03ad1587da150d0745998e3239e492fd6bb96c746ea8767d5d4ab2274",
      SubjectPrice:
        "6c3888a2c1c268a4ea6f2ff3decb558143c5cbd7f16eef1c80e8acf20899e73f",
      TaskTurnover:
        "20b3c88d6fd9cec244b50e9704586712dee4fc613582089594305973524b6ee5",
    })
  })

  it("names the kernel function and the columns of the record key", () => {
    expect(
      Object.fromEntries(
        catalog.registers!.map((r) => [r.name, r.operations?.write])
      )
    ).toEqual({
      GlobalBanner: {
        function: { schema: "public", name: "global_banner_write" },
        key: [],
      },
      OrgBanner: {
        function: { schema: "public", name: "org_banner_write" },
        key: ["org_id"],
      },
      RegionNotes: {
        function: { schema: "public", name: "region_notes_write" },
        key: ["org_id", "region_id"],
      },
      MemberRegion: {
        function: { schema: "public", name: "member_region_write" },
        key: ["org_id", "member_id", "region_id"],
      },
      SubjectPrice: {
        function: { schema: "public", name: "subject_price_write" },
        key: ["org_id", "region_id", "subject_type", "subject_id", "period"],
      },
      // Рухи пише проведення.
      TaskHours: undefined,
      TaskTurnover: undefined,
    })
  })

  it("the client sees kernelHash of a writable register and nothing else of the write", () => {
    const client = buildClientCatalog(catalog, model)
    expect(
      client.registers!.flatMap((r) => (r.kernelHash ? [r.name] : [])).sort()
    ).toEqual(WRITABLE)
    for (const register of client.registers!) {
      expect(register.kernelHash).toBe(registerOf(register.name).kernelHash)
      expect(register).not.toHaveProperty("operations")
      expect(register).not.toHaveProperty("constraints")
    }
  })

  it("carries the constraints of the record table", () => {
    const { constraints } = registerOf("SubjectPrice")
    const columnsOf = (kind: string) =>
      constraints!.filter((c) => c.kind === kind).map((c) => c.columns)
    expect(columnsOf("unique")).toEqual([
      ["org_id", "region_id", "subject_type", "subject_id", "period"],
    ])
    expect(columnsOf("foreignKey")).toContainEqual(["org_id", "region_id"])
    expect(registerOf("TaskHours")).not.toHaveProperty("constraints")
  })

  // За типом T3 відрізняє період від носія скоупу: обидва в ключі, але не
  // виміри.
  it("only the period of the standard key attributes is a DateTime", () => {
    const { records, fields } = registerOf("SubjectPrice")
    const own = fields.map((f) => f.name)
    expect(
      records!.columns
        .filter((c) => !own.includes(c.name))
        .map((c) => [c.name, c.type === "DateTime"])
    ).toEqual([
      ["org", false],
      ["period", true],
    ])
  })

  // Ключ запису лише вставляють; обов'язкове — те, без чого вставка впаде.
  it("marks what a write inserts and changes", () => {
    const flags = (
      columns: readonly {
        name: string
        insert: boolean
        update: boolean
        required: boolean
      }[]
    ) => columns.map((c) => [c.name, c.insert, c.update, c.required])
    const price = registerOf("SubjectPrice")
    expect(flags(price.records!.columns)).toEqual([
      ["org", true, false, true],
      ["period", true, false, true],
      ["region", true, false, false],
      ["subject", true, false, false],
      ["price", true, true, false],
      ["comment", true, true, false],
    ])
    for (const [, ...rest] of flags(registerOf("TaskHours").movements!.columns))
      expect(rest).toEqual([false, false, false])
  })

  // Стара вкладка не знає нового виміру, і її `replace` накрив би всі його
  // значення; нове поле вона просто не чіпає.
  it.each([
    ["dimensions", "a new dimension changes kernelHash", false],
    ["attributes", "a new attribute keeps kernelHash", true],
  ] as const)("%s: %s", async (field, _name, same) => {
    const files = domain()
    const price = JSON.parse(files.get(SUBJECT_PRICE_FILE)!) as Record<
      string,
      unknown[]
    >
    price[field] = [
      ...price[field]!,
      {
        id: uuid(6799),
        name: "channel",
        physicalName: "channel",
        type: "String",
        length: 20,
      },
    ]
    files.set(SUBJECT_PRICE_FILE, JSON.stringify(price))
    const before = registerOf("SubjectPrice")
    const after = registerOf(
      "SubjectPrice",
      buildRuntimeCatalog(await compiled(files))
    )
    // Правка дійшла до каталогу: форма читання інша в обох випадках.
    expect(after.readHash).not.toBe(before.readHash)
    expect(after.kernelHash === before.kernelHash).toBe(same)
  })

  // Форма запису каже межу біля поля до сервера; хеші — про форму читання й
  // операцію, тож відкрита вкладка межі не помічає.
  it("carries the bounds of a field a person enters", async () => {
    const files = domain()
    const price = JSON.parse(files.get(SUBJECT_PRICE_FILE)!) as {
      resources: Record<string, unknown>[]
    }
    price.resources[0]!.nonNegative = true
    files.set(SUBJECT_PRICE_FILE, JSON.stringify(price))
    const bounded = await compiled(files)
    const runtime = buildRuntimeCatalog(bounded)
    const before = registerOf("SubjectPrice")
    const after = registerOf("SubjectPrice", runtime)
    expect(
      after.records!.columns.flatMap((c) =>
        c.nonNegative === true ? [c.name] : []
      )
    ).toEqual(["price"])
    const client = buildClientCatalog(runtime, bounded).registers!.find(
      (r) => r.name === "SubjectPrice"
    )!
    expect(
      client.records!.columns.find((c) => c.name === "price")
    ).toMatchObject({ nonNegative: true })
    expect([after.readHash, after.kernelHash]).toEqual([
      before.readHash,
      before.kernelHash,
    ])
  })
})
