import type { Node } from "libpg-query"
import {
  findStyleFreeColumn,
  keyColumnOf,
  withoutLocations,
  type SqlParser,
} from "simetra/compiler"
import {
  isObjectTable,
  pgEnumTypeName,
  quoteIdent,
  tabularParentColumn,
  type AttributeCase,
  type CatalogColumn,
  type CatalogModel,
  type CatalogTable,
  type PhysicalSnapshot,
} from "simetra/model"
import type { EngineScope } from "../engine"
import {
  columnFactKey,
  type ColumnTakers,
  type GroupMove,
  type GroupTable,
  type LiveColumn,
  type LiveColumns,
} from "./group-move"
import type {
  CheckFacts,
  ForeignKeyAction,
  ForeignKeyFacts,
  GroupRule,
  KeyFacts,
  ReactionFacts,
} from "./group-rules-facts"
import type {
  DesiredRules,
  ReplayedRule,
  ReplayOutcome,
  RuleReplay,
} from "./group-rules-replay"
import type { EquivalenceObject } from "./promotion"
import {
  changedColumns,
  constraintNode,
  contentConditions,
  labelCheck,
  replacedTrigger,
  sameAction,
  strings,
  triggerShape,
  type LabelCheck,
  type TriggerTarget,
} from "./promotion/replacements"
import { tableKey } from "./table-key"

/**
 * Суд старих правил групи (спека промоції §8.1): кожне правило цілі — замінене
 * бажаним станом, рядок переліку чи рядок підсумку. Чисте порівняння фактів.
 * Чого не доведено, те в переліку: хибне «замінено» — мовчазна втрата правила.
 */

export const RULE_KINDS = [
  "primaryKey",
  "unique",
  "check",
  "exclusion",
  "notNull",
  "foreignKey",
  "expression",
  "identity",
  "domain",
  "enum",
  "trigger",
  "rule",
] as const

/** Старе правило; кожна назва — стара. */
export interface RuleRef {
  kind: (typeof RULE_KINDS)[number]
  schema: string
  table: string
  /**
   * Ім'я обмеження, індексу, тригера чи правила перезапису; у `NOT NULL`,
   * виразу й identity — колонка, у `NOT NULL` домену та в енаму — сам тип.
   */
  name: string
  /** Лише правило однієї колонки: `NOT NULL`, вираз, identity, домен, енам. */
  column?: string
  /** Ланка домену, якій належить `CHECK`. */
  domain?: string
}

/** Дія ключа, яка стала іншою. */
export interface ActionChange {
  on: "delete" | "update"
  was: ForeignKeyAction
  now: ForeignKeyAction
}

/** Що перестане діяти, коли правило зникне. */
export type RuleLoss =
  /** Рядки можуть повторюватись: первинний ключ. */
  | { consequence: "rowsMayRepeat" }
  /** Значення можуть повторюватись: унікальність. */
  | { consequence: "valuesMayRepeat" }
  /** Правило зникає: `CHECK`, `EXCLUDE`, домен. */
  | { consequence: "ruleGone" }
  | { consequence: "mayBeEmpty" }
  | { consequence: "linkLost" }
  /** Зв'язок лишається, а дія інша. */
  | { consequence: "actionChanged"; changes: ActionChange[] }
  /** Значення більше не обчислюється: вираз, identity. */
  | { consequence: "notComputed" }
  /** Значення поза переліком енаму більше не відхиляються. */
  | { consequence: "anyValue" }
  /** Правила елемента масиву (домену чи енаму) не прочитано, тож не доведено. */
  | { consequence: "elementsNotProven" }
  /** `reaction` — функція тригера чи подія правила перезапису. */
  | { consequence: "reactionLost"; reaction: string }

export type LostRule = RuleRef & { definition: string } & RuleLoss

/**
 * `narrowed` — лише тригер `UPDATE OF`, який замінила підписка: старі колонки, на
 * яких реакція тепер іде лише за справжньої зміни значення.
 */
export type ReplacedRule = RuleRef & { narrowed?: string[] }

/** Ключ з-поза межі плану, який лишається зі своєю дією. */
export interface OutsideKey extends RuleRef {
  toSchema: string
  toTable: string
  onDelete: ForeignKeyAction
  onUpdate: ForeignKeyAction
}

/** Колонка, чию довжину чи точність перехід розширив або зняв. */
export interface WidenedColumn {
  schema: string
  table: string
  column: string
  was: string
  now: string
}

/**
 * Присуд про кожне старе правило: рівно один запис в одному з переліків `lost`,
 * `replaced`, `unclaimed`, `inactive`, `outsideKeys`, `silent`. Згоди просить
 * лише `lost`. Порядок не залежить від порядку фактів.
 */
export interface RuleFindings {
  lost: LostRule[]
  replaced: ReplacedRule[]
  /** Усі колонки правила — ті, яких ніхто не бере. */
  unclaimed: RuleRef[]
  /** Правило, яке на цілі не діяло. */
  inactive: RuleRef[]
  outsideKeys: OutsideKey[]
  /**
   * Рядка не дають: `NOT NULL` колонки первинного ключа, що вже в `lost`, і ключ
   * з-поза межі без дії, якого перехід не торкається.
   */
  silent: (RuleRef & { why: "listedPrimaryKey" | "outsideKeyStays" })[]
  widened: WidenedColumn[]
  /** Про що суд уже сказав: за цим упізнають крок двигуна (Р-1763-11). */
  judged: {
    /** `NOT NULL` колонки, що лишається на місці; `to` — як її називає двигун. */
    notNull: {
      schema: string
      table: string
      column: string
      to: { table: string; column: string }
    }[]
    /** Ключі в межі плану з таблиць поза групою. */
    foreignKeys: { schema: string; table: string; name: string }[]
  }
}

