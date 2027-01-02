import { quoteIdent } from "simetra/model"
import type {
  ActionChange,
  LostRule,
  OutsideKey,
  ReplacedRule,
  RuleRef,
} from "./group-rules"
import type { ForeignKeyAction } from "./group-rules-facts"
import type { UniqueExit } from "./group-rules-unique"
import type { GroupSummary } from "./group-summary"
import type { PermissionItem, PermissionToken } from "./steps"

/**
 * Згода на старі правила групи, які зникають (спека промоції §8.1, §8.3): пункт
 * `remove:` на таблицю й текст рядка. Текст один на пункт дозволу й на вивід.
 */

const KIND_WORDS: Record<LostRule["kind"], string> = {
  primaryKey: "primary key",
  unique: "unique rule",
  check: "check",
  exclusion: "exclusion rule",
  notNull: "NOT NULL",
  foreignKey: "foreign key",
  expression: "expression",
  identity: "identity",
  domain: "domain rule",
  enum: "enum",
  trigger: "trigger",
  rule: "rewrite rule",
}

const ACTIONS: Record<ForeignKeyAction, string> = {
  a: "NO ACTION",
  r: "RESTRICT",
  c: "CASCADE",
  n: "SET NULL",
  d: "SET DEFAULT",
}

/**
 * Заголовок переліку: що спільне для кожного рядка. Токен стоїть біля пункту.
 */
export const LOST_RULES_HEADER =
  "Old rules that the new metadata does not hold. The apply refuses until the item of each table is allowed (remove:<schema>.<table>). To drop a line instead, declare its rule in the metadata and plan again; a rule can be declared only where an attribute takes the old column as it is."

const CHECKED =
  "To keep it, declare the same condition: nonNegative, positive, minValue, maxValue, pattern or minLength of the attribute, a Ref to an Enumeration for a list of values, or a row rule (ALTER TABLE ... ADD CONSTRAINT ... CHECK) in the SQL module of the object. A row rule takes no functions, no arithmetic and no order against a literal: such a condition has no form there, and its line stays."
const REQUIRED =
  "To keep it, set required on the attribute that takes the column; for a document or a standard attribute add the row rule CHECK (<column> IS NOT NULL) to the SQL module of the object."
/** Форми для цього вид не має: рядок лишиться, доки людина не погодиться. */
const noForm = (what: string, instead: string): string =>
  `A kind has no ${what}, so this line stays: ${instead}.`

function uniqueText(exit: UniqueExit): string {
  if (exit.form === "none")
    return "No unique rule of a kind matches it, so this line stays: check the values in a beforeWrite subscription."
  const on = `on the attribute that takes ${quoteIdent(exit.column)}`
  const unique = `unique: ${exit.ignoreCase === true ? '"ignoreCase"' : "true"}`
  switch (exit.form) {
    case "scope":
      return `The object has a scope, and unique holds within one value of the scope only, so this line stays; ${unique} ${on} still keeps the values apart within the scope.`
    case "withinParent":
      return `${unique} with uniqueWithin: "parent" ${on} refuses these repeats too, but the plan does not prove it, so this line stays.`
    default: {
      const set = `${unique}${exit.form === "withinOwner" ? ' with uniqueWithin: "owner"' : ""} ${on}`
      return exit.stricter === true
        ? `A kind has no unique rule of this form. Setting ${set} removes this line but is stricter: it also refuses repeats of ${quoteIdent(exit.column)} that the old rule allowed.`
        : `To keep it, set ${set}.`
    }
  }
}

function actionEffect({ on, was, now }: ActionChange): string {
  const change =
    on === "delete" ? "deleting a referenced row" : "changing a referenced key"
  if (was === now)
    return `on ${on} ${ACTIONS[was]} resets other columns than before`
  const effect = {
    a: "is refused while rows of this table refer to it",
    r: "is refused while rows of this table refer to it",
    c: `also ${on === "delete" ? "deletes" : "changes"} the rows of this table that refer to it`,
    n: "empties the reference in the rows of this table",
    d: "puts the default into the reference in the rows of this table",
  }[now]
  return `on ${on} ${ACTIONS[was]} becomes ${ACTIONS[now]}: ${change} ${effect}`
}

