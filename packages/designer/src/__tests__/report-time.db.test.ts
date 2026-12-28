import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  reportDrillSettings,
  reportFieldColumns,
  reportKeyParts,
  type Filter,
  type ReportKeyPart,
  type ReportResult,
  type ReportSettings,
  type SessionClaims,
} from "simetra/model"
import { fromPgPool, type CommandRuntime } from "simetra/server"
import { insertRow, newOrganization } from "./read-groups.support"
import {
  BALANCES,
  INTAKE_READER_ROLE_ID,
  ISSUED_REPORT_ID,
  KINDS,
  MEASURES,
  READER_ROLE_ID,
  REGION_READER_ROLE_ID,
  REPORT_ID,
  USER_ROLE_ID,
  dayOf,
  expectedHeld,
  expectedRows,
  expectedSheet,
  expectedTree,
  generator,
  heldFlowTarget,
  placeText,
  seedMovements,
  valueOf,
  type Dates,
  type ExpectedRow,
  type Field,
  type Group,
  type GroupNode,
  type Kind,
  type MeasureName,
  type Movement,
  type Step,
} from "./report-time.support"
import {
  commandRefusal,
  committed,
  seedMember,
  seedUnderMaintenance,
  sessionOf,
} from "./support/db"
import { nested } from "../../../simetra/src/model/__tests__/report-tree"
import { asRole } from "../../../simetra/test/db/connection"
import { planNodes, scansOf } from "../../../simetra/test/db/explain-plan"
import { heldLogin, runtime, type Env } from "./tenant-creation.support"

/**
 * Звіт, порізаний періодом і документом, наскрізь через `runtime.report`
 * (спека звітів §5.4). DB, бо залишок у часі, порядок документів і рядки
 * періодів без рухів рахує один оператор Postgres під RLS читача. Еталон —
 * самі рухи засіву (`expectedRows`). Засів один на файл; кейс, якому треба
 * іншого стану, має власний тенант.
 */

const target = heldFlowTarget()
let url = ""
const login = heldLogin(() => url, "report_time")
let env: Env
let rt: CommandRuntime

let org = ""
let regions: [string, string] = ["", ""]
/** Рухи, які бачить повний і вузький читач засіву. */
let full: Movement[] = []
let narrow: Movement[] = []
/** Рухи скоупу, який повний читач читає, а звіту в ньому не відкриває. */
let unused: Movement[] = []
let sessions: Record<"full" | "narrow", SessionClaims>

const MIDDLE: Dates = { from: "2025-01-10", to: "2025-05-20" }
const OPEN: Dates = { from: null, to: null }
/** Друге півріччя — без рухів: засів закінчується раніше. */
const LONG: Dates = { from: "2025-01-10", to: "2025-12-31" }

const report = (of = REPORT_ID) =>
  env.catalog.reports!.find((r) => r.id === of)!
const fieldId = (name: Field, of = REPORT_ID) =>
  name === "period" || name === "recorder"
    ? `${of}#${name}`
    : report(of).fields.find((f) => f.name === name)!.id
const measureId = (name: string, of = REPORT_ID) =>
  report(of).measures.find((m) => m.name === name)!.id
const columns = (of: string) =>
  reportFieldColumns(
    report(of),
    env.catalog.registers!.find(
      (r) => r.id === report(of).sources[0]!.register
    )!,
    env.catalog.objects
  )

/** `month`, `good`, … — група звіту за коротким іменем. */
const groupOf = (name: string): Group =>
  ["day", "month", "quarter", "year"].includes(name)
    ? { field: "period", step: name as Step }
    : { field: name as Field }

interface Query {
  period: Dates
  groups: string[]
  /** Групи колонок; без них — список. */
  cols?: string[]
  measures?: readonly MeasureName[]
  where?: Filter
  order?: ReportSettings["order"]
}
/** Гілка дерева: кожна група — усередині попередньої. */
const branchOf = (groups: string[], of = REPORT_ID) =>
  nested(
    ...groups.map(groupOf).map(({ field, step }) => ({
      field: fieldId(field, of),
      ...(step === undefined ? {} : { step }),
    }))
  )
const settingsOf = ({
  period,
  groups,
  cols,
  measures = MEASURES,
  where,
  order,
}: Query): ReportSettings => ({
  variant: report().variants[0]!.id,
  period,
  parts: [
    {
      rows: branchOf(groups),
      ...(cols === undefined ? {} : { cols: branchOf(cols) }),
    },
  ],
  measures: measures.map((name) => measureId(name)),
  ...(where === undefined ? {} : { filters: [{ where }] }),
  ...(order === undefined ? {} : { order }),
})
const run = (
  session: SessionClaims,
  settings: ReportSettings,
  of = REPORT_ID,
  from = rt
) => from.report(session, { report: of, settings })

type Part = ReportResult["parts"][number]
/** Ключ із полями: їх рядкові дає дерево застосованих налаштувань. */
type Row = Omit<Part["rows"][number], "key"> & { key: ReportKeyPart[] }
type Column = Omit<Part["columns"][number], "path"> & { path: ReportKeyPart[] }
const rowsOf = ({ applied, parts }: ReportResult, at = 0): Row[] =>
  parts[at]!.rows.map((row) => ({
    ...row,
    key: reportKeyParts(applied.settings.parts[at]!.rows, row.node, row.key),
  }))
const columnsOf = ({ applied, parts }: ReportResult, at = 0): Column[] =>
  parts[at]!.columns.map((column) => ({
    ...column,
    path: reportKeyParts(
      applied.settings.parts[at]!.cols,
      column.node,
      column.path
    ),
  }))
const cellsOf = (row: Pick<Row, "cells">) =>
  row.cells.map((cell) => ("value" in cell ? cell.value : `?${cell.missing}`))
const keyOf = (row: Row) => valuesOf(row.key)
const valuesOf = (key: Row["key"]) =>
  key.map(({ value }) =>
    value.type === "empty"
      ? "∅"
      : value.type === "value"
        ? String(value.value)
        : "id" in value
          ? value.id
          : value.type
  )
const plain = (result: ReportResult) =>
  rowsOf(result).map((row) => [keyOf(row).join("/"), ...cellsOf(row)])
const table = async (session: SessionClaims, query: Query) =>
  plain(await run(session, settingsOf(query)))
const expectedTable = (
  rows: readonly ExpectedRow[],
  measures: readonly MeasureName[] = MEASURES
) =>
  rows.map(({ key, cells }) => [
    key.join("/"),
    ...measures.map((m) => cells[m]),
  ])

const documentFilter = (kind: Kind, id: string): Filter => ({
  attribute: fieldId("recorder"),
  op: "eq",
  value: { type: `Document.${kind}`, id },
})

/** Звіт над оборотним регістром за однією групою. */
const issuedBy = (field: Field, period: Dates): ReportSettings => ({
  variant: report(ISSUED_REPORT_ID).variants[0]!.id,
  period,
  parts: [{ rows: branchOf([field], ISSUED_REPORT_ID) }],
  measures: [measureId("turnover", ISSUED_REPORT_ID)],
})

/** Моменти документа серед рухів, без повторів. */
const momentsOf = (movements: readonly Movement[], document: string) => [
  ...new Set(
    movements.filter((m) => m.document === document).map(({ at }) => at)
  ),
]

async function member(orgs: string[], roles: string[]) {
  const { user, members } = await seedMember(env.owner, orgs, roles)
  return { session: sessionOf(user), member: members[0]! }
}
const newRegion = (of: string) => insertRow(env.owner, "region", { org_id: of })
const newGood = () => insertRow(env.owner, "good", {})

/** Новий тенант, його читач і будівник рухів у ньому. */
async function tenant() {
  const own = await newOrganization(env.owner)
  const { session } = await member([own], [USER_ROLE_ID, READER_ROLE_ID])
  const movement = (change: Partial<Movement> & { at: string }): Movement => ({
    org: own,
    kind: "Intake",
    document: randomUUID(),
    type: "Receipt",
    region: null,
    good: null,
    batch: null,
    cents: 100,
    units: 1,
    active: true,
    ...change,
  })
  return { org: own, session, movement }
}

beforeAll(async () => {
  const opened = await target.open()
  url = opened.url
  env = { ...opened, ...(await login.open()) }
  rt = await runtime(env, fromPgPool(env.direct))

  org = await newOrganization(env.owner)
  // Скоуп, який читач читає, а звіту в ньому не відкриває.
  const other = await newOrganization(env.owner)
  regions = [await newRegion(org), await newRegion(org)]
  const foreign = await newRegion(other)
  const goods = [await newGood(), await newGood(), await newGood()]
  const below = generator(1647)
  // Ідентифікатори — теж із генератора: за ними стоять документи одного моменту.
  const nextId = () =>
    `${Array.from({ length: 32 }, () => below(16).toString(16)).join("")}`.replace(
      /^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/,
      "$1-$2-4$3-8$4-$5"
    )
  const pick = <T>(of: readonly T[]) => of[below(of.length)]!
  const at = (day: number, hour: number) =>
    new Date(Date.UTC(2024, 10, 20 + day, hour, below(4) * 15)).toISOString()
  const DAYS = 215
  const movements: Movement[] = []
  const add = (
    document: Pick<Movement, "org" | "kind" | "document">,
    when: string,
    change: Partial<Movement> = {}
  ) =>
    movements.push({
      ...document,
      at: when,
      type: below(5) < 3 ? "Receipt" : "Expense",
      region: document.org === org ? pick([...regions, null]) : foreign,
      good: pick([...goods, null]),
      batch: pick([1, 2, null]),
      cents: 1 + below(90_000),
      units: 1 + below(40),
      active: below(12) > 0,
      ...change,
    })
  for (let d = 0; d < 44; d++) {
    const document = {
      org: d % 6 === 5 ? other : org,
      kind: pick(["Intake", "WriteOff"] as const),
      document: nextId(),
    }
    const day = below(DAYS)
    // Один момент; кілька за день; сусідні дні; різні місяці.
    const spread = [() => 0, () => 0, () => below(6), () => below(70)][d % 4]!
    const hour = below(24)
    const count = 2 + below(6)
    for (let i = 0; i < count; i++)
      add(document, at(day + spread(), d % 4 === 0 ? hour : below(24)))
  }
  // Документи одного моменту: двох видів і одного виду.
  for (const kind of ["Intake", "WriteOff", "Intake", "WriteOff"] as const) {
    const document = { org, kind, document: nextId() }
    for (const good of [goods[0]!, goods[1]!])
      add(document, "2025-03-12T08:00:00.000Z", {
        good,
        region: regions[0],
        active: true,
      })
  }
  // Сусід, чиї рухи стоять по обидва боки від документа з двома моментами, в
  // одному місяці, товарі й регіоні: тут розходяться момент руху й документа.
  const [held, neighbour] = [nextId(), nextId()]
  const both = { good: goods[0]!, region: regions[0], active: true }
  const pair = (document: string) => ({
    org,
    kind: "Intake" as const,
    document,
  })
  add(pair(neighbour), "2025-02-10T08:00:00.000Z", both)
  add(pair(held), "2025-02-11T08:00:00.000Z", both)
  add(pair(neighbour), "2025-02-12T08:00:00.000Z", both)
  add(pair(held), "2025-02-13T08:00:00.000Z", both)
  // Документи, чий найраніший рух дає нуль — на одному ключі й на двох, — і
  // сусід між їхніми рухами: рядка нуля немає, а місце за ним лишається.
  const [same, apart, between] = [nextId(), nextId(), nextId()]
  const zero = { type: "Receipt", cents: 400, units: 3 } as const
  const back = { type: "Receipt", cents: -400, units: -3 } as const
  add(pair(same), "2025-02-16T08:00:00.000Z", { ...both, ...zero, batch: 1 })
  add(pair(same), "2025-02-16T09:00:00.000Z", { ...both, ...back, batch: 1 })
  add(pair(apart), "2025-02-16T10:00:00.000Z", { ...both, ...zero, batch: 1 })
  add(pair(apart), "2025-02-16T11:00:00.000Z", { ...both, ...back, batch: 2 })
  add(pair(between), "2025-02-17T08:00:00.000Z", both)
  add(pair(same), "2025-02-18T08:00:00.000Z", both)
  add(pair(apart), "2025-02-18T09:00:00.000Z", both)
  await seedMovements(env.owner, movements)

  const reader = await member([org], [USER_ROLE_ID, READER_ROLE_ID])
  // Рядок членства й роль читання в чужому скоупі — без `use`.
  await seedUnderMaintenance(env.owner, async () => {
    const id = await insertRow(env.owner, "org_member", {
      org_id: other,
      user_id: reader.session.sub,
    })
    await insertRow(env.owner, "org_role_assignments", {
      org_id: other,
      subject: id,
      archetype: READER_ROLE_ID,
    })
  })
  const region = await member([org], [USER_ROLE_ID, REGION_READER_ROLE_ID])
  await env.owner.query(
    "INSERT INTO public.member_region (org_id, member_id, region_id) VALUES ($1, $2, $3)",
    [org, region.member, regions[0]]
  )
  sessions = { full: reader.session, narrow: region.session }
  full = movements.filter((m) => m.org === org)
  narrow = full.filter((m) => m.region === regions[0])
  unused = movements.filter((m) => m.org === other)
}, 120_000)
afterAll(async () => {
  try {
    await login.close()
  } finally {
    await target.close()
  }
}, 60_000)