export interface RuleJudgeInput {
  move: GroupMove
  /** `readGroupRules` і `readLiveColumns` живої цілі. */
  rules: readonly GroupRule[]
  columns: LiveColumns
  /** `columnTakers` і `replayGroupRules` того самого переходу. */
  takers: ReadonlyMap<string, ColumnTakers>
  replay: readonly RuleReplay[]
  /** Каталог цілі: типи, `NOT NULL`, вирази й identity старих колонок. */
  source: Pick<CatalogModel, "tables" | "enumTypes">
  scope: EngineScope
  /** Каталог бажаної тіні й `readDesiredRules` на ній. */
  desired: CatalogModel
  desiredRules: DesiredRules
  /** Фізична модель: ключі видів і умова змісту тригерів. */
  physical: Pick<PhysicalSnapshot, "tables">
  attributeCase: AttributeCase
  parse: SqlParser
}

type Fate =
  | { in: "replaced"; narrowed?: string[] }
  | { in: "unclaimed" | "inactive" | "outsideKeys" }
  | { in: "silent"; why: RuleFindings["silent"][number]["why"] }
  | { in: "lost"; loss: RuleLoss }

/** Правило, його текст для переліку й присуд; зовнішній ключ — ще й факти. */
interface Judged {
  rule: RuleRef
  definition: string
  fate: Fate
  key?: GroupRule & { kind: "foreignKey" }
}

const REPLACED: Fate = { in: "replaced" }
const UNCLAIMED: Fate = { in: "unclaimed" }
const INACTIVE: Fate = { in: "inactive" }
const lost = (loss: RuleLoss): Fate => ({ in: "lost", loss })
const fate = (held: boolean, loss: RuleLoss): Fate =>
  held ? REPLACED : lost(loss)

/** Таблиця групи з обох боків переходу. */
interface Sides {
  table: GroupTable
  old: CatalogTable
  now: CatalogTable
}

interface Court extends RuleJudgeInput {
  sides: ReadonlyMap<string, Sides>
  outcomes: ReadonlyMap<string, readonly ReplayOutcome[]>
  enums: ReadonlySet<string>
  content: TriggerTarget["content"]
}

export function judgeGroupRules(p: RuleJudgeInput): RuleFindings {
  const c: Court = {
    ...p,
    sides: new Map(
      p.move.tables.map((table) => [
        tableKey(table.schema, table.from),
        {
          table,
          old: tableIn(p.source.tables, table.schema, table.from),
          now: tableIn(p.desired.tables, table.schema, table.to),
        },
      ])
    ),
    outcomes: new Map(p.replay.map((r) => [replayKey(r.rule), r.variants])),
    enums: enumTypes(p),
    content: contentConditions(p),
  }
  const judged = p.rules.flatMap((r) => judgeRule(c, r))
  const listedKeys = new Set(
    judged
      .filter((j) => j.rule.kind === "primaryKey" && j.fate.in === "lost")
      .map((j) => tableKey(j.rule.schema, j.rule.table))
  )
  for (const s of c.sides.values())
    judged.push(
      ...s.old.columns.flatMap((column) =>
        judgeColumn(
          c,
          s,
          column,
          s.table.key.includes(column.name) &&
            listedKeys.has(tableKey(s.table.schema, s.table.from))
        )
      )
    )
  return findingsOf(c, judged)
}

/** Кожен присуд — в один перелік; двічі те саме правило — зламаний конвеєр. */
function findingsOf(c: Court, judged: readonly Judged[]): RuleFindings {
  const byKey = new Map<string, Judged>()
  for (const j of judged) {
    const { kind, schema, table, column, domain, name } = j.rule
    const key = JSON.stringify([
      kind,
      schema,
      table,
      column ?? "",
      domain ?? "",
      name,
    ])
    if (byKey.has(key)) throw new Error(`group rules: ${key} is judged twice`)
    byKey.set(key, j)
  }
  const out: RuleFindings = {
    lost: [],
    replaced: [],
    unclaimed: [],
    inactive: [],
    outsideKeys: [],
    silent: [],
    widened: [...c.sides.values()].flatMap((s) => widenedColumns(c, s)),
    judged: {
      notNull: [...c.sides.values()].flatMap(({ table, old }) =>
        table.kept.flatMap(({ from, to }) =>
          columnIn(old, from).notNull
            ? [
                {
                  schema: table.schema,
                  table: table.from,
                  column: from,
                  to: { table: table.to, column: to },
                },
              ]
            : []
        )
      ),
      foreignKeys: [],
    },
  }
  for (const [, j] of [...byKey].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const { rule, key } = j
    const verdict = j.fate
    switch (verdict.in) {
      case "lost":
        out.lost.push({ ...rule, definition: j.definition, ...verdict.loss })
        break
      case "replaced":
        out.replaced.push(
          verdict.narrowed === undefined
            ? rule
            : { ...rule, narrowed: verdict.narrowed }
        )
        break
      case "silent":
        out.silent.push({ ...rule, why: verdict.why })
        break
      case "outsideKeys":
        out.outsideKeys.push({
          ...rule,
          toSchema: key!.toSchema!,
          toTable: key!.toTable!,
          onDelete: key!.facts.onDelete,
          onUpdate: key!.facts.onUpdate,
        })
        break
      default:
        out[verdict.in].push(rule)
    }
    if (
      key !== undefined &&
      !c.sides.has(tableKey(rule.schema, rule.table)) &&
      verdict.in !== "outsideKeys" &&
      verdict.in !== "silent"
    )
      out.judged.foreignKeys.push({
        schema: rule.schema,
        table: rule.table,
        name: rule.name,
      })
  }
  return out
}

/**
 * Правило з каталогу. Політики, `REPLICA IDENTITY` й неунікальні індекси правил
 * даних не несуть: їх рахує підсумок знятого.
 */
