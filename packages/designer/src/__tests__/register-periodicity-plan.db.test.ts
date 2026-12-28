import { describe, expect, it } from "vitest"
import {
  canonicalize,
  canonicalSnapshot,
  compile,
  sha256Hex,
  type CompiledModel,
} from "simetra/compiler"
import { parsePlan, serializePlan } from "simetra/schema"
import { metaFiles, project, uuid } from "../../../simetra/test/support"
import { applyOn, applyPlanned, inTarget, planOn, query } from "./support/db"

/**
 * Зміна періодичності регістра відомостей на базі з даними
 * (`docs/architecture/registers.md` «Зміна періодичності»). База потрібна, бо
 * предмет — порядок дій двигуна, живі рядки, `date_trunc` у поясі й сам
 * `ADD CONSTRAINT`.
 */

type Periodicity =
  "NonPeriodic" | "Second" | "Day" | "Month" | "Quarter" | "Year"

const KYIV = "Europe/Kyiv"
const HAVANA = "America/Havana"

const field = (n: number, name: string, type: string) => ({
  id: uuid(9700 + n),
  name,
  physicalName: name,
  type,
})
const ITEM = field(1, "item", "Integer")
const PLACE = field(2, "place", "Integer")

/** Регістр `Price` без скоупу: вимір `item`, ресурс `price`. */
async function priceModel(
  periodicity: Periodicity,
  { timezone = KYIV, dimensions = [ITEM] } = {}
): Promise<CompiledModel> {
  const result = await compile(
    metaFiles({
      "project.meta.json": project({ defaultSchema: "app", timezone }),
      "information-registers/Price/Price.meta.json": {
        id: uuid(9700),
        kind: "InformationRegister",
        name: "Price",
        physicalName: "price",
        kindLabel: "price",
        scope: "none",
        periodicity,
        dimensions,
        resources: [field(3, "price", "Integer")],
      },
    })
  )
  const errors = result.diagnostics.filter((d) => d.severity === "error")
  if (result.model === undefined || errors.length > 0)
    throw new Error(errors.map((d) => `${d.code} ${d.message}`).join("; "))
  return result.model
}

/** Та сама модель, як її складала попередня версія платформи: без `CHECK`. */
async function beforeCheck(model: CompiledModel): Promise<CompiledModel> {
  const old = {
    ...model,
    physical: {
      ...model.physical,
      tables: model.physical.tables.map((t) =>
        t.name === "price" ? { ...t, checks: [] } : t
      ),
    },
  }
  return {
    ...old,
    hash: await sha256Hex(canonicalize(canonicalSnapshot(old))),
  }
}

const target = <T>(fn: (url: string) => Promise<T>) =>
  inTarget("select 1;", { schemas: ["app"] }, fn)

async function deploy(url: string, model: CompiledModel): Promise<void> {
  const outcome = await applyOn(url, model)
  expect(outcome.status, JSON.stringify(outcome.diagnostics)).toBe("committed")
}

const errorsOf = (outcome: { diagnostics: readonly object[] }) =>
  (
    outcome.diagnostics as readonly {
      severity: string
      code: string
      params?: object
    }[]
  )
    .filter((d) => d.severity === "error")
    .map((d) => ({ code: d.code, ...d.params }))

/** Записи `[item, момент]`; момент — як є, без обрізання. */
const put = (url: string, ...rows: [number | null, string][]) =>
  query(
    url,
    `insert into app.price (item, period, price)
     select (r->>0)::int, (r->>1)::timestamptz, 1 from jsonb_array_elements($1::jsonb) r`,
    [JSON.stringify(rows)]
  )

const count = async (url: string) =>
  (await query<{ n: number }>(url, "select count(*)::int n from app.price"))[0]!
    .n