/** Звіти переліку: групи й період; кожен — із залишком. */
const REPORTS: [string, string[], Dates][] = [
  ["month, good", ["month", "good"], MIDDLE],
  ["month, good, open bounds", ["month", "good"], OPEN],
  ["good, month", ["good", "month"], MIDDLE],
  ["year, month", ["year", "month"], OPEN],
  ["year, good, month", ["year", "good", "month"], MIDDLE],
  ["month, document", ["month", "recorder"], MIDDLE],
  ["good, document", ["good", "recorder"], MIDDLE],
  ["document, good", ["recorder", "good"], MIDDLE],
  ["document, month", ["recorder", "month"], OPEN],
  ["month, document, good", ["month", "recorder", "good"], MIDDLE],
  ["document, day", ["recorder", "day"], MIDDLE],
  ["quarter", ["quarter"], MIDDLE],
  ["day", ["day"], { from: "2025-02-03", to: "2025-02-20" }],
]
/** Найдрібніша група — період, а вище за нечасову є ще один. */
const NESTED: typeof REPORTS = [
  ["good, day", ["good", "day"], MIDDLE],
  ["month, good, day", ["month", "good", "day"], MIDDLE],
]
const READERS = ["full", "narrow"] as const
const seen = (reader: (typeof READERS)[number]) =>
  reader === "full" ? full : narrow

describe("every level of a report cut in time", () => {
  it("the seed has the states the cases are about", async () => {
    const inside = full.filter(
      (m) =>
        m.active && dayOf(m.at) >= MIDDLE.from! && dayOf(m.at) <= MIDDLE.to!
    )
    const documents = [...new Set(inside.map((m) => m.document))]
    const spans = (of: (at: string) => string) =>
      documents.filter((d) => new Set(momentsOf(inside, d).map(of)).size > 1)
        .length
    expect(spans((at) => at)).toBeGreaterThan(8)
    expect(spans(dayOf)).toBeGreaterThan(5)
    expect(spans((at) => dayOf(at).slice(0, 7))).toBeGreaterThan(2)
    expect(full.some((m) => !m.active)).toBe(true)
    expect(full.some((m) => dayOf(m.at) < MIDDLE.from!)).toBe(true)
    expect(full.some((m) => dayOf(m.at) >= "2025-10-01")).toBe(false)
    expect(inside.some((m) => m.good === null)).toBe(true)
    expect(narrow.length).toBeLessThan(full.length)
    // Мовна колляція бази ставить мітки видів інакше, ніж `C`.
    const { rows } = await env.owner.query<{ apart: boolean }>(
      `SELECT ($1::text < $2::text) <> ($1::text < $2::text COLLATE "C") AS apart`,
      [KINDS.Intake, KINDS.WriteOff]
    )
    expect(rows).toEqual([{ apart: true }])
  })

  it.each([...REPORTS, ...NESTED])(
    "%s: the numbers and the order of the movements, for a full and a narrow reader",
    async (_, groups, period) => {
      for (const reader of READERS) {
        const rows = expectedRows(
          seen(reader),
          groups.map(groupOf),
          period,
          true
        )
        expect(rows.length).toBeGreaterThan(groups.length)
        expect(await table(sessions[reader], { period, groups })).toEqual(
          expectedTable(rows)
        )
      }
    }
  )

  // Мутація: сітка й без залишку.
  it.each([
    [["month", "good"], MIDDLE],
    [["day"], { from: "2025-02-03", to: "2025-02-20" }],
    [["recorder"], OPEN],
  ] as [string[], Dates][])(
    "turnovers alone have no row without movements: %s",
    async (groups, period) => {
      const measures = ["receipt", "expense", "unitsIn"] as const
      expect(await table(sessions.full, { period, groups, measures })).toEqual(
        expectedTable(
          expectedRows(full, groups.map(groupOf), period, false),
          measures
        )
      )
    }
  )

  it("a key of a period has its step and the first day, a document its reference", async () => {
    const rows = rowsOf(
      await run(
        sessions.full,
        settingsOf({ period: MIDDLE, groups: ["month", "recorder"] })
      )
    )
    expect(rows.find((row) => row.key.length === 1)!.key).toEqual([
      {
        field: fieldId("period"),
        step: "month",
        value: { type: "value", value: "2025-01-01" },
      },
    ])
    const document = rows.find((row) => row.key.length === 2)!.key[1]!
    expect(document).toMatchObject({
      field: fieldId("recorder"),
      value: { type: "hiddenRef", ref: { kind: "Document" } },
    })
    expect(document).not.toHaveProperty("step")
  })
})

/** Клітинки одного рядка проти підсумку його розшифровки. */
async function drilled(
  session: SessionClaims,
  result: ReportResult,
  row: Pick<Row, "key">,
  by: Group,
  part = 0
) {
  const drill = reportDrillSettings({
    part,
    applied: result.applied,
    timezone: env.catalog.timezone,
    columns: columns(result.applied.report),
    key: row.key,
    measures: env.catalog.reports!.find(
      ({ id }) => id === result.applied.report
    )!.measures,
    group: {
      field: fieldId(by.field, result.applied.report),
      ...(by.step === undefined ? {} : { step: by.step }),
    },
  })
  if ("refused" in drill) throw new Error(drill.refused.message)
  const [total] = rowsOf(
    await run(session, drill.settings, result.applied.report)
  )
  expect(total!.key).toEqual([])
  return cellsOf(total!)
}

/**
 * Розшифровка клітинки з документом у ключі — звіт за цим документом: її числа
 * за еталоном і чи мусять вони дорівнювати клітинці. Рядок ставить документ у
 * часі за рухами групи, а звіт за документом — за всіма його рухами, тож
 * рівність обіцяно, лише коли рухи документа стоять в один момент, а рухи
 * жодного сусіда — по обидва боки від нього (спека звітів §5.4).
 */
function heldTotal(
  of: readonly Movement[],
  key: readonly ReportKeyPart[],
  period: Dates
) {
  const values = valuesOf(key as Row["key"])
  const fixed = key.map(({ field, step }, i) => ({
    group: {
      field:
        (["period", "recorder"] as const).find(
          (name) => field === fieldId(name)
        ) ?? (report().fields.find(({ id }) => id === field)!.name as Field),
      ...(step === undefined ? {} : { step: step as Step }),
    },
    value: values[i]!,
  }))
  const document = fixed.find(({ group }) => group.field === "recorder")
  if (document === undefined) return undefined
  const rest = fixed.filter((one) => one !== document)
  const cells = expectedHeld(of, rest, document.value, period)
  const inside = of.filter(
    (m) =>
      m.active &&
      (period.from === null || dayOf(m.at) >= period.from) &&
      (period.to === null || dayOf(m.at) <= period.to)
  )
  const beside = inside.filter((m) =>
    rest.every(
      ({ group, value }) =>
        group.field === "period" || valueOf(group, m) === value
    )
  )
  const [moment, ...more] = momentsOf(inside, document.value)
  return {
    cells: MEASURES.map((name) => cells[name]),
    isBound:
      more.length === 0 &&
      beside.every(({ document: id }) => {
        const moments = momentsOf(inside, id)
        return (
          moments.length === 1 ||
          moments.every((at) => at < moment!) ||
          moments.every((at) => at > moment!)
        )
      }),
  }
}

describe("the total of a drill down is the cell", () => {
  // Клітинка — рядок звіту разом з усіма показниками: один запит судить усі.
  it.each(REPORTS)("%s", async (_, groups, period) => {
    const byDocument = groups.includes("recorder")
    const bound = new Set<boolean>()
    for (const reader of READERS) {
      const session = sessions[reader]
      const result = await run(session, settingsOf({ period, groups }))
      const wrong: unknown[] = []
      const rows = [...rowsOf(result)]
      expect(rows.length).toBeGreaterThan(groups.length)
      const work = async () => {
        for (let row = rows.pop(); row !== undefined; row = rows.pop()) {
          const inDocument = row.key.some(
            ({ field }) => field === fieldId("recorder")
          )
          const by: Group = { field: inDocument ? "good" : "recorder" }
          const cells = cellsOf(row)
          const total = await drilled(session, result, row, by)
          const held = heldTotal(seen(reader), row.key, period)
          if (held !== undefined) {
            expect(total, keyOf(row).join("/")).toEqual(held.cells)
            bound.add(held.isBound)
            if (!held.isBound) continue
          }
          // Залишку документа над товарами звіт не показує, а розшифровка має.
          const compared = MEASURES.map((name, i) =>
            cells[i] === "?notApplicable" ? "?" : total[i]
          )
          const own = cells.map((cell) =>
            cell === "?notApplicable" ? "?" : cell
          )
          if (JSON.stringify(own) !== JSON.stringify(compared))
            wrong.push({ key: keyOf(row), cells: own, total: compared })
          if (byDocument && inDocument && groups.at(-1) !== "good")
            expect(cells).not.toContain("?notApplicable")
        }
      }
      await Promise.all(Array.from({ length: 8 }, work))
      expect(wrong).toEqual([])
    }
    if (byDocument) expect(bound).toEqual(new Set([true, false]))
  })

  it("a filter by a document whose neighbour stands on both sides of it takes the neighbour whole", async () => {
    // Стан: у тому самому товарі й регіоні рухи двох документів чергуються.
    const month = full.filter(
      (m) => m.active && dayOf(m.at).startsWith("2025-02")
    )
    const alternate = month.filter((m) =>
      month.some(
        (o) =>
          o.document !== m.document &&
          o.good === m.good &&
          o.region === m.region &&
          momentsOf(month, o.document)[0]! < m.at &&
          momentsOf(month, o.document).at(-1)! > m.at &&
          momentsOf(month, m.document).length > 1
      )
    )
    expect(alternate.length).toBeGreaterThan(0)
    const { document, kind } = alternate[0]!
    const settings = settingsOf({
      period: { from: "2025-02-01", to: "2025-02-28" },
      groups: ["good"],
      where: documentFilter(kind, document),
    })
    const rows = rowsOf(await run(sessions.full, settings)).map(cellsOf)
    const own = expectedRows(
      full,
      [{ field: "recorder" }],
      { from: "2025-02-01", to: "2025-02-28" },
      true
    ).find(({ key }) => key[0] === document)!
    expect(rows[0]).toEqual(MEASURES.map((name) => own.cells[name]))
    // За товаром є й ті, яких документ не торкався: діти сходяться з підсумком.
    const touched = new Set(
      month.filter((m) => m.document === document).map((m) => m.good)
    )
    expect(rows.length - 1).toBeGreaterThan(touched.size)
    const cents = (text: string) => Math.round(Number(text) * 100)
    for (const name of ["opening", "receipt", "expense", "closing"] as const) {
      const at = MEASURES.indexOf(name)
      expect(rows.slice(1).reduce((sum, row) => sum + cents(row[at]!), 0)).toBe(
        cents(rows[0]![at]!)
      )
    }
  })

  // Відоме обмеження: відбір за товаром міняє місце сусіда, чиї рухи стоять у
  // різні моменти, тож рівності залишку не обіцяно; обороти лишаються ті самі.
  it("a second drill from a report held to one document keeps the turnovers and the moment of the document", async () => {
    const { document, kind } = full.find(
      (m) => m.active && momentsOf(full, m.document).length > 2
    )!
    const result = await run(
      sessions.full,
      settingsOf({
        period: OPEN,
        groups: ["good"],
        where: documentFilter(kind, document),
      })
    )
    const turnovers = (cells: string[]) =>
      cells.filter((_, i) => !BALANCES.includes(MEASURES[i]!))
    for (const row of rowsOf(result)) {
      const total = await drilled(sessions.full, result, row, {
        field: "region",
      })
      expect(turnovers(total)).toEqual(turnovers(cellsOf(row)))
      const held = expectedHeld(
        full,
        keyOf(row).map((value) => ({ group: { field: "good" }, value })),
        document,
        OPEN
      )
      expect(total).toEqual(MEASURES.map((name) => held[name]))
    }
  })

  it("a document without movements in the period has turnovers of zero and no balance", async () => {
    const { document, kind } = full.find((m) => m.active)!
    const day = dayOf(
      full
        .filter((m) => m.document === document)
        .map(({ at }) => at)
        .sort()
        .at(-1)!
    )
    const later = String(Number(day.slice(0, 4)) + 1)
    const query = {
      period: { from: `${later}-01-01`, to: null },
      groups: ["good"],
    }
    const rows = await table(sessions.full, {
      ...query,
      where: documentFilter(kind, document),
    })
    // Стан: без відбору залишок на цей час є.
    const [all] = await table(sessions.full, query)
    expect(all![1]).not.toBe("0.00")
    expect(rows.length).toBeGreaterThan(1)
    for (const [, ...cells] of rows)
      expect(cells).toEqual(
        MEASURES.map((name) =>
          BALANCES.includes(name)
            ? "?notApplicable"
            : name === "unitsIn"
              ? "0"
              : "0.00"
        )
      )
  })
})