function judgeRule(c: Court, r: GroupRule): Judged[] {
  const { schema, table, name } = r
  const at = { schema, table, name }
  switch (r.kind) {
    case "policy":
    case "replicaIdentity":
      return []
    case "foreignKey":
      return [
        {
          rule: { kind: "foreignKey", ...at },
          definition: r.facts.definition,
          fate: judgeForeignKey(c, r, r.facts),
          key: r,
        },
      ]
    case "trigger":
    case "rule":
      return [
        {
          rule: { kind: r.kind, ...at },
          definition: r.facts.definition,
          fate:
            // Звичайні сесії не запускають і `ENABLE REPLICA`
            r.facts.enabled === "D" || r.facts.enabled === "R"
              ? INACTIVE
              : r.kind === "trigger"
                ? judgeTrigger(c, sidesOf(c, r), r.name, r.facts)
                : lost({
                    consequence: "reactionLost",
                    reaction: rewriteEvent(r.facts, c.parse) ?? name,
                  }),
        },
      ]
    case "primaryKey":
    case "index":
    case "constraint": {
      const { facts } = r
      if (r.kind === "index" && !r.facts.unique) return []
      const s = sidesOf(c, r)
      const replayed = (kind: "constraint" | "index") =>
        c.outcomes.get(replayKey({ kind, schema, table, name })) ?? []
      const judge = (
        kind: RuleRef["kind"],
        loss: RuleLoss,
        held: () => boolean
      ): Judged[] => [
        {
          rule: { kind, ...at },
          definition: facts.definition,
          fate:
            facts.type !== "c" && !facts.ready
              ? INACTIVE
              : unclaimed(s, facts.columns)
                ? UNCLAIMED
                : fate(held(), loss),
        },
      ]
      switch (facts.type) {
        case "c":
          return judge("check", { consequence: "ruleGone" }, () =>
            heldCheck(c, s, facts, replayed("constraint"))
          )
        case "x":
          return judge("exclusion", { consequence: "ruleGone" }, () =>
            heldExclusion(c, s, facts, replayed("constraint"))
          )
        case "p":
          return judge("primaryKey", { consequence: "rowsMayRepeat" }, () =>
            heldUnique(c, s, facts, [])
          )
        default:
          return judge("unique", { consequence: "valuesMayRepeat" }, () =>
            heldUnique(
              c,
              s,
              facts,
              replayed(facts.type === "i" ? "index" : "constraint")
            )
          )
      }
    }
  }
}

/** Правила самої колонки: `NOT NULL`, вираз, identity, ланки домену, енам. */
function judgeColumn(
  c: Court,
  s: Sides,
  column: CatalogColumn,
  listedKey: boolean
): Judged[] {
  const { schema, from: table } = s.table
  const at = { schema, table, column: column.name }
  const unused = unclaimed(s, [column.name])
  const bare = bareOf(c, s, column.name).map((to) => columnIn(s.now, to))
  const live = liveColumn(c, s, column.name)
  // Колонка того самого домену чи енаму тримає правило самим типом
  const sameRaw = bare.some((b) => b.type === column.type)
  const out: Judged[] = []
  const add = (
    rule: Omit<RuleRef, keyof typeof at>,
    definition: string,
    held: () => boolean,
    loss: RuleLoss
  ) =>
    out.push({
      rule: { ...rule, ...at },
      definition,
      fate: unused ? UNCLAIMED : fate(held(), loss),
    })

  if (column.notNull) {
    add(
      { kind: "notNull", name: column.name },
      "NOT NULL",
      () =>
        heldNotNull(c, s, column.name) ||
        lineNumberOf(c, s, column.name) !== undefined,
      { consequence: "mayBeEmpty" }
    )
    const own = out[0]!
    if (listedKey && own.fate.in === "lost")
      own.fate = { in: "silent", why: "listedPrimaryKey" }
  }
  const { generated, identity } = column
  if (generated !== undefined)
    add(
      { kind: "expression", name: column.name },
      `GENERATED ALWAYS AS (${generated.expression}) STORED`,
      () => heldExpression(c, s, column.name, generated.expression),
      { consequence: "notComputed" }
    )
  if (identity !== undefined)
    add(
      { kind: "identity", name: column.name },
      `GENERATED ${identity.generation === "always" ? "ALWAYS" : "BY DEFAULT"} AS IDENTITY`,
      () =>
        bare.some(
          (b) =>
            b.identity !== undefined &&
            (b.identity.generation === "always" ||
              identity.generation === "byDefault")
        ),
      { consequence: "notComputed" }
    )
  for (const link of live.domains ?? []) {
    const domain = `${quoteIdent(link.schema)}.${quoteIdent(link.name)}`
    if (link.notNull)
      add(
        { kind: "domain", name: domain },
        "NOT NULL",
        () => sameRaw || heldNotNull(c, s, column.name),
        { consequence: "ruleGone" }
      )
    for (const check of link.checks)
      add(
        { kind: "domain", name: check.name, domain },
        check.definition,
        () =>
          sameRaw ||
          heldCheck(
            c,
            s,
            { definition: check.definition, columns: [column.name] },
            c.outcomes.get(
              replayKey({
                kind: "domain",
                schema,
                table,
                column: column.name,
                domain: { schema: link.schema, name: link.name },
                name: check.name,
              })
            ) ?? []
          ),
        { consequence: "ruleGone" }
      )
  }
  const type = live.domainBase ?? column.type
  if (live.enumLabels !== undefined) {
    const labels = live.enumLabels.map((l) => `'${l.replaceAll("'", "''")}'`)
    add(
      { kind: "enum", name: type },
      `ENUM (${labels.join(", ")})`,
      () =>
        sameRaw ||
        heldLabels(
          c,
          s,
          column.name,
          labelCheck(`CHECK (c = ANY (ARRAY[${labels.join(", ")}]))`, c.parse)
        ),
      { consequence: "anyValue" }
    )
  }
  // Правил елемента повтор не несе: тримає їх лише колонка, що лишилась сама
  if (live.arrayOf !== undefined)
    add(
      { kind: live.arrayOf, name: type },
      type,
      () => s.table.kept.some((k) => k.from === column.name),
      { consequence: "elementsNotProven" }
    )
  return out
}

// Відповідність колонок

const replayKey = (r: ReplayedRule): string =>
  JSON.stringify(
    r.kind === "domain"
      ? [
          r.kind,
          r.schema,
          r.table,
          r.column,
          r.domain.schema,
          r.domain.name,
          r.name,
        ]
      : [r.kind, r.schema, r.table, r.name]
  )

function tableIn(
  tables: readonly CatalogTable[],
  schema: string,
  name: string
): CatalogTable {
  const found = tables.find((t) => t.schema === schema && t.name === name)
  // Обидва каталоги читав той самий план: відсутня таблиця — зламаний конвеєр
  if (found === undefined)
    throw new Error(`group rules: no table ${schema}.${name}`)
  return found
}

