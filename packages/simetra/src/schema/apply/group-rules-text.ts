import { quoteIdent } from "simetra/model"
import type {
  ActionChange,
  KeyLink,
  LostRule,
  OutsideKey,
  ReplacedRule,
  RuleRef,
} from "./group-rules"
import type { ForeignKeyAction } from "./group-rules-facts"
import type { UniqueCause, UniqueExit } from "./group-rules-unique"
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
  sequenceDefault: "sequence default",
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
/** Чи лишає порада рядок: за цим відсилка на неї називає себе. */
type Way = "keep" | "stays" | "stricter"

/** Порада рядка; `why` — те, що належить лише цьому правилу. */
interface Advice {
  way: Way
  why?: string
  advice: string
}

/** Форми для цього вид не має: рядок лишиться, доки людина не погодиться. */
const noForm = (what: string, instead: string): Advice => ({
  way: "stays",
  advice: `A kind has no ${what}, so this line stays: ${instead}.`,
})
const keep = (advice: string): Advice => ({ way: "keep", advice })

/** Підписка бачить лише свій запис: сказати це там, де її радять замість бази. */
const NOT_ATOMIC = "which does not stop two writes made at the same moment"

/** Назва колонки в наслідку — завжди в лапках, а не лише коли так вимагає SQL. */
const named = (column: string): string => `"${column.replaceAll('"', '""')}"`
const allNamed = (columns: readonly string[]): string =>
  columns.map(named).join(", ")

const CAUSES: Record<UniqueCause["reason"], (column: string) => string> = {
  computed: (column) => `no attribute takes ${column} as it is`,
  otherType: (column) =>
    `the attribute that takes ${column} has another type, and the plan does not prove that equal values stay equal`,
  function: () => "it is over an expression that a kind cannot declare",
  columns: () => "it is over several columns",
  nullsNotDistinct: () =>
    "it treats empty values as equal (NULLS NOT DISTINCT), which no unique rule of a kind is proven to do",
}

function uniqueAdvice(exit: UniqueExit): Advice {
  if (exit.form === "none") {
    const { cause } = exit
    const because =
      cause === undefined
        ? ""
        : `: ${CAUSES[cause.reason]("column" in cause ? named(cause.column) : "")}`
    return {
      way: "stays",
      why: `No unique rule of a kind matches it${because}.`,
      advice: `This line stays: check the values in a beforeWrite subscription, ${NOT_ATOMIC}.`,
    }
  }
  const on = `on the attribute that takes ${quoteIdent(exit.column)}`
  const unique = `unique: ${exit.ignoreCase === true ? '"ignoreCase"' : "true"}`
  switch (exit.form) {
    case "scope":
      return {
        way: "stays",
        advice: `The object has a scope, and unique holds within one value of the scope only, so this line stays; ${unique} ${on} still keeps the values apart within the scope.`,
      }
    case "withinParent":
      return {
        way: "stays",
        advice: `${unique} with uniqueWithin: "parent" ${on} refuses these repeats too, but the plan does not prove it, so this line stays.`,
      }
    default: {
      const set = `${unique}${exit.form === "withinOwner" ? ' with uniqueWithin: "owner"' : ""} ${on}`
      return exit.stricter === true
        ? {
            way: "stricter",
            why: "A kind has no unique rule of this form.",
            advice: `Setting ${set} removes this line but is stricter: it also refuses repeats of ${quoteIdent(exit.column)} that the old rule allowed.`,
          }
        : keep(`To keep it, set ${set}.`)
    }
  }
}

function actionEffect(link: KeyLink, { on, was, now }: ActionChange): string {
  const columns = allNamed(link.columns)
  const row = `a row of ${tableOf(link.to)}`
  const change =
    on === "delete" ? `deleting ${row}` : `changing the key of ${row}`
  if (was === now)
    return `on ${on} ${ACTIONS[was]} resets other columns of ${columns} than before`
  const refused = `is refused while ${columns} of this table ${link.columns.length === 1 ? "refers" : "refer"} to it`
  const effect = {
    a: refused,
    r: refused,
    c:
      on === "delete"
        ? `also deletes the rows of this table that refer to it by ${columns}`
        : `also changes ${columns} of this table`,
    n: `empties ${columns} of this table`,
    d: `puts the default into ${columns} of this table`,
  }[now]
  return `on ${on} ${ACTIONS[was]} becomes ${ACTIONS[now]}: ${change} ${effect}`
}