/** Усі показники разом. */
const TOGETHER: (readonly MeasureName[])[] = [MEASURES]
/**
 * По одному: разом широка таблиця переходить межу колонок. `closing` поруч
 * тримає перелік рядків звіту із залишком.
 */
const APART: typeof TOGETHER = MEASURES.filter(
  (name) => name !== "closing"
).map((name) => [name, "closing"])

describe("a table: rows across columns", () => {
  /** Рядки, колонки, період; кожна — із залишком. */
  const TABLES: [string, string[], string[], Dates, typeof TOGETHER?][] = [
    ["good × month", ["good"], ["month"], MIDDLE],
    ["good × month, open bounds", ["good"], ["month"], OPEN],
    ["good × region", ["good"], ["region"], MIDDLE],
    ["month × good", ["month"], ["good"], MIDDLE],
    ["day × batch", ["day"], ["batch"], MIDDLE],
    ["region, day × good", ["region", "day"], ["good"], MIDDLE],
    ["year, month × region", ["year", "month"], ["region"], OPEN],
    ["month, good × region", ["month", "good"], ["region"], MIDDLE],
    ["month, good, day × region", ["month", "good", "day"], ["region"], MIDDLE],
    [
      "quarter × month, region",
      ["quarter"],
      ["month", "region"],
      MIDDLE,
      APART,
    ],
    ["month × quarter", ["month"], ["quarter"], MIDDLE],
    // Рядок старшого періоду має залишок і там, де молодшого рядка немає.
    ["year, quarter × month", ["year", "quarter"], ["month"], LONG, APART],
    ["year, month × quarter", ["year", "month"], ["quarter"], LONG],
    [
      "good, year, quarter × month",
      ["good", "year", "quarter"],
      ["month"],
      LONG,
      APART,
    ],
    [
      "year, good, quarter × month",
      ["year", "good", "quarter"],
      ["month"],
      LONG,
      APART,
    ],
    [
      "year, quarter, document × month",
      ["year", "quarter", "recorder"],
      ["month"],
      LONG,
      APART,
    ],
    ["document × month", ["recorder"], ["month"], MIDDLE],
    ["document × good", ["recorder"], ["good"], MIDDLE],
    ["good × document", ["good"], ["recorder"], MIDDLE, APART],
    ["month, document × good", ["month", "recorder"], ["good"], MIDDLE],
    [
      "region × month, document",
      ["region"],
      ["month", "recorder"],
      MIDDLE,
      APART,
    ],
    ["the total × month", [], ["month"], MIDDLE],
  ]
  /** Колонки за ланцюгом і рядки, як їх показує результат. */
  const shownBy = (
    result: ReportResult,
    measures: number = MEASURES.length
  ) => ({
    cols: columnsOf(result)
      .filter((_, i) => i % measures === 0)
      .map(({ path }) => valuesOf(path)),
    rows: rowsOf(result).map((row) => [keyOf(row).join("/"), ...cellsOf(row)]),
  })
  const expectedBy = (
    { rows, cols, cell }: ReturnType<typeof expectedSheet>,
    measures: readonly MeasureName[] = MEASURES
  ) => ({
    cols,
    rows: rows.map((row) => [
      row.join("/"),
      ...cols.flatMap((col) => {
        const cells = cell(row, col)
        return measures.map((name) => cells[name])
      }),
    ]),
  })

  it("the two oracles agree on a list", () => {
    for (const [name, groups, period] of [...REPORTS, ...NESTED]) {
      const rows = expectedRows(full, groups.map(groupOf), period, true)
      expect(
        expectedBy(expectedSheet(full, groups.map(groupOf), [], period, true))
          .rows,
        name
      ).toEqual(expectedTable(rows))
    }
  })

  it.each(TABLES)(
    "%s: the numbers and the order of the movements, for a full and a narrow reader",
    async (_, groups, cols, period, chunks = TOGETHER) => {
      for (const reader of READERS) {
        const expected = expectedSheet(
          seen(reader),
          groups.map(groupOf),
          cols.map(groupOf),
          period,
          true
        )
        for (const measures of chunks) {
          const result = await run(
            sessions[reader],
            settingsOf({ period, groups, cols, measures })
          )
          const columns = columnsOf(result)
          expect(new Set(columns.map(({ id }) => id)).size).toBe(columns.length)
          expect(columns.length).toBeGreaterThan(measures.length)
          expect(shownBy(result, measures.length)).toEqual(
            expectedBy(expected, measures)
          )
        }
      }
    }
  )

  it("turnovers alone have no column and no pair without movements", async () => {
    const expected = expectedSheet(
      full,
      [groupOf("batch")],
      [groupOf("day")],
      MIDDLE,
      false
    )
    for (const name of ["receipt", "expense", "unitsIn"] as const) {
      const result = await run(
        sessions.full,
        settingsOf({
          period: MIDDLE,
          groups: ["batch"],
          cols: ["day"],
          measures: [name],
        })
      )
      expect(shownBy(result, 1)).toEqual(expectedBy(expected, [name]))
    }
  })

  it.each([
    [["good"], ["month"]],
    [["month"], ["good"]],
    [["region"], ["good"]],
    [["document"], ["good"]],
  ])("the total of a drill down is the cell: %s × %s", async (rows, cols) => {
    const groups = rows.map((name) => (name === "document" ? "recorder" : name))
    for (const reader of READERS) {
      const session = sessions[reader]
      const result = await run(
        session,
        settingsOf({ period: MIDDLE, groups, cols })
      )
      const columns = columnsOf(result)
      const places = rowsOf(result).flatMap((row) =>
        columns.flatMap(({ path }, i) =>
          i % MEASURES.length === 0
            ? [
                {
                  key: [...row.key, ...path],
                  cells: cellsOf(row).slice(i, i + MEASURES.length),
                },
              ]
            : []
        )
      )
      const wrong: unknown[] = []
      const work = async () => {
        for (let at = places.pop(); at !== undefined; at = places.pop()) {
          const { key, cells } = at
          const total = await drilled(
            session,
            result,
            { key },
            {
              field: "batch",
            }
          )
          const held = heldTotal(seen(reader), key, MIDDLE)
          if (held !== undefined) {
            expect(total, valuesOf(key).join("/")).toEqual(held.cells)
            if (!held.isBound) continue
          }
          const same = cells.every((cell, i) =>
            cell === "?none"
              ? // Немає пари — немає ні руху, ні залишку.
                ["0.00", "0", "?undefined", "?notApplicable"].includes(
                  total[i]!
                )
              : cell === "?notApplicable" || cell === total[i]
          )
          if (!same) wrong.push({ key: valuesOf(key), cells, total })
        }
      }
      expect(places.length).toBeGreaterThan(5)
      await Promise.all(Array.from({ length: 8 }, work))
      expect(wrong).toEqual([])
    }
  })

  it("held to one document it equals the movements", async () => {
    const inside = full.filter(
      (m) =>
        m.active && dayOf(m.at) >= MIDDLE.from! && dayOf(m.at) <= MIDDLE.to!
    )
    const placeOf = (document: string) => {
      const own = inside.filter((m) => m.document === document)
      return `${own.map(({ at }) => at).sort()[0]} ${KINDS[own[0]!.kind]} ${document}`
    }
    const documents = [...new Set(inside.map((m) => m.document))].slice(0, 6)
    const missing = new Set<string>()
    for (const document of documents) {
      const { kind } = inside.find((m) => m.document === document)!
      const moved = [
        ...full.filter((m) => dayOf(m.at) < MIDDLE.from!),
        ...inside.flatMap((m) =>
          m.document === document
            ? [m]
            : placeOf(m.document) < placeOf(document)
              ? [{ ...m, at: "2024-01-01T10:00:00.000Z" }]
              : []
        ),
      ]
      for (const [groups, cols] of [
        [["good"], ["month"]],
        [["month"], ["good"]],
        [["good"], ["region"]],
      ] as const) {
        const expected = expectedBy(
          expectedSheet(
            moved,
            groups.map(groupOf),
            cols.map(groupOf),
            MIDDLE,
            true,
            true
          )
        )
        expected.rows.flat().forEach((cell) => missing.add(cell))
        expect(
          shownBy(
            await run(
              sessions.full,
              settingsOf({
                period: MIDDLE,
                groups: [...groups],
                cols: [...cols],
                where: documentFilter(kind, document),
              })
            )
          ),
          `${groups.join()} × ${cols.join()}`
        ).toEqual(expected)
      }
    }
    // Стан: є товари, яких документ не торкався.
    expect(missing).toContain("?notApplicable")
  })

  it("a balance without movements: in every shown pair, in an empty month, beside a document", async () => {
    const { session, movement, org: own } = await tenant()
    const [a, b] = [await newGood(), await newGood()].sort() as [string, string]
    const regions = [await newRegion(own), await newRegion(own)]
    const apart = await newGood()
    const document = randomUUID()
    const before = "2024-12-10T10:00:00.000Z"
    await seedMovements(env.owner, [
      movement({ at: before, good: a, cents: 1000 }),
      movement({ at: before, good: b, cents: 500 }),
      // +5 і −5 у двох регіонах: товар показано заради пар.
      movement({ at: before, good: apart, region: regions[0]!, cents: 500 }),
      movement({
        at: before,
        good: apart,
        region: regions[1]!,
        cents: 500,
        type: "Expense",
      }),
      movement({
        at: "2025-01-10T10:00:00.000Z",
        document,
        good: a,
        cents: 200,
      }),
      movement({
        at: "2025-03-10T10:00:00.000Z",
        document,
        good: a,
        cents: 300,
        type: "Expense",
      }),
    ])
    const sheet = async (groups: string[], cols: string[]) => {
      const result = await run(
        session,
        settingsOf({
          period: { from: "2025-01-01", to: "2025-03-31" },
          groups,
          cols,
          measures: ["closing"],
          where: { attribute: fieldId("good"), op: "in", value: [a, b] },
        })
      )
      return [
        ["", ...columnsOf(result).map(({ path }) => valuesOf(path).join("/"))],
        ...plain(result),
      ]
    }
    const [january, february, march] = [1, 2, 3].map((m) => `2025-0${m}-01`)
    expect(await sheet(["good"], ["month"])).toEqual([
      ["", "", january, february, march],
      ["", "14.00", "17.00", "17.00", "14.00"],
      [a, "9.00", "12.00", "12.00", "9.00"],
      [b, "5.00", "5.00", "5.00", "5.00"],
    ])
    // День — лише з рухом, а товар без руху має в ньому залишок.
    expect(await sheet(["day"], ["good"])).toEqual([
      ["", "", a, b],
      ["", "14.00", "9.00", "5.00"],
      ["2025-01-10", "17.00", "12.00", "5.00"],
      ["2025-03-10", "14.00", "9.00", "5.00"],
    ])
    // Квартал показує рух, а в ньому стоїть і місяць без рухів.
    expect(await sheet(["quarter"], ["month"])).toEqual([
      ["", "", january, february, march],
      ["", "14.00", "17.00", "17.00", "14.00"],
      [january, "14.00", "17.00", "17.00", "14.00"],
    ])
    const none = "?notApplicable"
    expect(await sheet(["recorder"], ["month"])).toEqual([
      ["", "", january, february, march],
      ["", "14.00", "17.00", "17.00", "14.00"],
      [document, "14.00", "17.00", none, "14.00"],
    ])
    expect(await sheet(["good"], ["recorder"])).toEqual([
      ["", "", document],
      ["", "14.00", none],
      [a, "9.00", "9.00"],
      [b, "5.00", none],
    ])
    const split = await run(
      session,
      settingsOf({
        period: { from: "2025-01-01", to: "2025-03-31" },
        groups: ["good"],
        cols: ["region"],
        measures: ["closing"],
        where: { attribute: fieldId("good"), op: "eq", value: apart },
      })
    )
    expect(plain(split)[1]!.slice(0, 2)).toEqual([apart, "0.00"])
    expect(new Set(plain(split)[1]!.slice(2))).toEqual(
      new Set(["5.00", "-5.00"])
    )
  })
})