function columnIn(table: CatalogTable, name: string): CatalogColumn {
  const found = table.columns.find((c) => c.name === name)
  if (found === undefined)
    throw new Error(`group rules: no column ${table.name}.${name}`)
  return found
}

function sidesOf(c: Court, r: { schema: string; table: string }): Sides {
  const s = c.sides.get(tableKey(r.schema, r.table))
  if (s === undefined)
    throw new Error(`group rules: ${r.schema}.${r.table} is not in the group`)
  return s
}

function liveColumn(c: Court, s: Sides, column: string): LiveColumn {
  const { schema, from } = s.table
  const fact = c.columns.get(columnFactKey(schema, from, column))
  if (fact === undefined)
    throw new Error(`group rules: no live column ${from}.${column}`)
  return fact
}

const takersOf = (c: Court, s: Sides, column: string): ColumnTakers =>
  c.takers.get(columnFactKey(s.table.schema, s.table.from, column)) ?? {
    bare: [],
    only: [],
  }
const bareOf = (c: Court, s: Sides, column: string): readonly string[] =>
  takersOf(c, s, column).bare

/**
 * Усі колонки — ті, яких ніхто не бере. Порожній перелік такого не каже:
 * `CHECK` без колонок діє на кожен рядок.
 */
const unclaimed = (s: Sides, columns: readonly string[]): boolean =>
  columns.length > 0 &&
  columns.every(
    (name) => s.table.deferred.find((d) => d.from === name)?.use === "unused"
  )

/** Кожна колонка виразу має відповідну. */
const everyTaken = (c: Court, s: Sides, columns: readonly string[]): boolean =>
  columns.length > 0 && columns.every((name) => bareOf(c, s, name).length > 0)

/** Нова колонка, яку бере варіант `k` повтору (`RuleReplay.variants`). */
function imageOf(
  c: Court,
  s: Sides,
  column: string,
  k: number
): string | undefined {
  const bare = bareOf(c, s, column)
  return bare[k] ?? bare[0]
}

// Зміна типу

/** Точні числа від найвужчого. */
const EXACT_NUMBERS = ["smallint", "integer", "bigint", "numeric"]

/** Типовий клас операторів btree: з ним унікальність іде за рівністю типу. */
const DEFAULT_OPCLASS: Readonly<Record<string, string>> = {
  smallint: "pg_catalog.int2_ops",
  integer: "pg_catalog.int4_ops",
  bigint: "pg_catalog.int8_ops",
  numeric: "pg_catalog.numeric_ops",
  text: "pg_catalog.text_ops",
  "character varying": "pg_catalog.text_ops",
}
/** Один тип за рівністю й порядком; `character` доповнює пробілами. */
const TEXTS: ReadonlySet<string> = new Set(["text", "character varying"])
const ENUM_OPCLASS = "pg_catalog.enum_ops"

const MODIFIER = /\((-?\d+(?:,-?\d+)*)\)/

/** Тип без модифікатора й сам модифікатор; дужки в лапках — частина назви. */
function typeParts(type: string): { base: string; size?: number[] } {
  const found = type.includes('"') ? null : MODIFIER.exec(type)
  return found === null
    ? { base: type }
    : {
        base: type.replace(MODIFIER, ""),
        size: found[1]!.split(",").map(Number),
      }
}

interface TypeChange {
  /**
   * `same` — той самий базовий тип, зокрема `text` і `varchar`; `wider` і
   * `number` — точне число в ширше й у будь-яке інше; `label` — енам у `text` чи
   * `varchar`.
   */
  type: "same" | "wider" | "number" | "label" | "other"
  sameCollation: boolean
  from: string
  to: string
}

const collationName = (collation: CatalogColumn["collation"]): string =>
  collation === undefined
    ? ""
    : JSON.stringify([collation.schema ?? "pg_catalog", collation.name])

/** Як змінився тип старої колонки в новій. */
function typeChange(
  c: Court,
  s: Sides,
  column: string,
  image: string
): TypeChange {
  const old = columnIn(s.old, column)
  const now = columnIn(s.now, image)
  const live = liveColumn(c, s, column)
  const from = typeParts(live.domainBase ?? old.type).base
  const to = typeParts(now.type).base
  // Той самий домен: власний порядок сортування обидва каталоги міряють від нього
  const sameDomain = old.type === now.type
  const sameCollation =
    collationName(sameDomain ? old.collation : live.collation) ===
    collationName(now.collation)
  const was = EXACT_NUMBERS.indexOf(from)
  const is = EXACT_NUMBERS.indexOf(to)
  const type =
    sameDomain || from === to || (TEXTS.has(from) && TEXTS.has(to))
      ? "same"
      : was >= 0 && is >= 0
        ? is > was
          ? "wider"
          : "number"
        : live.enumLabels !== undefined &&
            TEXTS.has(to) &&
            // Порядок сортування міг би вважати дві мітки рівними
            now.collation === undefined
          ? "label"
          : "other"
  return { type, sameCollation, from, to }
}

const sameType = (t: TypeChange): boolean =>
  t.type === "same" && t.sameCollation

// Дерева виразів

/** Дерево виразу з `pg_get_expr` чи тексту `CHECK`. */
const checkTree = (def: string, parse: SqlParser): Node | undefined =>
  constraintNode(def, parse)?.raw_expr
const expressionTree = (expression: string, parse: SqlParser) =>
  checkTree(`CHECK (${expression})`, parse)

const walkColumns = (
  node: unknown,
  visit: (fields: readonly Node[]) => void
): void => {
  if (typeof node !== "object" || node === null) return
  if ("ColumnRef" in node) {
    visit((node.ColumnRef as { fields?: Node[] }).fields ?? [])
    return
  }
  for (const value of Object.values(node)) walkColumns(value, visit)
}

/**
 * Колонки виразу; `undefined` — рядок цілим (`f(t.*)`): його текст той самий за
 * іншого набору колонок, тож рівний текст нічого не доводить.
 */