/** Вихід для зміненої дії ключа. */
const actionExit = ({ on, was, now }: ActionChange): string =>
  now === "c" && was !== "c"
    ? // Каскад виду дає або корінь скоупу, або власник рядка ТЧ
      'If the scope root gives the cascade, set onRootDelete of the scope kind to "restrict"; a tabular row always goes with its owner, and its line stays.'
    : on === "update"
      ? noForm(
          `action ON UPDATE ${ACTIONS[was]}`,
          "the key of a kind never changes; change a key of another table in a command"
        )
      : noForm(
          `action ON DELETE ${ACTIONS[was]}`,
          "do it in a beforeDelete subscription"
        )

/** Що перестане діяти й чим оголосити правило у виді. */
function lossOf(rule: LostRule): { effect: string; exit: string } {
  const column = rule.column === undefined ? "" : quoteIdent(rule.column)
  switch (rule.consequence) {
    case "rowsMayRepeat":
    case "valuesMayRepeat": {
      const { exit } = rule
      const values =
        exit.form === "none" || "stricter" in exit
          ? "values"
          : `values of ${quoteIdent(exit.column)}`
      return {
        effect: `${rule.consequence === "rowsMayRepeat" ? "rows with the same key" : values} may repeat`,
        exit: uniqueText(exit),
      }
    }
    case "ruleGone":
      return rule.definition === "NOT NULL"
        ? { effect: `${column} may be empty`, exit: REQUIRED }
        : {
            effect: "rows that break the rule are accepted",
            exit:
              rule.kind === "exclusion"
                ? noForm(
                    "exclusion rules",
                    "check the rows in a beforeWrite subscription"
                  )
                : CHECKED,
          }
    case "mayBeEmpty":
      return { effect: `${column} may be empty`, exit: REQUIRED }
    case "linkLost":
      return {
        effect: "a value may point to a row that does not exist",
        exit: "To keep it, make the attribute that takes the column a Ref to the object; in a table that stays a CustomTable keep the key in its foreignKeys.",
      }
    case "actionChanged":
      return {
        effect: rule.changes.map(actionEffect).join("; "),
        exit: rule.changes.map(actionExit).join(" "),
      }
    case "notComputed":
      return {
        effect: `new rows get no computed ${column}`,
        exit:
          rule.kind === "identity"
            ? noForm(
                "identity columns",
                "number the objects with numbering, or fill the value in a command"
              )
            : noForm(
                "computed columns",
                "compute the value in a beforeWrite subscription or in the query that reads it"
              ),
      }
    case "anyValue":
      return {
        effect: `${column} accepts values outside the list`,
        exit: "To keep it, make the attribute that takes the column a Ref to an Enumeration with these values.",
      }
    case "elementsNotProven":
      return {
        effect: `the rules of the elements of ${column} may stop working, the plan cannot prove them`,
        exit: noForm(
          "rules for array elements",
          "check the elements in a beforeWrite subscription"
        ),
      }
    case "reactionLost":
      return rule.kind === "trigger"
        ? {
            effect: `${rule.reaction} is no longer called`,
            exit: `To keep it, declare an EventSubscription with the handler ${rule.reaction}, the same event and the same changed attributes.`,
          }
        : {
            effect: `the table no longer reacts to ${rule.reaction}`,
            exit: noForm(
              "rewrite rules",
              "do the same in an EventSubscription"
            ),
          }
  }
}

const tableOf = (r: { schema: string; table: string }): string =>
  `${quoteIdent(r.schema)}.${quoteIdent(r.table)}`

/** Пункт згоди на правила таблиці; назва — стара. */
const removalToken = (r: { schema: string; table: string }): PermissionToken =>
  `remove:${tableOf(r)}`

/**
 * Рядок переліку: наслідок простими словами, правило з визначенням, вихід.
 * Таблицю й токен несе пункт, спільне правило — `LOST_RULES_HEADER`.
 */
export function lostRuleText(rule: LostRule): string {
  const { effect, exit } = lossOf(rule)
  const fate = rule.consequence === "actionChanged" ? "changes" : "goes"
  return `${effect}: ${ruleText(rule)} ${fate}. ${exit}`
}

function ruleText(rule: LostRule): string {
  if (rule.kind === "notNull") return "NOT NULL"
  // Визначення правила перезапису Postgres друкує кількома рядками
  const definition = `[${rule.definition.replace(/\s*\n\s*/g, " ")}]`
  const word = KIND_WORDS[rule.kind]
  // Ім'я колонки вже назвав наслідок
  if (rule.column === rule.name) return `${word} ${definition}`
  return `${ruleName(rule)} ${definition}`
}

