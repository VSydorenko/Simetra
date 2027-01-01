import { describe, expect, it } from "vitest"
import { lostRuleText, removalItems, type LostRule } from "simetra/schema"

/**
 * Рядок переліку правил групи (спека промоції §8.1): правило й визначення, що
 * перестане діяти, і два виходи. Тексти — дослівно: за ними людина погоджує.
 */

const at = { schema: "app", table: "goods" } as const
const NO_FORM = "so this line stays"

const RULES: Record<string, [LostRule, effect: string, exit: string]> = {
  "a primary key": [
    {
      ...at,
      kind: "primaryKey",
      name: "goods_pkey",
      definition: "PRIMARY KEY (code)",
      consequence: "rowsMayRepeat",
    },
    "rows may repeat",
    "set unique on the attribute",
  ],
  "a unique rule": [
    {
      ...at,
      kind: "unique",
      name: "k",
      definition: "UNIQUE (code)",
      consequence: "valuesMayRepeat",
    },
    "values may repeat",
    'unique: "ignoreCase"',
  ],
  "a check": [
    {
      ...at,
      kind: "check",
      name: "k",
      definition: "CHECK ((n > 0))",
      consequence: "ruleGone",
    },
    "rows that break it are no longer refused",
    "row rule (ALTER TABLE ... ADD CONSTRAINT ... CHECK)",
  ],
  "an exclusion": [
    {
      ...at,
      kind: "exclusion",
      name: "k",
      definition: "EXCLUDE USING gist (r WITH &&)",
      consequence: "ruleGone",
    },
    "rows that break it are no longer refused",
    NO_FORM,
  ],
  "NOT NULL of a domain": [
    {
      ...at,
      kind: "domain",
      name: "app.word",
      column: "code",
      definition: "NOT NULL",
      consequence: "ruleGone",
    },
    "rows that break it are no longer refused",
    "set required on the attribute",
  ],
  "a check of a domain": [
    {
      ...at,
      kind: "domain",
      name: "Word_check",
      domain: "app.word",
      column: "code",
      definition: "CHECK (VALUE <> '')",
      consequence: "ruleGone",
    },
    "rows that break it are no longer refused",
    "row rule (ALTER TABLE ... ADD CONSTRAINT ... CHECK)",
  ],
  "NOT NULL": [
    {
      ...at,
      kind: "notNull",
      name: "code",
      column: "code",
      definition: "NOT NULL",
      consequence: "mayBeEmpty",
    },
    "the value may be empty",
    "CHECK (<column> IS NOT NULL)",
  ],
  "a foreign key": [
    {
      ...at,
      kind: "foreignKey",
      name: "k",
      definition: "FOREIGN KEY (a) REFERENCES app.b(id)",
      consequence: "linkLost",
    },
    "a value may point to a row that does not exist",
    "a Ref to the object",
  ],
  "a lost action": [
    {
      ...at,
      kind: "foreignKey",
      name: "k",
      definition: "FOREIGN KEY (a) REFERENCES app.b(id) ON DELETE CASCADE",
      consequence: "actionChanged",
      changes: [
        { on: "delete", was: "c", now: "a" },
        { on: "update", was: "n", now: "a" },
      ],
    },
    "on delete CASCADE becomes NO ACTION: deleting a referenced row is refused while rows of this table refer to it; on update SET NULL becomes NO ACTION: changing a referenced key is refused",
    NO_FORM,
  ],
  "a new cascade": [
    {
      ...at,
      kind: "foreignKey",
      name: "k",
      definition: "FOREIGN KEY (a) REFERENCES app.b(id)",
      consequence: "actionChanged",
      changes: [{ on: "delete", was: "a", now: "c" }],
    },
    "on delete NO ACTION becomes CASCADE: deleting a referenced row also deletes the rows of this table that refer to it",
    "onRootDelete",
  ],
  "an action over other columns": [
    {
      ...at,
      kind: "foreignKey",
      name: "k",
      definition: "FOREIGN KEY (a, b) REFERENCES app.b(id) ON DELETE SET NULL",
      consequence: "actionChanged",
      changes: [{ on: "delete", was: "n", now: "n" }],
    },
    "on delete SET NULL resets other columns than before",
    NO_FORM,
  ],
  "a computed column": [
    {
      ...at,
      kind: "expression",
      name: "twice",
      column: "twice",
      definition: "GENERATED ALWAYS AS ((n * 2)) STORED",
      consequence: "notComputed",
    },
    "new rows get no computed value",
    NO_FORM,
  ],
  "an identity": [
    {
      ...at,
      kind: "identity",
      name: "no",
      column: "no",
      definition: "GENERATED ALWAYS AS IDENTITY",
      consequence: "notComputed",
    },
    "new rows get no computed value",
    NO_FORM,
  ],
  "an enum": [
    {
      ...at,
      kind: "enum",
      name: "app.stage",
      column: "stage",
      definition: "ENUM ('a', 'b')",
      consequence: "anyValue",
    },
    "values outside the list are no longer refused",
    "a Ref to an Enumeration",
  ],
  "array elements": [
    {
      ...at,
      kind: "domain",
      name: "app.word[]",
      column: "words",
      definition: "app.word[]",
      consequence: "elementsNotProven",
    },
    "the plan cannot prove the rules of the array elements",
    NO_FORM,
  ],
  "a trigger": [
    {
      ...at,
      kind: "trigger",
      name: "k",
      definition: "CREATE TRIGGER k",
      consequence: "reactionLost",
      reaction: "app.audit",
    },
    "app.audit is no longer called",
    "an EventSubscription with the handler app.audit",
  ],
  "a rewrite rule": [
    {
      ...at,
      kind: "rule",
      name: "k",
      definition:
        "CREATE RULE k AS\n    ON DELETE TO app.goods DO ALSO NOTIFY g;",
      consequence: "reactionLost",
      reaction: "DELETE",
    },
    "it no longer acts on DELETE",
    NO_FORM,
  ],
}