describe("a change of the periodicity over records", () => {
  it.each<Periodicity>(["Second", "Day", "Month", "Quarter", "Year"])(
    "%s: the plan after the apply is empty",
    async (periodicity) => {
      const model = await priceModel(periodicity)
      await target(async (url) => {
        await deploy(url, model)
        expect(await planOn(url, model)).toMatchObject({ status: "unchanged" })
      })
    }
  )

  it("coarser: the plan refuses with the count and the query, then the way out works", async () => {
    const month = await priceModel("Month")
    await target(async (url) => {
      await deploy(url, await priceModel("Day"))
      // 1, 5 і 9 листопада в Києві (UTC+2)
      await put(
        url,
        [1, "2026-10-31T22:00:00Z"],
        [1, "2026-11-04T22:00:00Z"],
        [2, "2026-11-08T22:00:00Z"]
      )
      const [refusal, ...rest] = errorsOf(await planOn(url, month))
      expect(rest).toEqual([])
      expect(refusal).toMatchObject({
        code: "plan.register-period-untruncated",
        table: "app.price",
        rows: 2,
        periodicity: "Month",
        timezone: KYIV,
      })
      expect(refusal).not.toHaveProperty("detail")
      expect(await count(url)).toBe(3)
      const { show } = refusal as unknown as { show: string }
      expect(await query(url, show)).toMatchObject([
        { item: 1, period: new Date("2026-11-04T22:00:00Z") },
        { item: 2, period: new Date("2026-11-08T22:00:00Z") },
      ])

      await query(url, "delete from app.price where item = 1 and price = 1")
      await query(
        url,
        `update app.price set period = '2026-10-31T22:00:00Z' where item = 2`
      )
      await deploy(url, month)
      expect(await count(url)).toBe(1)
      // Друга половина запису, що обчислив день ще старою функцією
      await expect(put(url, [3, "2026-11-04T22:00:00Z"])).rejects.toMatchObject(
        { code: "23514" }
      )
    })
  })

  it("coarser without records passes", async () => {
    await target(async (url) => {
      await deploy(url, await priceModel("Day"))
      await deploy(url, await priceModel("Year"))
    })
  })

  // Дати минулі: перехід на літній час у майбутньому бази поясів ще змінюють
  it("finer passes over records, in a zone whose midnight is missing or doubled", async () => {
    await target(async (url) => {
      const at = (periodicity: Periodicity) =>
        priceModel(periodicity, { timezone: HAVANA })
      await deploy(url, await at("Month"))
      // 1 листопада 2020 у Гавані північ настала двічі
      await put(url, [1, "2020-11-01T05:00:00Z"])
      await deploy(url, await at("Day"))
      // 12 березня 2023 півночі не було: день почався о 01:00
      await put(url, [1, "2023-03-12T05:00:00Z"])
      await deploy(url, await at("Second"))
      expect(await count(url)).toBe(2)
    })
  })

  it("another time zone: the same refusal; through Second it passes", async () => {
    await target(async (url) => {
      await deploy(url, await priceModel("Day"))
      // 5 листопада 2020 у Києві
      await put(url, [1, "2020-11-04T22:00:00Z"])
      const havana = (periodicity: Periodicity) =>
        priceModel(periodicity, { timezone: HAVANA })
      expect(errorsOf(await planOn(url, await havana("Day")))).toMatchObject([
        {
          code: "plan.register-period-untruncated",
          rows: 1,
          periodicity: "Day",
          timezone: HAVANA,
        },
      ])
      await deploy(url, await priceModel("Second"))
      // Той самий день у Гавані
      await query(url, "update app.price set period = '2020-11-05T05:00:00Z'")
      await deploy(url, await havana("Day"))
    })
  })

  it("a base of the previous platform version: old records are counted before the first CHECK", async () => {
    const model = await priceModel("Day")
    await target(async (url) => {
      await deploy(url, await beforeCheck(model))
      await put(url, [1, "2026-11-04T22:00:00Z"], [1, "2026-11-04T23:15:00Z"])
      expect(errorsOf(await planOn(url, model))).toMatchObject([
        { code: "plan.register-period-untruncated", rows: 1 },
      ])
      await query(
        url,
        "delete from app.price where period > '2026-11-04T22:30Z'"
      )
      await deploy(url, model)
    })
  })
})

