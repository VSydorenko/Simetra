import { beforeAll, describe, expect, it } from "vitest"
import { buildClientCatalog } from "../client-catalog"
import type { CompiledModel } from "simetra/compiler"
import {
  decodeValues,
  isTextEncodedType,
  runtimeCatalogSchema,
  type RuntimeAttribute,
  type RuntimeCatalog,
} from "simetra/model"
import {
  kernelHashOf,
  buildRuntimeCatalog,
  measuresOf,
} from "../runtime-catalog"
import {
  commandCoreLayer,
  compileRights,
  policyDomain,
  writeRoles,
} from "./fixtures/rights"
import { postingK3Layer } from "./fixtures/posting-k3"

// Запис регістра й операції проведення в серверному каталозі рантайму (К3, Р-К3-6,
// спека «Документ» §5.5): розділ `registers`, `operations.post/unpost`,
// `update.lock`, `unpost.reopen`; клієнтський каталог їх не несе.

let model: CompiledModel
let catalog: RuntimeCatalog
beforeAll(async () => {
  const { model: compiled, diagnostics } = await compileRights(
    policyDomain(writeRoles(), commandCoreLayer(), postingK3Layer())
  )
  expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
  model = compiled!
  catalog = buildRuntimeCatalog(model)
})

const HOURS = "00000000-0000-4000-8000-000000006530"
const entry = (name: string) => catalog.objects.find((o) => o.name === name)!
const report = () => entry("TaskReport")

describe("розділ registers", () => {
  it("запис є за фактами контракту (balance і keyCode), не за видом: лише TaskHours", () => {
    expect(catalog.registers?.map((r) => r.name)).toEqual(["TaskHours"])
  })

  it("поля: id, вид, ім'я, функція balance, колонки результату (описи реквізитів), key", () => {
    const [hours] = catalog.registers!
    const balance = model.contracts.registers
      .find((r) => r.registerId === HOURS)!
      .virtualTables.find((t) => t.kind === "balance")!
    expect(hours).toMatchObject({
      id: HOURS,
      kind: "AccumulationRegister",
      name: "TaskHours",
      virtualTables: [
        {
          kind: "balance",
          function: balance.function,
          key: balance.key,
        },
      ],
    })
    // Колонки — ті самі описи, що й реквізити об'єктів каталогу.
    expect(hours!.virtualTables[0]!.columns).toMatchObject([
      { name: "org", column: "org_id", type: "UUID", pgType: "uuid" },
      { name: "region", column: "region_id", type: "Ref", pgType: "uuid" },
      {
        name: "grade",
        column: "grade",
        type: "Numeric",
        pgType: "numeric(12,2)",
        castType: "numeric",
        precision: 12,
        scale: 2,
      },
      {
        // Міра — сума, тип якої з контракту віртуальної таблиці: `numeric`
        // без точності поля рухів
        name: "hours",
        column: "hours",
        type: "Numeric",
        pgType: "numeric",
        castType: "numeric",
      },
    ])
  })

  it("колонка-міра Integer-ресурсу має тип міри bigint: сума понад 2^53 декодується без втрат", () => {
    const [hours] = catalog.registers!
    const template = hours!.virtualTables[0]!.columns.find(
      (c) => c.name === "hours"
    )!
    // Ресурс `Integer` у таблиці рухів — `integer`; `balance` віддає його
    // як `bigint` (контракт віртуальної таблиці).
    const field: RuntimeAttribute = {
      ...template,
      type: "Integer",
      pgType: "integer",
      castType: "integer",
    }
    delete field.precision
    delete field.scale
    const [measure] = measuresOf(
      [
        {
          name: "hours",
          type: "bigint",
          source: { resourceId: "r", measure: "closing" },
        },
      ],
      [field]
    )
    expect(measure).toMatchObject({
      type: "BigInt",
      pgType: "bigint",
      castType: "bigint",
    })
    // Проєкція читання кладе таку колонку текстом (Рт1)
    expect(isTextEncodedType(measure!.pgType)).toBe(true)
    expect(
      decodeValues([measure!], { hours: "9007199254740993" }, { strict: true })
    ).toEqual({ hours: 9007199254740993n })
    // Поле, що не міра, не змінюється
    const other = { ...field, name: "other", column: "other" }
    expect(
      measuresOf(
        [
          {
            name: "hours",
            type: "bigint",
            source: { resourceId: "r", measure: "closing" },
          },
        ],
        [other]
      )
    ).toEqual([other])
  })

  it("клієнтський каталог розділу й операцій проведення не несе", () => {
    const client = buildClientCatalog(catalog)
    expect(client).not.toHaveProperty("registers")
    expect(JSON.stringify(client)).not.toContain("balance_check")
    expect(
      client.objects.find((o) => o.name === "TaskReport")
    ).not.toHaveProperty("operations")
  })

  it("схема каталогу приймає розділ і відмовляє посиланню на регістр без запису", () => {
    expect(runtimeCatalogSchema.safeParse(catalog).success).toBe(true)
    expect(
      runtimeCatalogSchema.safeParse({ ...catalog, registers: undefined })
        .success
    ).toBe(false)
  })
})