function columnsOf(tree: unknown): readonly string[] | undefined {
  const out = new Set<string>()
  let whole = false
  walkColumns(tree, (fields) => {
    const name = columnField(fields)
    if (name === undefined) whole = true
    else out.add(name)
  })
  return whole ? undefined : [...out]
}

const columnField = (fields: readonly Node[]): string | undefined => {
  const [only] = fields
  return fields.length === 1 && only !== undefined && "String" in only
    ? only.String.sval
    : undefined
}

const COMPARISONS = new Set(["=", "<>", "<", "<=", ">", ">="])

/**
 * Чи вираз — лише порівняння колонки з літералом чи колонкою, `AND`, `OR`,
 * `NOT` та `IS [NOT] NULL`: тоді ширше точне число його сенсу не міняє. Перелік
 * дозволеного: `n / 2` над цілим і над `numeric` — різні числа.
 */
function comparesOnly(node: Node | undefined): boolean {
  if (node === undefined) return false
  if ("BoolExpr" in node) return (node.BoolExpr.args ?? []).every(comparesOnly)
  if ("NullTest" in node) {
    const { arg } = node.NullTest
    return arg !== undefined && "ColumnRef" in arg
  }
  if (!("A_Expr" in node)) return false
  const { kind, name, lexpr, rexpr } = node.A_Expr
  const operator = strings(name)
  return (
    kind === "AEXPR_OP" &&
    operator.length === 1 &&
    COMPARISONS.has(operator[0]!) &&
    [lexpr, rexpr].every(
      (side) => side !== undefined && ("ColumnRef" in side || isLiteral(side))
    )
  )
}

/** Константа, можливо з приведенням: від типу колонки вона не залежить. */
const isLiteral = (node: Node): boolean =>
  "A_Const" in node ||
  ("TypeCast" in node &&
    node.TypeCast.arg !== undefined &&
    isLiteral(node.TypeCast.arg))

/**
 * Чи вираз над колонками варіанта `k` має той самий сенс після зміни їхніх
 * типів: рівний текст цього ще не каже (`citext` у `text`). `columns` —
 * відповідь `columnsOf`.
 */
function sameMeaning(
  c: Court,
  s: Sides,
  columns: readonly string[] | undefined,
  k: number,
  tree: Node | undefined
): boolean {
  if (columns === undefined || !everyTaken(c, s, columns)) return false
  const changed = columns
    .map((name) => typeChange(c, s, name, imageOf(c, s, name, k)!))
    .filter((t) => !sameType(t))
  return (
    changed.length === 0 ||
    (changed.every((t) => t.type === "wider") && comparesOnly(tree))
  )
}

// Номер рядка ТЧ

/** Унікальність «власник, номер рядка» без умови. */
const isLineUnique = (k: KeyFacts, owner: string, line: string): boolean =>
  k.unique &&
  k.valid &&
  k.ready &&
  k.predicate === null &&
  k.keys.length === 2 &&
  [owner, line].every((name) => k.keys.some((x) => x.column === name))

/**
 * Новий номер рядка, якому відповідає стара колонка порядку, і колонка власника
 * — лише для `NOT NULL` і унікальності: значення платформа рахує наново, тож
 * жоден вираз над ними не той самий. Умова — обов'язковий номер і його
 * унікальність у власника.
 */
function lineNumberOf(
  c: Court,
  s: Sides,
  column: string
): { line: string; owner: string } | undefined {
  const { bare, lineNumber: line } = takersOf(c, s, column)
  if (line === undefined || bare.length > 0) return undefined
  const table = tableAt(c.physical.tables, {
    schema: s.table.schema,
    table: s.table.to,
  })
  const owner =
    table === undefined
      ? undefined
      : findStyleFreeColumn(table, tabularParentColumn())?.name
  return owner !== undefined &&
    required(c, s, line) &&
    c.desiredRules.rules.some(
      (r) =>
        r.schema === s.table.schema &&
        r.table === s.table.to &&
        (r.kind === "constraint" || r.kind === "index") &&
        r.facts.type !== "c" &&
        isLineUnique(r.facts, owner, line)
    )
    ? { line, owner }
    : undefined
}

/** Ключ `line` правила `now` нумерує рядки власника за старою колонкою. */
function numbersRows(
  c: Court,
  s: Sides,
  column: string,
  line: string,
  now: KeyFacts
): boolean {
  const found = lineNumberOf(c, s, column)
  return found?.line === line && now.keys.some((k) => k.column === found.owner)
}

// Форма бажаного боку

const desiredObjects = (
  c: Court,
  s: Sides,
  kind: "constraint" | "index"
): EquivalenceObject[] =>
  c.desiredRules.objects.filter(
    (o) =>
      o.kind === kind && o.schema === s.table.schema && o.table === s.table.to
  )

/** Тексти `CHECK` бажаної таблиці. */
const desiredChecks = (c: Court, s: Sides): string[] =>
  desiredObjects(c, s, "constraint").flatMap((o) => {
    const [type, definition] = JSON.parse(o.key) as [string, string]
    return type === "c" ? [definition] : []
  })

const keyOf = (o: ReplayOutcome | undefined): string | undefined =>
  o?.status === "object" ? o.object.key : undefined

// `CHECK`, домен, енам, `EXCLUDE`

function heldCheck(
  c: Court,
  s: Sides,
  r: Pick<CheckFacts, "definition" | "columns">,
  variants: readonly ReplayOutcome[]
): boolean {
  // Нові записи тримає й неперевірене правило
  const definition = r.definition.replace(/ NOT VALID$/, "")
  const keys = new Set(desiredObjects(c, s, "constraint").map((o) => o.key))
  const tree = checkTree(definition, c.parse)
  if (columnsOf(tree) === undefined) return false
  return (
    variants.some((v, k) => {
      const key = keyOf(v)
      return (
        key !== undefined &&
        keys.has(key) &&
        sameMeaning(c, s, r.columns, k, tree)
      )
    }) ||
    // Колонка `CHECK` домену — `VALUE`, тож назву дають факти
    (r.columns.length === 1 &&
      heldLabels(c, s, r.columns[0]!, labelCheck(definition, c.parse, c.enums)))
  )
}

