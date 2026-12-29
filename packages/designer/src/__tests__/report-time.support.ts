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
/** Бачить лише товари, де він сам `keeper` чи `helper`. */
export const OWN_GOODS_ROLE_ID = uuid(52_005)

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
    // Через посилання: батько товару й число з його картки.
    { id: uuid(52_014), name: "family", from: { flow: ["good", "parent"] } },
    { id: uuid(52_015), name: "grade", from: { flow: ["good", "grade"] } },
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
      parts: [{ rows: [{ field: "region" }] }],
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
      parts: [{ rows: [{ field: "good" }] }],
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
      hierarchyType: "ItemsOnly",
      ownership: ["keeper", "helper"],
      attributes: [
        refAttribute(52_070, "keeper", "keeper_id", ref("Catalog", "Users")),
        refAttribute(52_071, "helper", "helper_id", ref("Catalog", "Users")),
        {
          id: uuid(52_072),
          name: "grade",
          physicalName: "grade",
          type: "Integer",
        },
      ],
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
    ...orgRole(OWN_GOODS_ROLE_ID, "FlowOwnGoods", [
      grant(objects(["Catalog", "Good"]), ["read"], "own"),
    ]),
  }
}

/** `extend` дає тестові модель, більшу за спільну, `code` — файли модулів. */
export const heldFlowTarget = (
  extend: (flow: Layer) => Layer = (flow) => flow,
  code: Readonly<Record<string, string>> = {}
) =>
  heldTarget(
    () =>
      new Map([
        ...policyDomain(extend(flowLayer()), principalsLayer()),
        ...Object.entries(code),
      ]),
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

/** Показники з рухів клітинки `own` і всього, що стоїть перед нею. */
function countedCells(
  own: readonly Movement[],
  earlier: readonly Movement[]
): Record<MeasureName, string> {
  const receipts = own.filter((m) => m.type === "Receipt")
  const expenses = own.filter((m) => m.type === "Expense")
  const opening = total(earlier, net)
  const closing = opening + total(own, net)
  const unitsIn = total(receipts, (m) => m.units)
  return {
    opening: money(opening),
    receipt: money(total(receipts, (m) => m.cents)),
    expense: money(total(expenses, (m) => m.cents)),
    closing: money(closing),
    unitsIn: String(unitsIn),
    unitsClosing: String(total(earlier, netUnits) + total(own, netUnits)),
    delta: money(closing - opening),
    price: unitsIn === 0 ? "?undefined" : money(divided(closing, unitsIn)),
  }
}

/** Чи є серед рухів рух: не нуль хоч одна міра таблиці. */
const isMoved = (own: readonly Movement[]) =>
  (["Receipt", "Expense"] as const).some((type) =>
    [(m: Movement) => m.cents, (m: Movement) => m.units].some(
      (value) =>
        total(
          own.filter((m) => m.type === type),
          value
        ) !== 0
    )
  )
const hasBalance = (of: readonly Movement[]) =>
  [net, netUnits].some((value) => total(of, value) !== 0)

const timed = ({ field }: Group) => field === "period" || field === "recorder"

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
      // Під документом є ще вимір: рядки під ним — не весь його залишок.
      const partial =
        (byDocument || (held && periods.length > 0)) &&
        under.some((g) => !timed(g))
      const cells = countedCells(own, earlier)
      if (partial) for (const name of BALANCES) cells[name] = "?notApplicable"
      const id = JSON.stringify(key)
      if (rows.has(id)) throw new Error(`the oracle repeats ${id}`)
      const live =
        isMoved(own) ||
        (balance &&
          (!level.some(timed) || length <= grid.length) &&
          hasBalance([...earlier, ...own]))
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

/**
 * Підсумок звіту за документом `document`, звуженого до клітинки `key`: її
 * нечасові значення — відбори, її періоди звужують відрізок. Момент документа —
 * з усіх рухів читача у відрізку, а місце сусіда — з тих, що пройшли відбори.
 */
export function expectedHeld(
  seen: readonly Movement[],
  key: readonly { group: Group; value: string }[],
  document: string,
  dates: Dates
): Record<MeasureName, string> {
  let { from, to } = dates
  for (const { group, value } of key) {
    if (group.field !== "period") continue
    const end = new Date(after(value, group.step!))
    end.setUTCDate(end.getUTCDate() - 1)
    const last = end.toISOString().slice(0, 10)
    if (from === null || value > from) from = value
    if (to === null || last < to) to = last
  }
  const active = seen.filter((m) => m.active)
  const isInside = (m: Movement) =>
    (from === null || dayOf(m.at) >= from) && (to === null || dayOf(m.at) <= to)
  const placeOf = (of: readonly Movement[], id: string) =>
    of
      .filter((m) => m.document === id && isInside(m))
      .map((m) => JSON.stringify([m.at, KINDS[m.kind], id]))
      .sort()[0]
  const place = placeOf(active, document)
  const passed = active.filter((m) =>
    key.every(({ group, value }) => timed(group) || valueOf(group, m) === value)
  )
  const cells = countedCells(
    passed.filter((m) => m.document === document && isInside(m)),
    passed.filter((m) =>
      isInside(m)
        ? m.document !== document &&
          place !== undefined &&
          isBefore(placeOf(passed, m.document)!, place)
        : from !== null && dayOf(m.at) < from
    )
  )
  if (place === undefined)
    for (const name of BALANCES) cells[name] = "?notApplicable"
  return cells
}

/** Таблиця: ключі рядків і колонок у порядку показу й клітинка їх перетину. */
export interface ExpectedSheet {
  rows: string[][]
  cols: string[][]
  /** Ключі одного боку деревом, у порядку показу. */
  inOrder(side: "rows" | "cols", keys: readonly string[][]): string[][]
  /**
   * `isKnown` — рядок і колонку показано, і одна з них — підсумок. `beside` —
   * групи під клітинкою в сусідніх гілках.
   */
  cell(
    row: string[],
    col: string[],
    isKnown?: boolean,
    beside?: readonly Group[]
  ): Record<MeasureName, string>
}

/**
 * Таблиця з тих самих рухів, клітинка за клітинкою. Рядок є, коли під ним є рух
 * хоч в одній колонці або — вище за останню нечасову групу — залишок; колонка
 * періоду є й без руху, поки є залишок. Показаний рядок із показаною колонкою
 * мають число завжди, коли там був рух або залишок не нуль.
 */
export function expectedSheet(
  movements: readonly Movement[],
  rowGroups: readonly Group[],
  colGroups: readonly Group[],
  { from, to }: Dates,
  balance: boolean,
  held = false
): ExpectedSheet {
  const active = movements.filter((m) => m.active)
  const before = active.filter((m) => from !== null && dayOf(m.at) < from)
  const inside = active.filter(
    (m) =>
      (from === null || dayOf(m.at) >= from) &&
      (to === null || dayOf(m.at) <= to)
  )
  const days = inside.map((m) => dayOf(m.at)).sort()
  const [first, last] = [from ?? days[0], to ?? days.at(-1)]
  const keyOf = (groups: readonly Group[], m: Movement) =>
    groups.map((g) => valueOf(g, m))
  const text = (key: readonly string[]) => JSON.stringify(key)
  const groupedBy = (of: readonly Movement[], groups: readonly Group[]) => {
    const found = new Map<string, Movement[]>()
    for (const m of of) {
      const id = text(keyOf(groups, m))
      found.set(id, [...(found.get(id) ?? []), m])
    }
    return [...found.values()]
  }
  /** Групи боку до документа; за відбору документа — лише до часу. */
  const steadyOf = (groups: readonly Group[]) => {
    const at = groups.findIndex((g) =>
      held ? timed(g) : g.field === "recorder"
    )
    return at === -1 ? groups : groups.slice(0, at)
  }
  const plainKeys = [...steadyOf(rowGroups), ...steadyOf(colGroups)].filter(
    (g) => !timed(g)
  )
  // Рухи, що дали рух на найдрібніших групах обох боків.
  const moved = groupedBy(inside, [...rowGroups, ...colGroups])
    .filter(isMoved)
    .flat()

  type Fixed = { group: Group; value: string }[]
  const fixedOf = (groups: readonly Group[], key: readonly string[]): Fixed =>
    key.map((value, i) => ({ group: groups[i]!, value }))
  const matches = (fixed: Fixed) => (m: Movement) =>
    fixed.every(({ group, value }) => valueOf(group, m) === value)
  /** Дні, спільні всім періодам; `null` — таких немає. */
  const spanOf = (fixed: Fixed): [string, string] | null => {
    let [start, end] = ["", "9999"]
    for (const { group, value } of fixed) {
      if (group.field !== "period") continue
      const next = after(value, group.step!)
      if (value > start) start = value
      if (next < end) end = next
    }
    return start < end ? [start, end] : null
  }
  /** Чи не нуль залишок наприкінці періоду хоч за одним дрібнішим ключем. */
  const stands = (fixed: Fixed, end: string) =>
    balance &&
    !fixed.some(({ group }) => group.field === "recorder") &&
    groupedBy(
      [...before, ...inside.filter((m) => dayOf(m.at) < end)].filter(
        matches(fixed.filter(({ group }) => !timed(group)))
      ),
      plainKeys
    ).some(hasBalance)

  /** Ключі одного боку, без порядку: рухи і, до `steady` груп, залишок. */
  const keysOf = (groups: readonly Group[], steady: readonly Group[]) => {
    const keys = new Map<string, string[]>([["[]", []]])
    const add = (key: string[]) => {
      for (let i = 1; i <= key.length; i++)
        keys.set(text(key.slice(0, i)), key.slice(0, i))
    }
    for (const m of moved) add(keyOf(groups, m))
    const plain = steady.filter((g) => !timed(g))
    const steps = steady.flatMap(({ step }) => step ?? [])
    const step = (["day", "month", "quarter", "year"] as const).find((s) =>
      steps.includes(s)
    )
    if (!balance || (step !== undefined && first === undefined)) return keys
    const starts: string[] = []
    if (step === undefined) starts.push("")
    else
      for (
        let start = startOf(first!, step);
        start <= last!;
        start = after(start, step)
      )
        starts.push(start)
    for (const [m] of groupedBy(active, plain))
      for (const start of starts) {
        const key = steady.map((g) =>
          g.field === "period" ? startOf(start, g.step!) : valueOf(g, m!)
        )
        const end = step === undefined ? "9999" : after(start, step)
        if (key.length > 0 && stands(fixedOf(steady, key), end)) add(key)
      }
    return keys
  }

  const placeOf = (fixed: Fixed, group: readonly Movement[]) => {
    const document = fixed.find(({ group }) => group.field === "recorder")
    if (document === undefined) return ""
    const own = group.filter(matches(fixed))
    if (own.length === 0) return undefined
    return JSON.stringify([
      own.map(({ at }) => at).sort()[0]!,
      KINDS[own[0]!.kind],
      document.value,
    ])
  }
  const treeOf = (groups: readonly Group[], keys: Map<string, string[]>) => {
    const out: string[][] = []
    const visit = (key: string[]) => {
      out.push(key)
      const next = groups[key.length]
      const place = (child: string[]) => {
        const fixed = fixedOf(groups, child)
        const peers = fixed.filter(({ group }) => !timed(group))
        return placeOf(fixed, inside.filter(matches(peers)))!
      }
      ;[...keys.values()]
        .filter(
          (one) =>
            one.length === key.length + 1 &&
            text(one.slice(0, key.length)) === text(key)
        )
        .sort((a, b) =>
          next!.field === "recorder"
            ? comparePlaces(place(a), place(b))
            : byText(a.at(-1)!, b.at(-1)!)
        )
        .forEach(visit)
    }
    visit([])
    return out
  }

  // У рядках період без руху стоїть лише над нечасовою групою.
  const steadyRows = steadyOf(rowGroups)
  const rows = keysOf(
    rowGroups,
    steadyRows.slice(0, steadyRows.map((g) => !timed(g)).lastIndexOf(true) + 1)
  )
  const cols = keysOf(colGroups, steadyOf(colGroups))

  return {
    rows: treeOf(rowGroups, rows),
    cols: treeOf(colGroups, cols),
    inOrder: (side, keys) =>
      treeOf(
        side === "rows" ? rowGroups : colGroups,
        new Map(keys.map((key) => [text(key), key]))
      ),
    cell(row, col, isKnown = false, beside = []) {
      const fixed = [...fixedOf(rowGroups, row), ...fixedOf(colGroups, col)]
      const under = [
        ...rowGroups.slice(row.length),
        ...colGroups.slice(col.length),
        ...beside,
      ]
      const isCut = fixed.some(
        ({ group: { field } }) =>
          field === "recorder" || (held && field === "period")
      )
      const span = spanOf(fixed)
      const peers = inside.filter(
        matches(fixed.filter(({ group }) => !timed(group)))
      )
      const own = peers.filter(matches(fixed))
      const isEmpty = row.length + col.length === 0
      const isThere =
        isKnown ||
        isEmpty ||
        moved.some(matches(fixed)) ||
        (span !== null &&
          (!held || !fixed.some(({ group }) => timed(group))) &&
          stands(fixed, span[1]))
      const place = placeOf(fixed, peers)
      const slot = fixed.filter(({ group }) => group.field === "period")
      const earlier = peers.filter((m) => {
        if (span === null) return false
        const day = dayOf(m.at)
        if (day < span[0]) return true
        if (place === "" || place === undefined || day >= span[1]) return false
        // Місце сусіда — у тому самому періоді й за тими самими вимірами.
        const other = placeOf(
          [...slot, { group: { field: "recorder" }, value: m.document }],
          peers
        )
        return other !== undefined && isBefore(other, place)
      })
      const cells = countedCells(own, [
        ...before.filter(matches(fixed.filter(({ group }) => !timed(group)))),
        ...earlier,
      ])
      const isPartial = isCut && under.some((g) => !timed(g))
      for (const name of MEASURES) {
        const isOfBalance = BALANCES.includes(name)
        if (isOfBalance && isPartial) cells[name] = "?notApplicable"
        else if (!isThere)
          cells[name] = isOfBalance && isCut ? "?notApplicable" : "?none"
      }
      return cells
    },
  }
}

/** Група звіту з групами в ній: дерево рядків чи колонок частини. */
export interface GroupNode extends Group {
  rows?: GroupNode[]
}

/** Місця дерева обходом; `[]` — підсумок, він перший. */
function placesOf(tree: readonly GroupNode[]) {
  const out: { node: number[]; groups: Group[]; isLeaf: boolean }[] = []
  const visit = (
    rows: readonly GroupNode[],
    node: number[],
    groups: Group[]
  ) => {
    out.push({ node, groups, isLeaf: rows.length === 0 })
    rows.forEach((one, i) =>
      visit(one.rows ?? [], [...node, i], [...groups, one])
    )
  }
  visit(tree, [], [])
  return out
}
const isUnder = (node: readonly number[], above: readonly number[]) =>
  above.every((index, level) => node[level] === index)

/** Місце рядка чи колонки з ключем: ним тест зве їх і в результаті звіту. */
export const placeText = (node: readonly number[], key: readonly string[]) =>
  JSON.stringify([node, key])

/**
 * Частина з деревом полів. Рядки й колонки місця — усі, які дав хоч один ланцюг
 * від кореня до листка, що йде через нього; клітинка — з будь-якого ланцюга, де
 * пара є. Залишок під документом судять усі групи під місцем, а не ланцюг.
 */
export function expectedTree(
  movements: readonly Movement[],
  rowTree: readonly GroupNode[],
  colTree: readonly GroupNode[],
  dates: Dates,
  balance: boolean
): {
  cols: string[]
  rows: string[]
  cells: Record<string, Record<string, Record<MeasureName, string>>>
} {
  const places = { rows: placesOf(rowTree), cols: placesOf(colTree) }
  const chains = places.rows
    .filter(({ isLeaf }) => isLeaf)
    .flatMap((row) =>
      places.cols
        .filter(({ isLeaf }) => isLeaf)
        .map((col) => ({
          ...{ rows: row.node, cols: col.node },
          sheet: expectedSheet(
            movements,
            row.groups,
            col.groups,
            dates,
            balance
          ),
        }))
    )
  const linesOf = (side: "rows" | "cols") => {
    const out: { node: number[]; key: string[]; text: string }[] = []
    const visit = (node: number[], key: string[]) => {
      out.push({ node, key, text: placeText(node, key) })
      for (const child of places[side]) {
        if (child.node.length !== node.length + 1 || !isUnder(child.node, node))
          continue
        const through = chains.filter((one) => isUnder(one[side], child.node))
        const keys = new Map(
          through.flatMap(({ sheet }) =>
            sheet[side]
              .filter(
                (one) =>
                  one.length === key.length + 1 &&
                  key.every((part, i) => part === one[i])
              )
              .map((one) => [JSON.stringify(one), one] as const)
          )
        )
        through[0]!.sheet
          .inOrder(side, [
            ...key.map((_, i) => key.slice(0, i)),
            ...(key.length === 0 ? [] : [key]),
            ...keys.values(),
          ])
          .filter((one) => one.length === key.length + 1)
          .forEach((one) => visit(child.node, one))
      }
    }
    visit([], [])
    return out
  }
  const under = (side: "rows" | "cols", node: readonly number[]) =>
    places[side]
      .filter((one) => one.node.length > node.length && isUnder(one.node, node))
      .map(({ groups }) => groups.at(-1)!)
  const [rows, cols] = [linesOf("rows"), linesOf("cols")]
  const cell = (row: (typeof rows)[number], col: (typeof cols)[number]) => {
    const inside = [...under("rows", row.node), ...under("cols", col.node)]
    const found = chains
      .filter(
        (one) => isUnder(one.rows, row.node) && isUnder(one.cols, col.node)
      )
      .map(({ sheet }) =>
        sheet.cell(
          row.key,
          col.key,
          row.key.length === 0 || col.key.length === 0,
          inside
        )
      )
    return Object.fromEntries(
      MEASURES.map((name) => {
        const numbers = new Set(
          found
            .map((one) => one[name])
            .filter((one) => !["?none", "?notApplicable"].includes(one))
        )
        if (numbers.size > 1) throw new Error("the chains of a cell differ")
        return [name, [...numbers][0] ?? found[0]![name]]
      })
    ) as Record<MeasureName, string>
  }
  return {
    cols: cols.map(({ text }) => text),
    rows: rows.map(({ text }) => text),
    cells: Object.fromEntries(
      rows.map((row) => [
        row.text,
        Object.fromEntries(cols.map((col) => [col.text, cell(row, col)])),
      ])
    ),
  }
}
