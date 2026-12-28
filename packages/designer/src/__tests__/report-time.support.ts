import type pg from "pg"
import {
  PROJECT_FILE,
  ROLE_FILE,
  catalog,
  grant,
  objects,
  policyDomain,
  refAttribute,
  role,
  type Layer,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import { uuid } from "../../../simetra/src/compiler/__tests__/helpers"
import { principalsLayer } from "../../../simetra/test/db/rights-seed"
import { committed } from "./support/db"
import { heldTarget } from "./tenant-creation.support"

/**
 * Модель, засів і еталон DB-кейсів звіту, порізаного часом (спека звітів §5.4):
 * регістр залишків `Flow` з двома видами документів і скоуплений звіт над ним.
 * Окремо від моделі `report-numbers.support.ts`: другий вид документа зламав би
 * сталу фікстуру тих кейсів. Еталон рахує числа прямо з рухів: ні функцій
 * бази, ні коду рушія в ньому немає. Пояс проєкту — не UTC.
 */

const ref = (kind: string, name: string) => ({ kind, name })
const FLOW = ref("AccumulationRegister", "Flow")
/** Оборотний регістр: залишку й виду руху в ньому немає. */
const ISSUED = ref("AccumulationRegister", "Issued")

export const REPORT_ID = uuid(52_000)
export const ISSUED_REPORT_ID = uuid(52_060)
export const USER_ROLE_ID = uuid(52_001)
export const READER_ROLE_ID = uuid(52_002)
export const REGION_READER_ROLE_ID = uuid(52_003)
/** Бачить надходження, але не списання: списання для нього — `hiddenRef`. */
export const INTAKE_READER_ROLE_ID = uuid(52_004)

/**
 * Мітки двох видів документів. Під колляцією `C` велика літера стоїть перед
 * малою, а під мовною — навпаки, тож порядок міток каже, якою його рахували.
 */
export const KINDS = {
  Intake: "intake",
  WriteOff: "Write_off",
} as const
export type Kind = keyof typeof KINDS

const aggregate = (
  n: number,
  name: string,
  resource: string,
  value: string
) => ({ id: uuid(n), name, source: "flow", resource, value })

const report = {
  id: REPORT_ID,
  kind: "Report",
  name: "FlowReport",
  kindLabel: "flow_report",
  scope: "org",
  sources: [{ id: uuid(52_010), name: "flow", object: FLOW }],
  fields: [
    { id: uuid(52_011), name: "region", from: { flow: "region" } },
    { id: uuid(52_012), name: "good", from: { flow: "good" } },
    { id: uuid(52_013), name: "batch", from: { flow: "batch" } },
  ],
  measures: [
    aggregate(52_020, "opening", "amount", "opening"),
    aggregate(52_021, "receipt", "amount", "receipt"),
    aggregate(52_022, "expense", "amount", "expense"),
    aggregate(52_023, "closing", "amount", "closing"),
    aggregate(52_024, "unitsIn", "units", "receipt"),
    aggregate(52_025, "unitsClosing", "units", "closing"),
    { id: uuid(52_026), name: "delta", formula: "closing - opening" },
    {
      id: uuid(52_027),
      name: "price",
      formula: "closing / unitsIn",
      scale: 2,
    },
  ],
  variants: [
    {
      id: uuid(52_040),
      name: "main",
      period: { from: null, to: null },
      parts: [{ rows: [{ groups: [{ field: "region" }] }] }],
      measures: ["closing"],
    },
  ],
}

const issuedReport = {
  id: ISSUED_REPORT_ID,
  kind: "Report",
  name: "IssuedReport",
  kindLabel: "issued_report",
  scope: "org",
  sources: [{ id: uuid(52_061), name: "issued", object: ISSUED }],
  fields: [{ id: uuid(52_062), name: "good", from: { issued: "good" } }],
  measures: [
    {
      id: uuid(52_063),
      name: "turnover",
      source: "issued",
      resource: "amount",
      value: "turnover",
    },
  ],
  variants: [
    {
      id: uuid(52_064),
      name: "main",
      period: { from: null, to: null },
      parts: [{ rows: [{ groups: [{ field: "good" }] }] }],
      measures: ["turnover"],
    },
  ],
}

function flowLayer(): Layer {
  const registers = objects(
    ["AccumulationRegister", "Flow"],
    ["AccumulationRegister", "Issued"]
  )
  const orgRole = (id: string, name: string, grants: unknown[]) => ({
    [ROLE_FILE(name)]: role(id, name, { scopeKind: "org" }, { grants }),
  })
  const document = (n: number, name: Kind, physicalName: string) => ({
    [`documents/${name}/${name}.meta.json`]: {
      id: uuid(n),
      kind: "Document",
      name,
      physicalName,
      kindLabel: KINDS[name],
      scope: "org",
      numbering: { autonumber: false, numberType: "Number", numberLength: 9 },
      registerMovements: [FLOW, ISSUED],
      posting: {
        movements: [
          {
            register: FLOW,
            source: "document",
            movementType: "Receipt",
            fields: { amount: "1", units: "1" },
          },
          { register: ISSUED, source: "document", fields: { amount: "1" } },
        ],
      },
    },
  })
  return {
    [PROJECT_FILE]: { timezone: "Europe/Kyiv" },
    "catalogs/Good/Good.meta.json": catalog(uuid(52_050), "Good", "good", {
      scope: "none",
    }),
    "accumulation-registers/Flow/Flow.meta.json": {
      id: uuid(52_051),
      kind: "AccumulationRegister",
      name: "Flow",
      physicalName: "flow",
      kindLabel: "flow",
      scope: "org",
      registerType: "Balance",
      recorderTypes: [ref("Document", "Intake"), ref("Document", "WriteOff")],
      access: [{ attribute: "region", dimension: "region" }],
      dimensions: [
        refAttribute(52_052, "region", "region_id", ref("Catalog", "Region")),
        // Фізичне ім'я виміру дає застосунок: воно може бути й таким, яким
        // рушій зве свою колонку.
        refAttribute(52_053, "good", "opening_0", ref("Catalog", "Good")),
        {
          id: uuid(52_054),
          name: "batch",
          physicalName: "reach",
          type: "Integer",
        },
      ],
      resources: [
        {
          id: uuid(52_055),
          name: "amount",
          physicalName: "amount",
          type: "Numeric",
          precision: 12,
          scale: 2,
        },
        {
          id: uuid(52_056),
          name: "units",
          physicalName: "units",
          type: "Integer",
        },
      ],
    },
    "accumulation-registers/Issued/Issued.meta.json": {
      id: uuid(52_065),
      kind: "AccumulationRegister",
      name: "Issued",
      physicalName: "issued",
      kindLabel: "issued",
      scope: "org",
      registerType: "Turnover",
      recorderTypes: [ref("Document", "Intake"), ref("Document", "WriteOff")],
      access: [{ attribute: "region", dimension: "region" }],
      dimensions: [
        refAttribute(52_068, "region", "region_id", ref("Catalog", "Region")),
        refAttribute(52_066, "good", "good_id", ref("Catalog", "Good")),
      ],
      resources: [
        {
          id: uuid(52_067),
          name: "amount",
          physicalName: "amount",
          type: "Numeric",
          precision: 12,
          scale: 2,
        },
      ],
    },
    ...document(52_057, "Intake", "intake"),
    ...document(52_058, "WriteOff", "write_off"),
    "reports/FlowReport/FlowReport.meta.json": report,
    "reports/IssuedReport/IssuedReport.meta.json": issuedReport,
    ...orgRole(USER_ROLE_ID, "FlowUser", [
      grant(
        objects(["Report", "FlowReport"], ["Report", "IssuedReport"]),
        ["use"],
        "any"
      ),
    ]),
    ...orgRole(READER_ROLE_ID, "FlowReader", [
      grant(registers, ["read"], "any"),
    ]),
    ...orgRole(REGION_READER_ROLE_ID, "FlowRegionReader", [
      grant(registers, ["read"], { dimension: "region" }),
    ]),
    ...orgRole(INTAKE_READER_ROLE_ID, "FlowIntakeReader", [
      grant(objects(["Document", "Intake"]), ["read"], "any"),
    ]),
  }
}

export const heldFlowTarget = () =>
  heldTarget(
    () => policyDomain(flowLayer(), principalsLayer()),
    async () => ({})
  )

/** Рух: сума — у копійках, `at` — мить ISO в UTC. */
export interface Movement {
  org: string
  kind: Kind
  document: string
  at: string
  type: "Receipt" | "Expense"
  region: string | null
  good: string | null
  batch: number | null
  cents: number
  units: number
  active: boolean
}

/**
 * Рухи від власника, повз проведення; документи засіваються за потреби.
 * Оборотний регістр `issued` бере з руху лише регіон, товар і суму.
 */
export async function seedMovements(
  owner: pg.Client,
  movements: readonly Movement[],
  register: "flow" | "issued" = "flow"
): Promise<void> {
  const tables: Record<Kind, string> = {
    Intake: "intake",
    WriteOff: "write_off",
  }
  const rows = movements.map((m, i) => ({
    ...m,
    label: KINDS[m.kind],
    line:
      movements.slice(0, i).filter((o) => o.document === m.document).length + 1,
  }))
  await committed(owner, async () => {
    for (const kind of ["Intake", "WriteOff"] as const) {
      await owner.query(
        `INSERT INTO public.${tables[kind]} (id, org_id, date, posted)
         SELECT DISTINCT r.document, r.org, timestamptz '2025-01-01T00:00:00Z', true
           FROM jsonb_to_recordset($1::jsonb) r(document uuid, org uuid)
         ON CONFLICT (id) DO NOTHING`,
        [JSON.stringify(rows.filter((r) => r.kind === kind))]
      )
    }
    if (register === "issued") {
      await owner.query(
        `INSERT INTO public.issued (org_id, period, recorder_type, recorder_id, line_number, active, region_id, good_id, amount)
         SELECT r.org, r.at, r.label, r.document, r.line, r.active, r.region, r.good, r.cents / 100.0
           FROM jsonb_to_recordset($1::jsonb) r(org uuid, at timestamptz, label text, document uuid, line int, active bool, region uuid, good uuid, cents numeric)`,
        [JSON.stringify(rows)]
      )
      return
    }
    await owner.query(
      `INSERT INTO public.flow (org_id, period, recorder_type, recorder_id, line_number, active, movement_type, region_id, opening_0, reach, amount, units)
       SELECT r.org, r.at, r.label, r.document, r.line, r.active, r.type, r.region, r.good, r.batch, r.cents / 100.0, r.units
         FROM jsonb_to_recordset($1::jsonb) r(org uuid, at timestamptz, label text, document uuid, line int, active bool, type text, region uuid, good uuid, batch int, cents numeric, units int)`,
      [JSON.stringify(rows)]
    )
  })
}

/** Сталий генератор (mulberry32): той самий засів у кожному прогоні. */
export function generator(seed: number): (below: number) => number {
  let state = seed
  return (below) => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * below)
  }
}

