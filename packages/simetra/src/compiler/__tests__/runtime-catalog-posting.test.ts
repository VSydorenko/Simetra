import { beforeAll, describe, expect, it } from "vitest"
import { buildClientCatalog } from "../client-catalog"
import { compile, type CompiledModel } from "simetra/compiler"
import {
  judgeCatalogCompatibility,
  decodeValues,
  isTextEncodedType,
  clientCatalogSchema,
  runtimeCatalogSchema,
  type RuntimeAttribute,
  type RuntimeCatalog,
  type RuntimeRegister,
} from "simetra/model"
import {
  kernelHashOf,
  buildRuntimeCatalog,
  measuresOf,
  registerReadHashOf,
} from "../runtime-catalog"
import {
  ORG_KIND_ID,
  commandCoreLayer,
  compileRights,
  policyDomain,
  writeRoles,
} from "./fixtures/rights"
import { postingK3Layer } from "./fixtures/posting-k3"
import { LEDGER_ID, registersK4WithRoles } from "./fixtures/registers-k4"
import { uuid } from "./helpers"

// Запис регістра й операції проведення в серверному каталозі рантайму
// (`docs/architecture/posting.md` «Ядро документа»): розділ `registers`,
// `operations.post/unpost`, `update.lock`, `unpost.reopen`; клієнтський каталог
// їх не несе.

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
const TURNOVER = "00000000-0000-4000-8000-000000009820"
const NOTE = "00000000-0000-4000-8000-000000009830"
const entry = (name: string) => catalog.objects.find((o) => o.name === name)!
const report = () => entry("TaskReport")