/** Правило без визначення: вид, ім'я, колонка. */
function ruleName(rule: RuleRef): string {
  if (rule.kind === "notNull") return `NOT NULL ${quoteIdent(rule.name)}`
  const word = KIND_WORDS[rule.kind]
  if (rule.column === rule.name) return `${word} ${quoteIdent(rule.name)}`
  // Ім'я типу вже кваліфіковане й у лапках
  const typed = rule.column !== undefined && rule.domain === undefined
  return [
    word,
    typed ? rule.name : quoteIdent(rule.name),
    ...(rule.domain === undefined ? [] : [`of ${rule.domain}`]),
    ...(rule.column === undefined ? [] : [`on ${quoteIdent(rule.column)}`]),
  ].join(" ")
}

/** По пункту на таблицю, по рядку на правило; порядок — той, що в переліку. */
export function removalItems(lost: readonly LostRule[]): PermissionItem[] {
  const items = new Map<PermissionToken, string[]>()
  for (const rule of lost) {
    const token = removalToken(rule)
    items.set(token, [...(items.get(token) ?? []), lostRuleText(rule)])
  }
  return [...items].map(([token, summary]) => ({ token, summary }))
}

/** Форма тригера без його імені й таблиці; іншу форму не групуємо. */
const triggerShape = (definition: string): string =>
  definition
    .replace(/^(CREATE (?:CONSTRAINT )?TRIGGER) \S+ /, "$1 * ")
    .replace(/ ON \S+ /, " ON * ")

/**
 * Пункти `remove:` для виводу людині. Той самий тригер на кількох таблицях
 * (власна функція `updated_at`) дав би однаковий довгий рядок під кожною: він
 * друкується раз у `shared`, а згода лишається на таблицю. Пункти плану, які
 * погоджують, ця функція не міняє.
 */
export function removalReport(lost: readonly LostRule[]): {
  shared: string[]
  items: PermissionItem[]
} {
  const same = new Map<string, { reaction: string; rules: LostRule[] }>()
  for (const rule of lost) {
    if (rule.consequence !== "reactionLost" || rule.kind !== "trigger") continue
    const key = JSON.stringify([rule.reaction, triggerShape(rule.definition)])
    const group = same.get(key) ?? { reaction: rule.reaction, rules: [] }
    group.rules.push(rule)
    same.set(key, group)
  }
  const shared: string[] = []
  const pointers = new Map<LostRule, string>()
  for (const { reaction, rules } of same.values()) {
    const tables = [...new Set(rules.map(tableOf))]
    if (tables.length < 2) continue
    const first = rules[0]!
    shared.push(
      `The same trigger on ${tables.length} tables (${tables.join(", ")}), as on ${tableOf(first)}: ${lostRuleText(first)}`
    )
    for (const rule of rules)
      pointers.set(
        rule,
        `${reaction} is no longer called: ${ruleName(rule)} goes (the same trigger as above).`
      )
  }
  const items = new Map<PermissionToken, string[]>()
  for (const rule of lost) {
    const token = removalToken(rule)
    items.set(token, [
      ...(items.get(token) ?? []),
      pointers.get(rule) ?? lostRuleText(rule),
    ])
  }
  return {
    shared,
    items: [...items].map(([token, summary]) => ({ token, summary })),
  }
}

/** Правила переліком по таблицях. */
function byTable<T extends { schema: string; table: string }>(
  refs: readonly T[],
  name: (ref: T) => string
): string[] {
  const tables = new Map<string, string[]>()
  for (const ref of refs) {
    const table = tableOf(ref)
    tables.set(table, [...(tables.get(table) ?? []), name(ref)])
  }
  return [...tables].map(([table, names]) => `  ${table}: ${names.join(", ")}`)
}

const titled = (title: string, rows: readonly string[]): string[] =>
  rows.length === 0 ? [] : [title, ...rows]

const ruleList = (title: string, rules: readonly RuleRef[]): string[] =>
  titled(
    `${title} (${rules.length}):`,
    rules.length === 0 ? [] : byTable(rules, ruleName)
  )