// ——— Еталон ———

export type Step = "day" | "month" | "quarter" | "year"
export type Field = "region" | "good" | "batch" | "recorder" | "period"
export interface Group {
  field: Field
  step?: Step
}
export interface Dates {
  from: string | null
  to: string | null
}

const localDay = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Kyiv" })
/** День руху в поясі проєкту. */
export const dayOf = (at: string): string => localDay.format(new Date(at))

export function startOf(day: string, step: Step): string {
  const [year, month] = day.split("-") as [string, string]
  switch (step) {
    case "day":
      return day
    case "month":
      return `${year}-${month}-01`
    case "quarter": {
      const first = Math.floor((Number(month) - 1) / 3) * 3 + 1
      return `${year}-${String(first).padStart(2, "0")}-01`
    }
    case "year":
      return `${year}-01-01`
  }
}

/** Початок наступного кроку. */
function after(start: string, step: Step): string {
  const [year, month, day] = start.split("-").map(Number) as [
    number,
    number,
    number,
  ]
  const next =
    step === "day"
      ? new Date(Date.UTC(year, month - 1, day + 1))
      : new Date(
          Date.UTC(
            year,
            month - 1 + { month: 1, quarter: 3, year: 12 }[step],
            1
          )
        )
  return next.toISOString().slice(0, 10)
}

