import { randomUUID } from "node:crypto"
import pg from "pg"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import {
  REPORT_COMPUTED_OBJECTS_MAX,
  defineReportModule,
  reportDrillSettings,
  reportFields,
  reportKeyParts,
  type Filter,
  type ReportFieldFunction,
  type ReportNode,
  type ReportResult,
  type ReportSettings,
  type SessionClaims,
} from "simetra/model"
import {
  createAgentToolCatalog,
  fromPgPool,
  readRoleOf,
  type CommandDatabase,
  type CommandRuntime,
  type CommandRuntimeOptions,
} from "simetra/server"
import {
  ROLE_FILE,
  catalog,
  grant,
  objects,
  refAttribute,
  role,
  type Layer,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import { uuid } from "../../../simetra/src/compiler/__tests__/helpers"
import { insertRow, newOrganization } from "./read-groups.support"
import {
  BALANCES,
  ISSUED_REPORT_ID,
  OWN_GOODS_ROLE_ID,
  READER_ROLE_ID,
  REGION_READER_ROLE_ID,
  REPORT_ID,
  USER_ROLE_ID,
  expectedSheet,
  generator,
  heldFlowTarget,
  seedMovements,
  type Dates,
  type Group,
  type Movement,
  type Step,
} from "./report-time.support"
import {
  commandRefusal as refusal,
  seedMember,
  seedUnderMaintenance,
  sessionOf,
} from "./support/db"
import { heldLogin, runtime, type Env } from "./tenant-creation.support"

/**
 * Поле звіту, яке рахує код застосунку (спека звітів §5.4 «Поле з коду»). DB, бо
 * перелік видимих об'єктів, роль коду, `READ ONLY` і порядок умов дає лише база.
 * Еталон — пряма сума рухів, де поле заміщено значенням, яке код дав цьому
 * товарові; що читач бачить, каже засів.
 */

const GOOD = { kind: "Catalog", name: "Good" } as const
const REGION = { kind: "Catalog", name: "Region" } as const
const SAFE = { kind: "Catalog", name: "Safe" } as const
const FLOW = { kind: "AccumulationRegister", name: "Flow" } as const
const GOOD_FILE = "catalogs/Good/Good.meta.json"
const FLOW_FILE = "reports/FlowReport/FlowReport.meta.json"
const ISSUED_FILE = "reports/IssuedReport/IssuedReport.meta.json"
const REGION_WRITER_ROLE_ID = uuid(54_001)

/** Поля з коду: `of` веде від товару, тип — оголошений. */
const FIELDS = {
  segment: { of: ["good"], type: { type: "String", length: 40 } },
  rank: { of: ["good"], type: { type: "Integer" } },
  family: { of: ["good", "parent"], type: { type: "String", length: 40 } },
  leader: { of: ["good"], type: { type: "Ref", ref: GOOD } },
  stage: {
    of: ["good"],
    type: { type: "Ref", ref: { kind: "Enumeration", name: "Stage" } },
  },
} as const
type FieldName = keyof typeof FIELDS

const withCode = (flow: Layer): Layer => {
  const good = flow[GOOD_FILE]!
  const [report, issued] = [flow[FLOW_FILE]!, flow[ISSUED_FILE]!]
  return {
    ...flow,
    [GOOD_FILE]: {
      ...good,
      ownership: [...(good.ownership as string[]), "guard"],
      attributes: [
        ...(good.attributes as unknown[]),
        refAttribute(54_010, "guard", "guard_id", {
          kind: "Catalog",
          name: "Users",
        }),
      ],
    },
    // Мітки бази не збігаються з іменами, а порядок значень — не за абеткою.
    "enumerations/Stage/Stage.meta.json": {
      ...{ id: uuid(54_012), kind: "Enumeration", name: "Stage" },
      physicalName: "stage",
      values: [
        { id: uuid(54_013), name: "Young", physicalName: "st_a" },
        { id: uuid(54_014), name: "Grown", physicalName: "st_b" },
      ],
    },
    // Довідник, чию таблицю тест закриває ролі запиту.
    "catalogs/Safe/Safe.meta.json": catalog(uuid(54_011), "Safe", "safe", {
      scope: "none",
    }),
    [FLOW_FILE]: {
      ...report,
      fields: [
        ...(report.fields as { name: string }[]).filter(
          ({ name }) => name !== "family"
        ),
        ...Object.entries(FIELDS).map(([name, computed], i) => ({
          ...{ id: uuid(54_020 + i), name, computed },
        })),
      ],
    },
    [ISSUED_FILE]: {
      ...issued,
      fields: [
        ...(issued.fields as unknown[]),
        { id: uuid(54_030), name: "segment", computed: FIELDS.segment },
      ],
    },
    [ROLE_FILE("FlowRegionWriter")]: role(
      REGION_WRITER_ROLE_ID,
      "FlowRegionWriter",
      { scopeKind: "org" },
      {
        grants: [
          grant(objects(["Catalog", "Region"]), ["read", "create"], "any"),
        ],
      }
    ),
  }
}

// Компілятор звіряє лише те, що файл модуля є: код дає тест, у рантайм.
const target = heldFlowTarget(withCode, {
  "reports/FlowReport/FlowReport.module.ts": "export default {}",
  "reports/IssuedReport/IssuedReport.module.ts": "export default {}",
})
let url = ""
const login = heldLogin(() => url, "report_computed")
let env: Env

// Код застосунку: тест міняє функції, модулі лишаються тими самими.
let code: Record<FieldName, ReportFieldFunction>
let asked: { field: FieldName; ids: string[] }[]
const calling =
  (field: FieldName): ReportFieldFunction =>
  (args) => {
    asked.push({ field, ids: [...args.ids] })
    return code[field](args)
  }
const objectModules = {
  "Report.FlowReport": defineReportModule({
    fields: {
      segment: calling("segment"),
      rank: calling("rank"),
      family: calling("family"),
      leader: calling("leader"),
      stage: calling("stage"),
    },
  }),
  "Report.IssuedReport": defineReportModule({
    fields: { segment: calling("segment") },
  }),
}
const started = (
  database: CommandDatabase = fromPgPool(env.direct),
  options: Partial<CommandRuntimeOptions> = {}
) => runtime(env, database, { objectModules, ...options })
let rt: CommandRuntime

const EMPTY = "∅"
/** Порожній текст — значення: у ключі тесту він інакше збігся б із підсумком. */
const BLANK = "«»"
const HIDDEN = "немає доступу"
const PERIOD: Dates = { from: "2025-01-10", to: "2025-06-20" }
const TURNOVERS = ["receipt", "expense"] as const
const USUAL = ["opening", "receipt", "closing"] as const

const READERS = ["full", "narrow", "pinned"] as const
type Reader = (typeof READERS)[number]

/** Товари; батько стоїть перед дитиною. */
const NAMES = [
  "hidden",
  "parent",
  "first",
  "second",
  "still",
  "zero",
  "silent",
  "textNull",
  "blank",
  "quoted",
  "cyrillic",
  "closed",
  "far",
  "other",
  "unused",
] as const
type GoodName = (typeof NAMES)[number]
interface GoodSeed {
  grade?: number
  parent?: GoodName
  /** Хто бачить картку; типово — усі. */
  seen?: readonly Reader[]
  /** Що дає код; немає — код значення не дав. */
  segment?: string
}
const GOODS: Record<GoodName, GoodSeed> = {
  hidden: { grade: 1, seen: [], segment: "ніхто не бачить" },
  parent: { grade: 3, segment: "батько" },
  first: { grade: 1, parent: "parent", segment: "VIP" },
  // Те саме значення, що й у `first`.
  second: { parent: "hidden", segment: "VIP" },
  // Лише залишок: рухів у періоді немає.
  still: { grade: 2, parent: "parent", segment: "залишок" },
  // Два рухи одного дня, що разом дають нуль.
  zero: { grade: 2, segment: "нуль" },
  silent: { grade: 2, parent: "parent" },
  textNull: { grade: 1, segment: "NULL" },
  blank: { grade: 2, segment: "" },
  quoted: { grade: 1, parent: "first", segment: "a,\"b\"\\{c} 'd'" },
  cyrillic: { segment: "Київ, область" },
  // Вузький читач картки не бачить.
  closed: { grade: 1, seen: ["full", "pinned"], segment: "закрито" },
  // Рухи лише в регіоні, якого вузький не читає.
  far: { grade: 1, segment: "далеко" },
  // Рухи лише в іншому тенанті, який закріплення прибирає.
  other: { grade: 1, segment: "інший тенант" },
  // Рухи лише в тенанті, де звіту людині не відкрито.
  unused: { grade: 1, segment: "без use" },
}
const RANKS: Partial<Record<GoodName, number>> = {
  first: 1,
  second: 2,
  still: 2,
  far: 1,
}
const STAGES: Partial<Record<GoodName, string>> = {
  ...{ first: "Grown", second: "Young", still: "Young", quoted: "Grown" },
}
const familyOf = (name: GoodName) => `рід ${GOODS[name].segment ?? "немає"}`

let ids: Record<GoodName, string>
const nameOf = (id: string) => NAMES.find((name) => ids[name] === id)!
let movements: Movement[]
let regions: [string, string]
let orgs: { main: string; other: string; unused: string }
let sessions: Record<Reader | "unpinned" | "big", SessionClaims>

const mapOf =
  (value: (name: GoodName) => unknown): ReportFieldFunction =>
  ({ ids: given }) =>
    new Map(
      given.flatMap((id) => {
        const one = value(nameOf(id))
        return one === undefined ? [] : [[id, one]]
      })
    )
beforeEach(() => {
  asked = []
  code = {
    segment: mapOf((name) => GOODS[name].segment),
    rank: mapOf((name) => RANKS[name]),
    family: mapOf(familyOf),
    leader: mapOf((name) => (name === "first" ? ids.hidden : ids.parent)),
    stage: mapOf((name) => STAGES[name]),
  }
})

const sees = (reader: Reader, name: GoodName) =>
  (GOODS[name].seen ?? READERS).includes(reader)
const seenBy = (reader: Reader) =>
  reader === "narrow"
    ? movements.filter((m) => m.region === regions[0])
    : movements

/** Значення поля в русі, як його показує аркуш. */
function shown(field: string, reader: Reader, m: Movement): string {
  if (m.good === null) return EMPTY
  const own = nameOf(m.good)
  if (!sees(reader, own)) return HIDDEN
  const { segment, grade, parent } = GOODS[own]
  if (field === "family" && parent !== undefined)
    return sees(reader, parent) ? familyOf(parent) : HIDDEN
  const value = {
    segment,
    grade,
    rank: RANKS[own],
    stage: STAGES[own],
    leader: own === "first" ? ids.hidden : ids.parent,
    family: undefined,
  }[field]
  return value === undefined ? EMPTY : value === "" ? BLANK : String(value)
}

const report = (id = REPORT_ID) =>
  env.catalog.reports!.find((one) => one.id === id)!
const idOf = (name: string, of = REPORT_ID) =>
  report(of).fields.find((field) => field.name === name)!.id
const measure = (name: string) =>
  report().measures.find((m) => m.name === name)!.id

const STEPS = ["day", "month", "quarter", "year"]
const nodeOf = (name: string): ReportNode =>
  STEPS.includes(name)
    ? { field: `${REPORT_ID}#period`, step: name as Step }
    : { field: name === "recorder" ? `${REPORT_ID}#recorder` : idOf(name) }
/** Поля одне в одному; `own` — відбір найглибшого з них. */
const branchOf = (
  [first, ...rest]: readonly string[],
  own?: Filter
): ReportNode[] =>
  first === undefined
    ? []
    : [
        {
          ...nodeOf(first),
          ...(rest.length > 0
            ? { rows: branchOf(rest, own) }
            : own === undefined
              ? {}
              : { filters: [{ where: own }] }),
        },
      ]

interface Query {
  rows: readonly string[]
  cols?: readonly string[]
  measures?: readonly string[]
  where?: Filter
  /** Відбір найглибшого поля рядків чи колонок. */
  ofRow?: Filter
  ofCol?: Filter
}
const partOf = ({ rows, cols, where, ofRow, ofCol }: Query) => ({
  rows: branchOf(rows, ofRow),
  ...(cols === undefined ? {} : { cols: branchOf(cols, ofCol) }),
  ...(where === undefined ? {} : { filters: [{ where }] }),
})
const settingsOf = (...queries: Query[]): ReportSettings => ({
  variant: report().variants[0]!.id,
  period: PERIOD,
  parts: queries.map(partOf),
  measures: (queries[0]!.measures ?? USUAL).map(measure),
})
const run = (session: SessionClaims, settings: ReportSettings, by = rt) =>
  by.report(session, { report: REPORT_ID, settings })
const leaf = (name: string, op: string, value?: unknown) =>
  ({
    attribute: idOf(name),
    op,
    ...(value === undefined ? {} : { value }),
  }) as Filter

type Part = ReportResult["parts"][number]
const textOf = (key: Part["rows"][number]["key"]) =>
  key.map((value) =>
    value.type === "empty"
      ? EMPTY
      : value.type === "noAccess"
        ? HIDDEN
        : value.type === "value"
          ? String(value.value) || BLANK
          : value.id
  )
function cellsOf({ columns, rows }: Part): Record<string, string> {
  const out: Record<string, string> = {}
  for (const { key, cells } of rows)
    for (const [i, cell] of cells.entries()) {
      const { path, measure: id } = columns[i]!
      const { name } = report().measures.find((m) => m.id === id)!
      const at = `${textOf(key).join("|")} / ${textOf(path).join("|")} ${name}`
      if (Object.hasOwn(out, at)) throw new Error(`a cell repeats: ${at}`)
      out[at] = "value" in cell ? cell.value : `?${cell.missing}`
    }
  return out
}

/** Клітинки з рухів: два поля картки стоять на місцях товару й регіону. */
function expected(
  reader: Reader,
  { rows, cols = [], measures = USUAL }: Query,
  passes: (m: Movement) => boolean = () => true
): Record<string, string> {
  const places = ["good", "region"] as const
  const own = [...rows, ...cols].filter(
    (name) => name in FIELDS || name === "grade"
  )
  const groupOf = (name: string): Group =>
    STEPS.includes(name)
      ? { field: "period", step: name as Step }
      : {
          field: own.includes(name)
            ? places[own.indexOf(name)]!
            : (name as Group["field"]),
        }
  const placed = seenBy(reader)
    .filter(passes)
    .map((m) => ({
      ...m,
      ...Object.fromEntries(
        own.map((name, i) => {
          const value = shown(name, reader, m)
          return [places[i]!, value === EMPTY ? null : value]
        })
      ),
    }))
  const sheet = expectedSheet(
    placed,
    rows.map(groupOf),
    cols.map(groupOf),
    PERIOD,
    measures.some((name) => (BALANCES as readonly string[]).includes(name))
  )
  return Object.fromEntries(
    sheet.rows.flatMap((row) =>
      sheet.cols.flatMap((col) => {
        const cells = sheet.cell(row, col)
        return measures.map((name) => [
          `${row.join("|")} / ${col.join("|")} ${name}`,
          cells[name as keyof typeof cells],
        ])
      })
    )
  )
}

const BIG = 5_000

beforeAll(async () => {
  const opened = await target.open()
  url = opened.url
  env = { ...opened, ...(await login.open()) }
  rt = await started()
  const { owner } = env

  orgs = {
    main: await newOrganization(owner),
    other: await newOrganization(owner),
    unused: await newOrganization(owner),
  }
  const region = (org: string) => insertRow(owner, "region", { org_id: org })
  regions = [await region(orgs.main), await region(orgs.main)]
  const reads = [USER_ROLE_ID, READER_ROLE_ID, OWN_GOODS_ROLE_ID]
  const full = await seedMember(
    owner,
    [orgs.main],
    [...reads, REGION_WRITER_ROLE_ID]
  )
  const narrow = await seedMember(
    owner,
    [orgs.main],
    [USER_ROLE_ID, REGION_READER_ROLE_ID, OWN_GOODS_ROLE_ID]
  )
  await owner.query(
    "INSERT INTO public.member_region (org_id, member_id, region_id) VALUES ($1, $2, $3)",
    [orgs.main, narrow.members[0], regions[0]]
  )
  const agent = await seedMember(owner, [orgs.main, orgs.other], reads)
  // У третьому тенанті людина читає регістр, а звіту їй не відкрито.
  await seedUnderMaintenance(owner, async () => {
    const id = await insertRow(owner, "org_member", {
      org_id: orgs.unused,
      user_id: agent.user,
    })
    await insertRow(owner, "org_role_assignments", {
      org_id: orgs.unused,
      subject: id,
      archetype: READER_ROLE_ID,
    })
  })
  const own = sessionOf(agent.user)
  const bigOrg = await newOrganization(owner)
  const big = await seedMember(owner, [bigOrg], reads)
  sessions = {
    full: sessionOf(full.user),
    narrow: sessionOf(narrow.user),
    unpinned: own,
    pinned: {
      ...own,
      act: { sub: "code-agent" },
      pin: orgs.main,
    } as SessionClaims,
    big: sessionOf(big.user),
  }

  const carriers: Record<Reader, [string, string]> = {
    full: ["keeper_id", full.user],
    narrow: ["helper_id", narrow.user],
    pinned: ["guard_id", agent.user],
  }
  ids = {} as typeof ids
  for (const name of NAMES) {
    const { grade = null, seen = READERS, parent } = GOODS[name]
    ids[name] = await insertRow(owner, "good", {
      grade,
      parent_id: parent === undefined ? null : ids[parent],
      ...Object.fromEntries(seen.map((reader) => carriers[reader])),
    })
  }

  const below = generator(1718)
  const pick = <T>(of: readonly T[]) => of[below(of.length)]!
  const documents = Array.from({ length: 20 }, () => randomUUID())
  const base = (good: GoodName | null, at: string): Movement => ({
    ...{ org: orgs.main, kind: "Intake", document: pick(documents), at },
    ...{ type: "Receipt", region: regions[0], batch: null, active: true },
    ...{ good: good === null ? null : ids[good], cents: 700, units: 1 },
  })
  const steady = NAMES.filter(
    (name) => !["still", "zero", "far", "other", "unused"].includes(name)
  )
  const days = ["2024-12-05", "2025-02-03", "2025-02-20", "2025-04-02"]
  movements = [
    ...Array.from({ length: 160 }, () => ({
      ...base(
        below(12) === 0 ? null : pick(steady),
        `${pick(days)}T1${below(9)}:00:00.000Z`
      ),
      type: below(5) < 3 ? ("Receipt" as const) : ("Expense" as const),
      region: pick(regions),
      cents: 1 + below(9_000),
      units: 1 + below(20),
    })),
    base("still", "2024-12-05T10:00:00.000Z"),
    { ...base("zero", "2025-02-03T10:00:00.000Z"), document: randomUUID() },
    {
      ...base("zero", "2025-02-03T11:00:00.000Z"),
      ...{ document: randomUUID(), cents: -700, units: -1 },
    },
    { ...base("far", "2025-02-03T10:00:00.000Z"), region: regions[1] },
  ]
  const elsewhere = async (org: string, good: GoodName): Promise<Movement> => ({
    ...base(good, "2025-02-03T10:00:00.000Z"),
    ...{ org, document: randomUUID(), region: await region(org) },
  })
  await seedMovements(owner, [
    ...movements,
    await elsewhere(orgs.other, "other"),
    await elsewhere(orgs.unused, "unused"),
  ])
  await seedMovements(owner, movements.slice(0, 40), "issued")

  // Рівно межа видимих товарів і ще один, `first`: його цей читач не бачить.
  const [bigRegion, document] = [await region(bigOrg), randomUUID()]
  await seedMovements(owner, [
    {
      ...base("first", "2025-02-03T10:00:00.000Z"),
      ...{ org: bigOrg, document, region: bigRegion },
    },
  ])
  await seedUnderMaintenance(owner, async () => {
    await owner.query(
      `WITH g AS (
         INSERT INTO public.good (id, grade, keeper_id)
         SELECT gen_random_uuid(), 1 + n % 2, $1 FROM generate_series(1, $2::int) n
         RETURNING id)
       INSERT INTO public.flow (org_id, period, recorder_type, recorder_id, line_number, active, movement_type, region_id, opening_0, amount, units)
       SELECT $3, timestamptz '2025-02-03T10:00:00Z', 'intake', $4, 1 + row_number() OVER (), true, 'Receipt', $5, g.id, 1, 1 FROM g`,
      [big.user, BIG, bigOrg, document, bigRegion]
    )
  })
}, 180_000)
afterAll(async () => {
  try {
    await login.close()
  } finally {
    await target.close()
  }
}, 60_000)

const namesAsked = (field: FieldName) =>
  asked
    .filter((one) => one.field === field)
    .map((one) => one.ids.map(nameOf).sort())
/**
 * Видимі товари рухів читача. `zero` — лише з рядків документа: у місячних
 * підсумках його рухів немає, тож і чисел за ним звіт не має.
 */
const goodsOf = (
  reader: Reader,
  passes: (name: GoodName) => boolean = Boolean
) =>
  NAMES.filter(
    (name) =>
      sees(reader, name) &&
      passes(name) &&
      seenBy(reader).some(({ good }) => good === ids[name])
  ).sort()

it("the seed has the states the cases are about", () => {
  for (const reader of READERS) {
    const values = (field: string) =>
      new Set(seenBy(reader).map((m) => shown(field, reader, m)))
    for (const value of [
      EMPTY,
      HIDDEN,
      "NULL",
      BLANK,
      "VIP",
      "нуль",
      "залишок",
    ])
      expect(values("segment"), `${reader}: ${value}`).toContain(value)
    for (const value of [EMPTY, HIDDEN, "рід батько"])
      expect(values("family"), `${reader}: ${value}`).toContain(value)
  }
  expect(goodsOf("full")).toEqual(expect.arrayContaining(["closed", "far"]))
  expect(goodsOf("narrow")).not.toContain("closed")
  expect(goodsOf("narrow")).not.toContain("far")
})

describe("groups by a field computed by code", () => {
  it.each<[string, Query]>([
    ["with a balance", { rows: ["segment"] }],
    ["× month", { rows: ["segment"], cols: ["month"] }],
    ["month × field", { rows: ["month"], cols: ["segment"] }],
    ["turnovers alone", { rows: ["segment"], measures: TURNOVERS }],
    ["two fields of one object", { rows: ["segment"], cols: ["rank"] }],
    ["of an object behind a reference", { rows: ["family", "month"] }],
    ["beside a path of the same object", { rows: ["segment", "grade"] }],
    ["a reference as the value", { rows: ["leader"], cols: ["month"] }],
    ["an enumeration as the value", { rows: ["stage"], cols: ["month"] }],
    ["by documents", { rows: ["segment", "recorder"] }],
    ["by days, where one object comes to zero", { rows: ["segment", "day"] }],
  ])("%s: the sums of the movements, for every reader", async (_, query) => {
    for (const reader of READERS) {
      const { parts } = await run(sessions[reader], settingsOf(query))
      expect(cellsOf(parts[0]!), reader).toEqual(expected(reader, query))
    }
  })

  // Мутація: поле з коду шукають лише у `field` вузла — у ключі стоїть `id` об'єкта.
  it.each<[string, readonly string[], readonly string[]]>([
    ["beside a dimension", ["batch", "segment"], ["month"]],
    ["beside a path of the same object", ["grade", "segment"], []],
    ["after the document", ["recorder", "segment"], []],
  ])("in one row %s: the value, never the id", async (_, fields, cols) => {
    const query = { rows: fields, ...(cols.length === 0 ? {} : { cols }) }
    const [first, second] = fields.map(nodeOf)
    const settings = settingsOf(query)
    settings.parts[0]!.rows = [{ ...first!, with: [{ field: second!.field }] }]
    for (const reader of READERS) {
      const { parts } = await run(sessions[reader], settings)
      // Той самий ланцюг без рядків першого поля.
      const lowest = Object.entries(expected(reader, query)).filter(([at]) =>
        /^ \/|\|.* \//.test(at)
      )
      expect(cellsOf(parts[0]!), reader).toEqual(Object.fromEntries(lowest))
    }
  })

  it("every field of a row goes into the limit of such fields", async () => {
    const [first, ...others] = Object.keys(FIELDS).map(nodeOf)
    const settings = settingsOf({ rows: ["segment"] })
    const rowOf = (more: ReportNode[]) => {
      settings.parts[0]!.rows = [
        { ...first!, with: more.map(({ field }) => ({ field })) },
      ]
      return run(sessions.full, settings)
    }
    const { parts } = await rowOf(others.slice(0, 3))
    expect(parts[0]!.rows.length).toBeGreaterThan(1)
    expect(await refusal(rowOf(others))).toMatchObject({
      reason: "report-computed-fields",
      path: "settings.parts.0.rows.0.with.3.field",
    })
  })

  // За іменем порядок був би зворотний.
  it("a value of an enumeration goes by its name and stands in the order of the metadata", async () => {
    const { parts } = await run(sessions.full, {
      ...settingsOf({
        rows: ["stage"],
        where: leaf("stage", "in", ["Grown", "Young"]),
      }),
      order: [{ by: idOf("stage"), direction: "asc" }],
    })
    expect(parts[0]!.rows.map(({ key }) => textOf(key))).toEqual([
      [],
      ["Young"],
      ["Grown"],
    ])
  })

  it("a reference the code gave has a name only where the reader sees the row", async () => {
    const { parts } = await run(sessions.full, settingsOf({ rows: ["leader"] }))
    const types = new Map(
      parts[0]!.rows.flatMap(({ key }) =>
        key.map((value) => [textOf([value])[0], value.type])
      )
    )
    expect(types.get(ids.hidden)).toBe("hiddenRef")
    expect(types.get(ids.parent)).toBe("ref")
  })

  it("of a register of turnovers", async () => {
    const { variants, measures } = report(ISSUED_REPORT_ID)
    const { parts } = await rt.report(sessions.full, {
      report: ISSUED_REPORT_ID,
      settings: {
        variant: variants[0]!.id,
        period: PERIOD,
        parts: [{ rows: [{ field: idOf("segment", ISSUED_REPORT_ID) }] }],
        measures: [measures[0]!.id],
      },
    })
    const sums = new Map<string, number>()
    for (const m of movements.slice(0, 40).filter(({ at }) => at > "2025"))
      for (const key of ["total", `= ${shown("segment", "full", m)}`])
        sums.set(key, (sums.get(key) ?? 0) + m.cents)
    expect(
      Object.fromEntries(
        parts[0]!.rows.map(({ key, cells }) => [
          key.length === 0 ? "total" : `= ${textOf(key)[0]}`,
          cells[0],
        ])
      )
    ).toEqual(
      Object.fromEntries(
        [...sums].map(([key, sum]) => [key, { value: (sum / 100).toFixed(2) }])
      )
    )
  })
})

describe("the objects the code is asked about", () => {
  it("every visible one of the numbers once, no other", async () => {
    for (const reader of READERS) {
      asked = []
      await run(sessions[reader], settingsOf({ rows: ["segment"] }))
      expect(namesAsked("segment"), reader).toEqual([
        goodsOf(reader, (name) => name !== "zero"),
      ])
    }
  })

  it("not one of a scope where the report is not open", async () => {
    await run(sessions.unpinned, settingsOf({ rows: ["segment"] }))
    const [free] = namesAsked("segment")
    expect(free).toContain("other")
    expect(free).not.toContain("unused")
  })

  // З місячних підсумків `zero` зникає, а перетин за документами його показує.
  it("also one that only another crossing of the part has: a month beside a document", async () => {
    const { parts } = await run(sessions.full, {
      ...settingsOf({ rows: ["segment"], measures: TURNOVERS }),
      parts: [
        {
          rows: branchOf(["segment"]),
          cols: [nodeOf("month"), nodeOf("recorder")],
        },
      ],
    })
    expect(namesAsked("segment")).toEqual([
      goodsOf("full", (name) => name !== "still"),
    ])
    expect(parts[0]!.rows.map(({ key }) => textOf(key)[0])).toContain("нуль")
  })

  it("two parts with their own filters: one call, the objects of both", async () => {
    const [first, second]: Query[] = [
      { rows: ["segment"], where: leaf("grade", "eq", 1) },
      { rows: ["segment"], where: leaf("grade", "eq", 2) },
    ]
    const { parts } = await run(sessions.full, settingsOf(first!, second!))
    expect(namesAsked("segment")).toEqual([
      goodsOf(
        "full",
        (name) => name !== "zero" && [1, 2].includes(GOODS[name].grade ?? 0)
      ),
    ])
    for (const [i, query] of [first!, second!].entries())
      expect(cellsOf(parts[i]!)).toEqual(
        expected("full", query, (m) => shown("grade", "full", m) === `${i + 1}`)
      )
  })

  // Повтор `id` у параметрах подвоїв би рухи без жодної відмови.
  it("an object of two parts, of several movements and of the balance is asked about once", async () => {
    const queries: Query[] = [
      { rows: ["segment"], cols: ["family"] },
      { rows: ["family", "month"] },
    ]
    const { parts } = await run(sessions.full, settingsOf(...queries))
    expect(namesAsked("segment")).toEqual([
      goodsOf("full", (name) => name !== "zero"),
    ])
    // Батько кількох товарів: повтор дало б саме з'єднання.
    expect(namesAsked("family")).toEqual([["first", "parent"]])
    for (const [i, query] of queries.entries())
      expect(cellsOf(parts[i]!)).toEqual(expected("full", query))
  })

  it("a branch with a field of code narrows no list, its own or another's", async () => {
    const either = [leaf("grade", "eq", 1), leaf("segment", "eq", "VIP")]
    await run(
      sessions.full,
      settingsOf({
        ...{ rows: ["segment"], cols: ["rank"] },
        where: { and: [leaf("rank", "eq", 1), { or: either }] },
      })
    )
    const all = goodsOf("full", (name) => name !== "zero")
    expect(namesAsked("segment")).toEqual([all])
    expect(namesAsked("rank")).toEqual([all])
  })

  it("no visible object: the code is not called, the report stands", async () => {
    const { parts } = await run(
      sessions.full,
      settingsOf({ rows: ["segment"], where: leaf("batch", "eq", 77) })
    )
    expect(asked).toEqual([])
    expect(parts[0]!.rows).toHaveLength(1)
  })
})

describe("filters by a field computed by code", () => {
  /** Судження листа: сховане не каже нічого, порожнє — лише про `isNull`. */
  type Judge = (value: (field: string) => string) => boolean | null
  const known =
    (holds: (value: string) => boolean): Judge =>
    (value) =>
      [HIDDEN, EMPTY].includes(value("segment"))
        ? null
        : holds(value("segment"))
  const isEmpty =
    (field: string): Judge =>
    (value) =>
      value(field) === HIDDEN ? null : value(field) === EMPTY
  const isVip = known((value) => value === "VIP")

  it.each<[string, () => Filter, Judge]>([
    ["eq", () => leaf("segment", "eq", "VIP"), isVip],
    ["ne", () => leaf("segment", "ne", "VIP"), known((v) => v !== "VIP")],
    ["isNull", () => leaf("segment", "isNull"), isEmpty("segment")],
    [
      "not isNull",
      () => ({ not: leaf("segment", "isNull") }),
      (value) => isEmpty("segment")(value) === false,
    ],
    [
      "not eq",
      () => ({ not: leaf("segment", "eq", "VIP") }),
      (value) => isVip(value) === false,
    ],
    [
      "or by another field",
      () => ({ or: [leaf("segment", "eq", "VIP"), leaf("grade", "eq", 2)] }),
      (value) => isVip(value) === true || value("grade") === "2",
    ],
    [
      "beside a filter by a path",
      () => ({ and: [leaf("grade", "eq", 1), leaf("family", "isNull")] }),
      (value) => value("grade") === "1" && isEmpty("family")(value) === true,
    ],
  ])("%s, for every reader", async (_, where, judge) => {
    for (const reader of READERS) {
      const query: Query = { rows: ["month"], cols: ["leader"] }
      const { parts } = await run(
        sessions[reader],
        settingsOf({ ...query, where: where() })
      )
      expect(cellsOf(parts[0]!), reader).toEqual(
        expected(
          reader,
          query,
          (m) => judge((field) => shown(field, reader, m)) === true
        )
      )
    }
  })

  // Мутації: місця поля з коду — без відборів полів; відбір поля звужує перелік.
  it.each<[string, () => Filter, Judge]>([
    ["eq", () => leaf("segment", "eq", "VIP"), isVip],
    [
      "not eq",
      () => ({ not: leaf("segment", "eq", "VIP") }),
      (value) => isVip(value) === false,
    ],
    // Гілка без коду звузила б перелік, а рядки над полем рахують усіх.
    [
      "and a path",
      () => ({ and: [leaf("grade", "eq", 1), leaf("segment", "eq", "VIP")] }),
      (value) => value("grade") === "1" && isVip(value) === true,
    ],
  ])(
    "%s in a filter of a field of rows or of columns alone: only there, and the list has every object",
    async (_, own, judge) => {
      for (const reader of READERS) {
        const passes = (m: Movement) =>
          judge((field) => shown(field, reader, m)) === true
        const list = [goodsOf(reader, (name) => name !== "zero")]
        // Стан: є і що проходить, і що ні, і приховане.
        const goods = seenBy(reader).filter((m) => m.good !== null)
        expect(goods.some(passes)).toBe(true)
        expect(goods.some((m) => shown("segment", reader, m) === HIDDEN)).toBe(
          true
        )

        const above = expected(reader, { rows: ["region"] })
        const inside = expected(reader, { rows: ["region", "batch"] }, passes)
        asked = []
        const rows = await run(
          sessions[reader],
          settingsOf({ rows: ["region", "batch"], ofRow: own() })
        )
        expect(cellsOf(rows.parts[0]!), reader).toEqual({
          ...above,
          ...Object.fromEntries(
            Object.entries(inside).filter(([at]) => /^[^/]*\|/.test(at))
          ),
        })
        expect(namesAsked("segment"), reader).toEqual(list)

        const across = expected(
          reader,
          { rows: ["region"], cols: ["batch"] },
          passes
        )
        asked = []
        const cols = await run(
          sessions[reader],
          settingsOf({ rows: ["region"], cols: ["batch"], ofCol: own() })
        )
        const heads = [
          ...new Set(Object.keys(across).map((at) => at.split(" / ")[1]!)),
        ].filter((head) => !head.startsWith(" "))
        expect(cellsOf(cols.parts[0]!), reader).toEqual({
          ...above,
          ...Object.fromEntries(
            [...new Set(Object.keys(above).map((at) => at.split(" / ")[0]!))]
              .flatMap((row) => heads.map((head) => `${row} / ${head}`))
              .map((at) => [at, across[at] ?? "?none"])
          ),
        })
        expect(namesAsked("segment"), reader).toEqual(list)
      }
    }
  )

  it("with a balance held to a document: a neighbour it never touched has its value", async () => {
    const [before, held] = [randomUUID(), randomUUID()]
    const moved = (
      document: string,
      day: string,
      good: GoodName,
      cents: number
    ): Movement => ({
      ...{ org: orgs.main, kind: "WriteOff", type: "Receipt" },
      ...{ region: regions[0], units: 1, active: true, batch: 5 },
      ...{ document, at: `${day}T08:00:00.000Z`, good: ids[good], cents },
    })
    await seedMovements(env.owner, [
      moved(before, "2025-03-01", "cyrillic", 300),
      moved(held, "2025-03-02", "first", 500),
    ])
    try {
      const document = {
        attribute: `${REPORT_ID}#recorder`,
        op: "eq",
        value: { type: "Document.WriteOff", id: held },
      } as Filter
      const { parts } = await run(
        sessions.full,
        settingsOf({
          rows: ["segment"],
          where: { and: [leaf("batch", "eq", 5), document] },
        })
      )
      expect(namesAsked("segment")).toEqual([["cyrillic", "first"]])
      expect(cellsOf(parts[0]!)).toMatchObject({
        "Київ, область /  opening": "3.00",
        "Київ, область /  closing": "3.00",
        "VIP /  opening": "0.00",
        "VIP /  closing": "5.00",
        " /  closing": "8.00",
      })
    } finally {
      await seedUnderMaintenance(env.owner, async () => {
        await env.owner.query(
          "DELETE FROM public.flow WHERE recorder_id = ANY ($1)",
          [[before, held]]
        )
      })
    }
  })
})

const TURNOVER_BY_GOOD = {
  register: FLOW,
  source: { virtualTable: "balanceAndTurnovers", from: null, to: null },
  groupBy: [{ attribute: "good" }],
  sum: ["amountReceipt"],
} as const

/** Клас ABC за оборотом усіх товарів, а не серед поданих `ids`. */
const abc: ReportFieldFunction = async ({ ctx, ids: given }) => {
  const { groups } = await ctx.read(TURNOVER_BY_GOOD as never)
  const sums = (groups as { key: { good: string }; sum: object }[])
    .map(({ key, sum }): [string, number] => [
      String(key.good),
      Number(Object.values(sum)[0]),
    ])
    .sort((a, b) => b[1] - a[1])
  const whole = sums.reduce((total, [, sum]) => total + sum, 0)
  const classes = new Map<string, string>()
  let above = 0
  for (const [id, sum] of sums) {
    classes.set(id, above < 0.5 * whole ? "A" : above < 0.8 * whole ? "B" : "C")
    above += sum
  }
  return new Map(given.map((id) => [id, classes.get(id) ?? "C"]))
}

it("the total of a drill down of every cell is the cell", async () => {
  code.segment = abc
  const columns = reportFields(
    report(),
    env.catalog.registers!.find((r) => r.id === report().sources[0]!.register)!,
    env.catalog.objects
  )
  const classes = new Set<string>()
  let [opened, refused] = [0, 0]
  for (const reader of ["full", "narrow"] as const) {
    const { applied, parts } = await run(
      sessions[reader],
      settingsOf({ rows: ["segment", "month"], cols: ["rank"] })
    )
    const { rows, cols } = applied.settings.parts[0]!
    const part = parts[0]!
    for (const row of part.rows)
      for (let at = 0; at < part.columns.length; at += USUAL.length) {
        const cells = row.cells.slice(at, at + USUAL.length)
        if (!cells.every((cell) => "value" in cell)) continue
        const column = part.columns[at]!
        const drill = reportDrillSettings({
          ...{ applied, columns, part: 0, measures: report().measures },
          timezone: env.catalog.timezone,
          key: [
            ...reportKeyParts(rows, row.node, row.key),
            ...reportKeyParts(cols, column.node, column.path),
          ],
          group: { field: idOf("good") },
        })
        const text = [...textOf(row.key), ...textOf(column.path)]
        if (text.includes(HIDDEN)) {
          expect(drill).toHaveProperty("refused")
          refused++
          continue
        }
        if ("refused" in drill) throw new Error(drill.refused.message)
        const inside = await run(sessions[reader], drill.settings)
        expect(inside.parts[0]!.rows[0]!.cells, text.join("|")).toEqual(cells)
        if (row.key.length > 0) classes.add(text[0]!)
        opened++
      }
  }
  expect(classes).toEqual(new Set(["A", "B", "C", EMPTY]))
  expect(opened).toBeGreaterThan(20)
  expect(refused).toBeGreaterThan(3)
}, 120_000)

describe("what the code may do", () => {
  const settings = () => settingsOf({ rows: ["segment"] })
  const failed = (path: string) => ({
    ...{ code: "command.internal", reason: "report-computed-failed", path },
    pathKind: "structural",
    object: { kind: "Report", name: "FlowReport" },
  })
  const everyOne = (given: readonly string[]) =>
    new Map(given.map((id) => [id, "є"]))

  it("ctx.read is of the role of the request, in a transaction that writes nothing", async () => {
    const facts: unknown[] = []
    let isInCode = false
    const inner = fromPgPool(env.direct)
    const probed: CommandDatabase = {
      async connect() {
        const client = await inner.connect()
        const probe = async () => {
          const { rows } = await client.query(
            "SELECT current_user::text AS role, current_setting('transaction_isolation') AS isolation"
          )
          await client.query("SAVEPOINT probe")
          const write = await client
            .query("DELETE FROM public.region WHERE false")
            .then(
              () => "written",
              (error: { code: string }) => error.code
            )
          await client.query("ROLLBACK TO SAVEPOINT probe")
          facts.push({ ...rows[0], write })
        }
        return {
          async query(text, params) {
            // Перед читанням оболонка ставить межу часу: досить одного разу.
            if (isInCode) {
              isInCode = false
              await probe()
            }
            return client.query(text, params)
          },
          release: (destroy) => client.release(destroy),
        }
      },
    }
    code.segment = async ({ ctx, ids: given }) => {
      isInCode = true
      await ctx.read({ object: GOOD, limit: 1 })
      return everyOne(given)
    }
    await run(sessions.narrow, settings(), await started(probed))
    expect(facts).toEqual([
      {
        role: readRoleOf("user"),
        isolation: "repeatable read",
        // Заборону дає транзакція, а не брак права: інакше — 42501.
        write: "25006",
      },
    ])
  })

  it("ctx.read gives a pinned agent only what it may see", async () => {
    const seen: { goods: string[]; user: string; act?: object }[] = []
    code.segment = async ({ ctx, ids: given }) => {
      const { groups } = await ctx.read(TURNOVER_BY_GOOD as never)
      seen.push({
        goods: (groups as { key: { good: string } }[]).map(
          ({ key }) => key.good
        ),
        ...{ user: ctx.user },
        ...(ctx.act === undefined ? {} : { act: ctx.act }),
      })
      return everyOne(given)
    }
    await run(sessions.unpinned, settings())
    expect(
      await createAgentToolCatalog({ runtime: rt }).call(
        sessions.pinned,
        "report",
        {
          report: { kind: "Report", name: "FlowReport" },
          settings: settings(),
        }
      )
    ).toMatchObject({ state: "done" })
    const [free, pinned] = seen
    // Ширше за звіт: тенант, де звіту не відкрито, людина читати може.
    expect(free!.goods).toContain(ids.unused)
    expect(pinned!.goods).toContain(ids.first)
    expect(pinned!.goods).not.toContain(ids.other)
    expect(pinned!.goods).not.toContain(ids.unused)
    expect(pinned).toMatchObject({
      user: sessions.pinned.sub,
      act: { sub: "code-agent" },
    })
  })

  // Закритий правами об'єкт дає порожню відповідь, як і будь-яке читання; відмова
  // бази — коли таблиці роль не читає зовсім.
  it("a refusal of the database to read an object is command.forbidden with its name", async () => {
    await env.owner.query(
      `REVOKE SELECT ON public.safe FROM ${readRoleOf("user")}`
    )
    code.segment = async ({ ctx, ids: given }) => {
      await ctx.read({ object: SAFE as never, limit: 1 })
      return everyOne(given)
    }
    expect(await refusal(run(sessions.full, settings()))).toMatchObject({
      code: "command.forbidden",
      object: SAFE,
    })
  })

  it("a call of the runtime from the code is command.nested, and nothing is written", async () => {
    const create = () =>
      rt.run(sessions.full, {
        ...{ action: "create", object: REGION, id: randomUUID() },
        values: { org: orgs.main, description: "region" },
      } as never)
    const count = async () =>
      (await env.owner.query("SELECT 1 FROM public.region")).rows.length
    const first = await count()
    // Поза кодом поля той самий запис проходить.
    await create()
    expect(await count()).toBe(first + 1)
    code.segment = async ({ ids: given }) => {
      await create().catch(() => undefined)
      return everyOne(given)
    }
    expect(await refusal(run(sessions.full, settings()))).toEqual({
      code: "command.nested",
    })
    expect(await count()).toBe(first + 1)
  })

  it("code that never returns is command.timeout in the budget, its connection is free", async () => {
    const pool = new pg.Pool({ connectionString: env.login, max: 1 })
    try {
      const by = await started(fromPgPool(pool), { readBudgetMs: 1_000 })
      const usual = code.segment
      code.segment = () => new Promise(() => {})
      const start = performance.now()
      expect(await refusal(run(sessions.full, settings(), by))).toEqual({
        code: "command.timeout",
      })
      expect(performance.now() - start).toBeLessThan(5_000)
      code.segment = usual
      // З'єднання одне: незвільнене не дало б цього звіту.
      const { parts } = await run(sessions.full, settings(), by)
      expect(parts[0]!.rows.length).toBeGreaterThan(1)
    } finally {
      await pool.end()
    }
  })

  it("a wrong query and an exception are a failure of the field at its place", async () => {
    code.segment = async ({ ctx, ids: given }) => {
      await ctx.read({ object: GOOD, limit: 0 })
      return everyOne(given)
    }
    expect(await refusal(run(sessions.full, settings()))).toEqual(
      failed("settings.parts.0.rows.0.field")
    )
    code.segment = () => {
      throw new Error("ділення на нуль")
    }
    const where = { not: leaf("segment", "isNull") }
    expect(
      await refusal(run(sessions.full, settingsOf({ rows: ["month"], where })))
    ).toEqual(failed("settings.parts.0.filters.0.where.not.attribute"))
  })
})

describe("the judge of the objects before the numbers", () => {
  /** Підміняє перший товар у переліку, з яким значення йдуть до чисел. */
  const losing = (inner: CommandDatabase): CommandDatabase => ({
    async connect() {
      const client = await inner.connect()
      return {
        query: (text, params = []) =>
          client.query(
            text,
            text.includes("report-computed-lost")
              ? params.map(
                  (value) => value?.replace(ids.first, randomUUID()) ?? null
                )
              : params
          ),
        release: (destroy) => client.release(destroy),
      }
    },
  })

  it.each<[string, () => Query]>([
    ["in a group", () => ({ rows: ["segment"] })],
    [
      "only in a filter",
      () => ({ rows: ["month"], where: { not: leaf("segment", "isNull") } }),
    ],
    [
      "only in a filter of a field",
      () => ({ rows: ["month"], ofRow: leaf("segment", "eq", "VIP") }),
    ],
  ])("a visible one without an answer, %s: the report falls", async (_, of) => {
    const by = await started(losing(fromPgPool(env.direct)))
    expect(await refusal(run(sessions.full, settingsOf(of()), by))).toEqual({
      code: "command.internal",
    })
    // Той самий запит із повним переліком стоїть.
    await run(sessions.full, settingsOf(of()))
  })

  it("one that another filter removed is not judged", async () => {
    const query: Query = { rows: ["segment"], where: leaf("grade", "eq", 1) }
    const { parts } = await run(sessions.full, settingsOf(query))
    expect(namesAsked("segment")[0]).not.toContain("parent")
    expect(cellsOf(parts[0]!)).toEqual(
      expected("full", query, (m) => shown("grade", "full", m) === "1")
    )
  })
})

describe("the limit of the objects", () => {
  const settings = (where?: Filter) =>
    settingsOf({
      ...{ rows: ["segment"], measures: ["closing"] },
      ...(where === undefined ? {} : { where }),
    })
  beforeEach(() => {
    code.segment = ({ ids: given }) =>
      new Map(given.map((id, i) => [id, i % 2 === 0 ? "парний" : "непарний"]))
  })

  it("exactly that many visible ones and a hidden one more: the report stands", async () => {
    expect(REPORT_COMPUTED_OBJECTS_MAX).toBe(BIG)
    const { parts } = await run(sessions.big, settings())
    expect(asked[0]!.ids).toHaveLength(BIG)
    expect(cellsOf(parts[0]!)).toMatchObject({
      "парний /  closing": "2500.00",
      "непарний /  closing": "2500.00",
      [`${HIDDEN} /  closing`]: "7.00",
    })
  }, 60_000)

  it("one more is refused, unless a filter by the object leaves fewer", async () => {
    const giveFirst = (user: string | null) =>
      seedUnderMaintenance(env.owner, async () => {
        await env.owner.query(
          "UPDATE public.good SET keeper_id = $1 WHERE id = $2",
          [user, ids.first]
        )
      })
    await giveFirst(String(sessions.big.sub))
    try {
      const tooMany = {
        ...{ code: "command.invalid", reason: "report-computed-objects" },
        path: "settings.parts.0.rows.0.field",
        pathKind: "structural",
        object: { kind: "Report", name: "FlowReport" },
      }
      expect(await refusal(run(sessions.big, settings()))).toEqual(tooMany)
      // Відбір за самим полем переліку не звужує.
      const own = settings(leaf("segment", "eq", "парний"))
      expect(await refusal(run(sessions.big, own))).toEqual(tooMany)
      expect(asked).toEqual([])
      const { parts } = await run(
        sessions.big,
        settings(leaf("grade", "eq", 2))
      )
      expect(parts[0]!.rows).toHaveLength(3)
      expect(asked[0]!.ids).toHaveLength(BIG / 2)
    } finally {
      await giveFirst(String(sessions.full.sub))
    }
  }, 60_000)
})