/** Вихід для зміненої дії ключа. */
const actionExit = ({ on, was, now }: ActionChange): Advice =>
  now === "c" && was !== "c"
    ? // Каскад виду дає або корінь скоупу, або власник рядка ТЧ
      keep(
        'If the scope root gives the cascade, set onRootDelete of the scope kind to "restrict"; a tabular row always goes with its owner, and its line stays.'
      )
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
function lossOf(rule: LostRule): Advice & { effect: string } {
  const column = rule.column === undefined ? "" : named(rule.column)
  switch (rule.consequence) {
    case "rowsMayRepeat":
    case "valuesMayRepeat": {
      const { exit } = rule
      const key = allNamed(
        exit.over ?? (exit.form === "none" ? [] : [exit.column])
      )
      const effect =
        rule.consequence === "rowsMayRepeat"
          ? `rows with the same key ${key}`
          : `values of ${key}`
      return {
        effect: `${key === "" ? effect.replace(/( of)? $/, "") : effect} may repeat`,
        ...uniqueAdvice(exit),
      }
    }
    case "ruleGone": {
      if (rule.definition === "NOT NULL")
        return { effect: `${column} may be empty`, ...keep(REQUIRED) }
      const on = column === "" ? "" : ` on ${column}`
      return {
        effect: `rows that break the rule${on} are accepted`,
        ...(rule.kind === "exclusion"
          ? noForm(
              "exclusion rules",
              `check the rows in a beforeWrite subscription, ${NOT_ATOMIC}`
            )
          : keep(CHECKED)),
      }
    }
    case "mayBeEmpty":
      return { effect: `${column} may be empty`, ...keep(REQUIRED) }
    case "linkLost":
      return {
        effect: `${allNamed(rule.link.columns)} may point to a row of ${tableOf(rule.link.to)} that does not exist`,
        ...keep(
          "To keep it, make the attribute that takes the column a Ref to the object; in a table that stays a CustomTable keep the key in its foreignKeys."
        ),
      }
    case "actionChanged": {
      const exits = rule.changes.map(actionExit)
      return {
        effect: rule.changes
          .map((change) => actionEffect(rule.link, change))
          .join("; "),
        way: exits.some((e) => e.way === "keep") ? "keep" : "stays",
        advice: exits.map((e) => e.advice).join(" "),
      }
    }
    case "notComputed":
      // Правда завжди: записане лишається і в колонці на місці, і у відкладеній,
      // хоч реквізит тоді бере інший вираз
      return {
        effect: `${column} is no longer computed for new rows; existing values do not change`,
        ...(rule.kind === "identity" || rule.kind === "sequenceDefault"
          ? noForm(
              "columns numbered from a sequence",
              "number the objects with numbering, or fill the value in a command"
            )
          : noForm(
              "computed columns",
              "compute the value in a beforeWrite subscription or in the query that reads it"
            )),
      }
    case "anyValue":
      return {
        effect: `${column} accepts values outside the list`,
        ...keep(
          "To keep it, make the attribute that takes the column a Ref to an Enumeration with these values."
        ),
      }
    case "elementsNotProven":
      return {
        effect: `the rules of the elements of ${column} may stop working, the plan cannot prove them`,
        ...noForm(
          "rules for array elements",
          "check the elements in a beforeWrite subscription"
        ),
      }
    case "reactionLost":
      return rule.kind === "trigger"
        ? {
            effect: `${rule.reaction} is no longer called`,
            ...keep(
              `To keep it, declare an EventSubscription with the handler ${rule.reaction}, the same event and the same changed attributes.`
            ),
          }
        : {
            effect: `the table no longer reacts to ${rule.reaction}`,
            ...noForm("rewrite rules", "do the same in an EventSubscription"),
          }
  }
}

const tableOf = (r: { schema: string; table: string }): string =>
  `${quoteIdent(r.schema)}.${quoteIdent(r.table)}`

/** Пункт згоди на правила таблиці; назва — стара. */
const removalToken = (r: { schema: string; table: string }): PermissionToken =>
  `remove:${tableOf(r)}`

/** Рядок переліку без поради й порада окремо: її згортає вивід. */
function lostParts(rule: LostRule): {
  head: string
  advice: string
  way: Way
} {
  const { effect, way, why, advice } = lossOf(rule)
  const fate = rule.consequence === "actionChanged" ? "changes" : "goes"
  const head = `${effect}: ${ruleText(rule)} ${fate}.`
  return { head: why === undefined ? head : `${head} ${why}`, advice, way }
}

/**
 * Рядок переліку: наслідок простими словами, правило з визначенням, вихід.
 * Таблицю й токен несе пункт, спільне правило — `LOST_RULES_HEADER`.
 */
export function lostRuleText(rule: LostRule): string {
  const { head, advice } = lostParts(rule)
  return `${head} ${advice}`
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
export function removalItems(
  lost: readonly LostRule[],
  line: (rule: LostRule) => string = lostRuleText
): PermissionItem[] {
  const items = new Map<PermissionToken, string[]>()
  for (const rule of lost) {
    const token = removalToken(rule)
    items.set(token, [...(items.get(token) ?? []), line(rule)])
  }
  return [...items].map(([token, summary]) => ({ token, summary }))
}

const REFERENCE: Record<Way, string> = {
  keep: "To keep it",
  stays: "This line stays",
  stricter: "To drop this line",
}

/**
 * Пункти `remove:` для виводу людині. Порада, яку несуть два рядки чи більше,
 * друкується раз у `advice` під номером, а рядок на неї відсилає; решта рядка —
 * своя. Пункти плану, які погоджують, тримають повний текст.
 */
export function removalReport(lost: readonly LostRule[]): {
  advice: string[]
  items: PermissionItem[]
} {
  const uses = new Map<string, number>()
  for (const rule of lost) {
    const { advice } = lostParts(rule)
    uses.set(advice, (uses.get(advice) ?? 0) + 1)
  }
  const numbers = new Map<string, number>()
  // У порядку пунктів плану (`comparePermissionItems`), щоб номери росли
  // згори вниз
  const printed = [...lost].sort((a, b) => {
    const [x, y] = [removalToken(a), removalToken(b)]
    return x < y ? -1 : x > y ? 1 : 0
  })
  const items = removalItems(printed, (rule) => {
    const { head, advice, way } = lostParts(rule)
    if (uses.get(advice)! < 2) return `${head} ${advice}`
    const n = numbers.get(advice) ?? numbers.size + 1
    numbers.set(advice, n)
    return `${head} ${REFERENCE[way]}: see [${n}]`
  })
  return {
    advice: [...numbers].map(([advice, n]) => `[${n}] ${advice}`),
    items,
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