describe("several blocks of rows and of columns", () => {
  type Blocks = [rows: string[][], cols: string[][]]
  const forest = (groups: string[]) => branchOf(groups)
  const oracleTree = (blocks: string[][]) =>
    blocks.flatMap((groups) =>
      groups.reduceRight<GroupNode[]>(
        (rows, name) => [
          { ...groupOf(name), ...(rows.length === 0 ? {} : { rows }) },
        ],
        []
      )
    )
  const partsOf = ([rows, cols]: Blocks) => [
    { rows: rows.flatMap(forest), cols: cols.flatMap(forest) },
  ]
  /** Рядки й колонки в порядку показу, клітинки — за ключами. */
  const byKeys = (
    result: ReportResult,
    at = 0,
    measures: readonly MeasureName[] = MEASURES
  ) => {
    const heads = columnsOf(result, at)
      .map(({ node, path }, at) => ({
        key: placeText(node, valuesOf(path)),
        at,
      }))
      .filter(({ at }) => at % measures.length === 0)
    const rows = rowsOf(result, at).map((row) => ({
      key: placeText(row.node, keyOf(row)),
      cells: cellsOf(row),
    }))
    return {
      cols: heads.map(({ key }) => key),
      rows: rows.map(({ key }) => key),
      cells: Object.fromEntries(
        rows.map(({ key, cells }) => [
          key,
          Object.fromEntries(
            heads.map((head) => [
              head.key,
              Object.fromEntries(
                measures.map((name, i) => [name, cells[head.at + i]!])
              ),
            ])
          ),
        ])
      ),
    }
  }
  const formed = (
    session: SessionClaims,
    blocks: Blocks,
    period: Dates,
    measures: readonly MeasureName[] = MEASURES
  ) =>
    run(session, {
      ...settingsOf({ period, groups: [], measures }),
      parts: partsOf(blocks),
    })
  /** Блоків колонок немає — частина є списком. */
  const oracle = (
    of: readonly Movement[],
    [rows, cols]: Blocks,
    period: Dates,
    measures: readonly MeasureName[] = MEASURES
  ) => {
    const expected = expectedTree(
      of,
      oracleTree(rows),
      oracleTree(cols),
      period,
      measures.some((name) => BALANCES.includes(name))
    )
    return {
      ...expected,
      cells: Object.fromEntries(
        Object.entries(expected.cells).map(([key, row]) => [
          key,
          Object.fromEntries(
            Object.entries(row).map(([head, cell]) => [
              head,
              Object.fromEntries(measures.map((name) => [name, cell[name]])),
            ])
          ),
        ])
      ),
    }
  }

  // Мутація: рядки блоку — лише з першого перетину.
  it.each<[string, Blocks, Dates, typeof TOGETHER?]>([
    ["months beside regions", [[["good"]], [["month"], ["region"]]], MIDDLE],
    [
      "two by two, open bounds",
      [
        [["good"], ["region"]],
        [["month"], ["batch"]],
      ],
      OPEN,
      APART,
    ],
    [
      "documents of rows",
      [
        [["recorder"], ["good", "recorder"]],
        [["batch"], ["region"]],
      ],
      MIDDLE,
    ],
    [
      "documents of columns",
      [
        [["good"], ["region"]],
        [["month", "recorder"], ["batch"]],
      ],
      MIDDLE,
      APART,
    ],
  ])("%s equal the movements", async (_, blocks, period, chunks = TOGETHER) => {
    for (const reader of READERS)
      for (const measures of chunks)
        expect(
          byKeys(
            await formed(sessions[reader], blocks, period, measures),
            0,
            measures
          )
        ).toEqual(oracle(seen(reader), blocks, period, measures))
  })

  it("every part has its own groups and measures, over the rows the reader has", async () => {
    const parts: [Blocks, (readonly MeasureName[])?][] = [
      [[[["month"]], []]],
      [
        [[["good"], ["region"]], [["month"]]],
        ["receipt", "closing"],
      ],
      [[[["recorder"]], [["region"]]], ["expense"]],
      [
        [[["batch"]], [["good"], ["region"]]],
        ["unitsClosing", "price"],
      ],
    ]
    for (const reader of READERS) {
      const result = await run(sessions[reader], {
        ...settingsOf({ period: MIDDLE, groups: [] }),
        parts: parts.map(([[rows, cols], measures]) => ({
          rows: rows.flatMap(forest),
          ...(cols.length === 0 ? {} : { cols: cols.flatMap(forest) }),
          ...(measures === undefined
            ? {}
            : { measures: measures.map((name) => measureId(name)) }),
        })),
      })
      expect(result.parts).toHaveLength(parts.length)
      for (const [i, [blocks, measures = MEASURES]] of parts.entries())
        expect(byKeys(result, i, measures), `part ${i}`).toEqual(
          oracle(seen(reader), blocks, MIDDLE, measures)
        )
    }
  })

  it("the total of a drill down is the cell in every part and block", async () => {
    const parts: [Blocks, readonly MeasureName[]][] = [
      [[[["month"]], []], ["receipt"]],
      [
        [
          [["good"], ["region"]],
          [["month"], ["batch"]],
        ],
        ["closing", "unitsIn"],
      ],
      [
        [[["recorder"]], [["region"], ["good"]]],
        ["opening", "price"],
      ],
    ]
    for (const reader of READERS) {
      const session = sessions[reader]
      const result = await run(session, {
        ...settingsOf({ period: MIDDLE, groups: [] }),
        parts: parts.map(([[rows, cols], measures]) => ({
          rows: rows.flatMap(forest),
          ...(cols.length === 0 ? {} : { cols: cols.flatMap(forest) }),
          measures: measures.map((name) => measureId(name)),
        })),
      })
      const places = parts.flatMap(([, { length: size }], at) => {
        const [rows, columns] = [rowsOf(result, at), columnsOf(result, at)]
        return rows.flatMap((row) =>
          columns.flatMap(({ path }, i) =>
            i % size === 0
              ? [
                  {
                    at,
                    key: [...row.key, ...path],
                    cells: cellsOf(row).slice(i, i + size),
                  },
                ]
              : []
          )
        )
      })
      const wrong: unknown[] = []
      const compared = new Set<number>()
      const work = async () => {
        for (let place = places.pop(); place; place = places.pop()) {
          const { at, key, cells } = place
          if (cells.every((cell) => /^\?no/.test(cell))) continue
          const total = await drilled(
            session,
            result,
            { key },
            { field: "period", step: "year" },
            at
          )
          compared.add(at)
          const held = heldTotal(seen(reader), key, MIDDLE)
          if (held !== undefined) {
            expect(total, valuesOf(key).join("/")).toEqual(
              parts[at]![1].map((name) => held.cells[MEASURES.indexOf(name)])
            )
            if (!held.isBound) continue
          }
          if (
            total.length !== cells.length ||
            !cells.every((cell, i) => /^\?no/.test(cell) || cell === total[i])
          )
            wrong.push({ at, key: valuesOf(key), cells, total })
        }
      }
      await Promise.all(Array.from({ length: 8 }, work))
      expect(wrong).toEqual([])
      expect(compared).toEqual(new Set([0, 1, 2]))
    }
  })

  // Мутація: назви бере лише бік рядків.
  it("a document of columns and of another part has a name only for who may see it", async () => {
    const { session } = await member(
      [org],
      [USER_ROLE_ID, READER_ROLE_ID, INTAKE_READER_ROLE_ID]
    )
    const result = await run(session, {
      ...settingsOf({
        period: { from: "2025-03-12", to: "2025-03-12" },
        groups: [],
        measures: ["receipt"],
      }),
      parts: [
        { rows: [], cols: branchOf(["recorder"]) },
        { rows: branchOf(["recorder"]) },
      ],
    })
    const seenBy = (keys: Row["key"][]) =>
      new Set(
        keys.flatMap(([one]) =>
          one !== undefined && "ref" in one.value
            ? [`${one.value.ref!.name} ${one.value.type}`]
            : []
        )
      )
    const expected = new Set(["Intake ref", "WriteOff hiddenRef"])
    expect(seenBy(columnsOf(result).map(({ path }) => path))).toEqual(expected)
    expect(seenBy(rowsOf(result, 1).map(({ key }) => key))).toEqual(expected)
  })

  // Мутація: `READ COMMITTED`.
  it("the parts are one snapshot: a movement between their statements is in none of them", async () => {
    const { session, movement } = await tenant()
    const at = "2025-02-03T10:00:00.000Z"
    await seedMovements(env.owner, [movement({ at, cents: 500 })])
    let statements = 0
    const inner = fromPgPool(env.direct)
    const late = await runtime(env, {
      connect: async () => {
        const client = await inner.connect()
        return {
          release: (destroy) => client.release(destroy),
          query: async (text, params) => {
            const answer = await client.query(text, params)
            if (text.includes("GROUPING SETS") && ++statements === 1)
              await seedMovements(env.owner, [movement({ at, cents: 700 })])
            return answer
          },
        }
      },
    })
    const part = { rows: branchOf(["month"]) }
    const settings = {
      ...settingsOf({ period: OPEN, groups: [], measures: ["closing"] }),
      parts: [part, part],
    }
    const totals = ({ parts }: ReportResult) =>
      parts.map(({ rows }) => cellsOf(rows[0]!))
    expect(totals(await run(session, settings, REPORT_ID, late))).toEqual([
      ["5.00"],
      ["5.00"],
    ])
    expect(statements).toBe(2)
    expect(totals(await run(session, settings))).toEqual([["12.00"], ["12.00"]])
  })

  // Рухи, що звелися до нуля лише в одному з блоків: рядок дає інший. Доказ
  // двічі: еталоном і розшифровкою кожної клітинки, де залишку «немає».
  it("movements that come to zero in one block only: a balance that is there is never none", async () => {
    const { org: own, session, movement } = await tenant()
    const regions = [await newRegion(own), await newRegion(own)]
    const goods = [await newGood(), await newGood()]
    const below = generator(1421)
    const documents = Array.from({ length: 9 }, () => randomUUID())
    const movements = documents.flatMap((document, d) =>
      Array.from({ length: 2 + below(3) }, () =>
        movement({
          document,
          at: new Date(Date.UTC(2025, d % 5, 3 + d, 10)).toISOString(),
          region: regions[below(2)]!,
          good: goods[below(2)]!,
          batch: 1 + below(2),
          // Лише ±1: сторно гаситься за одними ключами й лишається за іншими.
          cents: below(2) === 0 ? 100 : -100,
          units: 0,
        })
      )
    )
    await seedMovements(env.owner, movements)
    const inOne = (blocks: Blocks, period: Dates) =>
      blocks[0].some((rows) => {
        const [first, second] = blocks[1].map(
          (cols) =>
            expectedSheet(
              movements,
              rows.map(groupOf),
              cols.map(groupOf),
              period,
              true
            ).rows.length
        )
        return first !== second
      })
    const cases: [Blocks, Dates][] = [
      [[[["recorder"]], [["good"], ["region"]]], OPEN],
      [[[["recorder"]], [["region"], ["month"]]], OPEN],
      [
        [[["good", "recorder"]], [["region"], ["batch"]]],
        { from: "2025-02-01", to: null },
      ],
      [
        [
          [["good"], ["region"]],
          [["month"], ["batch"]],
        ],
        { from: "2025-02-01", to: null },
      ],
    ]
    // Стан: є рядок, який показує лише один із двох блоків колонок.
    expect(
      cases.slice(0, 3).map(([blocks, period]) => inOne(blocks, period))
    ).toContain(true)
    let empty = 0
    for (const [blocks, period] of cases) {
      const result = await formed(session, blocks, period)
      expect(byKeys(result), JSON.stringify(blocks)).toEqual(
        oracle(movements, blocks, period)
      )
      const closing = MEASURES.indexOf("closing")
      for (const row of rowsOf(result))
        for (const [i, cell] of cellsOf(row).entries()) {
          if (i % MEASURES.length !== closing || cell !== "?none") continue
          empty++
          const { path } = columnsOf(result)[i]!
          const total = await drilled(
            session,
            result,
            { key: [...row.key, ...path] },
            { field: "period", step: "year" }
          )
          expect(total[closing]).toBe("0.00")
        }
    }
    expect(empty).toBeGreaterThan(0)
  })

  // Мутації: останній період — лише з рухів свого блоку; блок без документа
  // читає місячні підсумки, де погашеного за повним ключем руху вже немає.
  it("an open end: the months of columns are the same for every block of rows", async () => {
    const { org: own, session, movement } = await tenant()
    const region = await newRegion(own)
    const [a, b] = [await newGood(), await newGood()]
    const at = (month: string) => `2025-${month}-10T10:00:00.000Z`
    const of = { region, units: 0 }
    await seedMovements(env.owner, [
      movement({ ...of, at: at("01"), good: a, cents: 1000 }),
      // Березень: нуль у регіоні, але не в товарах.
      movement({ ...of, at: at("03"), good: a, cents: 500 }),
      movement({ ...of, at: at("03"), good: b, cents: -500 }),
      // Квітень: нуль за повним ключем, але не в документах.
      movement({ ...of, at: at("04"), good: a, cents: 500 }),
      movement({ ...of, at: at("04"), good: a, cents: -500 }),
    ])
    const result = await run(session, {
      ...settingsOf({
        period: { from: "2025-01-01", to: null },
        groups: [],
        measures: ["closing"],
      }),
      parts: partsOf([[["region"], ["good"], ["recorder"]], [["month"]]]),
    })
    expect(columnsOf(result).map(({ path }) => valuesOf(path).join())).toEqual([
      "",
      ...["01", "02", "03", "04"].map((m) => `2025-${m}-01`),
    ])
    const cells = Object.fromEntries(
      rowsOf(result)
        .filter(({ node, key }) => node[0]! < 2 && key.length === 1)
        .map((row) => [keyOf(row)[0], cellsOf(row)])
    )
    expect(cells).toEqual({
      [region]: ["10.00", "10.00", "10.00", "10.00", "10.00"],
      [a]: ["15.00", "10.00", "10.00", "15.00", "15.00"],
      [b]: ["-5.00", "?none", "?none", "-5.00", "-5.00"],
    })
  })
})