describe("lostRuleText", () => {
  it.each(Object.entries(RULES))(
    "%s: names the rule, what stops and both ways out",
    (_name, [rule, effect, exit]) => {
      const text = lostRuleText(rule)
      expect(text).toContain("app.goods: the new metadata does not hold")
      expect(text).toContain(rule.name)
      expect(text).toContain(`[${rule.definition.replace(/\n {4}/, " ")}]`)
      expect(text).toMatch(/, so it (goes|changes): /)
      expect(text).toContain(`: ${effect}`)
      expect(text).toContain(exit)
      expect(text).toMatch(/To let it go, allow remove:app\.goods\.$/)
      expect(text).not.toMatch(/undefined|\n/)
      // Вихід, якого вид не має, не обіцяє, що рядок зникне
      expect(text.includes(NO_FORM)).toBe(exit === NO_FORM)
    }
  )

  it("reads as one sentence per fact", () => {
    expect(lostRuleText(RULES["a unique rule"]![0])).toBe(
      'app.goods: the new metadata does not hold the unique rule k [UNIQUE (code)], so it goes: values may repeat. To keep it, set unique (or unique: "ignoreCase") on the attribute that takes the column, and plan again. To let it go, allow remove:app.goods.'
    )
    expect(lostRuleText(RULES["an enum"]![0])).toContain(
      "the list of values of app.stage on column stage ["
    )
    expect(lostRuleText(RULES["a check of a domain"]![0])).toContain(
      'the domain rule "Word_check" of app.word on column code ['
    )
  })
})

it("removalItems gives one item per table and one line per rule", () => {
  const unique = RULES["a unique rule"]![0]
  const other: LostRule = { ...unique, schema: "crm", table: "My Orders" }
  const second: LostRule = { ...unique, name: "k2" }
  expect(removalItems([unique, other, second])).toEqual([
    {
      token: "remove:app.goods",
      summary: [lostRuleText(unique), lostRuleText(second)],
    },
    { token: 'remove:crm."My Orders"', summary: [lostRuleText(other)] },
  ])
  expect(removalItems([])).toEqual([])
})