/** Чи бажаний перелік міток відповідної колонки не ширший за `was`. */
function heldLabels(
  c: Court,
  s: Sides,
  column: string,
  was: LabelCheck | undefined
): boolean {
  if (was === undefined) return false
  const desired = desiredChecks(c, s).flatMap(
    (definition) => labelCheck(definition, c.parse) ?? []
  )
  return bareOf(c, s, column).some((image) => {
    const change = typeChange(c, s, column, image)
    return (
      (sameType(change) || change.type === "label") &&
      desired.some(
        (now) =>
          now.column === image &&
          now.form === was.form &&
          now.rest === was.rest &&
          [...now.labels].every((label) => was.labels.has(label))
      )
    )
  })
}

/** Приведення до цих типів мітки не міняє: так каже каталог цілі. */
function enumTypes(p: RuleJudgeInput): Set<string> {
  const out = new Set(
    p.source.enumTypes.map((e) => pgEnumTypeName(e.schema, e.name))
  )
  // Енам зі схеми поза межею плану каталог не несе, а колонка каже
  for (const t of p.move.tables)
    for (const column of tableIn(p.source.tables, t.schema, t.from).columns) {
      const live = p.columns.get(columnFactKey(t.schema, t.from, column.name))
      if (live?.enumLabels !== undefined)
        out.add(live.domainBase ?? column.type)
    }
  return out
}

/** Оператор виключення не завжди рівність, тож тип мусить бути той самий. */
function heldExclusion(
  c: Court,
  s: Sides,
  r: KeyFacts,
  variants: readonly ReplayOutcome[]
): boolean {
  if (columnsOf(constraintNode(r.definition, c.parse)) === undefined)
    return false
  const keys = new Set(desiredObjects(c, s, "constraint").map((o) => o.key))
  return variants.some((v, k) => {
    const key = keyOf(v)
    return (
      key !== undefined &&
      keys.has(key) &&
      sameMeaning(c, s, r.columns, k, undefined)
    )
  })
}

// Унікальність

/** Не відкладена — найстрогіша. */
const deferral = (k: KeyFacts): number =>
  k.deferrable ? (k.deferred ? 2 : 1) : 0

/** Тексти виразів ключа й предиката індексу (`readEquivalenceObjects`). */
function indexTexts(
  key: string | undefined
): { keys: readonly string[]; where: string | null } | undefined {
  const parts = key === undefined ? [] : (JSON.parse(key) as unknown[])
  // Ключ обмеження — `[вид, текст]`: виразів і предиката воно не має
  return parts.length < 10
    ? undefined
    : { keys: parts[4] as string[], where: parts[9] as string | null }
}

/** Дерева виразів ключа й предиката старого індексу, у старих назвах. */
function indexTrees(definition: string, parse: SqlParser) {
  const parsed = parse(definition)
  const stmt = parsed.ok ? parsed.statements[0]?.stmt : undefined
  return stmt !== undefined && "IndexStmt" in stmt
    ? {
        keys: (stmt.IndexStmt.indexParams ?? []).map((n) =>
          "IndexElem" in n ? n.IndexElem.expr : undefined
        ),
        where: stmt.IndexStmt.whereClause,
      }
    : { keys: [], where: undefined }
}

/**
 * Чи тримає стару унікальність якась бажана: той самий ключ чи його підмножина
 * без слабшої умови. Обмеження, індекс і первинний ключ взаємозамінні. Стара
 * колонка, якої бажане правило не читає, не заважає: без неї воно строгіше.
 */
function heldUnique(
  c: Court,
  s: Sides,
  was: KeyFacts,
  variants: readonly ReplayOutcome[]
): boolean {
  const trees = indexTrees(was.definition, c.parse)
  const count = Math.max(
    1,
    ...was.columns.map((name) => bareOf(c, s, name).length)
  )
  return c.desiredRules.rules.some((r) => {
    if (r.schema !== s.table.schema || r.table !== s.table.to) return false
    if (
      r.kind !== "primaryKey" &&
      r.kind !== "index" &&
      !(r.kind === "constraint" && r.facts.type !== "c")
    )
      return false
    const now = r.facts as KeyFacts
    if (
      !now.unique ||
      !now.valid ||
      !now.ready ||
      deferral(now) > deferral(was) ||
      (was.nullsNotDistinct && !now.nullsNotDistinct)
    )
      return false
    const texts = indexTexts(
      desiredObjects(c, s, "index").find((o) => o.name === r.name)?.key
    )
    return Array.from({ length: count }, (_, k) => k).some((k) => {
      const replayed = indexTexts(keyOf(variants[k]))
      if (
        now.predicate !== null &&
        !(
          replayed !== undefined &&
          replayed.where !== null &&
          replayed.where === texts?.where &&
          trees.where !== undefined &&
          sameMeaning(c, s, columnsOf(trees.where), k, trees.where)
        )
      )
        return false
      // Кожен новий ключ — зі свого старого: два реквізити однієї колонки разом
      // пропустили б повтор у кожному з них
      const used = new Set<number>()
      return now.keys.every((key, j) => {
        const i = was.keys.findIndex((old, at) => {
          if (used.has(at)) return false
          if (old.column !== null)
            return (
              key.column !== null &&
              ((
                now.predicate === null
                  ? bareOf(c, s, old.column).includes(key.column)
                  : imageOf(c, s, old.column, k) === key.column
              )
                ? sameEquality(
                    old,
                    key,
                    typeChange(c, s, old.column, key.column)
                  )
                : numbersRows(c, s, old.column, key.column, now))
            )
          const tree = trees.keys[at]
          return (
            key.column === null &&
            tree !== undefined &&
            replayed !== undefined &&
            replayed.keys[at] === texts?.keys[j] &&
            old.opclass === key.opclass &&
            old.collation === key.collation &&
            sameMeaning(c, s, columnsOf(tree), k, undefined)
          )
        })
        used.add(i)
        return i >= 0
      })
    })
  })
}