describe("a report held to one document", () => {
  const FEBRUARY: Dates = { from: "2025-02-01", to: "2025-02-28" }
  const at = (day: string) => `2025-02-${day}T10:00:00.000Z`
  const inMarch = (day: string) => `2025-03-${day}T10:00:00.000Z`

  it("a row that the documents before it brought to zero is not shown", async () => {
    const { session, movement } = await tenant()
    const [zero, own] = [await newGood(), await newGood()]
    const held = movement({ at: at("03"), good: own, cents: 700 })
    await seedMovements(env.owner, [
      movement({ at: at("01"), good: zero, cents: 500 }),
      movement({ at: at("02"), good: zero, cents: 500, type: "Expense" }),
      held,
    ])
    const query = {
      period: FEBRUARY,
      groups: ["good"],
      where: documentFilter("Intake", held.document),
    }
    const row = ["0.00", "7.00"]
    expect(
      await table(session, { ...query, measures: ["opening", "closing"] })
    ).toEqual([
      ["", ...row],
      [own, ...row],
    ])
    // Нуль одного ресурсу рядка не ховає, коли звіт просить і другий.
    await seedMovements(env.owner, [
      movement({ at: at("01"), good: zero, cents: 0, units: 2 }),
    ])
    const keys = (
      await table(session, { ...query, measures: ["closing", "unitsClosing"] })
    ).map(([key]) => key)
    expect(new Set(keys)).toEqual(new Set(["", zero, own]))
  })

  // Момент документа — з усіх його видимих рухів періоду: відбір клітинки, що
  // їх прибирає, місця документа не міняє (спека звітів §5.4).
  it.each<
    [string, Record<"held" | "neighbour", [string, number, number][]>, string[]]
  >([
    [
      "the document did not touch the goods of the row",
      {
        held: [[inMarch("05"), 0, 200]],
        neighbour: [[inMarch("01"), 1, 1_000]],
      },
      ["10.00", "0.00", "10.00"],
    ],
    [
      "the filter of the row takes its first movement away",
      {
        held: [
          [inMarch("01"), 0, 100],
          [inMarch("10"), 1, 200],
        ],
        neighbour: [[inMarch("05"), 1, 1_000]],
      },
      ["0.00", "2.00", "2.00"],
    ],
    [
      "a neighbour one microsecond earlier stands before it",
      {
        held: [["2025-03-05T10:00:00.000002Z", 0, 200]],
        neighbour: [["2025-03-05T10:00:00.000001Z", 1, 1_000]],
      },
      ["10.00", "0.00", "10.00"],
    ],
  ])(
    "the balance of a row is its drill down: %s",
    async (_, moves, expected) => {
      const { session, movement } = await tenant()
      const goods = [await newGood(), await newGood()]
      const [held, neighbour] = [randomUUID(), randomUUID()]
      const of = (document: string, list: [string, number, number][]) =>
        list.map(([at, good, cents]) =>
          movement({ document, at, good: goods[good]!, cents })
        )
      await seedMovements(env.owner, [
        ...of(held, moves.held),
        ...of(neighbour, moves.neighbour),
      ])
      const result = await run(
        session,
        settingsOf({
          period: OPEN,
          groups: ["good"],
          measures: ["opening", "receipt", "closing"],
          where: documentFilter("Intake", held),
        })
      )
      const row = rowsOf(result).find((one) => keyOf(one)[0] === goods[1])!
      expect(cellsOf(row)).toEqual(expected)
      expect(await drilled(session, result, row, { field: "region" })).toEqual(
        expected
      )
    }
  )

  // Відоме обмеження: у рядку «товар → документ» місце документа — за рухами
  // товару, а його розшифровка — звіт за документом, де він стоїть за всіма.
  it("a row of a document in a group stands by the movements of the group, its drill down by all of them", async () => {
    const { session, movement } = await tenant()
    const goods = [await newGood(), await newGood()]
    const document = randomUUID()
    await seedMovements(env.owner, [
      movement({ document, at: inMarch("05"), good: goods[1]!, cents: 200 }),
      movement({ document, at: inMarch("10"), good: goods[0]!, cents: 300 }),
      movement({ at: inMarch("07"), good: goods[0]!, cents: 1_000 }),
    ])
    const result = await run(
      session,
      settingsOf({
        period: OPEN,
        groups: ["good", "recorder"],
        measures: ["opening", "receipt", "closing"],
      })
    )
    const row = rowsOf(result).find(
      (one) => keyOf(one).join() === [goods[0], document].join()
    )!
    expect(cellsOf(row)).toEqual(["10.00", "3.00", "13.00"])
    expect(await drilled(session, result, row, { field: "region" })).toEqual([
      "0.00",
      "3.00",
      "3.00",
    ])
  })

  // Мутація: межі відрізка не дійшли до читання моменту.
  it("a cell of a period is its drill down when the document has one moment, also at the edge of a month", async () => {
    const { session, movement } = await tenant()
    const goods = [await newGood(), await newGood()]
    const document = randomUUID()
    // За поясом проєкту — перше березня.
    const edge = "2025-02-28T22:30:00.000Z"
    await seedMovements(env.owner, [
      movement({ document, at: edge, good: goods[0]!, cents: 200 }),
      movement({ document, at: edge, good: goods[1]!, cents: 300 }),
      movement({
        at: "2025-02-28T21:30:00.000Z",
        good: goods[0]!,
        cents: 1_000,
      }),
      movement({ at: inMarch("20"), good: goods[0]!, cents: 5_000 }),
    ])
    const measures = ["opening", "receipt", "closing"] as const
    const cut: string[] = []
    for (const [groups, cols] of [
      [["good", "month"], undefined],
      [["month"], undefined],
      [["good"], ["month"]],
    ] as const) {
      const result = await run(
        session,
        settingsOf({
          period: OPEN,
          groups: [...groups],
          ...(cols === undefined ? {} : { cols: [...cols] }),
          measures,
          where: documentFilter("Intake", document),
        })
      )
      for (const row of rowsOf(result))
        for (const [i, { path }] of columnsOf(result).entries()) {
          if (i % measures.length > 0) continue
          const key = [...row.key, ...path]
          const cells = cellsOf(row).slice(i, i + measures.length)
          if (cells[0]!.startsWith("?")) continue
          expect(
            await drilled(session, result, { key }, { field: "region" })
          ).toEqual(cells)
          if (key.some(({ step }) => step !== undefined))
            cut.push([...valuesOf(key), ...cells].join(" "))
        }
    }
    const [first, second] = goods as [string, string]
    expect(cut.sort()).toEqual(
      [
        ...[0, 1].flatMap(() => [
          `${first} 2025-03-01 10.00 2.00 12.00`,
          `${second} 2025-03-01 0.00 3.00 3.00`,
        ]),
        "2025-03-01 10.00 5.00 15.00",
      ].sort()
    )
  })

  // Мутації: момент без звуження за скоупом; читання ширшою роллю.
  it("the moment is of the movements the reader and the report have, not of the hidden ones", async () => {
    const { org: own, session: whole, movement } = await tenant()
    const [closed, open] = [await newRegion(own), await newRegion(own)]
    const reader = await member([own], [USER_ROLE_ID, REGION_READER_ROLE_ID])
    await env.owner.query(
      "INSERT INTO public.member_region (org_id, member_id, region_id) VALUES ($1, $2, $3)",
      [own, reader.member, open]
    )
    const [document, hidden] = [randomUUID(), randomUUID()]
    await seedMovements(env.owner, [
      movement({ document, at: inMarch("01"), region: closed, cents: 100 }),
      movement({ document, at: inMarch("10"), region: open, cents: 200 }),
      movement({ at: inMarch("05"), region: open, cents: 1_000 }),
      movement({ document: hidden, at: inMarch("20"), region: closed }),
    ])
    const totalOf = async (session: SessionClaims, id: string) =>
      (
        await table(session, {
          period: OPEN,
          groups: [],
          measures: ["opening", "receipt", "closing"],
          where: documentFilter("Intake", id),
        })
      )[0]!.slice(1)
    expect(await totalOf(whole, document)).toEqual(["0.00", "3.00", "3.00"])
    expect(await totalOf(reader.session, document)).toEqual([
      "10.00",
      "2.00",
      "12.00",
    ])
    expect(await totalOf(whole, hidden)).toEqual(["13.00", "1.00", "14.00"])
    const none = ["?notApplicable", "0.00", "?notApplicable"]
    expect(await totalOf(reader.session, hidden)).toEqual(none)

    // Скоуп, який людина читає без `use`: рух відкриває RLS, ховає — звуження.
    const { document: apart, kind } = unused.find((m) => m.active)!
    await env.owner.query("BEGIN")
    try {
      await asRole(env.owner, "user", sessions.full)
      const { rows } = await env.owner.query(
        "SELECT 1 FROM public.flow WHERE recorder_id = $1",
        [apart]
      )
      expect(rows.length).toBeGreaterThan(0)
    } finally {
      await env.owner.query("ROLLBACK")
    }
    const [total] = await table(sessions.full, {
      period: OPEN,
      groups: [],
      measures: ["opening", "receipt", "closing"],
      where: documentFilter(kind, apart),
    })
    expect(total!.slice(1)).toEqual(none)
  })

  // Рядок показує залишок лише тоді, коли рядки під ним складаються в нього:
  // товар, якого документ не торкався, під місяцем і документом не стоїть.
  it.each(["month", "recorder"])(
    "a level by %s over goods has no balance, the goods and the total have",
    async (outer) => {
      const { session, movement } = await tenant()
      const [a, b] = [await newGood(), await newGood()]
      const held = movement({ at: at("03"), good: a, cents: 500 })
      await seedMovements(env.owner, [
        movement({ at: at("01"), good: a, cents: 500 }),
        movement({ at: at("01"), good: b, cents: 1000 }),
        held,
      ])
      const key = outer === "month" ? "2025-02-01" : held.document
      const none = "?notApplicable"
      expect(
        await table(session, {
          period: FEBRUARY,
          groups: [outer, "good"],
          measures: ["opening", "receipt", "closing", "delta"],
          where: documentFilter("Intake", held.document),
        })
      ).toEqual([
        ["", "15.00", "5.00", "20.00", "5.00"],
        [key, none, "5.00", none, none],
        [`${key}/${a}`, "5.00", "5.00", "10.00", "5.00"],
      ])
    }
  )

  it("a dimension may have any physical name", async () => {
    const { document, kind } = full.find((m) => m.active && m.batch !== null)!
    const [total, ...rows] = await table(sessions.full, {
      period: OPEN,
      groups: ["batch"],
      measures: ["closing"],
      where: documentFilter(kind, document),
    })
    expect(rows.length).toBeGreaterThan(1)
    const cents = (text: string) => Math.round(Number(text) * 100)
    expect(rows.reduce((sum, [, cell]) => sum + cents(cell!), 0)).toBe(
      cents(total![1]!)
    )
  })
})

// Регістр залишків цього шляху не проходить: колонка обороту в нього інша.
it("a register of turnovers: months and documents equal the movements and their drill down", async () => {
  const { session, movement } = await tenant()
  const goods = [await newGood(), await newGood()]
  const [first, second] = [randomUUID(), randomUUID()]
  const movements = [
    [first, "2025-01-20", 0, 100],
    [first, "2025-02-05", 1, 200],
    [second, "2025-01-10", 1, 400],
    [second, "2025-02-20", 0, 800],
    [second, "2025-04-01", 0, 1600],
  ].map(([document, day, good, cents]) =>
    movement({
      document: document as string,
      kind: document === first ? "Intake" : "WriteOff",
      at: `${day}T10:00:00.000Z`,
      good: goods[good as number]!,
      cents: cents as number,
    })
  )
  await seedMovements(env.owner, movements, "issued")
  const groups = ["month", "recorder"].map(groupOf)
  const result = await run(
    session,
    {
      variant: report(ISSUED_REPORT_ID).variants[0]!.id,
      period: OPEN,
      parts: [
        {
          rows: branchOf(["month", "recorder"], ISSUED_REPORT_ID),
        },
      ],
      measures: [measureId("turnover", ISSUED_REPORT_ID)],
    },
    ISSUED_REPORT_ID
  )
  expect(plain(result)).toEqual(
    expectedTable(expectedRows(movements, groups, OPEN, false), ["receipt"])
  )
  expect(rowsOf(result)).toHaveLength(9)
  for (const row of rowsOf(result))
    expect(await drilled(session, result, row, { field: "good" })).toEqual(
      cellsOf(row)
    )
})

