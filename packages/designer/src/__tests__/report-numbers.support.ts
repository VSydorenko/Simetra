import { randomUUID } from "node:crypto"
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
import { insertRow } from "./read-groups.support"
import { committed } from "./support/db"
import { heldTarget } from "./tenant-creation.support"

/**
 * Модель і засів DB-кейсів чисел звіту (спека звітів §5.7, кейси 1–4 і 10):
 * регістр залишків `Settled` з ресурсом кожної форми масштабу й виміром, що
 * буває порожнім, і скоуплений звіт над ним. Пояс проєкту — не UTC.
 */

const ref = (kind: string, name: string) => ({ kind, name })
const SETTLED = ref("AccumulationRegister", "Settled")

export const REPORT_ID = uuid(51_000)
export const USER_ROLE_ID = uuid(51_001)
export const READER_ROLE_ID = uuid(51_002)
export const REGION_READER_ROLE_ID = uuid(51_003)
/** Бачить рядки всіх цілей ключа. */
export const NAMES_ROLE_ID = uuid(51_004)
/** Із документів бачить лише свої. */
export const OWN_DOCUMENTS_ROLE_ID = uuid(51_005)

const resource = (
  n: number,
  name: string,
  type: "Integer" | "Numeric",
  rest: object = {}
) => ({ id: uuid(n), name, physicalName: name, type, ...rest })

const aggregate = (
  n: number,
  name: string,
  resource: string,
  value: string,
  onlyBy?: string[]
) => ({
  id: uuid(n),
  name,
  source: "settled",
  resource,
  value,
  ...(onlyBy === undefined ? {} : { onlyBy }),
})
const derived = (n: number, name: string, formula: string, scale?: number) => ({
  id: uuid(n),
  name,
  formula,
  ...(scale === undefined ? {} : { scale }),
})

const report = {
  id: REPORT_ID,
  kind: "Report",
  name: "SettledReport",
  kindLabel: "settled_report",
  scope: "org",
  sources: [{ id: uuid(51_010), name: "settled", object: SETTLED }],
  fields: [
    { id: uuid(51_011), name: "region", from: { settled: "region" } },
    { id: uuid(51_012), name: "good", from: { settled: "good" } },
    { id: uuid(51_013), name: "batch", from: { settled: "batch" } },
    { id: uuid(51_014), name: "tenant", from: { settled: "org" } },
    { id: uuid(51_015), name: "document", from: { settled: "document" } },
  ],
  measures: [
    aggregate(51_020, "opening", "amount", "opening"),
    aggregate(51_021, "receipt", "amount", "receipt"),
    aggregate(51_022, "expense", "amount", "expense"),
    aggregate(51_023, "closing", "amount", "closing"),
    aggregate(51_024, "units", "units", "receipt"),
    aggregate(51_025, "weight", "weight", "receipt"),
    aggregate(51_037, "spent", "units", "expense"),
    aggregate(51_026, "pieces", "pieces", "receipt", ["good"]),
    derived(51_027, "delta", "closing - opening"),
    derived(51_028, "third", "receipt / units", 1),
    // Складник зі своїм округленням: із ним вийшло б 0.90.
    derived(51_029, "thrice", "third * 3", 2),
    derived(51_030, "half", "units / 2", 1),
    derived(51_031, "price", "receipt / pieces", 2),
    derived(51_032, "priceUp", "-(price * -2)", 1),
    derived(51_033, "marked", "receipt * 1.005"),
    derived(51_034, "long", "receipt / units", 30),
    // Завжди 1/8: на межі округлення, а кожна частка окремо — нескінченна.
    derived(51_035, "ratio", "(receipt / units) / (receipt * 8 / units)", 2),
    derived(51_036, "mixed", "receipt / units - 1 / (units / receipt)", 2),
    // Обидва складники цілі.
    derived(51_038, "used", "spent / units", 2),
    derived(51_039, "percent", "100 * (spent / units)", 1),
    derived(51_041, "inverse", "receipt / (units / spent)", 2),
    // Потрібні два поля: оголошені разом і зібрані зі складників.
    aggregate(51_042, "exact", "pieces", "receipt", ["good", "batch"]),
    aggregate(51_043, "perBatch", "units", "receipt", ["batch"]),
    derived(51_044, "both", "pieces + perBatch"),
  ],
  variants: [
    {
      id: uuid(51_040),
      name: "main",
      period: { from: null, to: null },
      parts: [{ rows: [{ groups: [{ field: "region" }] }] }],
      measures: ["closing"],
    },
  ],
}

