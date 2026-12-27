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
 * Прийнята таблиця стає періодичним регістром: план лічить рядки до кроків, тож
 * під іменами, які база ще має, і показує їх запитом, що в ній працює. База
 * потрібна, бо предмет — живі рядки під старими іменами. Далі відмови тест не
 * йде: зміну первинного ключа прийнятої таблиці промоція не підтримує.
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

const MAPPING = promoteInput.parse({
  target: { name: "PriceLog" },
  into: {
    kind: "InformationRegister",
    name: "Price",
    data: { periodicity: "Second" },
  },
  columns: {
    id: { to: "retire" },
    item: {
      to: "attribute",
      collection: "dimensions",
      element: { name: "item" },
    },
    validFrom: { to: "standard", name: "period" },
    price: {
      to: "attribute",
      collection: "resources",
      element: { name: "price" },
    },
  },
})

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
  it("is refused with the count and the query under the names the database has", async () => {
    await inTarget(EMPTY, scope, async (url) => {
      const dir = await adopted(url)
      const r = await call("promote", MAPPING, options(dir, url))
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