describe("periods without movements", () => {
  const YEAR: Dates = { from: "2025-01-01", to: "2025-08-31" }
  const months = (...of: number[]) => of.map((month) => `2025-0${month}-01`)

  it("a balance stands in every period until it is zero, its parent stays with it", async () => {
    const { org: own, session, movement } = await tenant()
    const goods = {
      plus: await newGood(),
      minus: await newGood(),
      june: await newGood(),
      march: await newGood(),
      hole: await newGood(),
    }
    const [region] = [await newRegion(own)]
    const at = (month: string) => `2025-${month}-10T10:00:00.000Z`
    await seedMovements(env.owner, [
      // Залишок до відрізка: +5 і −5, а разом нуль.
      movement({
        at: "2024-12-10T10:00:00.000Z",
        good: goods.plus,
        cents: 500,
      }),
      movement({
        at: "2024-12-10T10:00:00.000Z",
        good: goods.minus,
        cents: 500,
        type: "Expense",
      }),
      movement({ at: at("06"), good: goods.june, cents: 700 }),
      movement({ at: at("02"), good: goods.march, cents: 300 }),
      movement({
        at: at("03"),
        good: goods.march,
        cents: 300,
        type: "Expense",
      }),
      movement({ at: at("02"), good: goods.hole, region, cents: 200 }),
      movement({
        at: at("05"),
        good: goods.hole,
        region,
        cents: 200,
        type: "Expense",
      }),
    ])
    const measures = ["closing"] as const
    const rows = await table(session, {
      period: YEAR,
      groups: ["month", "good"],
      measures,
    })
    const shownIn = (good: string) =>
      rows.flatMap(([key]) => {
        const [month, id] = key!.split("/")
        return id === good ? [month] : []
      })
    expect(shownIn(goods.plus)).toEqual(months(1, 2, 3, 4, 5, 6, 7, 8))
    expect(shownIn(goods.minus)).toEqual(months(1, 2, 3, 4, 5, 6, 7, 8))
    expect(shownIn(goods.june)).toEqual(months(6, 7, 8))
    expect(shownIn(goods.march)).toEqual(months(2, 3))
    expect(shownIn(goods.hole)).toEqual(months(2, 3, 4, 5))
    // Батько з дітьми +5 і −5 — нуль, але стоїть.
    expect(rows.find(([key]) => key === "2025-01-01")).toEqual([
      "2025-01-01",
      "0.00",
    ])
    expect(rows.find(([key]) => key === `2025-04-01/${goods.hole}`)).toEqual([
      `2025-04-01/${goods.hole}`,
      "2.00",
    ])
    // Під місяцем груп немає: рядок є лише там, де був рух, а залишок — той
    // самий, що був би із сіткою.
    const alone = await table(session, {
      period: YEAR,
      groups: ["month"],
      measures,
    })
    expect(alone).toEqual([
      ["", "7.00"],
      ["2025-02-01", "5.00"],
      ["2025-03-01", "2.00"],
      ["2025-05-01", "0.00"],
      ["2025-06-01", "7.00"],
    ])
    // Під місяцем документ із товарами: рядки місяців ті самі, і їхній
    // залишок наростає за місяцями, а не за документами.
    const documents = await table(session, {
      period: YEAR,
      groups: ["month", "recorder", "good"],
      measures,
    })
    expect(documents.filter(([key]) => !key!.includes("/"))).toEqual(alone)
    // Кожен крок — свого розміру.
    for (const [step, to, starts] of [
      [
        "quarter",
        "2025-12-31",
        ["2025-01-01", "2025-04-01", "2025-07-01", "2025-10-01"],
      ],
      ["year", "2027-06-30", ["2025-01-01", "2026-01-01", "2027-01-01"]],
    ] as const) {
      const found = await table(session, {
        period: { from: "2025-01-01", to },
        groups: [step, "good"],
        measures,
      })
      expect(found.filter(([key]) => key!.length === 10)).toEqual(
        starts.map((start) => [
          start,
          start === "2025-01-01" && step === "quarter" ? "2.00" : "7.00",
        ])
      )
    }
    // Самі обороти рядків без рухів не мають.
    const turnovers = await table(session, {
      period: YEAR,
      groups: ["month", "good"],
      measures: ["receipt"],
    })
    expect(
      turnovers.map(([key]) => key).filter((key) => !key!.includes("/"))
    ).toEqual(["", ...months(2, 3, 5, 6)])
    // Відкритий кінець — останній період із рухами.
    const open = await table(session, {
      period: { from: "2025-01-01", to: null },
      groups: ["month", "good"],
      measures,
    })
    expect(
      open.map(([key]) => key).filter((key) => !key!.includes("/"))
    ).toEqual(["", ...months(1, 2, 3, 4, 5, 6)])
  })

  it("a period with no group below it but time has a row only where something moved", async () => {
    const { session, movement } = await tenant()
    const [moved, still, zero] = [
      await newGood(),
      await newGood(),
      await newGood(),
    ]
    const at = (day: string) => `${day}T10:00:00.000Z`
    const document = randomUUID()
    await seedMovements(env.owner, [
      movement({ at: at("2024-12-10"), good: moved, cents: 1000 }),
      movement({ at: at("2024-12-10"), good: still, cents: 500 }),
      movement({ at: at("2024-12-10"), good: zero, cents: 100 }),
      movement({
        at: at("2024-12-11"),
        good: zero,
        cents: 100,
        type: "Expense",
      }),
      movement({ at: at("2025-01-03"), document, good: moved, cents: 200 }),
      // Рух лише ресурсу, якого звіт не показує.
      movement({ at: at("2025-01-07"), good: moved, cents: 0, units: 2 }),
      movement({
        at: at("2025-03-05"),
        good: moved,
        cents: 700,
        type: "Expense",
      }),
    ])
    const rows = (...groups: string[]) =>
      table(session, {
        period: { from: "2025-01-01", to: "2025-03-31" },
        groups,
        measures: ["opening", "closing"],
      })
    const goodDays = await rows("good", "day")
    const total = ["", "15.00", "10.00"]
    // Товар із залишком без рухів має рядок, хоч днів під ним немає.
    expect(new Set(goodDays.map(([key]) => key))).toEqual(
      new Set([
        "",
        still,
        moved,
        ...["2025-01-03", "2025-01-07", "2025-03-05"].map(
          (day) => `${moved}/${day}`
        ),
      ])
    )
    expect(goodDays).toEqual(
      expect.arrayContaining([
        total,
        [still, "5.00", "5.00"],
        [moved, "10.00", "5.00"],
        [`${moved}/2025-01-03`, "10.00", "12.00"],
        [`${moved}/2025-01-07`, "12.00", "12.00"],
        [`${moved}/2025-03-05`, "12.00", "5.00"],
      ])
    )
    expect(await rows("year", "month")).toEqual([
      total,
      ["2025-01-01", "15.00", "10.00"],
      ["2025-01-01/2025-01-01", "15.00", "17.00"],
      ["2025-01-01/2025-03-01", "17.00", "10.00"],
    ])
    const levels = async (length: number, ...groups: string[]) =>
      (await rows(...groups)).flatMap(([key]) =>
        key !== "" && key!.split("/").length === length ? [key] : []
      )
    expect(await levels(1, "month", "recorder")).toEqual(months(1, 3))
    // Під документом сітки немає, тож і місяців без рухів над ним.
    expect(await levels(1, "month", "recorder", "good")).toEqual(months(1, 3))
    // Товар стоїть у кожному місяці, де має залишок, а день — лише з рухом.
    expect(await levels(1, "month", "good", "day")).toEqual(months(1, 2, 3))
    expect(new Set(await levels(2, "month", "good", "day"))).toEqual(
      new Set(
        months(1, 2, 3).flatMap((month) => [
          `${month}/${moved}`,
          `${month}/${still}`,
        ])
      )
    )
    expect(await levels(3, "month", "good", "day")).toEqual([
      `2025-01-01/${moved}/2025-01-03`,
      `2025-01-01/${moved}/2025-01-07`,
      `2025-03-01/${moved}/2025-03-05`,
    ])
  })

  it("a row stands while any resource has a balance, shown or not", async () => {
    const { session, movement } = await tenant()
    await seedMovements(env.owner, [
      movement({ at: "2025-01-10T10:00:00.000Z", cents: 500, units: 3 }),
      movement({
        at: "2025-02-10T10:00:00.000Z",
        cents: 500,
        units: 1,
        type: "Expense",
      }),
    ])
    const at = {
      period: { from: "2025-01-01", to: "2025-04-30" },
      groups: ["month", "good"],
    }
    const keys = async (measures: readonly MeasureName[]) =>
      (await table(session, { ...at, measures }))
        .map(([key]) => key)
        .filter((key) => !key!.includes("/"))
    // Перелік рядків не залежить від того, які показники показано.
    for (const measures of [["closing"], ["closing", "unitsClosing"]] as const)
      expect(await keys(measures)).toEqual(["", ...months(1, 2, 3, 4)])
  })
})

describe("the order of documents", () => {
  const MARCH: Dates = { from: "2025-03-12", to: "2025-03-12" }

  // Мутації: мітка без `COLLATE "C"`; схований документ — за `id`.
  it("documents of one moment stand by the label and the id, a hidden one in its place", async () => {
    const at = "2025-03-12T08:00:00.000Z"
    const same = [
      ...new Set(
        full
          .filter((m) => m.at === at)
          .map((m) => `${KINDS[m.kind]} ${m.document}`)
      ),
    ].sort()
    expect(same).toHaveLength(4)
    // Мітка з великої літери — перша, хоч за абеткою вона друга.
    expect(same[0]!.startsWith(KINDS.WriteOff)).toBe(true)
    const { session } = await member(
      [org],
      [USER_ROLE_ID, READER_ROLE_ID, INTAKE_READER_ROLE_ID]
    )
    const query = { period: MARCH, groups: ["recorder"] }
    const result = await run(session, settingsOf(query))
    const documents = expectedRows(full, [groupOf("recorder")], MARCH, true)
    const ids = documents.slice(1).map(({ key }) => key[0]!)
    expect(ids).toEqual(
      expect.arrayContaining(same.map((d) => d.split(" ")[1]!))
    )
    expect(plain(result)).toEqual(expectedTable(documents))
    const types = rowsOf(result)
      .slice(1)
      .map(({ key }) => key[0]!.value.type)
    expect(new Set(types)).toEqual(new Set(["ref", "hiddenRef"]))

    // За спаданням — ті самі числа у зворотному порядку: залишок лишається
    // хронологічним.
    const descending = await table(session, {
      ...query,
      order: [{ by: fieldId("recorder"), direction: "desc" }],
    })
    const [total, ...rest] = expectedTable(documents)
    expect(descending).toEqual([total, ...rest.reverse()])
  })

  // Найраніший рух документа в рядку, де всі міри нуль: рядка немає, а місце
  // документа в часі — за ним. Мутація: нульові рядки не дають моменту.
  it.each<[string, { region: 0 | 1; cents: number }[]]>([
    [
      "different keys of the register",
      [
        { region: 0, cents: 500 },
        { region: 1, cents: -500 },
      ],
    ],
    [
      "one key and one day",
      [
        { region: 0, cents: 500 },
        { region: 0, cents: -500 },
      ],
    ],
  ])(
    "a document stands by its earliest movement, also when it comes to zero: %s",
    async (_, first) => {
      const { org: own, session, movement } = await tenant()
      const regions = [await newRegion(own), await newRegion(own)]
      const good = await newGood()
      const [held, neighbour] = [randomUUID(), randomUUID()]
      const at = (day: string) => `2025-02-${day}T10:00:00.000Z`
      await seedMovements(env.owner, [
        ...first.map(({ region, ...change }) =>
          movement({
            at: at("01"),
            document: held,
            good,
            region: regions[region]!,
            units: 0,
            ...change,
          })
        ),
        movement({ at: at("02"), document: neighbour, good, cents: 700 }),
        movement({ at: at("03"), document: held, good, cents: 1000 }),
      ])
      const query = {
        period: { from: "2025-02-01", to: "2025-02-28" },
        measures: ["opening", "receipt", "closing"] as const,
      }
      const groupsOf = [["recorder"], ["recorder", "day"], ["recorder", "good"]]
      const documents = (rows: string[][]) =>
        rows.filter(([key]) => key!.length === held.length)
      const cells = {
        [held]: ["0.00", "10.00", "10.00"],
        [neighbour]: ["10.00", "7.00", "17.00"],
      }
      const turnovers: unknown[] = []
      const balances: unknown[] = []
      for (const groups of groupsOf) {
        balances.push(
          documents(await table(session, { ...query, groups })).map(
            ([key, ...row]) =>
              row.includes("?notApplicable") ? [key] : [key, ...row]
          )
        )
        turnovers.push(
          documents(
            await table(session, { ...query, groups, measures: ["receipt"] })
          ).map(([key]) => key)
        )
      }
      const drilled = await table(session, {
        ...query,
        groups: ["day"],
        where: documentFilter("Intake", held),
      })
      const expected = [
        [held, ...cells[held]!],
        [neighbour, ...cells[neighbour]!],
      ]
      expect({ balances, turnovers, drilled: drilled[0] }).toEqual({
        balances: [expected, expected, [[held], [neighbour]]],
        turnovers: groupsOf.map(() => [held, neighbour]),
        drilled: ["", ...cells[held]!],
      })
    }
  )

  it("the order by a measure keeps the time among equal rows, and periods go down by the date", async () => {
    const { session, movement } = await tenant()
    const at = (day: string) => `2025-03-${day}T10:00:00.000Z`
    const moves = [
      movement({ at: at("03"), cents: 100 }),
      movement({ at: at("01"), cents: 100 }),
      movement({ at: at("02"), cents: 300 }),
    ]
    await seedMovements(env.owner, moves)
    const [third, first, second] = moves.map((m) => m.document)
    const keys = async (groups: string[], by: string) =>
      (
        await table(session, {
          period: OPEN,
          groups,
          measures: ["receipt"],
          order: [{ by, direction: "desc" }],
        })
      ).map(([key]) => key)
    expect(await keys(["recorder"], measureId("receipt"))).toEqual([
      "",
      second,
      first,
      third,
    ])
    expect(await keys(["day"], fieldId("period"))).toEqual([
      "",
      "2025-03-03",
      "2025-03-02",
      "2025-03-01",
    ])
  })
})