function settledLayer(): Layer {
  const settled = objects(["AccumulationRegister", "Settled"])
  const own = objects(["Report", "SettledReport"])
  const use = grant(own, ["use"], "any")
  const orgRole = (id: string, name: string, grants: unknown[]) => ({
    [ROLE_FILE(name)]: role(id, name, { scopeKind: "org" }, { grants }),
  })
  return {
    [PROJECT_FILE]: { timezone: "Europe/Kyiv" },
    "catalogs/Good/Good.meta.json": catalog(uuid(51_050), "Good", "good", {
      scope: "none",
      // Назва — числовий код.
      mainPresentation: "Code",
      numbering: { autonumber: false, numberType: "Number", numberLength: 9 },
    }),
    "accumulation-registers/Settled/Settled.meta.json": {
      id: uuid(51_051),
      kind: "AccumulationRegister",
      name: "Settled",
      physicalName: "settled",
      kindLabel: "settled",
      scope: "org",
      registerType: "Balance",
      recorderTypes: [ref("Document", "Settlement")],
      access: [{ attribute: "region", dimension: "region" }],
      dimensions: [
        refAttribute(51_052, "region", "region_id", ref("Catalog", "Region")),
        refAttribute(51_053, "good", "good_id", ref("Catalog", "Good")),
        {
          id: uuid(51_054),
          name: "batch",
          physicalName: "batch",
          type: "Integer",
        },
        refAttribute(
          51_060,
          "document",
          "document_id",
          ref("Document", "Settlement")
        ),
      ],
      resources: [
        resource(51_055, "amount", "Numeric", { precision: 12, scale: 2 }),
        resource(51_056, "units", "Integer"),
        resource(51_057, "pieces", "Numeric", { precision: 12, scale: 3 }),
        // Без оголошеного масштабу.
        resource(51_058, "weight", "Numeric"),
      ],
    },
    "documents/Settlement/Settlement.meta.json": {
      id: uuid(51_059),
      kind: "Document",
      name: "Settlement",
      physicalName: "settlement",
      kindLabel: "settlement",
      scope: "org",
      ownership: ["owner"],
      attributes: [
        refAttribute(51_061, "owner", "owner_id", ref("Catalog", "Users")),
      ],
      numbering: { autonumber: false, numberType: "Number", numberLength: 9 },
      registerMovements: [SETTLED],
      posting: {
        movements: [
          {
            register: SETTLED,
            source: "document",
            movementType: "Receipt",
            fields: { amount: "1", units: "1", pieces: "1", weight: "1" },
          },
        ],
      },
    },
    "reports/SettledReport/SettledReport.meta.json": report,
    ...orgRole(USER_ROLE_ID, "SettledUser", [use]),
    ...orgRole(READER_ROLE_ID, "SettledReader", [
      grant(settled, ["read"], "any"),
    ]),
    ...orgRole(REGION_READER_ROLE_ID, "SettledRegionReader", [
      grant(settled, ["read"], { dimension: "region" }),
    ]),
    ...orgRole(NAMES_ROLE_ID, "SettledNames", [
      grant(
        objects(
          ["Catalog", "Region"],
          ["Catalog", "Good"],
          ["Catalog", "Organization"],
          ["Document", "Settlement"]
        ),
        ["read"],
        "any"
      ),
    ]),
    ...orgRole(OWN_DOCUMENTS_ROLE_ID, "SettledOwnDocuments", [
      grant(objects(["Document", "Settlement"]), ["read"], "own"),
    ]),
  }
}

/** Ціль моделі; тенантів, користувачів і рухи засіває кожен кейс своїх. */
export const heldReportTarget = () =>
  heldTarget(
    () => policyDomain(settledLayer(), principalsLayer()),
    async () => ({})
  )

/** Рух від власника; `period` — літерал UTC з мікросекундами. */
export interface Movement {
  period: string
  type?: "Receipt" | "Expense"
  region?: string | null
  good?: string | null
  batch?: number | null
  document?: string
  amount?: string
  units?: number
  pieces?: string
  weight?: string
}

/** Рухи одного реєстратора тенанта `org`, повз проведення. */
export async function move(
  owner: pg.Client,
  org: string,
  movements: readonly Movement[]
): Promise<void> {
  await committed(owner, async () => {
    const recorder = await insertRow(owner, "settlement", {
      org_id: org,
      date: "2025-01-01T00:00:00Z",
      posted: "true",
    })
    for (const [i, m] of movements.entries()) {
      await owner.query(
        `INSERT INTO public.settled (org_id, period, recorder_type, recorder_id, line_number, active, movement_type, region_id, good_id, batch, amount, units, pieces, weight, document_id)
         VALUES ($1, $2, 'settlement', $3, $4, true, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          org,
          m.period,
          recorder,
          i + 1,
          m.type ?? "Receipt",
          m.region ?? null,
          m.good ?? null,
          m.batch ?? null,
          m.amount ?? "0",
          m.units ?? 0,
          m.pieces ?? "0",
          m.weight ?? "0",
          m.document ?? null,
        ]
      )
    }
  })
}

/** `count` рухів з окремим значенням `batch` від `first`. */
export const moveBatches = (
  owner: pg.Client,
  org: string,
  first: number,
  count: number
): Promise<void> =>
  committed(owner, async () => {
    const recorder = randomUUID()
    await insertRow(owner, "settlement", {
      id: recorder,
      org_id: org,
      date: "2025-01-01T00:00:00Z",
      posted: "true",
    })
    await owner.query(
      `INSERT INTO public.settled (org_id, period, recorder_type, recorder_id, line_number, active, movement_type, batch, amount, units, pieces, weight)
       SELECT $1::uuid, '2025-02-01T12:00:00Z', 'settlement', $2::uuid, n, true, 'Receipt', $3::int + n, 1, 0, 0, 0
         FROM generate_series(1, $4::int) n`,
      [org, recorder, first, count]
    )
  })