/** Чи рівність ключа-колонки та сама: за індексом, а не за колонкою. */
function sameEquality(
  was: KeyFacts["keys"][number],
  now: KeyFacts["keys"][number],
  change: TypeChange
): boolean {
  switch (change.type) {
    case "same":
      return was.opclass === now.opclass && was.collation === now.collation
    case "wider":
    case "number":
      return (
        was.opclass === DEFAULT_OPCLASS[change.from] &&
        now.opclass === DEFAULT_OPCLASS[change.to]
      )
    case "label":
      return (
        was.opclass === ENUM_OPCLASS &&
        now.opclass === DEFAULT_OPCLASS[change.to]
      )
    case "other":
      return false
  }
}

// `NOT NULL`, вираз

/** Колонка обов'язкова в базі: сама чи правилом рядка `CHECK (… IS NOT NULL)`. */
const required = (c: Court, s: Sides, column: string): boolean =>
  columnIn(s.now, column).notNull ||
  desiredChecks(c, s).some((definition) => {
    const tree = checkTree(definition, c.parse)
    if (tree === undefined || !("NullTest" in tree)) return false
    const { arg, nulltesttype } = tree.NullTest
    return (
      nulltesttype === "IS_NOT_NULL" &&
      arg !== undefined &&
      "ColumnRef" in arg &&
      columnField(arg.ColumnRef.fields ?? []) === column
    )
  })

/**
 * Колонку, яку читає лише вираз, тримає реквізит, чий вираз читає тільки її;
 * вираз над кількома пропустив би порожню одну з них. Поруч із голим реквізитом
 * такий вираз нічого не тримає: сам реквізит однаково можна лишити порожнім.
 */
function heldNotNull(c: Court, s: Sides, column: string): boolean {
  const { bare, only } = takersOf(c, s, column)
  return (bare.length > 0 ? bare : only).some((to) => required(c, s, to))
}

/** Той самий вираз над відповідними колонками; кожен тип, і власний, той самий. */
function heldExpression(
  c: Court,
  s: Sides,
  column: string,
  expression: string
): boolean {
  const tree = expressionTree(expression, c.parse)
  if (!sameMeaning(c, s, columnsOf(tree), 0, undefined)) return false
  const wanted = JSON.stringify(
    withoutLocations(
      renamedColumns(tree, (name) => imageOf(c, s, name, 0) ?? name)
    )
  )
  return bareOf(c, s, column).some((image) => {
    const { generated } = columnIn(s.now, image)
    const now =
      generated === undefined
        ? undefined
        : expressionTree(generated.expression, c.parse)
    return (
      now !== undefined &&
      JSON.stringify(withoutLocations(now)) === wanted &&
      sameType(typeChange(c, s, column, image))
    )
  })
}

function renamedColumns(
  node: unknown,
  rename: (name: string) => string
): unknown {
  if (Array.isArray(node)) return node.map((n) => renamedColumns(n, rename))
  if (typeof node !== "object" || node === null) return node
  if ("ColumnRef" in node) {
    const name = columnField(
      (node.ColumnRef as { fields?: Node[] }).fields ?? []
    )
    return name === undefined
      ? node
      : { ColumnRef: { fields: [{ String: { sval: rename(name) } }] } }
  }
  return Object.fromEntries(
    Object.entries(node).map(([k, v]) => [k, renamedColumns(v, rename)])
  )
}

// Зовнішній ключ

function judgeForeignKey(c: Court, r: GroupRule, was: ForeignKeyFacts): Fate {
  const from = c.sides.get(tableKey(r.schema, r.table))
  const to = c.sides.get(tableKey(r.toSchema!, r.toTable!))
  if (
    from === undefined &&
    !c.scope.schemas.includes(r.schema) &&
    r.onPrimaryKey === true &&
    to !== undefined &&
    to.table.primaryKey.to !== null
  )
    return sameAction(was.onDelete, "a") && sameAction(was.onUpdate, "a")
      ? { in: "silent", why: "outsideKeyStays" }
      : { in: "outsideKeys" }
  // Каскад над нічиєю колонкою видаляє рядок, який лишається
  if (
    from !== undefined &&
    was.onDelete !== "c" &&
    unclaimed(
      from,
      was.pairs.map((p) => p.from)
    )
  )
    return UNCLAIMED

  const images = (s: Sides | undefined, column: string) =>
    s === undefined ? [column] : bareOf(c, s, column)
  const at = { schema: r.schema, table: from?.table.to ?? r.table }
  const target = {
    schema: r.toSchema!,
    table: to?.table.to ?? r.toTable!,
  }
  const now = tableAt(c.desired.tables, at)
  const mandatory = (column: string): boolean =>
    from === undefined
      ? now?.columns.find((x) => x.name === column)?.notNull === true
      : required(c, from, column)

  const changes = c.desiredRules.rules.flatMap((d) => {
    if (
      d.kind !== "foreignKey" ||
      d.schema !== at.schema ||
      d.table !== at.table ||
      d.toSchema !== target.schema ||
      d.toTable !== target.table
    )
      return []
    const { facts } = d
    const pairs = was.pairs.map((p) =>
      facts.pairs.find(
        (n) =>
          images(from, p.from).includes(n.from) &&
          images(to, p.to).includes(n.to)
      )
    )
    const covered = pairs.filter((p) => p !== undefined)
    if (covered.length !== was.pairs.length) return []
    const added = facts.pairs.filter((n) => !covered.includes(n))
    // Порожня додана колонка вимикає `MATCH SIMPLE` цілком
    if (!added.every((n) => mandatory(n.from))) return []
    if (
      was.match !== "s" &&
      was.pairs.length > 1 &&
      facts.match === "s" &&
      !facts.pairs.every((n) => mandatory(n.from))
    )
      return []
    return [actionChanges(c, was, facts, covered, target)]
  })
  // Каталог порядку ключів не обіцяє, а рядок переліку входить у хеш плану
  const [closest] = changes.sort(
    (a, b) =>
      a.length - b.length || (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)
  )
  if (closest === undefined) return lost({ consequence: "linkLost" })
  return closest.length === 0
    ? REPLACED
    : lost({ consequence: "actionChanged", changes: closest })
}

const tableAt = <T extends { schema: string; name: string }>(
  tables: readonly T[],
  at: { schema: string; table: string }
): T | undefined =>
  tables.find((t) => t.schema === at.schema && t.name === at.table)

