import { beforeAll, describe, expect, it } from "vitest"
import {
  canonicalSnapshot,
  compile,
  type CompiledModel,
} from "simetra/compiler"
import { catalogFromSnapshot, type CatalogModel } from "simetra/model"
import {
  appliedNumbering,
  legacyNumberingDrops,
  numberingBackfillRefusals,
  numberingSteps,
  type AppliedNumbering,
} from "../numbering-steps"
import { planFootprint, footprintTables, planLocks } from "../locks"
import { tableKey } from "../table-key"
import type { PlanStep } from "../steps"
import {
  catalog,
  document,
  expectClean,
  metaFiles,
  numerator,
  project,
} from "../../../compiler/__tests__/helpers"

/**
 * Кроки нумерації з порівняння бажаних контрактів із marker цілі
 * (`docs/architecture/numbering.md` «План застосування»): реєстр
 * перебудовується лише коли треба, засів — за зачепленими нумераторами, відмова
 * — для заповнення на таблиці засіяного нумератора.
 */

const INVOICE = "00000000-0000-4000-8000-0000000c0001"
const ITEM = "00000000-0000-4000-8000-0000000c0002"
const LABEL = "00000000-0000-4000-8000-0000000c0003"
const SHARED = "00000000-0000-4000-8000-0000000c0004"

async function build(
  entries: Record<string, unknown>,
  tz = "UTC"
): Promise<CompiledModel> {
  const result = await compile(
    metaFiles({
      "project.meta.json": project({
        database: { provider: "postgres" },
        timezone: tz,
      }),
      ...entries,
    })
  )
  expectClean(result)
  return result.model!
}

const invoice = (numbering: Record<string, unknown> = {}) => ({
  "documents/Invoice/Invoice.meta.json": document("Invoice", {
    id: INVOICE,
    numbering,
  }),
})
const item = (extra: Record<string, unknown> = {}) => ({
  "catalogs/Item/Item.meta.json": catalog("Item", { id: ITEM, ...extra }),
})
const label = (extra: Record<string, unknown> = {}) => ({
  "catalogs/Label/Label.meta.json": catalog("Label", { id: LABEL, ...extra }),
})
const shared = (settings: Record<string, unknown> = {}) => ({
  "numerators/Codes/Codes.meta.json": numerator("Codes", {
    id: SHARED,
    numberType: "String",
    numberLength: 9,
    numberPeriodicity: "None",
    ...settings,
  }),
})
const useShared = { numerator: { kind: "Numerator", name: "Codes" } }

/** Знімок marker застосованої моделі: те, що читач бачить на цілі. */
const markerOf = (model: CompiledModel): AppliedNumbering =>
  appliedNumbering(canonicalSnapshot(model))

const none = (
  model: CompiledModel,
  applied: AppliedNumbering | undefined,
  extra: { promoted?: string[]; legacy?: string[] } = {}
) =>
  numberingSteps({
    model,
    applied,
    promoted: new Set(extra.promoted ?? []),
    legacyDropped: new Set(extra.legacy ?? []),
    offset: 4,
  })

const sqls = (steps: readonly PlanStep[]) => steps.map((s) => s.sql)
const registryInserts = (steps: readonly PlanStep[]) =>
  steps.filter((s) => s.sql.startsWith("INSERT INTO simetra.numbers"))
const registryDeletes = (steps: readonly PlanStep[]) =>
  steps.filter((s) => s.sql.startsWith("DELETE FROM simetra.numbers"))
const seeds = (steps: readonly PlanStep[]) =>
  steps.filter((s) => s.sql.startsWith("INSERT INTO simetra.number_counters"))

let base: CompiledModel
beforeAll(async () => {
  base = await build({ ...invoice(), ...item() })
})

