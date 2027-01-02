import { expect, it } from "vitest"
import {
  groupSummaryText,
  lostRuleText,
  removalItems,
  removalReport,
  type GroupSummary,
  type LostRule,
} from "simetra/schema"

/**
 * Вивід групи словами (спека промоції §8.1): кожен вид рядка підсумку й
 * групування тригера однієї функції.
 */

const EMPTY: GroupSummary = {
  replaced: [],
  unclaimed: [],
  inactive: [],
  outsideKeys: [],
  widened: [],
  removed: {
    indexes: 0,
    defaults: 0,
    comments: 0,
    publications: 0,
    replicaIdentities: 0,
    sequences: 0,
  },
  deferred: [],
  filled: [],
  rights: [],
  unforced: [],
}
const text = (over: Partial<GroupSummary>) =>
  groupSummaryText({ ...EMPTY, ...over })
const goods = { schema: "app", table: "goods" } as const
const rows = { schema: "app", table: "good_rows" } as const

it("gives no line for an empty summary", () => {
  expect(groupSummaryText(EMPTY)).toEqual([])
})

it("counts the replaced rules and names them by table", () => {
  expect(
    text({
      replaced: [
        { ...goods, kind: "primaryKey", name: "goods_pkey" },
        { ...goods, kind: "notNull", name: "code", column: "code" },
        { ...goods, kind: "trigger", name: "k_touch", narrowed: ["state"] },
        { ...rows, kind: "unique", name: "r_line", by: "lineNumber" },
      ],
    })
  ).toEqual([
    "replaced rules (4):",
    "  app.goods: primary key goods_pkey, NOT NULL code",
    "  app.goods: trigger k_touch is now a subscription, which for state reacts only when the value really changes",
    "  app.good_rows: unique rule r_line (the platform keeps the line number)",
  ])
})

it("names the rules over untaken columns and the inactive ones", () => {
  expect(
    text({
      unclaimed: [
        { ...goods, kind: "unique", name: "goods_unused_key" },
        {
          ...goods,
          kind: "domain",
          name: "app.word",
          column: "plain",
        },
      ],
      inactive: [{ ...goods, kind: "trigger", name: "k_off" }],
    })
  ).toEqual([
    "rules over columns that no attribute takes, they go (2):",
    "  app.goods: unique rule goods_unused_key, domain rule app.word on plain",
    "rules that did not act on the target, they go (1):",
    "  app.goods: trigger k_off",
  ])
})

it("names a key from outside the plan with its actions", () => {
  const key = {
    schema: "crm",
    table: "orders",
    kind: "foreignKey",
    name: "k_order",
    toSchema: "app",
    toTable: "goods",
  } as const
  expect(
    text({
      outsideKeys: [
        { ...key, onDelete: "c", onUpdate: "a" },
        { ...key, name: "k_owner", onDelete: "a", onUpdate: "n" },
      ],
    })
  ).toEqual([
    "foreign keys from tables outside the plan stay with their actions:",
    "  crm.orders: foreign key k_order -> app.goods ON DELETE CASCADE, foreign key k_owner -> app.goods ON UPDATE SET NULL",
  ])
})

it("counts the widened columns and the removed parts without zeros", () => {
  const column = { ...goods, column: "code", was: "varchar(2)", now: "text" }
  expect(
    text({
      widened: [column, { ...column, column: "tag" }],
      removed: { ...EMPTY.removed, indexes: 2, sequences: 1 },
    })
  ).toEqual([
    "columns whose length or precision limit gets wider or goes: 2",
    "removed from the old tables: indexes: 2, sequences: 1",
  ])
  expect(
    text({
      removed: {
        indexes: 0,
        defaults: 1,
        comments: 2,
        publications: 3,
        replicaIdentities: 4,
        sequences: 0,
      },
    })
  ).toEqual([
    "removed from the old tables: default values: 1, comments: 2, publication memberships: 3, REPLICA IDENTITY settings: 4",
  ])
})