/** Дії, що стали іншими; `covered[i]` — нова пара старої `i`. */
function actionChanges(
  c: Court,
  was: ForeignKeyFacts,
  now: ForeignKeyFacts,
  covered: readonly ForeignKeyFacts["pairs"][number][],
  target: { schema: string; table: string }
): ActionChange[] {
  const out: ActionChange[] = []
  if (
    !sameAction(was.onDelete, now.onDelete) ||
    !sameClearing(c, was, now, covered)
  )
    out.push({ on: "delete", was: was.onDelete, now: now.onDelete })
  // Зміну ключа виду забороняє його тригер, тож дія вже не спрацює
  if (
    !sameAction(was.onUpdate, now.onUpdate) &&
    !covered.every((p) => isKindKey(c, target, p.to))
  )
    out.push({ on: "update", was: was.onUpdate, now: now.onUpdate })
  return out
}

/** `SET NULL` і `SET DEFAULT` скидають ті самі колонки ключа. */
function sameClearing(
  c: Court,
  was: ForeignKeyFacts,
  now: ForeignKeyFacts,
  covered: readonly ForeignKeyFacts["pairs"][number][]
): boolean {
  if (was.onDelete !== "n" && was.onDelete !== "d") return true
  const cleared = (f: ForeignKeyFacts) => {
    const own = strings(constraintNode(f.definition, c.parse)?.fk_del_set_cols)
    return own.length > 0 ? own : f.pairs.map((p) => p.from)
  }
  const old = cleared(was)
  const expected = covered.flatMap((p, i) =>
    old.includes(was.pairs[i]!.from) ? [p.from] : []
  )
  const actual = cleared(now)
  return (
    expected.length === actual.length &&
    expected.every((name) => actual.includes(name))
  )
}

/** Ключ `id` довідника, документа чи рядка ТЧ (`buildKeyUnits`). */
function isKindKey(
  c: Court,
  at: { schema: string; table: string },
  column: string
): boolean {
  const table = tableAt(c.physical.tables, at)
  return (
    table !== undefined &&
    isObjectTable(table) &&
    keyColumnOf(table, c.attributeCase) === column
  )
}

// Тригер і правило перезапису

function judgeTrigger(
  c: Court,
  s: Sides,
  name: string,
  facts: ReactionFacts
): Fate {
  const { schema, from, to } = s.table
  const variants =
    c.outcomes.get(replayKey({ kind: "trigger", schema, table: from, name })) ??
    []
  // `ENABLE ALWAYS` діє й там, де підписка мовчить, — під час реплікації
  if (facts.enabled === "O")
    for (const [k, v] of variants.entries()) {
      const shape =
        v.status === "trigger" ? triggerOf(v.definition, c.parse) : undefined
      if (shape === undefined || !sameCondition(c, s, shape.when, k)) continue
      const { replaced, narrowed } = replacedTrigger(shape, {
        desired: c.desired,
        parse: c.parse,
        content: c.content,
        schema,
        table: to,
        newColumns: (column) => bareOf(c, s, column),
      })
      if (!replaced) continue
      return narrowed === undefined
        ? REPLACED
        : {
            in: "replaced",
            narrowed: narrowed.map(
              (name) =>
                s.old.columns.find((o) => imageOf(c, s, o.name, k) === name)
                  ?.name ?? name
            ),
          }
    }
  const fn = triggerOf(facts.definition, c.parse)?.function
  return lost({
    consequence: "reactionLost",
    reaction:
      fn === undefined
        ? name
        : `${quoteIdent(fn.schema)}.${quoteIdent(fn.name)}`,
  })
}

/**
 * Чи умова `WHEN`, подана новими назвами, не змінила сенсу: рядок цілим
 * (`old.*`) має інший набір колонок, а інший тип — іншу рівність. «Значення
 * змінилось» ширше число й мітка енаму тримають.
 */
function sameCondition(
  c: Court,
  s: Sides,
  when: Node | undefined,
  k: number
): boolean {
  const changes = changedColumns(when) !== undefined
  let same = true
  walkColumns(when, (fields) => {
    const column = fields.length === 2 ? strings(fields)[1]! : undefined
    const old = s.old.columns.find(
      (o) => column !== undefined && imageOf(c, s, o.name, k) === column
    )
    if (old === undefined) {
      same = false
      return
    }
    const change = typeChange(c, s, old.name, column!)
    if (
      !sameType(change) &&
      !(changes && (change.type === "wider" || change.type === "label"))
    )
      same = false
  })
  return same
}

function triggerOf(definition: string, parse: SqlParser) {
  const parsed = parse(definition)
  const stmt = parsed.ok ? parsed.statements[0]?.stmt : undefined
  return stmt !== undefined && "CreateTrigStmt" in stmt
    ? triggerShape(stmt.CreateTrigStmt, "")
    : undefined
}

function rewriteEvent(
  facts: ReactionFacts,
  parse: SqlParser
): string | undefined {
  const parsed = parse(facts.definition)
  const stmt = parsed.ok ? parsed.statements[0]?.stmt : undefined
  return stmt !== undefined && "RuleStmt" in stmt
    ? stmt.RuleStmt.event?.replace(/^CMD_/, "")
    : undefined
}

// Довжина й точність

/** Колонки, довжини чи точності яких не тримає жодна відповідна. */
function widenedColumns(c: Court, s: Sides): WidenedColumn[] {
  const { schema, from: table } = s.table
  return s.old.columns.flatMap((column) => {
    const was = liveColumn(c, s, column.name).domainBase ?? column.type
    const now = bareOf(c, s, column.name).map((to) => columnIn(s.now, to).type)
    return now.length === 0 || now.some((type) => holdsSize(was, type))
      ? []
      : [{ schema, table, column: column.name, was, now: now[0]! }]
  })
}

function holdsSize(was: string, now: string): boolean {
  const old = typeParts(was)
  const next = typeParts(now)
  if (old.size === undefined) return true
  const family = (base: string) =>
    base.replace("character varying", "character")
  if (next.size === undefined || family(old.base) !== family(next.base))
    return false
  const [length, scale = 0] = old.size
  const [nextLength, nextScale = 0] = next.size
  return nextScale <= scale && nextLength! - nextScale <= length! - scale
}