describe("the bound of rows", () => {
  const refusal = {
    code: "command.invalid",
    reason: "too-many-groups",
    path: "settings.parts.0.rows",
    pathKind: "structural",
    object: { kind: "Report", name: "FlowReport" },
  }
  /** `count` пачок із залишком від грудня 2024; кожна — рядок у кожному дні. */
  const batches = (of: string, count: number) =>
    committed(env.owner, async () => {
      const document = await insertRow(env.owner, "intake", {
        org_id: of,
        date: "2024-12-01T00:00:00Z",
        posted: "true",
      })
      await env.owner.query(
        `INSERT INTO public.flow (org_id, period, recorder_type, recorder_id, line_number, active, movement_type, reach, amount, units)
         SELECT $1::uuid, '2024-12-10T10:00:00Z', $3, $2::uuid, n, true, 'Receipt', n, 1, 0
           FROM generate_series(1, $4::int) n`,
        [of, document, KINDS.Intake, count]
      )
    })

  // Мутація: межа рахує й рядки, що у відповідь не йдуть.
  it("10 000 shown rows are a result, one more is refused", async () => {
    const { org: own, session } = await tenant()
    await batches(own, 1111)
    // Підсумок, 9 днів і 9 × 1110 рядків пачок — разом рівно 10 000.
    const query: Query = {
      period: { from: "2025-01-01", to: "2025-01-09" },
      groups: ["day", "batch"],
      measures: ["closing"],
      where: { attribute: fieldId("batch"), op: "lte", value: 1110 },
    }
    const rows = await table(session, query)
    expect(rows).toHaveLength(10_000)
    expect(rows[0]).toEqual(["", "1110.00"])
    expect(rows.at(-1)).toEqual(["2025-01-09/1110", "1.00"])
    // Межа одна на всі частини: ще один підсумок уже понад неї.
    const [part] = settingsOf(query).parts
    expect(
      await commandRefusal(
        run(session, {
          ...settingsOf(query),
          parts: [part!, { rows: [] }],
        })
      )
    ).toEqual({ ...refusal, path: "settings.parts.1.rows" })
    expect(
      await commandRefusal(
        run(session, settingsOf({ ...query, where: undefined }))
      )
    ).toEqual(refusal)
    await seedMovements(env.owner, [
      {
        org: own,
        kind: "Intake",
        document: randomUUID(),
        at: "2025-01-09T10:00:00.000Z",
        type: "Receipt",
        region: null,
        good: null,
        batch: 0,
        cents: 100,
        units: 0,
        active: true,
      },
    ])
    expect(await commandRefusal(run(session, settingsOf(query)))).toEqual(
      refusal
    )
  })

  it("keys by periods are unfolded only up to the bound", async () => {
    const { org: own, session } = await tenant()
    await batches(own, 3000)
    // Той самий оператор у тій самій транзакції, тож і з тими самими правами.
    const plans: string[] = []
    const inner = fromPgPool(env.direct)
    const explained = await runtime(env, {
      connect: async () => {
        const client = await inner.connect()
        return {
          release: (destroy) => client.release(destroy),
          query: async (text, params) => {
            if (text.includes("GROUPING SETS")) {
              const { rows } = await client.query(
                `EXPLAIN (ANALYZE, FORMAT JSON) ${text}`,
                params
              )
              // План порт віддає текстом, як і кожен json.
              plans.push(String(rows[0]!["QUERY PLAN"]))
            }
            return client.query(text, params)
          },
        }
      },
    })
    expect(
      await commandRefusal(
        run(
          session,
          settingsOf({
            // 3 000 пачок × 365 днів.
            period: { from: "2025-01-01", to: "2025-12-31" },
            groups: ["day", "batch"],
            measures: ["closing"],
          }),
          REPORT_ID,
          explained
        )
      )
    ).toEqual(refusal)
    expect(plans).toHaveLength(1)
    const unfolded: number[] = []
    JSON.parse(plans[0]!, (_, node: unknown) => {
      if (
        typeof node === "object" &&
        node !== null &&
        "Node Type" in node &&
        node["Node Type"] === "ProjectSet"
      )
        unfolded.push(Number((node as Record<string, unknown>)["Actual Rows"]))
      return node
    })
    // Решта таких вузлів — функції прав у політиках, по рядку чи два.
    expect(Math.max(...unfolded)).toBe(10_001)
  })

  // Мутація: пари року розгорнуто за днями, 365 на кожну, і межа їх відтинає.
  it("a pair of an older period of rows is one pair, however many days it has", async () => {
    const { org: own, session, movement } = await tenant()
    await batches(own, 50)
    const document = randomUUID()
    await seedMovements(
      env.owner,
      Array.from({ length: 50 }, (_, i) =>
        movement({
          document,
          at: "2025-06-10T10:00:00.000Z",
          batch: i + 1,
          cents: 100,
        })
      )
    )
    const rows = await table(session, {
      period: { from: "2025-01-01", to: "2025-12-31" },
      groups: ["batch", "year", "day"],
      cols: ["month"],
      measures: ["closing"],
    })
    const years = rows.filter(([key]) => key!.split("/").length === 2)
    expect(years).toHaveLength(50)
    // Разом, п'ять місяців до руху й сім від нього.
    for (const [, ...cells] of years)
      expect(cells).toEqual([
        "2.00",
        ...Array<string>(5).fill("1.00"),
        ...Array<string>(7).fill("2.00"),
      ])
  })

  // Мутації: межа й на рядках сусідніх документів; межа на рядках початку, з
  // яких у відповідь іде лише підсумок.
  it("one document among more than 10 000 neighbour rows is a result", async () => {
    const { org: own, session, movement } = await tenant()
    await batches(own, 10_005)
    const held = movement({
      at: "2025-01-05T10:00:00.000Z",
      batch: 1,
      cents: 300,
    })
    await seedMovements(env.owner, [held])
    // Сусід — і у відрізку, і до нього.
    for (const from of ["2024-12-01", "2025-01-01"])
      expect(
        await table(session, {
          period: { from, to: "2025-01-31" },
          groups: ["good", "month", "batch"],
          measures: ["opening", "receipt", "closing"],
          where: documentFilter("Intake", held.document),
        })
      ).toEqual([
        ["", "10005.00", "3.00", "10008.00"],
        ["∅", "10005.00", "3.00", "10008.00"],
        ["∅/2025-01-01", "?notApplicable", "3.00", "?notApplicable"],
        ["∅/2025-01-01/1", "1.00", "3.00", "4.00"],
      ])
  })
})