describe("numberingSteps: comparison with the marker", () => {
  it("a new object (no marker) gets delete, fill and seed of its own numerator, after the engine block", async () => {
    const plan = none(base, undefined)
    expect(sqls(registryDeletes(plan.steps))).toHaveLength(2)
    expect(registryInserts(plan.steps)).toHaveLength(2)
    expect(seeds(plan.steps)).toHaveLength(2)
    // Усі видалення — до всіх наповнень, засів — наприкінці
    const kinds = plan.steps.map((s) => s.sql.split(" ")[0])
    expect(kinds).toEqual([
      "DELETE",
      "DELETE",
      "INSERT",
      "INSERT",
      "INSERT",
      "INSERT",
    ])
    expect(plan.steps.map((s) => s.id)).toEqual([
      "s5",
      "s6",
      "s7",
      "s8",
      "s9",
      "s10",
    ])
    for (const step of plan.steps) {
      expect(step).toMatchObject({
        origin: "numbering",
        class: "dataStep",
        lockClass: "shareRowExclusive",
        dataLoss: false,
      })
    }
  })

  it("an unchanged contract and timezone give no steps", () => {
    expect(none(base, markerOf(base)).steps).toEqual([])
    expect(none(base, markerOf(base)).seededTables.size).toBe(0)
  })

  it("every contract field rebuilds the registry of its object", async () => {
    const changes: [string, Record<string, unknown>][] = [
      ["numberLength", { numberLength: 12 }],
      ["numberType", { numberType: "Number" }],
      ["numberPeriodicity", { numberPeriodicity: "Month" }],
      ["unique", { unique: false }],
      ["autonumber", { autonumber: false }],
    ]
    for (const [field, change] of changes) {
      const next = await build({ ...invoice(change), ...item() })
      const plan = none(next, markerOf(base))
      expect(
        registryInserts(plan.steps).map((s) => s.lockedTables[0]!.name),
        field
      ).toEqual(["invoice"])
    }
  })

  it("the sharing of a numerator (a new key of the counter) rebuilds the objects that moved to it", async () => {
    const next = await build({
      ...invoice(),
      ...item(useShared),
      ...shared(),
    })
    const plan = none(next, markerOf(base))
    expect(
      registryInserts(plan.steps).map((s) => s.lockedTables[0]!.name)
    ).toEqual(["item"])
    // Засівається нумератор нового члена
    expect(seeds(plan.steps)).toHaveLength(1)
    expect(seeds(plan.steps)[0]!.sql).toContain(SHARED)
  })

  it("a changed timezone rebuilds only the objects with a periodicity", async () => {
    const kyiv = await build({ ...invoice(), ...item() }, "Europe/Kyiv")
    const plan = none(kyiv, markerOf(base))
    expect(
      registryInserts(plan.steps).map((s) => s.lockedTables[0]!.name)
    ).toEqual(["invoice"])
    const flat = await build(
      { ...invoice({ numberPeriodicity: "None" }), ...item() },
      "UTC"
    )
    const flatKyiv = await build(
      { ...invoice({ numberPeriodicity: "None" }), ...item() },
      "Europe/Kyiv"
    )
    expect(none(flatKyiv, markerOf(flat)).steps).toEqual([])
  })

  it("an old form of the marker (no numeratorId) counts as no record", () => {
    const old = appliedNumbering({
      project: { timezone: "UTC" },
      contracts: {
        numbering: [
          { objectId: INVOICE, kindLabel: "invoice", column: "number" },
        ],
      },
    })
    expect(old.contracts.size).toBe(0)
    expect(
      registryInserts(none(base, old).steps).map((s) => s.lockedTables[0]!.name)
    ).toEqual(["invoice", "item"])
  })

  it("a promoted object and an object whose header UNIQUE this plan drops are rebuilt although the contract is unchanged", () => {
    const promoted = none(base, markerOf(base), { promoted: [ITEM] })
    expect(
      registryInserts(promoted.steps).map((s) => s.lockedTables[0]!.name)
    ).toEqual(["item"])
    const legacy = none(base, markerOf(base), { legacy: [INVOICE] })
    expect(
      registryInserts(legacy.steps).map((s) => s.lockedTables[0]!.name)
    ).toEqual(["invoice"])
  })

  it("an object that lost its numbering only loses its registry rows: no fill, no seed", async () => {
    const without = await build({
      ...invoice(),
      ...item({ numbering: false }),
    })
    const plan = none(without, markerOf(base))
    expect(sqls(plan.steps)).toEqual([
      `DELETE FROM simetra.numbers AS n WHERE n.object = '${ITEM}'::uuid`,
    ])
    expect(plan.steps[0]!.lockedTables).toEqual([
      { schema: "simetra", name: "numbers" },
      { schema: "simetra", name: "number_counters" },
    ])
  })

  it("an object that left the model loses its registry rows too", async () => {
    const gone = await build({ ...invoice() })
    expect(sqls(none(gone, markerOf(base)).steps)).toEqual([
      `DELETE FROM simetra.numbers AS n WHERE n.object = '${ITEM}'::uuid`,
    ])
  })

  it("every step locks the table of its object, the registry and the counters", async () => {
    const plan = none(base, undefined)
    const inserts = registryInserts(plan.steps)
    expect(inserts[0]!.lockedTables).toEqual([
      { schema: "public", name: "invoice" },
      { schema: "simetra", name: "numbers" },
      { schema: "simetra", name: "number_counters" },
    ])
    for (const seed of seeds(plan.steps))
      expect(seed.lockedTables).toEqual([
        { schema: "simetra", name: "numbers" },
        { schema: "simetra", name: "number_counters" },
      ])
  })

  it("the footprint and the plan locks carry the registry and the counters in SHARE ROW EXCLUSIVE", () => {
    const steps = none(base, undefined).steps
    const footprint = planFootprint(steps, {
      source: { tables: [], enumTypes: [], units: [] },
      desired: { tables: [], enumTypes: [], units: [] },
      typeChanges: [],
      newToOld: new Map(),
      columnsNewToOld: new Map(),
      live: [],
      providerStatements: new Map(),
      providerLocks: [],
    })
    const rights = new Map(
      footprintTables(footprint).map((t) => [tableKey(t.schema, t.name), true])
    )
    const { locks } = planLocks({ footprint, rights })
    for (const name of ["numbers", "number_counters", "invoice", "item"])
      expect(locks).toContainEqual({
        schema: name.startsWith("number") ? "simetra" : "public",
        name,
        mode: "shareRowExclusive",
      })
  })

  it("the fill carries no ON CONFLICT: a duplicate fails on the unique index", () => {
    for (const step of registryInserts(none(base, undefined).steps))
      expect(step.sql).not.toMatch(/ON CONFLICT/i)
  })

  it("the seed only grows the counter and reads the registry of its numerator with its type pattern", async () => {
    const numeric = await build({
      ...item(useShared),
      ...shared({ numberType: "Number", numberLength: 12 }),
    })
    const [seed] = seeds(none(numeric, undefined).steps)
    expect(seed!.sql).toContain("GREATEST(c.last_value, EXCLUDED.last_value)")
    expect(seed!.sql).toContain("'^()([0-9]+)$'")
    expect(seed!.sql).toContain(`n.numerator = '${SHARED}'::uuid`)
  })
})

