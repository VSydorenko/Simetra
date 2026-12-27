import { promoteInput } from "simetra/compiler"
import { describe, expect, it } from "vitest"
import { uuid } from "../../../simetra/test/support"
import {
  EMPTY,
  apply,
  call,
  errors,
  options,
  planned,
  projectWith,
  scope,
  usePromotionCleanup,
} from "./promotion-commit.support"
import { inTarget, query } from "./support/db"

/**
 * Прийнята таблиця стає періодичним регістром: обмеження ключа судить рядки
 * після кроків даних, тож план не відмовляє за тим, що вони самі виправлять, а
 * решту називає іменами, які база ще має. База потрібна, бо предмет — порядок
 * кроків промоції й живі рядки під старими іменами.
 */

usePromotionCleanup()

const column = (
  n: number,
  name: string,
  physicalName: string,
  rest: object
) => ({
  id: uuid(n),
  name,
  physicalName,
  ...rest,
})

const PRICE_LOG = {
  id: uuid(9651),
  kind: "CustomTable",
  name: "PriceLog",
  physicalName: "price_log",
  kindLabel: "price_log",
  schema: "app",
  columns: [
    column(9652, "id", "id", { type: "UUID", notNull: true }),
    column(9653, "item", "item", { type: "Text" }),
    column(9654, "validFrom", "valid_from", {
      type: "DateTime",
      notNull: true,
    }),
    column(9655, "price", "price", { type: "Integer" }),
  ],
  primaryKey: { name: "price_log_pkey", columns: ["id"] },
  rowLevelSecurity: "enabled",
}

/** `region` — вимір, якого в таблиці немає: його дає лише крок даних. */
const mapping = (filled: boolean) =>
  promoteInput.parse({
    target: { name: "PriceLog" },
    into: {
      kind: "InformationRegister",
      name: "Price",
      data: {
        periodicity: "Second",
        ...(filled
          ? { dimensions: [{ name: "region", type: "String", length: 20 }] }
          : {}),
      },
    },
    columns: {
      // Крок даних адресує рядки ключем, тож ключ мусить пережити промоцію
      id: filled
        ? { to: "attribute", element: { name: "sourceId" } }
        : { to: "retire" },
      item: {
        to: "attribute",
        collection: filled ? "attributes" : "dimensions",
        element: { name: "item" },
      },
      validFrom: { to: "standard", name: "period" },
      price: {
        to: "attribute",
        collection: "resources",
        element: { name: "price" },
      },
    },
    fill: filled
      ? [
          { target: { to: "standard", name: "period" }, expression: SECOND },
          {
            target: { to: "attribute", name: "region" },
            expression: "split_part(item, '-', 1)",
          },
        ]
      : [],
  })

// Форма з тексту відмови: `date_trunc` крок даних промоції не кличе
const SECOND = "date_bin('1 second', valid_from, '2000-01-01 00:00:00+00')"
const seed = (url: string) =>
  query(
    url,
    `insert into app.price_log (id, item, valid_from, price) values
       (gen_random_uuid(), 'north-1', '2026-03-05T10:00:07.900Z', 1),
       (gen_random_uuid(), 'south-1', '2026-03-05T10:00:07Z', 2)`
  )

async function adopted(url: string): Promise<string> {
  const dir = await projectWith({
    files: {
      "custom-tables/PriceLog/PriceLog.meta.json": JSON.stringify(PRICE_LOG),
    },
  })
  const first = await apply(dir, url, await planned(dir, url))
  expect(errors(first), JSON.stringify(first.diagnostics)).toEqual([])
  await seed(url)
  return dir
}

describe("a promotion into a periodic register", () => {
  it("data steps that give the period and a dimension are not refused by the plan", async () => {
    await inTarget(EMPTY, scope, async (url) => {
      const dir = await adopted(url)
      const r = await call("promote", mapping(true), options(dir, url))
      expect(errors(r), JSON.stringify(r.diagnostics)).toEqual([])
      const applied = await apply(dir, url, await planned(dir, url))
      expect(errors(applied), JSON.stringify(applied.diagnostics)).toEqual([])
      expect(
        await query(url, "select region, period from app.price order by region")
      ).toEqual([
        { region: "north", period: new Date("2026-03-05T10:00:07Z") },
        { region: "south", period: new Date("2026-03-05T10:00:07Z") },
      ])
    })
  })

  it("without the step the plan counts under the names the database has", async () => {
    await inTarget(EMPTY, scope, async (url) => {
      const dir = await adopted(url)
      const r = await call("promote", mapping(false), options(dir, url))
      expect(errors(r), JSON.stringify(r.diagnostics)).toEqual([])
      const refused = await call("plan", {}, options(dir, url))
      const [refusal, ...rest] = refused.diagnostics.filter(
        (d) => d.severity === "error"
      )
      expect(rest).toEqual([])
      expect(refusal).toMatchObject({
        code: "plan.register-period-untruncated",
        params: { table: "app.price_log", rows: 1, periodicity: "Second" },
      })
      expect(await query(url, String(refusal!.params!.show))).toMatchObject([
        { item: "north-1" },
      ])
    })
  })
})