describe("a change of the record key over records", () => {
  it("periodic to non-periodic: the repeated keys are counted, an empty dimension too", async () => {
    await target(async (url) => {
      await deploy(url, await priceModel("Day"))
      await put(
        url,
        [1, "2026-11-04T22:00:00Z"],
        [2, "2026-11-04T22:00:00Z"],
        [null, "2026-11-04T22:00:00Z"],
        [null, "2026-11-05T22:00:00Z"]
      )
      const plain = await priceModel("NonPeriodic")
      expect(errorsOf(await planOn(url, plain))).toMatchObject([
        {
          code: "plan.register-key-duplicates",
          table: "app.price",
          rows: 2,
          column: "item",
          show: "SELECT item, pg_catalog.count(*) FROM app.price GROUP BY item HAVING pg_catalog.count(*) > 1",
        },
      ])
      await query(
        url,
        "delete from app.price where period = '2026-11-05T22:00:00Z'"
      )
      await deploy(url, plain)
      expect(await count(url)).toBe(3)
    })
  })

  it("a key left without fields keeps one record: the rest are counted", async () => {
    await target(async (url) => {
      await deploy(url, await priceModel("Day"))
      await put(url, [1, "2026-11-04T22:00:00Z"], [2, "2026-11-04T22:00:00Z"])
      const single = await priceModel("NonPeriodic", { dimensions: [] })
      expect(errorsOf(await planOn(url, single))).toMatchObject([
        { code: "plan.register-key-duplicates", rows: 2, column: "" },
      ])
    })
  })

  it("one dimension out and another in: the new column is not asked", async () => {
    await target(async (url) => {
      await deploy(url, await priceModel("Day"))
      await put(url, [1, "2026-11-04T22:00:00Z"], [2, "2026-11-04T22:00:00Z"])
      expect(
        errorsOf(
          await planOn(url, await priceModel("Day", { dimensions: [PLACE] }))
        )
      ).toMatchObject([
        { code: "plan.register-key-duplicates", rows: 2, column: "period" },
      ])
    })
  })

  it("non-periodic to periodic: the refusal names the way out", async () => {
    await target(async (url) => {
      await deploy(url, await priceModel("NonPeriodic"))
      await query(url, "insert into app.price (item, price) values (1, 1)")
      expect(
        errorsOf(await planOn(url, await priceModel("Day")))
      ).toMatchObject([
        { code: "plan.not-null-violation", rows: 1, detail: "registerPeriod" },
      ])
    })
  })
})

describe("records that appear between the plan and the apply", () => {
  it.each([
    [
      "apply.register-period-untruncated",
      "Month" as const,
      [[1, "2026-11-04T22:00:00Z"]] as [number, string][],
      1,
    ],
    [
      "apply.register-key-duplicates",
      "NonPeriodic" as const,
      [
        [1, "2026-11-04T22:00:00Z"],
        [1, "2026-11-05T22:00:00Z"],
      ] as [number, string][],
      2,
    ],
  ])("%s rolls the apply back", async (code, periodicity, records, rows) => {
    const wanted = await priceModel(periodicity)
    await target(async (url) => {
      await deploy(url, await priceModel("Day"))
      const outcome = await planOn(url, wanted)
      if (outcome.status !== "planned")
        throw new Error(JSON.stringify(errorsOf(outcome)))
      expect(await parsePlan(serializePlan(outcome.artifact))).toMatchObject({
        ok: true,
        artifact: { steps: outcome.artifact.steps },
      })
      await put(url, ...records)
      const applied = await applyPlanned(url, wanted, outcome.artifact)
      expect(applied.status).toBe("failed")
      expect(errorsOf(applied)).toMatchObject([{ code, rows }])
      expect(await count(url)).toBe(records.length)
    })
  })
})