describe("numberingSteps: tables of the seeded numerators", () => {
  it("an unchanged co-member of a shared numerator joins the seeded tables", async () => {
    const before = await build({
      ...item(useShared),
      ...shared(),
    })
    const after = await build({
      ...item(useShared),
      ...label(useShared),
      ...shared(),
    })
    const plan = none(after, markerOf(before))
    expect([...plan.seededTables].sort()).toEqual([
      '["public","item"]',
      '["public","label"]',
    ])
    expect(
      registryInserts(plan.steps).map((s) => s.lockedTables[0]!.name)
    ).toEqual(["label"])
  })
})

describe("numberingBackfillRefusals", () => {
  const fill = (table: string): PlanStep =>
    ({
      id: "s2",
      origin: "backfill",
      backfill: { table: { schema: "public", name: table }, column: "region" },
    }) as unknown as PlanStep

  it("refuses the fill of a table whose numerator this plan seeds, the unchanged member of a shared numerator included", () => {
    const seeded = new Set(['["public","item"]', '["public","label"]'])
    expect(numberingBackfillRefusals([fill("label")], seeded)).toEqual([
      expect.objectContaining({
        code: "plan.numbering-backfill",
        severity: "error",
        params: { table: "public.label", column: "region", step: "s2" },
      }),
    ])
  })

  it("lets the fill of another table and a step without a fill pass", () => {
    const seeded = new Set(['["public","item"]'])
    expect(numberingBackfillRefusals([fill("other")], seeded)).toEqual([])
    expect(
      numberingBackfillRefusals(
        [{ id: "s1", origin: "engine" } as unknown as PlanStep],
        seeded
      )
    ).toEqual([])
  })

  it("refuses nothing when the plan seeds nothing", () => {
    expect(numberingBackfillRefusals([fill("item")], new Set())).toEqual([])
  })
})

describe("legacyNumberingDrops", () => {
  const catalogOf = (
    model: CompiledModel,
    patch: (t: CatalogModel["tables"][number]) => void
  ): Pick<CatalogModel, "tables"> => {
    const tables = structuredClone(
      catalogFromSnapshot(model.physical).tables
    ) as CatalogModel["tables"]
    for (const t of tables) if (t.name === "invoice") patch(t)
    return { tables }
  }
  const withOld = (t: CatalogModel["tables"][number]) => {
    t.uniques.push({
      name: "invoice_number_period_number_key",
      columns: ["number_period", "number"],
      nullsNotDistinct: false,
    })
    t.columns.push({
      name: "number_period",
      type: "date",
      notNull: true,
    } as CatalogModel["tables"][number]["columns"][number])
  }

  it("names the object whose live table has the header UNIQUE that the desired one has not", () => {
    const desired = catalogOf(base, () => undefined)
    const live = catalogOf(base, (t) =>
      t.uniques.push({
        name: "invoice_number_key",
        columns: ["number"],
        nullsNotDistinct: false,
      })
    )
    expect(legacyNumberingDrops(base, live, desired)).toEqual(
      new Set([INVOICE])
    )
  })

  it("names the object whose live table has the period column that the desired one has not, with no header UNIQUE", () => {
    const desired = catalogOf(base, () => undefined)
    const live = catalogOf(base, (t) =>
      t.columns.push({
        name: "number_period",
        type: "date",
        notNull: true,
      } as CatalogModel["tables"][number]["columns"][number])
    )
    expect(legacyNumberingDrops(base, live, desired)).toEqual(
      new Set([INVOICE])
    )
  })

  it("names the object when both the UNIQUE and the period column go", () => {
    const desired = catalogOf(base, () => undefined)
    expect(
      legacyNumberingDrops(base, catalogOf(base, withOld), desired)
    ).toEqual(new Set([INVOICE]))
  })

  it("names nothing when live and desired agree", () => {
    const same = catalogOf(base, () => undefined)
    expect(legacyNumberingDrops(base, same, same)).toEqual(new Set())
  })
})