describe("the rows are folded once, the balance is counted from the end", () => {
  const DIMENSIONS = {
    region: "region_id",
    good: "opening_0",
    batch: "reach",
  } as const
  const AMOUNTS = [
    ["opening", "amount_opening"],
    ["receipt", "amount_receipt"],
    ["expense", "amount_expense"],
    ["closing", "amount_closing"],
    ["unitsIn", "units_receipt"],
    ["unitsClosing", "units_closing"],
  ] as const
  const BOUNDS: [string, Dates][] = [
    ["closed", MIDDLE],
    ["open", OPEN],
    ["no start", { from: null, to: MIDDLE.to }],
    ["no end", { from: MIDDLE.from, to: null }],
    ["the start after the end", { from: "2025-04-15", to: "2025-01-10" }],
  ]

  /**
   * Рядки звіту з функції зі згортанням, прочитаної під роллю читача: `month`
   * першою групою — та сама функція на відрізок кожного місяця.
   */
  async function functionRows(
    session: SessionClaims,
    groups: readonly string[],
    { from, to }: { from: string | null; to: string | null },
    amounts: readonly string[] = AMOUNTS.map(([, column]) => column)
  ): Promise<string[][]> {
    const byMonth = groups[0] === "month"
    const keys = groups.map((name) =>
      name === "month"
        ? "s.month::text"
        : `coalesce(t.${DIMENSIONS[name as keyof typeof DIMENSIONS]}::text, '∅')`
    )
    const spans = byMonth
      ? `(SELECT d::date AS month,
                 greatest($1::timestamptz, d AT TIME ZONE 'Europe/Kyiv') AS a,
                 least($2::timestamptz, (d + interval '1 month') AT TIME ZONE 'Europe/Kyiv' - interval '1 microsecond') AS b
            FROM generate_series(
                   date_trunc('month', $1::timestamptz AT TIME ZONE 'Europe/Kyiv'),
                   $2::timestamptz AT TIME ZONE 'Europe/Kyiv', interval '1 month') d)`
      : "(SELECT $1::timestamptz AS a, $2::timestamptz AS b)"
    const list = [...keys, ...amounts.map((c) => `sum(t.${c})::text`)]
    await env.owner.query("BEGIN")
    try {
      await asRole(env.owner, "user", session)
      const { rows } = await env.owner.query<{ row: string[] }>(
        `SELECT ARRAY[${list.join(", ")}] AS row
           FROM ${spans} s, LATERAL public.flow_balance_and_turnovers(s.a, s.b) t
          WHERE t.org_id = $3
          ${keys.length === 0 ? "" : `GROUP BY ${keys.join(", ")}`}`,
        [from, to, org]
      )
      return rows.map(({ row }) => [
        row.slice(0, keys.length).join("/"),
        ...row.slice(keys.length),
      ])
    } finally {
      await env.owner.query("ROLLBACK")
    }
  }

  // Еталон — чинні функції зі згортанням за повним ключем: рядки з самих нулів,
  // які вони дають на групах грубших за ключ, — єдина різниця.
  it.each(BOUNDS)(
    "%s bounds: every level equals the functions, but for the rows of zeros",
    async (name, period) => {
      const reports = [
        ["good"],
        ["region", "good"],
        ["good", "batch"],
        ["batch", "region", "good"],
        ...(name === "closed"
          ? [
              ["month", "good"],
              ["month", "good", "batch"],
            ]
          : []),
      ]
      const measures = AMOUNTS.map(([measure]) => measure)
      for (const reader of READERS)
        for (const groups of reports) {
          const result = await run(
            sessions[reader],
            settingsOf({ period, groups, measures })
          )
          const moments = result.applied.period
          const isZero = (row: readonly string[]) =>
            row.slice(1).every((cell) => Number(cell) === 0)
          const expected: string[][] = []
          for (let length = 0; length <= groups.length; length++)
            expected.push(
              ...(await functionRows(
                sessions[reader],
                groups.slice(0, length),
                moments
              ))
            )
          const kept = expected.filter(
            (row) =>
              row[0] === "" ||
              expected.some(
                (other) =>
                  !isZero(other) &&
                  (other[0] === row[0] || other[0]!.startsWith(`${row[0]}/`))
              )
          )
          const sorted = (rows: string[][]) =>
            [...rows].sort((a, b) => (a[0]! < b[0]! ? -1 : 1))
          expect(kept.length).toBeGreaterThan(groups.length)
          expect(sorted(plain(result)), groups.join()).toEqual(sorted(kept))
        }
    }
  )

  // Функція дає рядок і ключеві, де є лише залишок; звіт без показників
  // залишку його не читає, тож різниця — саме рядки без рухів.
  it.each<[string, Dates]>([
    // Короткі відрізки: у довгих кожен ключ засіву має рух.
    ["closed", { from: "2025-04-01", to: "2025-04-20" }],
    ["no end", { from: "2025-05-15", to: null }],
    ...BOUNDS.filter(([name]) => name !== "closed" && name !== "no end"),
  ])(
    "%s bounds: turnovers alone equal the functions, but for the rows without movements",
    async (_, period) => {
      let still = 0
      for (const reader of READERS)
        for (const groups of [
          ["good"],
          ["region", "good"],
          ["batch", "region", "good"],
        ]) {
          const result = await run(
            sessions[reader],
            settingsOf({
              period,
              groups,
              measures: ["receipt", "expense", "unitsIn"],
            })
          )
          const expected: string[][] = []
          for (let length = 0; length <= groups.length; length++)
            expected.push(
              ...(await functionRows(
                sessions[reader],
                groups.slice(0, length),
                result.applied.period,
                // Останньої звіт не показує, а рядок вона тримає.
                [
                  "amount_receipt",
                  "amount_expense",
                  "units_receipt",
                  "units_expense",
                ]
              ))
            )
          const moved = expected.filter((row) =>
            row.slice(1).some((cell) => Number(cell) !== 0)
          )
          const kept = expected.filter(
            ([key]) =>
              key === "" ||
              moved.some(
                ([other]) => other === key || other!.startsWith(`${key}/`)
              )
          )
          still += expected.length - kept.length
          const byKey = (rows: string[][]) =>
            new Map(rows.map(([key, ...cells]) => [key, cells]))
          // Порожній відрізок у функції — теж нулі масштабу ресурсу.
          expect(byKey(plain(result)), groups.join()).toEqual(
            byKey(kept.map((row) => row.slice(0, -1)))
          )
        }
      // Стан: ключі лише із залишком є там, де відрізок має початок.
      if (period.from !== null) expect(still).toBeGreaterThan(0)
    }
  )

  // Еталон відбору за документом — ті самі рухи, де документи перед ним стоять
  // до відрізка, а пізніших немає.
  it("a report held to one document equals the movements on every level", async () => {
    const reports = [
      ["good"],
      ["region", "good"],
      ["good", "region", "batch"],
      ["good", "month", "region"],
      ["good", "recorder"],
    ]
    for (const reader of READERS) {
      const inside = seen(reader).filter(
        (m) =>
          m.active && dayOf(m.at) >= MIDDLE.from! && dayOf(m.at) <= MIDDLE.to!
      )
      const placeOf = (document: string) => {
        const own = inside.filter((m) => m.document === document)
        const [first] = own.map(({ at }) => at).sort()
        return `${first} ${KINDS[own[0]!.kind]} ${document}`
      }
      const documents = [...new Set(inside.map((m) => m.document))]
      expect(documents.length).toBeGreaterThan(10)
      const before = seen(reader).filter((m) => dayOf(m.at) < MIDDLE.from!)
      const work = documents.slice(0, 12).map((document) => async () => {
        const own = inside.find((m) => m.document === document)!
        const moved = [
          ...before,
          ...inside.flatMap((m) =>
            m.document === document
              ? [m]
              : placeOf(m.document) < placeOf(document)
                ? [{ ...m, at: "2024-01-01T10:00:00.000Z" }]
                : []
          ),
        ]
        for (const groups of reports)
          expect(
            await table(sessions[reader], {
              period: MIDDLE,
              groups,
              where: documentFilter(own.kind, document),
            }),
            `${reader}: ${groups.join()}`
          ).toEqual(
            expectedTable(
              expectedRows(moved, groups.map(groupOf), MIDDLE, true, true)
            )
          )
      })
      await Promise.all(work.map((check) => check()))
    }
  })

  // Загальний план — найгірший: межі й відбори в ньому лише параметри.
  // Мутації: двійник замінено функцією зі згортанням; згортання за повним
  // ключем регістра.
  it("under a generic plan every branch of the twins has the condition of the report and of the reader, and nothing is folded by the whole key", async () => {
    const plans: string[] = []
    const inner = fromPgPool(env.direct)
    const explained = await runtime(env, {
      connect: async () => {
        const client = await inner.connect()
        return {
          release: (destroy) => client.release(destroy),
          query: async (text, params) => {
            if (text.includes("GROUPING SETS")) {
              const values = (params ?? []).map((value) =>
                value === null
                  ? "NULL"
                  : `'${String(value).replaceAll("'", "''")}'`
              )
              await client.query(
                "SET LOCAL plan_cache_mode = force_generic_plan",
                []
              )
              await client.query(`PREPARE report_plan AS ${text}`, [])
              const { rows } = await client.query(
                `EXPLAIN (FORMAT JSON) EXECUTE report_plan(${values.join(", ")})`,
                []
              )
              await client.query("DEALLOCATE report_plan", [])
              plans.push(String(rows[0]!["QUERY PLAN"]))
            }
            return client.query(text, params)
          },
        }
      },
    })
    const judge = (tables: string[], reader: RegExp, key: string) => {
      const plan: unknown = JSON.parse(plans.pop()!)
      const nodes = planNodes(plan)
      expect(nodes.map(({ type }) => type)).not.toContain("Function Scan")
      for (const table of tables) {
        const scans = scansOf(plan, table)
        expect(scans.length, table).toBeGreaterThan(0)
        for (const { conditions, filter } of scans) {
          const all = [...conditions, filter ?? ""].join("\n")
          expect(all, table).toMatch(/org_id = ANY \(\$\d+\)/)
          expect(all, table).toMatch(reader)
        }
      }
      const folded: string[] = []
      JSON.parse(JSON.stringify(plan), (name, value: unknown) => {
        if (name === "Group Key") folded.push(String(value))
        return value
      })
      expect(folded.length).toBeGreaterThan(0)
      expect(folded.filter((of) => of.includes(key))).toEqual([])
    }

    for (const groups of [["good"], ["month", "good"]]) {
      await run(
        sessions.narrow,
        settingsOf({ period: MIDDLE, groups }),
        REPORT_ID,
        explained
      )
      judge(
        ["flow", "flow_totals", "flow_turnovers_month"],
        /region_id = ANY \(\(InitPlan/,
        "reach"
      )
    }
    // Оборотний регістр без часу читає двійника `turnovers`.
    await run(
      sessions.narrow,
      issuedBy("good", MIDDLE),
      ISSUED_REPORT_ID,
      explained
    )
    judge(
      ["issued", "issued_turnovers_month"],
      /region_id = ANY \(\(InitPlan/,
      "region_id"
    )
  })
})

describe("which rows a report has", () => {
  const FEBRUARY: Dates = { from: "2025-02-01", to: "2025-02-28" }
  const BEFORE = "2025-01-10T10:00:00.000Z"
  const at = (day: string) => `2025-02-${day}T10:00:00.000Z`
  const keysOf = (rows: string[][]) => new Set(rows.map(([key]) => key))

  it("a row is gone only when every measure of every resource is zero, shown or not", async () => {
    const { org: own, session, movement } = await tenant()
    const regions = [await newRegion(own), await newRegion(own)] as const
    const [apart, turned, hidden, moved] = [
      await newGood(),
      await newGood(),
      await newGood(),
      await newGood(),
    ]
    const [plus, minus] = regions
    const expense = { type: "Expense" as const }
    await seedMovements(env.owner, [
      // Залишок +5 і −5 у двох регіонах, рухів у відрізку немає.
      movement({ at: BEFORE, good: apart, region: plus, cents: 500 }),
      movement({
        at: BEFORE,
        good: apart,
        region: minus,
        cents: 500,
        ...expense,
      }),
      // Прихід 5 і витрата 5.
      movement({ at: at("03"), good: turned, cents: 500 }),
      movement({ at: at("04"), good: turned, cents: 500, ...expense }),
      // Не нуль лише ресурс, якого звіт не показує.
      movement({ at: BEFORE, good: hidden, cents: 0, units: 3 }),
      movement({ at: at("05"), good: moved, cents: 700 }),
    ])
    const closing = { period: FEBRUARY, measures: ["closing"] as const }
    const goods = await table(session, { ...closing, groups: ["good"] })
    expect(new Map(goods.map(([key, cell]) => [key, cell]))).toEqual(
      new Map([
        ["", "7.00"],
        [turned, "0.00"],
        [hidden, "0.00"],
        [moved, "7.00"],
      ])
    )
    // Батько над показаними дітьми лишається, хоч у ньому самому нуль.
    const split = await table(session, {
      ...closing,
      groups: ["good", "region"],
    })
    expect(split.filter(([key]) => key!.startsWith(apart))).toEqual([
      [apart, "0.00"],
      ...[`${apart}/${plus}`, `${apart}/${minus}`]
        .sort()
        .map((key) => [key, key.endsWith(plus) ? "5.00" : "-5.00"]),
    ])
  })

  it("turnovers alone have the rows with movements, and the same totals as beside a balance", async () => {
    const { session, movement } = await tenant()
    const [still, moved] = [await newGood(), await newGood()]
    await seedMovements(env.owner, [
      movement({ at: BEFORE, good: still, cents: 500 }),
      movement({ at: at("03"), good: moved, cents: 700 }),
      movement({ at: at("04"), good: moved, cents: 200, type: "Expense" }),
    ])
    for (const groups of [["good"], ["good", "day"]]) {
      const query = { period: FEBRUARY, groups }
      const turnovers = await table(session, {
        ...query,
        measures: ["receipt", "expense"],
      })
      const balances = await table(session, {
        ...query,
        measures: ["receipt", "expense", "closing"],
      })
      expect(keysOf(turnovers)).not.toContain(still)
      expect(keysOf(turnovers)).toContain(moved)
      expect(keysOf(balances)).toContain(still)
      expect(turnovers[0]).toEqual(["", "7.00", "2.00"])
      expect(balances[0]).toEqual(["", "7.00", "2.00", "10.00"])
    }
  })

  it("a register of turnovers has no row where the turnover is zero", async () => {
    const { session, movement } = await tenant()
    const goods = [await newGood(), await newGood()]
    const [zero, own] = [randomUUID(), randomUUID()]
    await seedMovements(
      env.owner,
      [
        movement({ at: at("03"), document: zero, good: goods[0]!, cents: 500 }),
        movement({
          at: at("03"),
          document: zero,
          good: goods[1]!,
          cents: -500,
        }),
        movement({ at: at("04"), document: own, good: goods[0]!, cents: 300 }),
      ],
      "issued"
    )
    const rows = async (field: Field) =>
      plain(await run(session, issuedBy(field, FEBRUARY), ISSUED_REPORT_ID))
    expect(await rows("recorder")).toEqual([
      ["", "3.00"],
      [own, "3.00"],
    ])
    // Без часу — таблиця `turnovers`.
    expect(new Map((await rows("good")) as [string, string][])).toEqual(
      new Map([
        ["", "3.00"],
        [goods[0]!, "8.00"],
        [goods[1]!, "-5.00"],
      ])
    )
  })

  it("a register of turnovers: a reader of one region has only its movements, with time and without", async () => {
    const { org: own, session, movement } = await tenant()
    const regions = [await newRegion(own), await newRegion(own)]
    const region = await member([own], [USER_ROLE_ID, REGION_READER_ROLE_ID])
    await env.owner.query(
      "INSERT INTO public.member_region (org_id, member_id, region_id) VALUES ($1, $2, $3)",
      [own, region.member, regions[0]]
    )
    const good = await newGood()
    const document = randomUUID()
    // Цілий місяць — з оборотів, край — з рухів.
    await seedMovements(
      env.owner,
      ["2025-01-10T10:00:00.000Z", at("03")].flatMap((when) => [
        movement({ at: when, document, good, region: regions[0]!, cents: 300 }),
        movement({ at: when, document, good, region: regions[1]!, cents: 500 }),
      ]),
      "issued"
    )
    const period = { from: "2025-01-01", to: "2025-02-10" }
    for (const [reader, sum] of [
      [session, "16.00"],
      [region.session, "6.00"],
    ] as const)
      for (const [field, key] of [
        ["good", good],
        ["recorder", document],
      ] as const)
        expect(
          plain(await run(reader, issuedBy(field, period), ISSUED_REPORT_ID))
        ).toEqual([
          ["", sum],
          [key, sum],
        ])
  })

  it("held to a document: goods it did not touch have a row only with a balance of their own", async () => {
    const { org: own, session, movement } = await tenant()
    const regions = [await newRegion(own), await newRegion(own)]
    const [apart, touched] = [await newGood(), await newGood()]
    const held = movement({
      at: at("10"),
      good: touched,
      region: regions[0]!,
      cents: 700,
    })
    await seedMovements(env.owner, [
      movement({ at: at("01"), good: apart, region: regions[0]!, cents: 500 }),
      movement({
        at: at("01"),
        good: apart,
        region: regions[1]!,
        cents: 500,
        type: "Expense",
      }),
      held,
    ])
    const query = {
      period: FEBRUARY,
      measures: ["closing"] as const,
      where: documentFilter("Intake", held.document),
    }
    expect(
      await table(session, { ...query, groups: ["good", "month", "region"] })
    ).toEqual([
      ["", "7.00"],
      [touched, "7.00"],
      [`${touched}/2025-02-01`, "?notApplicable"],
      [`${touched}/2025-02-01/${regions[0]}`, "7.00"],
    ])
    // Регіони мають залишок, тож товар над ними є.
    expect(
      keysOf(await table(session, { ...query, groups: ["good", "region"] }))
    ).toContain(apart)
  })

  it("a document whose movements come to zero stands in the period: its balance is a number", async () => {
    const { session, movement } = await tenant()
    const good = await newGood()
    const document = randomUUID()
    await seedMovements(env.owner, [
      movement({ at: at("01"), good, cents: 500 }),
      movement({ at: at("02"), good, document, cents: 300 }),
      movement({ at: at("02"), good, document, cents: -300, units: -1 }),
      movement({ at: at("03"), good, cents: 900 }),
    ])
    const row = ["5.00", "0.00", "5.00"]
    expect(
      await table(session, {
        period: FEBRUARY,
        groups: ["good"],
        measures: ["opening", "receipt", "closing"],
        where: documentFilter("Intake", document),
      })
    ).toEqual([
      ["", ...row],
      [good, ...row],
    ])
  })
})
