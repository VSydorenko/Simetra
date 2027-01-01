import { expect, it } from "vitest"
import {
  LOST_RULES_HEADER,
  lostRuleText,
  removalItems,
  type LostRule,
  type UniqueExit,
} from "simetra/schema"

/**
 * Рядок переліку правил групи (спека промоції §8.1): наслідок, правило з
 * визначенням, вихід. Тексти — дослівно: за ними людина погоджує. Чи прибирає
 * порада рядок, доводять `group-rules-advice` і `group-rules`.
 */

const at = { schema: "app", table: "goods" } as const
const unique = (exit: UniqueExit, over: Partial<LostRule> = {}): LostRule =>
  ({
    ...at,
    kind: "unique",
    name: "k",
    definition: "UNIQUE (code)",
    consequence: "valuesMayRepeat",
    exit,
    ...over,
  }) as LostRule
const code = { column: "code" }
const check = (over: Partial<LostRule>): LostRule =>
  ({
    ...at,
    kind: "check",
    name: "k",
    definition: "CHECK ((n > 0))",
    consequence: "ruleGone",
    ...over,
  }) as LostRule
const key = (over: object): LostRule =>
  ({
    ...at,
    kind: "foreignKey",
    name: "k",
    definition: "FOREIGN KEY (a) REFERENCES app.b(id)",
    ...over,
  }) as LostRule

const CONDITION =
  "To keep it, declare the same condition: nonNegative, positive, minValue, maxValue, pattern or minLength of the attribute, a Ref to an Enumeration for a list of values, or a row rule (ALTER TABLE ... ADD CONSTRAINT ... CHECK) in the SQL module of the object. A row rule takes no functions, no arithmetic and no order against a literal: such a condition has no form there, and its line stays."
const REQUIRED =
  "To keep it, set required on the attribute that takes the column; for a document or a standard attribute add the row rule CHECK (<column> IS NOT NULL) to the SQL module of the object."

