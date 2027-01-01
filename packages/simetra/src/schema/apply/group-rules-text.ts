import { quoteIdent } from "simetra/model"
import type { ActionChange, LostRule } from "./group-rules"
import type { ForeignKeyAction } from "./group-rules-facts"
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
  notNull: "NOT NULL of column",
  foreignKey: "foreign key",
  expression: "expression of column",
  identity: "identity of column",
  domain: "domain rule",
  enum: "list of values of",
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

const CHECKED =
  "declare it with nonNegative, positive, minValue, maxValue, pattern or minLength of the attribute, with a Ref to an Enumeration for a list of values, or with a row rule (ALTER TABLE ... ADD CONSTRAINT ... CHECK) in the SQL module of the object"
const REQUIRED =
  "set required on the attribute that takes the column; for a document or a standard attribute add the row rule CHECK (<column> IS NOT NULL) to the SQL module of the object"
/** Форми для цього вид не має: рядок лишиться, доки людина не погодиться. */
const noForm = (what: string, instead: string): string =>
  `A kind has no ${what}, so this line stays: ${instead}.`
/** Після цієї зміни метаданих рядок зникає. */
const keepBy = (change: string): string =>
  `To keep it, ${change}, and plan again.`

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

/** Що перестане діяти і чим оголосити правило у виді. */
function lossOf(rule: LostRule): { effect: string; exit: string } {
  switch (rule.consequence) {
    case "rowsMayRepeat":
      return {
        effect: "rows may repeat",
        exit: keepBy(
          "set unique on the attribute that takes a column of the key"
        ),
      }
    case "valuesMayRepeat":
      return {
        effect: "values may repeat",
        exit: keepBy(
          'set unique (or unique: "ignoreCase") on the attribute that takes the column'
        ),
      }
    case "ruleGone":
      return {
        effect: "rows that break it are no longer refused",
        exit:
          rule.kind === "exclusion"
            ? noForm(
                "exclusion rules",
                "check the rows in a beforeWrite subscription"
              )
            : rule.definition === "NOT NULL"
              ? keepBy(REQUIRED)
              : keepBy(CHECKED),
      }
    case "mayBeEmpty":
      return { effect: "the value may be empty", exit: keepBy(REQUIRED) }
    case "linkLost":
      return {
        effect: "a value may point to a row that does not exist",
        exit: keepBy(
          "make the attribute that takes the column a Ref to the object; in a table that stays a CustomTable keep the key in its foreignKeys"
        ),
      }
    case "actionChanged":
      return {
        effect: rule.changes.map(actionEffect).join("; "),
        exit: rule.changes.some((c) => c.now === "c" && c.was !== "c")
          ? // Каскад виду дає або корінь скоупу, або власник рядка ТЧ
            'To keep it where the scope root gives the cascade, set onRootDelete of the scope kind to "restrict", and plan again; a tabular row always goes with its owner, and its line stays.'
          : noForm(
              "such actions of a reference",
              "do the old action in a beforeDelete subscription"
            ),
      }
    case "notComputed":
      return {
        effect: "new rows get no computed value",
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
        effect: "values outside the list are no longer refused",
        exit: keepBy(
          "make the attribute that takes the column a Ref to an Enumeration with these values"
        ),
      }
    case "elementsNotProven":
      return {
        effect:
          "the plan cannot prove the rules of the array elements, so they may stop working",
        exit: noForm(
          "rules for array elements",
          "check the elements in a beforeWrite subscription"
        ),
      }
    case "reactionLost":
      return rule.kind === "trigger"
        ? {
            effect: `${rule.reaction} is no longer called`,
            exit: keepBy(
              `declare an EventSubscription with the handler ${rule.reaction}, the same event and the same changed attributes`
            ),
          }
        : {
            effect: `it no longer acts on ${rule.reaction}`,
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
 * Рядок переліку: правило, якого метадані не тримають, що перестане діяти й два
 * виходи — оголосити або погодитись.
 */
export function lostRuleText(rule: LostRule): string {
  const { effect, exit } = lossOf(rule)
  // Ім'я типу вже кваліфіковане й у лапках
  const typed =
    rule.kind === "enum" ||
    (rule.kind === "domain" && rule.domain === undefined)
  const name = `${typed ? rule.name : quoteIdent(rule.name)}${rule.domain === undefined ? "" : ` of ${rule.domain}`}`
  const column =
    rule.column === undefined || rule.column === rule.name
      ? ""
      : ` on column ${quoteIdent(rule.column)}`
  // Визначення правила перезапису Postgres друкує кількома рядками
  const definition = rule.definition.replace(/\s*\n\s*/g, " ")
  const fate = rule.consequence === "actionChanged" ? "changes" : "goes"
  return `${tableOf(rule)}: the new metadata does not hold the ${KIND_WORDS[rule.kind]} ${name}${column} [${definition}], so it ${fate}: ${effect}. ${exit} To let it go, allow ${removalToken(rule)}.`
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
