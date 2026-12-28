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
  GLOBAL_BANNER_ID,
  MEMBER_REGION_ID,
  ORG_BANNER_ID,
  ORG_KIND_ID,
  REGION_NOTES_ID,
  commandCoreLayer,
  compileRights,
  objects,
  policyDomain,
  refAttribute,
  singletonRegisters,
  writableRegister,
  writeRoles,
  type Layer,
} from "./fixtures/rights"
import { NOTE_FILE, postingK3Layer } from "./fixtures/posting-k3"
import { readReferenceDomain } from "./fixtures/reference-domain"
import { LEDGER_ID, registersK4WithRoles } from "./fixtures/registers-k4"
import { attribute, uuid } from "./helpers"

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

const REGION_NOTES_FILE =
  "information-registers/RegionNotes/RegionNotes.meta.json"
const HOURS = "00000000-0000-4000-8000-000000006530"
const TURNOVER = "00000000-0000-4000-8000-000000009820"
const NOTE = "00000000-0000-4000-8000-000000009830"
const entry = (name: string) => catalog.objects.find((o) => o.name === name)!
const report = () => entry("TaskReport")

describe("розділ registers", () => {
  // `docs/architecture/registers.md` «Каталог рантайму»: запис — за контрактом
  // доступу. Підлеглий регістр відомостей (`ReportNote`) читається рухами, як
  // регістр накопичення.
  it("запис має кожен регістр; підлеглий регістр відомостей — рухами", () => {
    expect(catalog.registers?.map((r) => r.name)).toEqual([
      "MemberRegion",
      "TaskHours",
      "TaskTurnover",
      "ReportNote",
    ])
    const note = catalog.registers!.find((r) => r.id === NOTE)!
    expect(note).not.toHaveProperty("records")
    expect(note.movements!.key).toEqual([
      "recorder_type",
      "recorder_id",
      "line_number",
    ])
  })

  it("кожен регістр документа має виклик invalidate у функціях рухів", () => {
    const invalidated = (name: string) =>
      [
        ...model.sqlUnits
          .find(
            (u) => u.identity === `function:public.task_report_${name}(uuid)`
          )!
          .sql.matchAll(/signal_invalidate\('([0-9a-f-]+)'/g),
      ].map(([, id]) => id)
    expect(invalidated("post_movements")).toEqual([NOTE, HOURS, TURNOVER])
    expect(invalidated("unpost_movements")).toEqual([NOTE, HOURS, TURNOVER])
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
    expect(hours.movements!.table).toEqual({
      schema: "public",
      name: "task_hours",
    })
    expect(hours.movements!.key).toEqual([
      "recorder_type",
      "recorder_id",
      "line_number",
    ])
    expect(hours.movements!.columns.map((c) => c.column)).toEqual([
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
      hours.movements!.columns.find((c) => c.name === "recorder")?.pair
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
        t.rows?.name,
        t.parameters,
        t.key,
      ])
    ).toEqual([
      [
        "balance",
        balance.function.name,
        "task_hours_balance_rows",
        ["at", "recorder", "inclusive"],
        ["org_id", "region_id", "grade"],
      ],
      [
        "balanceAndTurnovers",
        "task_hours_balance_and_turnovers",
        undefined,
        ["from", "to"],
        ["org_id", "region_id", "grade"],
      ],
      [
        "turnoversByPeriod",
        "task_hours_turnovers_by_period",
        "task_hours_turnovers_by_period_rows",
        ["from", "to", "periodicity"],
        [
          "org_id",
          "region_id",
          "grade",
          "period",
          "recorder_type",
          "recorder_id",
        ],
      ],
    ])
    expect(hours.readHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it("оборотний регістр: запис без balance; віртуальна таблиця turnovers лишає ім'я ресурсу", () => {
    const turnover = catalog.registers!.find((r) => r.id === TURNOVER)!
    expect(turnover).toMatchObject({ registerType: "Turnover" })
    expect(
      turnover.virtualTables.map((t) => [t.kind, t.parameters, t.key])
    ).toEqual([
      ["turnovers", ["from", "to"], ["org_id"]],
      [
        "turnoversByPeriod",
        ["from", "to", "periodicity"],
        ["org_id", "period", "recorder_type", "recorder_id"],
      ],
    ])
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

  // Опис рухів тут збрехав би: `period` у них — момент, а пара не буває
  // порожньою.
  it.each([
    [
      HOURS,
      [
        ["hoursReceipt", "hours_receipt", "Numeric", "numeric"],
        ["hoursExpense", "hours_expense", "Numeric", "numeric"],
      ],
    ],
    [TURNOVER, [["hours", "hours", "Numeric", "numeric"]]],
  ])(
    "turnoversByPeriod of %s: the period is a date, the recorder pair and its moment may be empty",
    (id, measures) => {
      const register = catalog.registers!.find((r) => r.id === id)!
      const { columns } = register.virtualTables.find(
        (t) => t.kind === "turnoversByPeriod"
      )!
      const from = columns.findIndex((c) => c.name === "period")
      expect(
        columns.slice(from).map((c) => [c.name, c.column, c.type, c.pgType])
      ).toEqual([
        ["period", "period", "Date", "date"],
        ["recorder", "recorder_id", "UUID", "uuid"],
        [
          "recorderMoment",
          "recorder_moment",
          "DateTime",
          "timestamp with time zone",
        ],
        ...measures,
      ])
      const [, recorder, moment] = columns.slice(from)
      const recorded = register.movements!.columns.find(
        (c) => c.name === "recorder"
      )!
      const { notNull, ...description } = recorded
      expect(notNull).toBe(true)
      expect(recorder).toEqual(description)
      expect(moment!.notNull).toBeUndefined()
      expect(moment!.title).toEqual({
        uk: "Момент реєстратора",
        en: "Recorder moment",
      })
    }
  )

  it("post.registers — лише регістри з balanceCheck: оборотний має запис, але не читання для контролю", () => {
    expect(report().operations!.post!.registers.map((r) => r.register)).toEqual(
      [HOURS]
    )
  })

  it("поля: id, вид, ім'я, функція balance, колонки результату (описи реквізитів), key", () => {
    const hours = catalog.registers!.find((r) => r.id === HOURS)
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
        { kind: "turnoversByPeriod" },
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
    const hours = catalog.registers!.find((r) => r.id === HOURS)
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
    expect(client.registers?.map((r) => r.id)).toEqual([
      MEMBER_REGION_ID,
      HOURS,
      TURNOVER,
      NOTE,
    ])
    const [region, hours] = client.registers!
    const json = JSON.stringify(client)
    expect(json).not.toContain("balance_check")
    expect(json).not.toContain("task_hours_balance")
    expect(hours!.virtualTables[0]).not.toHaveProperty("function")
    expect(hours!.virtualTables[0]).not.toHaveProperty("rows")
    expect(hours!.movements).not.toHaveProperty("table")
    expect(region!.records).not.toHaveProperty("table")
    expect(client.registers!.map((r) => [r.signal, r.readHash])).toEqual(
      catalog.registers!.map((r) => [true, r.readHash])
    )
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

// Регістр відомостей (`docs/architecture/registers.md` «Каталог рантайму») має
// запис і канал: незалежний читається записами, підлеглий — рухами.
describe("регістри відомостей у розділі registers", () => {
  const compiledWith = async (...layers: Layer[]) => {
    const { model: built, diagnostics } = await compileRights(
      policyDomain(writeRoles(), ...layers)
    )
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
    return { model: built!, catalog: buildRuntimeCatalog(built!) }
  }
  /** UUID гілок оракула каналу — з тексту функції, а не з предиката. */
  const channels = (built: CompiledModel) =>
    [
      ...built.sqlUnits
        .find((u) =>
          u.identity.startsWith("function:simetra.signal_topic_allowed(")
        )!
        .sql.matchAll(/^ {4}WHEN '([0-9a-f-]+)'::uuid THEN /gm),
    ].map(([, id]) => id!)

  describe.each(["NonPeriodic", "Day", "Recorder"])(
    "підлеглий регістр, періодичність %s, з правом читання",
    (periodicity) => {
      let built: Awaited<ReturnType<typeof compiledWith>>
      beforeAll(async () => {
        built = await compiledWith(postingK3Layer(), {
          [NOTE_FILE]: { periodicity },
        })
      })

      it("читається рухами; зріз — лише періодичного, межа за документом — лише «за реєстратором»", () => {
        const note = built.catalog.registers!.find((r) => r.id === NOTE)!
        expect(note.movements).toBeDefined()
        expect(note.virtualTables.map((t) => [t.kind, t.parameters])).toEqual(
          {
            NonPeriodic: [],
            Day: [["sliceLast", ["at"]]],
            Recorder: [["sliceLast", ["at", "recorder", "inclusive"]]],
          }[periodicity]
        )
      })

      // За `id` колонки клієнт знаходить документ-реєстратор
      it("зріз називає реєстратора тією самою колонкою, що й рухи", () => {
        const note = built.catalog.registers!.find((r) => r.id === NOTE)!
        const recorder = note.movements!.columns.find((c) => c.pair)!
        expect(recorder.pair!.targets).not.toEqual([])
        for (const { columns } of note.virtualTables)
          expect(columns.find((c) => c.id === recorder.id)?.pair).toEqual(
            recorder.pair
          )
      })

      it("має канал", () => {
        expect(channels(built.model)).toContain(NOTE)
      })
    }
  )

  it("кожен запис має канал, і кожен регістр відомостей має запис", async () => {
    const built = await compiledWith(
      postingK3Layer(),
      writableRegister(),
      singletonRegisters()
    )
    const branches = channels(built.model)
    const entries = built.catalog.registers!
    expect(entries.filter((r) => !branches.includes(r.id))).toEqual([])
    const independent = [
      MEMBER_REGION_ID,
      REGION_NOTES_ID,
      ORG_BANNER_ID,
      GLOBAL_BANNER_ID,
    ]
    const ofKind = built.model.objects
      .filter((o) => o.kind === "InformationRegister")
      .map((o) => o.id!)
    expect(entries.filter((r) => r.records).map((r) => r.id)).toEqual(
      independent
    )
    expect(branches.filter((id) => ofKind.includes(id)).sort()).toEqual(
      [...independent, NOTE].sort()
    )
  })

  // Ключ — носій скоупу, виміри, період; `singleton` не виходить ні в ключ, ні
  // в колонки.
  it.each<[string, string, string, string[], string[]]>([
    [
      "з вимірами",
      REGION_NOTES_ID,
      "region_notes",
      ["org_id", "region_id"],
      ["org_id", "region_id", "note"],
    ],
    [
      "одинак зі скоупом",
      ORG_BANNER_ID,
      "org_banner",
      ["org_id"],
      ["org_id", "text"],
    ],
    ["одинак без скоупу", GLOBAL_BANNER_ID, "global_banner", [], ["text"]],
  ])(
    "незалежний регістр %s: таблиця, ключ запису й колонки",
    async (_name, id, table, key, columns) => {
      const { catalog: built } = await compiledWith(
        writableRegister(),
        singletonRegisters()
      )
      const entry = built.registers!.find((r) => r.id === id)!
      expect(entry).not.toHaveProperty("movements")
      expect(entry.virtualTables).toEqual([])
      expect(entry.records!.table).toEqual({ schema: "public", name: table })
      expect(entry.records!.key).toEqual(key)
      expect(entry.records!.columns.map((c) => c.column)).toEqual(columns)
      expect(entry.fields.map((f) => f.column)).not.toContain("singleton")
      expect(runtimeCatalogSchema.safeParse(built).error).toBeUndefined()
    }
  )

  it("регістр Rates референсного домену має запис із ключем запису", async () => {
    const { model: reference } = await compile(readReferenceDomain())
    const rates = buildRuntimeCatalog(reference!).registers!.find(
      (r) => r.name === "Rates"
    )!
    expect(rates.records!.key).toEqual(["org_id", "performer_id", "period"])
    const [slice, ...rest] = rates.virtualTables
    expect(rest).toEqual([])
    expect(slice).toMatchObject({
      kind: "sliceLast",
      function: { schema: "app", name: "rates_slice_last" },
      parameters: ["at"],
      key: ["org_id", "performer_id"],
    })
    // Зріз віддає самі записи: ті самі реквізити, лише ключ стоїть першим.
    const record = (column: string) =>
      rates.records!.columns.find((c) => c.column === column)
    expect(slice!.columns).toEqual(
      ["org_id", "performer_id", "period", "rate", "currency_id"].map(record)
    )
    expect(slice!.columns).toHaveLength(rates.records!.columns.length)
    // Вибір колонок екрана тримається на `id`: рівність вище пройшла б і без
    // нього. Без `id` лише колонка скоупу: вибирати її нема чого.
    expect(
      slice!.columns.flatMap((c) => (c.id === undefined ? [c.name] : []))
    ).toEqual(["org"])
  })

  // Функція зрізу віддає дві колонки пари; запис каталогу зводить їх в одне
  // поле з міткою всередині, як у `records`.
  it("вимір-пара у зрізі — одне поле, те саме, що в records", async () => {
    const { model: built, catalog: withPair } = await compiledWith(
      writableRegister(),
      {
        [REGION_NOTES_FILE]: {
          periodicity: "Day",
          dimensions: [
            refAttribute(6731, "region", "region_id", {
              kind: "Catalog",
              name: "Region",
            }),
            attribute("holder", {
              type: "Ref",
              allowedTypes: objects(
                ["Catalog", "Region"],
                ["Catalog", "Project"]
              ),
            }),
          ],
        },
      }
    )
    const contract = built.contracts.registers.find(
      (r) => r.registerId === REGION_NOTES_ID
    )!
    expect(contract.virtualTables[0]!.columns.map((c) => c.name)).toEqual([
      "org_id",
      "region_id",
      "holder_type",
      "holder_id",
      "period",
      "note",
    ])
    const { records, virtualTables } = withPair.registers!.find(
      (r) => r.id === REGION_NOTES_ID
    )!
    const [slice] = virtualTables
    expect(slice!.key).toEqual([
      "org_id",
      "region_id",
      "holder_type",
      "holder_id",
    ])
    expect(slice!.columns.map((c) => c.column)).toEqual([
      "org_id",
      "region_id",
      "holder_id",
      "period",
      "note",
    ])
    const pairOf = (columns: NonNullable<typeof records>["columns"]) =>
      columns.filter((c) => c.name === "holder")
    expect(pairOf(slice!.columns)).toMatchObject([
      {
        pair: {
          typeColumn: "holder_type",
          targets: [{ label: "region" }, { label: "project" }],
        },
      },
    ])
    expect(pairOf(slice!.columns)).toEqual(pairOf(records!.columns))
  })

  describe("publicRead запису регістра", () => {
    const HOURS_FILE = "accumulation-registers/TaskHours/TaskHours.meta.json"
    // Обидва види: рухи пише проведення, записи — команда.
    it.each([
      ["TaskHours", HOURS_FILE, "anon"],
      ["RegionNotes", REGION_NOTES_FILE, "authenticated"],
    ])("%s: %s", async (name, file, publicRead) => {
      const layers = [postingK3Layer(), writableRegister()]
      const closed = await compiledWith(...layers)
      const open = await compiledWith(...layers, { [file]: { publicRead } })
      const of = <R extends { name: string }>(built: {
        registers?: R[] | undefined
      }) => built.registers!.find((r) => r.name === name)!
      expect(of(closed.catalog)).not.toHaveProperty("publicRead")
      expect(of(open.catalog).publicRead).toBe(publicRead)
      expect(of(buildClientCatalog(open.catalog, open.model)).publicRead).toBe(
        publicRead
      )
      // Форма читання та сама: відкриті вкладки не застарівають.
      expect(of(open.catalog).readHash).toBe(of(closed.catalog).readHash)
      expect(judgeCatalogCompatibility(closed.catalog, open.catalog)).toEqual({
        status: "incompatible",
        section: "registers",
        id: of(open.catalog).id,
      })
    })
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
        ...hours.movements!,
        table: { schema: "other", name: "other_movements" },
      },
    }
    expect(registerReadHashOf(moved)).toBe(hours.readHash)
  })

  it("не залежить від двійників віртуальних таблиць: клієнт їх не має", () => {
    const hours = catalog.registers!.find((r) => r.id === HOURS)!
    const virtualTables = hours.virtualTables.map((table) => {
      const copy = { ...table }
      delete copy.rows
      return copy
    })
    expect(virtualTables).not.toEqual(hours.virtualTables)
    expect(registerReadHashOf({ ...hours, virtualTables })).toBe(hours.readHash)
  })

  // Форма дроту — множина міток: порядок лише сортує (#1023), і відкрита вкладка
  // після перестановки читає регістр далі.
  it("не змінюється від перестановки значень переліку, а від набору міток — змінюється", () => {
    const hours = catalog.registers!.find((r) => r.id === HOURS)!
    const hashOf = (...labels: string[]) =>
      registerReadHashOf({
        ...hours,
        movements: {
          ...hours.movements!,
          columns: hours.movements!.columns.map((column, i) =>
            i > 0
              ? column
              : {
                  ...column,
                  enumValues: labels.map((label) => ({ name: label, label })),
                }
          ),
        },
      })
    expect(hashOf("new", "done", "held")).toBe(hashOf("held", "new", "done"))
    expect(hashOf("new", "done")).not.toBe(hashOf("new", "done", "held"))
  })

  it("змінюється від зміни типу ресурсу: Numeric(10,2) → Numeric(12,3)", async () => {
    const base = catalog.registers!.find((r) => r.id === TURNOVER)!.readHash
    const changed = await hashWith({ type: "Numeric", precision: 12, scale: 3 })
    expect(changed).not.toBe(base)
    expect(await hashWith({ type: "Numeric", precision: 10, scale: 2 })).toBe(
      base
    )
  })

  // Літерали міняє лише нова чи змінена таблиця регістра: хеш поля
  // `movements` звіряють уже розгорнуті клієнти, тож назва поля в хешованій
  // формі — частина контракту.
  it("регістра накопичення сталий: форма хешу не змінилась", () => {
    expect(
      [HOURS, TURNOVER].map(
        (id) => catalog.registers!.find((r) => r.id === id)!.readHash
      )
    ).toEqual([
      "4419f35a72c29ca42e115f3181886393899caab5f9525c6b459f037fb9a04e4d",
      "20b3c88d6fd9cec244b50e9704586712dee4fc613582089594305973524b6ee5",
    ])
  })

  // Джерело `records` незалежного регістра: хеш тримає і колонки, і ключ
  // запису. Рядок ключа колонок не чіпає — інакше його прикривали б вони.
  describe("незалежний регістр: джерело records", () => {
    let notes: RuntimeRegister
    beforeAll(async () => {
      const { model: built, diagnostics } = await compileRights(
        policyDomain(writeRoles(), writableRegister())
      )
      expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
      notes = buildRuntimeCatalog(built!).registers!.find(
        (r) => r.id === REGION_NOTES_ID
      )!
    })

    type Records = NonNullable<RuntimeRegister["records"]>
    it.each<[string, (records: Records) => RuntimeRegister, boolean]>([
      [
        "тип ресурсу",
        (records) => ({
          ...notes,
          records: {
            ...records,
            columns: records.columns.map((c) =>
              c.column === "note" ? { ...c, maxLength: 100 } : c
            ),
          },
        }),
        false,
      ],
      [
        "ключ запису",
        (records) => ({
          ...notes,
          records: { ...records, key: records.key.slice(1) },
        }),
        false,
      ],
      [
        "логічне перейменування",
        () =>
          JSON.parse(
            JSON.stringify(notes, (key, value: unknown) =>
              key === "name" && typeof value === "string" ? `x_${value}` : value
            )
          ) as RuntimeRegister,
        true,
      ],
    ])("зміна «%s»", (_name, change, same) => {
      const hash = registerReadHashOf(change(notes.records!))
      if (same) expect(hash).toBe(notes.readHash)
      else expect(hash).not.toBe(notes.readHash)
    })
  })

  it("різні регістри мають різні хеші", () => {
    const hashes = catalog.registers!.map((r) => r.readHash)
    expect(new Set(hashes).size).toBe(hashes.length)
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

  it("лише підписи ресурсу й періоду — сумісно", async () => {
    const host = await compiled({ resources: [hours] })
    const applied = await compiled({
      resources: [{ ...hours, title: { en: "Spent hours" } }],
      standardAttributeOverrides: {
        period: { title: { en: "Accounting date" } },
      },
    })
    const register = (c: RuntimeCatalog) =>
      c.registers!.find((r) => r.id === TURNOVER)!
    // Підпис дійшов до запису регістра, а хеш форми читання той самий.
    expect(register(applied).fields[0]!.title).toEqual({ en: "Spent hours" })
    const periodOf = (c: RuntimeCatalog) =>
      register(c).movements!.columns.find((a) => a.name === "period")!.title
    expect(periodOf(host)).toEqual({ uk: "Період", en: "Period" })
    expect(periodOf(applied)).toEqual({ en: "Accounting date" })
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
    expect(register(applied).movements!.columns.map((c) => c.column)).toContain(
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

  it("markDeletion.lock — власне ядро замка в контексті markDeletion", () => {
    expect(ops().markDeletion?.lock).toEqual({
      function: { schema: "public", name: "task_report_mark_lock" },
      context: "markDeletion",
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
    expect(task.operations?.markDeletion).toBeDefined()
    expect(task.operations?.markDeletion).not.toHaveProperty("lock")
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
      "markDeletion.lock",
      (o: ReturnType<typeof base>) => {
        delete o.markDeletion!.lock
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