/** Порядок текстів побайтово. */
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

const net = (m: Movement) => (m.type === "Expense" ? -m.cents : m.cents)
const netUnits = (m: Movement) => (m.type === "Expense" ? -m.units : m.units)
const total = (of: readonly Movement[], value: (m: Movement) => number) =>
  of.reduce((sum, m) => sum + value(m), 0)

/** Значення групи в рядку, як його показує тест. */
export function valueOf({ field, step }: Group, m: Movement): string {
  switch (field) {
    case "period":
      return startOf(dayOf(m.at), step!)
    case "recorder":
      return m.document
    default:
      return m[field] === null ? "∅" : String(m[field])
  }
}

export const MEASURES = [
  "opening",
  "receipt",
  "expense",
  "closing",
  "unitsIn",
  "unitsClosing",
  "delta",
  "price",
] as const
export type MeasureName = (typeof MEASURES)[number]
/** Показники, що складаються із залишку. */
export const BALANCES: readonly MeasureName[] = [
  "opening",
  "closing",
  "unitsClosing",
  "delta",
  "price",
]

const money = (cents: number) =>
  `${cents < 0 ? "-" : ""}${Math.trunc(Math.abs(cents) / 100)}.${String(Math.abs(cents) % 100).padStart(2, "0")}`
/** Ціле ділення з округленням половини від нуля. */
const divided = (over: number, under: number) => {
  const sign = Math.sign(over) * Math.sign(under)
  const [a, b] = [Math.abs(over), Math.abs(under)]
  const value = Math.floor((2 * a + b) / (2 * b)) * sign
  return value === 0 ? 0 : value
}