it("names only the deferred columns that nothing takes", () => {
  const deferred = (column: string, to: string, use: "taken" | "unused") => ({
    ...goods,
    column,
    to,
    use,
  })
  expect(
    text({
      deferred: [
        deferred("title", "title", "taken"),
        deferred("legacy", "simetra_old_legacy", "unused"),
        deferred("note", "note", "unused"),
      ],
    })
  ).toEqual([
    "old columns that no attribute or expression takes, they stay as deferred columns:",
    "  app.goods: legacy (now simetra_old_legacy), note",
  ])
})

it("names the dates that only a default fills", () => {
  expect(
    text({
      filled: ["created_at", "updated_at"].map((column) => ({
        ...goods,
        column,
        default: "now()",
      })),
    })
  ).toEqual([
    "dates that the description does not give, existing rows take the default:",
    "  app.goods: created_at (now()), updated_at (now())",
  ])
})

it("counts the policies and grants and names what a role loses", () => {
  expect(
    text({
      rights: [
        {
          ...goods,
          policies: 2,
          grants: 5,
          access: [
            { role: "reader", read: true, write: ["INSERT"] },
            { role: "PUBLIC", read: false, write: ["UPDATE", "DELETE"] },
          ],
        },
        { ...rows, policies: 0, grants: 1, access: [] },
      ],
    })
  ).toEqual([
    "policies and grants of the old tables that go, the rights of the new objects apply instead:",
    "  app.goods: policies: 2, grants: 5",
    "  app.goods: role reader loses SELECT, INSERT",
    "  app.goods: role PUBLIC loses UPDATE, DELETE",
    "  app.good_rows: grants: 1",
  ])
})

const trigger = (
  table: string,
  name: string,
  event = "BEFORE UPDATE",
  fn = "app.touch"
): LostRule => ({
  schema: "app",
  table,
  kind: "trigger",
  name,
  consequence: "reactionLost",
  reaction: fn,
  definition: `CREATE TRIGGER ${name} ${event} ON app.${table} FOR EACH ROW EXECUTE FUNCTION ${fn}()`,
})

it("prints one trigger of a function on several tables once, with consent per table", () => {
  const lost = [
    trigger("goods", "goods_touch"),
    trigger("rates", "rates_touch"),
    // Інша подія чи інша функція — інша реакція: свій повний рядок
    trigger("rates", "rates_add", "AFTER INSERT"),
    trigger("goods", "goods_audit", "BEFORE UPDATE", "app.audit"),
  ]
  const { shared, items } = removalReport(lost)
  expect(shared).toEqual([
    `The same trigger on 2 tables (app.goods, app.rates), as on app.goods: ${lostRuleText(lost[0]!)}`,
  ])
  expect(items).toEqual([
    {
      token: "remove:app.goods",
      summary: [
        "app.touch is no longer called: trigger goods_touch goes (the same trigger as above).",
        lostRuleText(lost[3]!),
      ],
    },
    {
      token: "remove:app.rates",
      summary: [
        "app.touch is no longer called: trigger rates_touch goes (the same trigger as above).",
        lostRuleText(lost[2]!),
      ],
    },
  ])
})

it("leaves the items of a single table as the plan asks for them", () => {
  const lost = [trigger("goods", "a"), trigger("goods", "b")]
  expect(removalReport(lost)).toEqual({
    shared: [],
    items: removalItems(lost),
  })
})

it("says who sees all rows once FORCE ROW LEVEL SECURITY goes", () => {
  expect(text({ unforced: [{ ...goods, to: "good" }] })).toEqual([
    "old tables whose policies also held for their owner (FORCE ROW LEVEL SECURITY); the table of a kind has no FORCE, so functions that run as the owner (SECURITY DEFINER) now see all rows:",
    "  app.goods",
  ])
})