describe("запис документа: операції проведення", () => {
  const ops = () => report().operations!

  it("post і unpost: функції ядер, контекст — дія з тим самим іменем", () => {
    const { post, unpost } = ops()
    expect(post).toMatchObject({
      function: { schema: "public", name: "task_report_post" },
      context: "post",
    })
    expect(unpost).toMatchObject({
      function: { schema: "public", name: "task_report_unpost" },
      context: "unpost",
    })
  })

  it("update.lock — ядро замка в контексті update; unpost.reopen — у контексті unpost", () => {
    expect(ops().update?.lock).toEqual({
      function: { schema: "public", name: "task_report_lock" },
      context: "update",
    })
    expect(ops().unpost?.reopen).toEqual({
      function: { schema: "public", name: "task_report_reopen" },
      context: "unpost",
    })
  })

  it("post.recorderForeignKeys — імена FK реєстратора з контракту проведення", () => {
    const contract = model.contracts.posting.find(
      (p) => p.recorderForeignKeys.length > 0
    )!
    expect(ops().post!.recorderForeignKeys).toEqual(
      contract.recorderForeignKeys.map((fk) => ({
        registerId: fk.registerId,
        table: { schema: fk.table.schema, name: fk.table.name },
        name: fk.name,
      }))
    )
    expect(ops().post!.recorderForeignKeys).toHaveLength(3)
  })

  it("post.registers — регістри із записом у розділі, з функцією balance_check", () => {
    expect(ops().post!.registers).toEqual([
      {
        register: HOURS,
        balanceCheck: {
          schema: "public",
          name: "task_report_task_hours_balance_check",
        },
      },
    ])
  })

  it("довідник без рухів операцій проведення й lock не має", () => {
    const task = catalog.objects.find((o) => o.kind === "Catalog")!
    expect(task.operations).not.toHaveProperty("post")
    expect(task.operations).not.toHaveProperty("unpost")
    expect(task.operations?.update).not.toHaveProperty("lock")
  })
})

describe("kernelHash покриває нові поля", () => {
  const base = () => structuredClone(report().operations!)
  const hash = (change: (o: ReturnType<typeof base>) => void) => {
    const ops = base()
    change(ops)
    return kernelHashOf(ops)
  }

  it("дорівнює хешу операцій запису", () => {
    expect(report().kernelHash).toBe(kernelHashOf(report().operations))
  })

  it.each([
    [
      "функція balance_check",
      (o: ReturnType<typeof base>) => {
        o.post!.registers[0]!.balanceCheck.name = "other"
      },
    ],
    [
      "регістр у посиланні",
      (o: ReturnType<typeof base>) => {
        o.post!.registers = []
      },
    ],
    [
      "ім'я FK реєстратора",
      (o: ReturnType<typeof base>) => {
        o.post!.recorderForeignKeys[0]!.name = "other"
      },
    ],
    [
      "update.lock",
      (o: ReturnType<typeof base>) => {
        delete o.update!.lock
      },
    ],
    [
      "unpost.reopen",
      (o: ReturnType<typeof base>) => {
        delete o.unpost!.reopen
      },
    ],
    [
      "контекст post",
      (o: ReturnType<typeof base>) => {
        o.post!.context = "other"
      },
    ],
  ])("зміна «%s» міняє хеш", (_name, change) => {
    expect(hash(change)).not.toBe(report().kernelHash)
  })
})