it.each<[string, LostRule, string]>([
  [
    "a primary key",
    unique({ form: "unique", ...code }, {
      kind: "primaryKey",
      name: "goods_pkey",
      definition: "PRIMARY KEY (code)",
      consequence: "rowsMayRepeat",
    } as Partial<LostRule>),
    "rows with the same key may repeat: primary key goods_pkey [PRIMARY KEY (code)] goes. To keep it, set unique: true on the attribute that takes code.",
  ],
  [
    "a unique rule",
    unique({ form: "unique", ...code }),
    "values of code may repeat: unique rule k [UNIQUE (code)] goes. To keep it, set unique: true on the attribute that takes code.",
  ],
  [
    "a unique rule without case",
    unique({ form: "unique", ...code, ignoreCase: true }),
    'values of code may repeat: unique rule k [UNIQUE (code)] goes. To keep it, set unique: "ignoreCase" on the attribute that takes code.',
  ],
  [
    "a unique rule within the owner",
    unique({ form: "withinOwner", ...code }),
    'values of code may repeat: unique rule k [UNIQUE (code)] goes. To keep it, set unique: true with uniqueWithin: "owner" on the attribute that takes code.',
  ],
  [
    "a unique rule that only a stricter one holds",
    unique({ form: "unique", ...code, stricter: true }),
    "values may repeat: unique rule k [UNIQUE (code)] goes. A kind has no unique rule of this form. Setting unique: true on the attribute that takes code removes this line but is stricter: it also refuses repeats of code that the old rule allowed.",
  ],
  [
    "a unique rule across scopes",
    unique({ form: "scope", ...code }),
    "values of code may repeat: unique rule k [UNIQUE (code)] goes. The object has a scope, and unique holds within one value of the scope only, so this line stays; unique: true on the attribute that takes code still keeps the values apart within the scope.",
  ],
  [
    "a unique rule within the parent",
    unique({ form: "withinParent", ...code }),
    'values of code may repeat: unique rule k [UNIQUE (code)] goes. unique: true with uniqueWithin: "parent" on the attribute that takes code refuses these repeats too, but the plan does not prove it, so this line stays.',
  ],
  [
    "a unique rule that no kind has",
    unique({ form: "none" }),
    "values may repeat: unique rule k [UNIQUE (code)] goes. No unique rule of a kind matches it, so this line stays: check the values in a beforeWrite subscription.",
  ],
  [
    "a check",
    check({}),
    `rows that break the rule are accepted: check k [CHECK ((n > 0))] goes. ${CONDITION}`,
  ],
  [
    "a check of a domain",
    check({
      kind: "domain",
      name: "Word_check",
      domain: "app.word",
      column: "code",
    }),
    `rows that break the rule are accepted: domain rule "Word_check" of app.word on code [CHECK ((n > 0))] goes. ${CONDITION}`,
  ],
  [
    "NOT NULL of a domain",
    check({
      kind: "domain",
      name: "app.word",
      column: "code",
      definition: "NOT NULL",
    }),
    `code may be empty: domain rule app.word on code [NOT NULL] goes. ${REQUIRED}`,
  ],
  [
    "NOT NULL",
    check({
      kind: "notNull",
      name: "code",
      column: "code",
      definition: "NOT NULL",
      consequence: "mayBeEmpty",
    } as Partial<LostRule>),
    `code may be empty: NOT NULL goes. ${REQUIRED}`,
  ],
  [
    "an exclusion",
    check({ kind: "exclusion", definition: "EXCLUDE USING gist (r WITH &&)" }),
    "rows that break the rule are accepted: exclusion rule k [EXCLUDE USING gist (r WITH &&)] goes. A kind has no exclusion rules, so this line stays: check the rows in a beforeWrite subscription.",
  ],
  [
    "a foreign key",
    key({ consequence: "linkLost" }),
    "a value may point to a row that does not exist: foreign key k [FOREIGN KEY (a) REFERENCES app.b(id)] goes. To keep it, make the attribute that takes the column a Ref to the object; in a table that stays a CustomTable keep the key in its foreignKeys.",
  ],
  [
    "a lost action",
    key({
      consequence: "actionChanged",
      changes: [{ on: "delete", was: "c", now: "a" }],
    }),
    "on delete CASCADE becomes NO ACTION: deleting a referenced row is refused while rows of this table refer to it: foreign key k [FOREIGN KEY (a) REFERENCES app.b(id)] changes. A kind has no action ON DELETE CASCADE, so this line stays: do it in a beforeDelete subscription.",
  ],
  [
    // Кожна зміна має свій вихід
    "a new cascade and a lost action",
    key({
      consequence: "actionChanged",
      changes: [
        { on: "delete", was: "a", now: "c" },
        { on: "update", was: "n", now: "a" },
      ],
    }),
    'on delete NO ACTION becomes CASCADE: deleting a referenced row also deletes the rows of this table that refer to it; on update SET NULL becomes NO ACTION: changing a referenced key is refused while rows of this table refer to it: foreign key k [FOREIGN KEY (a) REFERENCES app.b(id)] changes. If the scope root gives the cascade, set onRootDelete of the scope kind to "restrict"; a tabular row always goes with its owner, and its line stays. A kind has no action ON UPDATE SET NULL, so this line stays: the key of a kind never changes; change a key of another table in a command.',
  ],
  [
    "an action over other columns",
    key({
      consequence: "actionChanged",
      changes: [{ on: "delete", was: "n", now: "n" }],
    }),
    "on delete SET NULL resets other columns than before: foreign key k [FOREIGN KEY (a) REFERENCES app.b(id)] changes. A kind has no action ON DELETE SET NULL, so this line stays: do it in a beforeDelete subscription.",
  ],
  [
    "a computed column",
    check({
      kind: "expression",
      name: "twice",
      column: "twice",
      definition: "GENERATED ALWAYS AS ((n * 2)) STORED",
      consequence: "notComputed",
    } as Partial<LostRule>),
    "new rows get no computed twice: expression [GENERATED ALWAYS AS ((n * 2)) STORED] goes. A kind has no computed columns, so this line stays: compute the value in a beforeWrite subscription or in the query that reads it.",
  ],
  [
    "an identity",
    check({
      kind: "identity",
      name: "no",
      column: "no",
      definition: "GENERATED ALWAYS AS IDENTITY",
      consequence: "notComputed",
    } as Partial<LostRule>),
    "new rows get no computed no: identity [GENERATED ALWAYS AS IDENTITY] goes. A kind has no identity columns, so this line stays: number the objects with numbering, or fill the value in a command.",
  ],
  [
    "an enum",
    check({
      kind: "enum",
      name: "app.stage",
      column: "stage",
      definition: "ENUM ('a', 'b')",
      consequence: "anyValue",
    } as Partial<LostRule>),
    "stage accepts values outside the list: enum app.stage on stage [ENUM ('a', 'b')] goes. To keep it, make the attribute that takes the column a Ref to an Enumeration with these values.",
  ],
  [
    "array elements",
    check({
      kind: "domain",
      name: "app.word[]",
      column: "words",
      definition: "app.word[]",
      consequence: "elementsNotProven",
    } as Partial<LostRule>),
    "the rules of the elements of words may stop working, the plan cannot prove them: domain rule app.word[] on words [app.word[]] goes. A kind has no rules for array elements, so this line stays: check the elements in a beforeWrite subscription.",
  ],
  [
    "a trigger",
    check({
      kind: "trigger",
      definition: "CREATE TRIGGER k",
      consequence: "reactionLost",
      reaction: "app.audit",
    } as Partial<LostRule>),
    "app.audit is no longer called: trigger k [CREATE TRIGGER k] goes. To keep it, declare an EventSubscription with the handler app.audit, the same event and the same changed attributes.",
  ],
  [
    "a rewrite rule",
    check({
      kind: "rule",
      definition:
        "CREATE RULE k AS\n    ON DELETE TO app.goods DO ALSO NOTIFY g;",
      consequence: "reactionLost",
      reaction: "DELETE",
    } as Partial<LostRule>),
    "the table no longer reacts to DELETE: rewrite rule k [CREATE RULE k AS ON DELETE TO app.goods DO ALSO NOTIFY g;] goes. A kind has no rewrite rules, so this line stays: do the same in an EventSubscription.",
  ],
])("says what stops, the rule and the way out: %s", (_name, rule, text) => {
  expect(lostRuleText(rule)).toBe(text)
})

it("leaves the table, the token and the common rule to the item and the header", () => {
  expect(LOST_RULES_HEADER).toContain("remove:<schema>.<table>")
  expect(LOST_RULES_HEADER).toContain("plan again")
  const text = lostRuleText(unique({ form: "unique", ...code }))
  expect(text).not.toMatch(/app\.goods|remove:|plan again/)
})

it("removalItems gives one item per table and one line per rule", () => {
  const first = unique({ form: "unique", ...code })
  const other: LostRule = { ...first, schema: "crm", table: "My Orders" }
  const second: LostRule = { ...first, name: "k2" }
  expect(removalItems([first, other, second])).toEqual([
    {
      token: "remove:app.goods",
      summary: [lostRuleText(first), lostRuleText(second)],
    },
    { token: 'remove:crm."My Orders"', summary: [lostRuleText(other)] },
  ])
  expect(removalItems([])).toEqual([])
})