describe("розділ registers", () => {
  // `docs/architecture/registers.md` «Каталог рантайму»: запис — за контрактом
  // доступу рухів і віртуальними таблицями з ключем; регістр відомостей без
  // зрізів (`ReportNote`) віртуальних таблиць не має, тож запису й каналу не
  // має — той самий предикат, що в оракула каналу.
  it("запис є за фактами контракту (доступ рухів і віртуальні таблиці), не за видом: TaskHours і TaskTurnover, без ReportNote", () => {
    expect(catalog.registers?.map((r) => r.name)).toEqual([
      "TaskHours",
      "TaskTurnover",
    ])
    expect(model.contracts.registers.some((r) => r.registerId === NOTE)).toBe(
      true
    )
  })

  it("регістр відомостей без запису не має й виклику invalidate у функціях рухів", () => {
    expect(catalog.registers?.some((r) => r.id === NOTE)).toBe(false)
    const invalidated = (name: string) =>
      [
        ...model.sqlUnits
          .find(
            (u) => u.identity === `function:public.task_report_${name}(uuid)`
          )!
          .sql.matchAll(/signal_invalidate\('([0-9a-f-]+)'/g),
      ].map(([, id]) => id)
    expect(invalidated("post_movements")).toEqual([HOURS, TURNOVER])
    expect(invalidated("unpost_movements")).toEqual([HOURS, TURNOVER])
  })

  it("залишковий регістр: повна форма запису — ідентичність, ролі полів, рухи, дві віртуальні таблиці", () => {
    const hours = catalog.registers!.find((r) => r.id === HOURS)!
    const balance = model.contracts.registers
      .find((r) => r.registerId === HOURS)!
      .virtualTables.find((t) => t.kind === "balance")!
    expect(hours).toMatchObject({
      kind: "AccumulationRegister",
      name: "TaskHours",
      kindLabel: "task_hours",
      registerType: "Balance",
      scopeKind: ORG_KIND_ID,
    })
    expect(hours.fields.map((f) => [f.name, f.column, f.role])).toEqual([
      ["region", "region_id", "dimension"],
      ["grade", "grade", "dimension"],
      ["hours", "hours", "resource"],
    ])
    // Рухи: колонки таблиці (реєстратор — пара з міткою виду документа) і
    // ключ рядка — реєстратор і номер рядка.
    // Таблиця рухів — серверне поле: з неї T3 читає джерело `movements`.
    expect(hours.movements.table).toEqual({
      schema: "public",
      name: "task_hours",
    })
    expect(hours.movements.key).toEqual([
      "recorder_type",
      "recorder_id",
      "line_number",
    ])
    expect(hours.movements.columns.map((c) => c.column)).toEqual([
      "org_id",
      "period",
      "recorder_id",
      "line_number",
      "active",
      "movement_type",
      "region_id",
      "grade",
      "hours",
    ])
    expect(
      hours.movements.columns.find((c) => c.name === "recorder")?.pair
    ).toMatchObject({
      typeColumn: "recorder_type",
      targets: [
        {
          object: { kind: "Document", name: "TaskReport" },
          label: "task_report",
        },
      ],
    })
    expect(
      hours.virtualTables.map((t) => [
        t.kind,
        t.function.name,
        t.parameters,
        t.key,
      ])
    ).toEqual([
      [
        "balance",
        balance.function.name,
        ["at", "recorder", "inclusive"],
        ["org_id", "region_id", "grade"],
      ],
      [
        "balanceAndTurnovers",
        "task_hours_balance_and_turnovers",
        ["from", "to"],
        ["org_id", "region_id", "grade"],
      ],
    ])
    expect(hours.readHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it("оборотний регістр: запис без balance; віртуальна таблиця turnovers лишає ім'я ресурсу", () => {
    const turnover = catalog.registers!.find((r) => r.id === TURNOVER)!
    expect(turnover).toMatchObject({ registerType: "Turnover" })
    expect(
      turnover.virtualTables.map((t) => [t.kind, t.parameters, t.key])
    ).toEqual([["turnovers", ["from", "to"], ["org_id"]]])
    expect(
      turnover.virtualTables[0]!.columns.map((c) => [c.name, c.column])
    ).toEqual([
      ["org", "org_id"],
      ["hours", "hours"],
    ])
  })

  // регістри «Каталог рантайму»: міра має власну колонку й логічне ім'я у стилі
  // проєкту; `balance` і `turnovers` лишають ім'я ресурсу.
  it("balanceAndTurnovers: ім'я міри — <ресурс><Міра>, колонка — фізична <ресурс>_<міра>, тип — суми", () => {
    const hours = catalog.registers!.find((r) => r.id === HOURS)!
    const table = hours.virtualTables.find(
      (t) => t.kind === "balanceAndTurnovers"
    )!
    expect(
      table.columns.slice(3).map((c) => [c.name, c.column, c.pgType])
    ).toEqual([
      ["hoursOpening", "hours_opening", "numeric"],
      ["hoursReceipt", "hours_receipt", "numeric"],
      ["hoursExpense", "hours_expense", "numeric"],
      ["hoursClosing", "hours_closing", "numeric"],
    ])
    expect(
      hours.virtualTables
        .find((t) => t.kind === "balance")!
        .columns.map((c) => c.name)
    ).toEqual(["org", "region", "grade", "hours"])
  })

  it("post.registers — лише регістри з balanceCheck: оборотний має запис, але не читання для контролю", () => {
    expect(report().operations!.post!.registers.map((r) => r.register)).toEqual(
      [HOURS]
    )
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
        { kind: "balanceAndTurnovers" },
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
    // Проєкція читання кладе таку колонку текстом
    // (`docs/architecture/data-read.md` «Кодек»)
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

  it("клієнтський каталог несе спільну частину регістрів без імен функцій і без операцій проведення", () => {
    const client = buildClientCatalog(catalog, model)
    expect(clientCatalogSchema.safeParse(client).success).toBe(true)
    expect(client.registers?.map((r) => r.id)).toEqual([HOURS, TURNOVER])
    const json = JSON.stringify(client)
    expect(json).not.toContain("balance_check")
    expect(json).not.toContain("task_hours_balance")
    expect(client.registers![0]!.virtualTables[0]).not.toHaveProperty(
      "function"
    )
    expect(client.registers![0]!.movements).not.toHaveProperty("table")
    expect(client.registers![0]!.readHash).toBe(catalog.registers![0]!.readHash)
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

// регістри «Каталог рантайму»: хеш форми читання міняє зміна типу ресурсу й не
// міняє перейменування (логічні імена в хеш не входять, форма передачі називає
// фізичні колонки).
describe("readHash запису регістра", () => {
  const TURNOVER_FILE =
    "accumulation-registers/TaskTurnover/TaskTurnover.meta.json"
  const hashWith = async (resource: Record<string, unknown>) => {
    const { model: changed, diagnostics } = await compileRights(
      policyDomain(writeRoles(), commandCoreLayer(), postingK3Layer(), {
        [TURNOVER_FILE]: {
          resources: [
            {
              id: uuid(9821),
              name: "hours",
              physicalName: "hours",
              ...resource,
            },
          ],
        },
      })
    )
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
    return buildRuntimeCatalog(changed!).registers!.find(
      (r) => r.id === TURNOVER
    )!.readHash
  }
  it("не змінюється від перейменування: логічні імена регістра, полів, мір і цілей пар", () => {
    const hours = catalog.registers!.find((r) => r.id === HOURS)!
    // Усі логічні імена (`name`) замінено; фізичні колонки, типи, ключі й
    // параметри ті самі.
    const renamed = JSON.parse(
      JSON.stringify(hours, (key, value: unknown) =>
        key === "name" && typeof value === "string" ? `x_${value}` : value
      )
    ) as RuntimeRegister
    expect(renamed.name).toBe("x_TaskHours")
    expect(registerReadHashOf(renamed)).toBe(hours.readHash)
    expect(registerReadHashOf(hours)).toBe(hours.readHash)
  })

  it("не залежить від таблиці рухів: серверне поле поза формою читання", () => {
    const hours = catalog.registers!.find((r) => r.id === HOURS)!
    const moved: RuntimeRegister = {
      ...hours,
      movements: {
        ...hours.movements,
        table: { schema: "other", name: "other_movements" },
      },
    }
    expect(registerReadHashOf(moved)).toBe(hours.readHash)
  })

  it("змінюється від зміни типу ресурсу: Numeric(10,2) → Numeric(12,3)", async () => {
    const base = catalog.registers!.find((r) => r.id === TURNOVER)!.readHash
    const changed = await hashWith({ type: "Numeric", precision: 12, scale: 3 })
    expect(changed).not.toBe(base)
    expect(await hashWith({ type: "Numeric", precision: 10, scale: 2 })).toBe(
      base
    )
  })

  // Літерали зняті до появи джерела `records`: хеш поля `movements` звіряють уже
  // розгорнуті клієнти, тож назва поля в хешованій формі — частина контракту.
  it("регістра накопичення сталий: форма хешу не змінилась", () => {
    expect(
      [HOURS, TURNOVER].map(
        (id) => catalog.registers!.find((r) => r.id === id)!.readHash
      )
    ).toEqual([
      "50ad906eee45240856814d8fe47bd8c427f1f2b45f12b0d51987e197bc0c40b3",
      "dd3edc2653f310c235ed050bbb8c2a29cc8d089b5dfac50f969c45e5c647213d",
    ])
  })

  it("різні регістри мають різні хеші", () => {
    const [hours, turnover] = catalog.registers!
    expect(hours!.readHash).not.toBe(turnover!.readHash)
  })
})

// Суддя сумісності (`docs/architecture/server-command.md` «Старт рантайму») над
// каталогами компілятора: хеш, поля й колонки узгоджені, бо обидва боки — вихід
// `buildRuntimeCatalog`.
describe("сумісність регістра над скомпільованими каталогами", () => {
  const TURNOVER_FILE =
    "accumulation-registers/TaskTurnover/TaskTurnover.meta.json"
  const hours = {
    id: uuid(9821),
    name: "hours",
    physicalName: "hours",
    type: "Numeric",
    precision: 10,
    scale: 2,
  }
  const compiled = async (turnover: Record<string, unknown>) => {
    const { model: changed, diagnostics } = await compileRights(
      policyDomain(writeRoles(), commandCoreLayer(), postingK3Layer(), {
        [TURNOVER_FILE]: turnover,
      })
    )
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
    return buildRuntimeCatalog(changed!)
  }

  it("лише підпис ресурсу — сумісно", async () => {
    const host = await compiled({ resources: [hours] })
    const applied = await compiled({
      resources: [{ ...hours, title: { en: "Spent hours" } }],
    })
    const register = (c: RuntimeCatalog) =>
      c.registers!.find((r) => r.id === TURNOVER)!
    // Підпис дійшов до запису регістра, а хеш форми читання той самий.
    expect(register(applied).fields[0]!.title).toEqual({ en: "Spent hours" })
    expect(register(applied).readHash).toBe(register(host).readHash)
    expect(judgeCatalogCompatibility(host, applied)).toEqual({
      status: "compatible",
    })
  })

  it("нова колонка застосованого (реквізит регістра) — несумісно, розділ registers", async () => {
    const host = await compiled({ resources: [hours] })
    const applied = await compiled({
      resources: [hours],
      attributes: [
        {
          id: uuid(9822),
          name: "note",
          physicalName: "note",
          type: "String",
          length: 20,
        },
      ],
    })
    const register = (c: RuntimeCatalog) =>
      c.registers!.find((r) => r.id === TURNOVER)!
    expect(register(applied).movements.columns.map((c) => c.column)).toContain(
      "note"
    )
    expect(judgeCatalogCompatibility(host, applied)).toEqual({
      status: "incompatible",
      section: "registers",
      id: TURNOVER,
    })
  })
})

// Поліморфний вимір — дві фізичні колонки віртуальної таблиці (`<x>_type`,
// `<x>_id`) й одне поле: реквізит один, інакше ключ нестачі назвав би пару
// двічі й `ctx.reject` відмовив би кожній нестачі такого регістра.
describe("пара серед колонок віртуальної таблиці", () => {
  it("вимір-пара — один реквізит у порядку колонок; ключ лишає обидві фізичні колонки", async () => {
    const { model: k4, diagnostics } = await compile(registersK4WithRoles())
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const built = buildRuntimeCatalog(k4!)
    // Інваріант схеми «колонка — одного реквізиту» (регістри «Каталог рантайму»)
    // скомпільований каталог із виміром-парою проходить.
    expect(runtimeCatalogSchema.safeParse(built).error).toBeUndefined()
    const ledger = built.registers!.find((r) => r.id === LEDGER_ID)!
    const balance = ledger.virtualTables.find((t) => t.kind === "balance")!
    expect(balance.columns.map((c) => c.name)).toEqual([
      "org",
      "item",
      "place",
      "flag",
      "token",
      "count",
      "colors",
      "chunks",
      "qty",
    ])
    expect(balance.columns.find((c) => c.name === "place")).toMatchObject({
      column: "place_id",
      pair: { typeColumn: "place_type" },
    })
    expect(balance.key).toEqual(
      expect.arrayContaining(["place_type", "place_id"])
    )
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
        o.post!.context = "update"
      },
    ],
  ])("зміна «%s» міняє хеш", (_name, change) => {
    expect(hash(change)).not.toBe(report().kernelHash)
  })
})