export interface ExpectedRow {
  key: string[]
  cells: Record<MeasureName, string>
}

/**
 * Рядки звіту з рухів `movements`, які читач бачить і які пройшли відбір:
 * дерево, розкладене пласко, де брати за періодом і документом стоять у часі, а
 * решта — за текстом ключа. Залишок рядка — сума всього, що стоїть не пізніше
 * за нього серед рухів тих самих нечасових значень. Рядок є, коли в ньому не
 * нуль хоч одна міра будь-якого ресурсу або під ним є рядок; у рядку, глибшому
 * за сітку, судяться лише рухи. `held` — звіт за одним документом: сітки там
 * немає, а період над виміром складає не весь залишок.
 */
export function expectedRows(
  movements: readonly Movement[],
  groups: readonly Group[],
  { from, to }: Dates,
  balance: boolean,
  held = false
): ExpectedRow[] {
  const active = movements.filter((m) => m.active)
  const before = active.filter((m) => from !== null && dayOf(m.at) < from)
  const inside = active.filter(
    (m) =>
      (from === null || dayOf(m.at) >= from) &&
      (to === null || dayOf(m.at) <= to)
  )
  const timed = ({ field }: Group) => field === "period" || field === "recorder"
  const rows = new Map<string, ExpectedRow & { place: string; live: boolean }>()
  // Періоди без рухів, де залишок не нуль, — для груп до останньої нечасової,
  // що стоїть до документа.
  const at = groups.findIndex(({ field }) => field === "recorder")
  const outer = at === -1 ? groups : groups.slice(0, at)
  const grid = held
    ? []
    : groups.slice(0, outer.map((g) => !timed(g)).lastIndexOf(true) + 1)

  for (let length = 0; length <= groups.length; length++) {
    const level = groups.slice(0, length)
    const under = groups.slice(length)
    const periods = level.filter(({ field }) => field === "period")
    const byDocument = level.some(({ field }) => field === "recorder")
    const plain = level.filter((g) => !timed(g))
    const same = (values: ReadonlyMap<Group, string>) => (m: Movement) =>
      plain.every((g) => valueOf(g, m) === values.get(g))
    // Період за найдрібнішим кроком рівня каже й решту.
    const periodAt = (day: string) =>
      periods.map(({ step }) => startOf(day, step!)).join("|")
    /** Місце документа — за найранішим рухом у тій самій групі. */
    const placeAt = (group: readonly Movement[], m: Movement) => {
      const first = group
        .filter(
          (o) =>
            o.document === m.document &&
            periodAt(dayOf(o.at)) === periodAt(dayOf(m.at))
        )
        .map(({ at }) => at)
        .sort()[0]!
      return JSON.stringify([
        periodAt(dayOf(m.at)),
        byDocument ? first : "",
        byDocument ? KINDS[m.kind] : "",
        byDocument ? m.document : "",
      ])
    }

    const add = (
      key: string[],
      own: readonly Movement[],
      earlier: readonly Movement[],
      place: string
    ) => {
      const receipts = own.filter((m) => m.type === "Receipt")
      const expenses = own.filter((m) => m.type === "Expense")
      const opening = total(earlier, net)
      const closing = opening + total(own, net)
      const unitsIn = total(receipts, (m) => m.units)
      // Під документом є ще вимір: рядки під ним — не весь його залишок.
      const partial =
        (byDocument || (held && periods.length > 0)) &&
        under.some((g) => !timed(g))
      const cells: Record<MeasureName, string> = {
        opening: money(opening),
        receipt: money(total(receipts, (m) => m.cents)),
        expense: money(total(expenses, (m) => m.cents)),
        closing: money(closing),
        unitsIn: String(unitsIn),
        unitsClosing: String(total(earlier, netUnits) + total(own, netUnits)),
        delta: money(closing - opening),
        price: unitsIn === 0 ? "?undefined" : money(divided(closing, unitsIn)),
      }
      if (partial) for (const name of BALANCES) cells[name] = "?notApplicable"
      const id = JSON.stringify(key)
      if (rows.has(id)) throw new Error(`the oracle repeats ${id}`)
      const live =
        [receipts, expenses].some((of) =>
          [(m: Movement) => m.cents, (m: Movement) => m.units].some(
            (value) => total(of, value) !== 0
          )
        ) ||
        (balance &&
          (!level.some(timed) || length <= grid.length) &&
          [net, netUnits].some(
            (value) => total([...earlier, ...own], value) !== 0
          ))
      rows.set(id, { key, cells, place, live })
    }

    const values = (m: Movement) =>
      new Map(level.map((g) => [g, valueOf(g, m)]))
    const keyOf = (m: Movement) => level.map((g) => valueOf(g, m))

    // Рядки з рухами; рівень без часу має ще й ті, де лише залишок.
    const shown = [...inside, ...(balance && !level.some(timed) ? before : [])]
    const seen = new Set<string>()
    if (length === 0) {
      add([], inside, before, "")
      continue
    }
    for (const m of shown) {
      const key = keyOf(m)
      if (seen.has(JSON.stringify(key))) continue
      seen.add(JSON.stringify(key))
      const peers = same(values(m))
      const group = inside.filter(peers)
      const own = group.filter(
        (o) => JSON.stringify(keyOf(o)) === JSON.stringify(key)
      )
      const timedLevel = level.some(timed)
      const place = timedLevel ? placeAt(group, m) : ""
      const earlier = timedLevel
        ? group.filter((o) => isBefore(placeAt(group, o), place))
        : []
      add(key, own, [...before.filter(peers), ...earlier], place)
    }
    if (!balance) continue

    const steps = grid.flatMap(({ step }) => step ?? [])
    const step = (["day", "month", "quarter", "year"] as const).find((s) =>
      steps.includes(s)
    )
    if (step === undefined || length > grid.length || periods.length === 0)
      continue
    const days = inside.map((m) => dayOf(m.at)).sort()
    const [first, last] = [from ?? days[0], to ?? days.at(-1)]
    if (first === undefined || last === undefined) continue
    const gridPlain = grid.filter((g) => !timed(g))
    const keys = new Map(
      active.map((m) => [
        JSON.stringify(gridPlain.map((g) => valueOf(g, m))),
        m,
      ])
    )
    for (
      let start = startOf(first, step);
      start <= last;
      start = after(start, step)
    ) {
      for (const m of keys.values()) {
        const own = active.filter((o) =>
          gridPlain.every((g) => valueOf(g, o) === valueOf(g, m))
        )
        const until = own.filter(
          (o) =>
            before.includes(o) ||
            (inside.includes(o) && startOf(dayOf(o.at), step) <= start)
        )
        if (total(until, net) === 0 && total(until, netUnits) === 0) continue
        const key = level.map((g) =>
          g.field === "period" ? startOf(start, g.step!) : valueOf(g, m)
        )
        if (seen.has(JSON.stringify(key))) continue
        seen.add(JSON.stringify(key))
        const peers = inside.filter(same(values(m)))
        const place = JSON.stringify([periodAt(start), "", "", ""])
        add(
          key,
          [],
          [
            ...before.filter(same(values(m))),
            ...peers.filter((o) => isBefore(placeAt(peers, o), place)),
          ],
          place
        )
      }
    }
  }

  for (const [id, { key, live }] of [...rows])
    if (
      key.length > 0 &&
      !live &&
      ![...rows.values()].some(
        (row) => row.live && key.every((part, i) => part === row.key[i])
      )
    )
      rows.delete(id)

  const out: ExpectedRow[] = []
  const visit = (row: ExpectedRow) => {
    out.push({ key: row.key, cells: row.cells })
    const next = groups[row.key.length]
    if (next === undefined) return
    const children = [...rows.values()].filter(
      ({ key }) =>
        key.length === row.key.length + 1 &&
        row.key.every((part, i) => part === key[i])
    )
    children.sort((a, b) =>
      next.field === "recorder"
        ? comparePlaces(a.place, b.place)
        : byText(a.key.at(-1)!, b.key.at(-1)!)
    )
    children.forEach(visit)
  }
  visit(rows.get("[]")!)
  if (out.length !== rows.size) throw new Error("the oracle lost a row")
  return out
}

function comparePlaces(a: string, b: string): number {
  const [left, right] = [JSON.parse(a), JSON.parse(b)] as [string[], string[]]
  for (const [i, part] of left.entries()) {
    const result = byText(part, right[i]!)
    if (result !== 0) return result
  }
  return 0
}
const isBefore = (a: string, b: string) => comparePlaces(a, b) < 0
