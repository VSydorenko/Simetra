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
 * Промоцію прийнятої таблиці в незалежний регістр план поки не підтримує: ключа
 * таблиці регістр не має. Відмова мусить сказати саме це, а не радити правити
 * живі рядки заради зміни, яка однаково не пройде. База потрібна, бо предмет —
 * порядок відмов плану над рядками, які порушують правило періоду.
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
  it("is refused for the key of the table, not for its rows", async () => {
    await inTarget(EMPTY, scope, async (url) => {
      const dir = await adopted(url)
      const r = await call("promote", MAPPING, options(dir, url))
      expect(errors(r), JSON.stringify(r.diagnostics)).toEqual([])
      const refused = await call("plan", {}, options(dir, url))
      expect(errors(refused)).toEqual(["plan.removal-unclassified"])
    })
  })
})