const REMOVED_WORDS: Record<keyof GroupSummary["removed"], string> = {
  indexes: "indexes",
  defaults: "default values",
  comments: "comments",
  publications: "publication memberships",
  replicaIdentities: "REPLICA IDENTITY settings",
  sequences: "sequences",
}

function replacedRows(replaced: readonly ReplacedRule[]): string[] {
  const plain = replaced.filter(
    (r) => r.narrowed === undefined && r.by === undefined
  )
  const narrowed = replaced.filter((r) => r.narrowed !== undefined)
  const numbered = replaced.filter((r) => r.by === "lineNumber")
  return titled(`replaced rules (${replaced.length}):`, [
    ...byTable(plain, ruleName),
    ...byTable(
      narrowed,
      (r) =>
        `${ruleName(r)} is now a subscription, which for ${r.narrowed!.map(quoteIdent).join(", ")} reacts only when the value really changes`
    ),
    ...byTable(numbered, ruleName).map(
      (row) => `${row} (the platform keeps the line number)`
    ),
  ])
}

const outsideKey = (k: OutsideKey): string =>
  [
    `${ruleName(k)} -> ${tableOf({ schema: k.toSchema, table: k.toTable })}`,
    ...(k.onDelete === "a" ? [] : [`ON DELETE ${ACTIONS[k.onDelete]}`]),
    ...(k.onUpdate === "a" ? [] : [`ON UPDATE ${ACTIONS[k.onUpdate]}`]),
  ].join(" ")

function rightsRows(rights: GroupSummary["rights"]): string[] {
  return titled(
    "policies and grants of the old tables that go, the rights of the new objects apply instead:",
    rights.flatMap((t) => {
      const table = tableOf(t)
      const counts = [
        ...(t.policies === 0 ? [] : [`policies: ${t.policies}`]),
        ...(t.grants === 0 ? [] : [`grants: ${t.grants}`]),
      ]
      return [
        ...(counts.length === 0 ? [] : [`  ${table}: ${counts.join(", ")}`]),
        ...t.access.map(
          ({ role, read, write }) =>
            `  ${table}: role ${role === "PUBLIC" ? role : quoteIdent(role)} loses ${[...(read ? ["SELECT"] : []), ...write].join(", ")}`
        ),
      ]
    })
  )
}

/**
 * Підсумок групи рядками (спека промоції §8.1, «Підсумок, без згоди»). Порожній
 * перелік і нульова кількість рядка не дають.
 */
export function groupSummaryText(summary: GroupSummary): string[] {
  const removed = Object.entries(REMOVED_WORDS).flatMap(([key, word]) => {
    const n = summary.removed[key as keyof GroupSummary["removed"]]
    return n === 0 ? [] : [`${word}: ${n}`]
  })
  const dates = byTable(
    summary.filled,
    (c) => `${quoteIdent(c.column)} (${c.default})`
  )
  return [
    ...replacedRows(summary.replaced),
    ...ruleList(
      "rules over columns that no attribute takes, they go",
      summary.unclaimed
    ),
    ...ruleList(
      "rules that did not act on the target, they go",
      summary.inactive
    ),
    ...titled(
      "foreign keys from tables outside the plan stay with their actions:",
      byTable(summary.outsideKeys, outsideKey)
    ),
    ...(summary.widened.length === 0
      ? []
      : [
          `columns whose length or precision limit gets wider or goes: ${summary.widened.length}`,
        ]),
    ...(removed.length === 0
      ? []
      : [`removed from the old tables: ${removed.join(", ")}`]),
    ...titled(
      "old columns that no attribute or expression takes, they stay as deferred columns:",
      byTable(
        summary.deferred.filter((c) => c.use === "unused"),
        (c) =>
          c.column === c.to
            ? quoteIdent(c.column)
            : `${quoteIdent(c.column)} (now ${quoteIdent(c.to)})`
      )
    ),
    ...titled(
      "dates that the description does not give, existing rows take the default:",
      dates
    ),
    ...rightsRows(summary.rights),
    ...titled(
      "old tables whose policies also held for their owner (FORCE ROW LEVEL SECURITY); the table of a kind has no FORCE, so functions that run as the owner (SECURITY DEFINER) now see all rows:",
      summary.unforced.map((t) => `  ${tableOf(t)}`)
    ),
  ]
}
