import type { RegisterCheck } from "./register-keys"
import type { AlterTableCmd, DropStmt, Node } from "libpg-query"
import {
  accessPolicyNames,
  unitIdentity,
  type SqlParser,
  DATA_STEP_KINDS,
} from "simetra/compiler"
import {
  deletionMarkColumn,
  publishedColumn,
  quoteIdent,
  type CatalogModel,
  type CatalogTable,
} from "simetra/model"
import type {
  EngineAction,
  EngineDiagnostic,
  EngineObjectRef,
  LockedTable,
} from "../engine"
import { isDerivedDrop } from "./derived-columns"
import { applyDiagnostic } from "./diagnostic"
import type { DriftReport } from "./drift"
import { harmlessDrops, type OwnState } from "./harmless-drops"
import {
  isLossless,
  parseType,
  stringsOf,
  typeGuards,
  typeOf,
  type ColumnType,
} from "./type-guard"

/**
 * Класи кроків плану (платформна спека §6.6).
 * `dataStep` — клас кроків копій носіїв і патчів даних.
 */
export const STEP_CLASSES = [
  "catalogOnly",
  "tableRewrite",
  "validationScan",
  "dataStep",
  "relaxation",
  "destructive",
] as const
export type StepClass = (typeof STEP_CLASSES)[number]

/**
 * Крок плану: дія двигуна чи крок наміру платформи з id, за яким дають
 * дозвіл, і класом.
 */
export interface PlanStep {
  /** `s1`, `s2`, … наскрізно: кроки наміру, двигуна, копій. */
  id: string
  /**
   * Звідки крок: намір платформи (перейменування промоції, спека промоції
   * §7.2) виконується до diff двигуна, тож двигун своїх перейменувань не
   * вгадує. Крок копій носіїв
   * (спека промоції §7.2) заповнює копії наявних рядків після кроків двигуна, що
   * створюють колонки-копії. Крок заповнення
   * (платформна спека §6.6) стоїть у блоці двигуна безпосередньо перед
   * кроком, що робить його колонку `NOT NULL`.
   * Крок засіву (Р-B2-7) вставляє передвизначений рядок після блоку
   * `versions`: таблиця, її тригери й послідовність версій уже є.
   * Крок нумерації (`docs/architecture/numbering.md` «План застосування»)
   * наповнює реєстр номерів і засіває лічильник після двигуна (таблиці й
   * тригери вже є) і до копій носіїв, `versions` і засіву: засів
   * вставляє рядки, і призначення дало б їм номер з ще не засіяного лічильника.
   * Крок групи (спека промоції §5, кроки 1–5) переводить прийняті таблиці у
   * види до кроків двигуна; його таблиці, як у кроку наміру, — у старих іменах.
   */
  origin:
    | "intent"
    | "group"
    | "engine"
    | "backfill"
    | "numbering"
    | "carriers"
    | "versions"
    | "seeds"
  sql: string
  verb: EngineAction["verb"]
  class: StepClass
  lockClass: string
  transactionality: EngineAction["transactionality"]
  newSegmentBefore: boolean
  lockedTables: LockedTable[]
  produces: string[]
  consumes: string[]
  destroys: string[]
  /** Структурна форма `produces` від адаптера; у кроку наміру порожня. */
  produced: EngineObjectRef[]
  /** Структурна форма `destroys` від адаптера; у кроку наміру порожня. */
  destroyed: EngineObjectRef[]
  /** Структурна форма `consumes` від адаптера; у кроку наміру порожня. */
  consumed: EngineObjectRef[]
  dataLoss: boolean
  rewriteRisk: boolean
  /** SQL сторожів кроку; раннер виконує їх перед кроком. */
  guards: string[]
  /**
   * Крок групи, що читає чи пише рядки: `compute` обчислює вирази опису в
   * тимчасову таблицю, `write` переносить готові значення. Раннер виконує такий
   * крок під налаштуваннями даних, а не транзакції.
   */
  data?: "compute" | "write"
  /**
   * Тригери користувача таблиці кроку підвищення версії (бажані імена): раннер
   * звіряє їх з живими, вимикає на час кроку й вмикає після блоку `versions`.
   */
  triggers?: DataTable["triggers"]
  /** Що заповнює крок `backfill`; одне джерело для раннера й виводу `plan`. */
  backfill?: BackfillFacts
  /**
   * Колонки, які крок двигуна робить `NOT NULL` без кроку заповнення перед
   * ним (платформна спека §6.6): `NULL`, що з'явилися після плану, раннер
   * рахує перед кроком і зупиняється відмовою, а не сирим `23502`. Імена —
   * імена кроку.
   */
  notNull?: NotNullCheck[]
  /**
   * Правило групи довідника, яке ставить крок: порушення, що з'явилися після
   * плану чи яких план порахувати не міг, раннер рахує перед кроком
   * (`before`) — або після нього (`after`), коли правило тримає тригер, що
   * наявних рядків не судить. Імена — імена кроку.
   */
  folders?: FolderGuard[]
  /**
   * Обмеження ключа запису регістра відомостей, яке ставить крок: порушення, що
   * з'явилися після плану чи яких план порахувати не міг, раннер рахує перед
   * кроком.
   */
  registers?: RegisterCheck[]
}

/** Перевірка правила групи й місце, де її виконує раннер. */
export interface FolderGuard {
  when: "before" | "after"
  check: FolderCheck
}

/**
 * Що рахує план і сторож перед кроком, який робить колонку `NOT NULL`
 * (платформна спека §6.6): `nulls` — рядки з `NULL` у колонці
 * `SET NOT NULL`; `rows` — усі рядки таблиці `ADD COLUMN … NOT NULL` без
 * значення; `expression` — рядки, де вираз генерованої колонки, доданої
 * як `NOT NULL`, дає `NULL`.
 */
export type NotNullCount =
  { count: "nulls" | "rows" } | { count: "expression"; expression: string }

/** Колонка кроку з тим, що порушить її `NOT NULL`. */
export type NotNullCheck = {
  table: { schema: string; name: string }
  column: string
} & NotNullCount

interface TableName {
  schema: string
  name: string
}

/** Колонка рядка, над яким обчислюють вираз `CHECK` групи. */
export interface FolderColumn {
  /** Ім'я, яке читає вираз. */
  name: string
  /** Колонка таблиці; немає — її ще не додано, і значення дає `value`. */
  from?: string
  /** SQL значення, яке план дасть рядкові без нього. */
  value?: string
}

/**
 * Що порушує правило групи довідника (рядок у групі чи в елемента):
 * `folderValues` — власний реквізит групи має значення; `itemEmpty` —
 * обов'язковий реквізит елемента порожній; `itemParent` — батько — елемент;
 * `folderLines` — рядок ТЧ належить групі. `key` — колонка, чиї значення
 * називає відмова; `folder` — «це група», і її немає, доки груп у базі ще
 * не було.
 */
export type FolderCheck = {
  table: TableName
  /** Реквізит, як його називає відмова: колонки пари — через кому. */
  column: string
  key: string
} & (
  | {
      count: "folderValues" | "itemEmpty"
      columns: FolderColumn[]
      where: string
    }
  | {
      count: "itemParent" | "folderLines"
      owner: { table: TableName; key: string; folder?: string }
    }
)

/** Порушення правила, яке тримає тригер, а не `CHECK`. */
export type FolderStructureCheck = Extract<FolderCheck, { owner: unknown }>

/**
 * Рядки, які пише заповнення довідника з групами: `itemNulls` — елементи без
 * значення, `folders` — групи. `folder` немає, доки груп у базі ще не було.
 */
export interface FolderFillCount {
  table: TableName
  column: string
  count: "itemNulls" | "folders"
  folder?: string
}

/** Скільки ключів рядків називає відмова. */
export const FOLDER_KEY_LIMIT = 5

const relation = (t: TableName): string =>
  `${quoteIdent(t.schema)}.${quoteIdent(t.name)}`

/**
 * Рядки `t`, які порушують правило батька чи рядків ТЧ. `rows` — звідки їх
 * читати, коли в таблицях їх іще немає: звірка групи бере майбутні рядки.
 */
export const folderStructureFrom = (
  c: FolderStructureCheck,
  rows = { own: relation(c.table), owner: relation(c.owner.table) }
): string => {
  const { owner } = c
  const folder =
    owner.folder === undefined ? "false" : `o.${quoteIdent(owner.folder)}`
  return `FROM ${rows.own} AS t JOIN ${rows.owner} AS o ON o.${quoteIdent(owner.key)} = t.${quoteIdent(c.column)} WHERE ${c.count === "itemParent" ? `NOT ${folder}` : folder}`
}

/** Запит, яким людина побачить усі рядки з відмови, а не лише перші ключі. */
export const folderStructureRows = (
  c: Extract<FolderCheck, { owner: unknown }>
): string => `SELECT t.* ${folderStructureFrom(c)}`

/**
 * Підрахунок порушень правила групи: кількість `n` і ключі перших рядків
 * `keys`. Вираз `CHECK` читає рядок з уже поставленими значеннями плану, тож
 * рахується рівно те, на чому впав би `ADD CONSTRAINT`.
 */
export function folderCheckSql(c: FolderCheck): string {
  let rows: string
  if ("columns" in c) {
    const columns = c.columns.map(({ name, from, value }) => {
      const source = from === undefined ? undefined : quoteIdent(from)
      const expression =
        source === undefined
          ? (value ?? "NULL")
          : value === undefined
            ? source
            : `CASE WHEN ${nullDatum(source)} THEN ${value} ELSE ${source} END`
      return `${expression} AS ${quoteIdent(name)}`
    })
    rows = `SELECT r.simetra_key FROM (SELECT ${[
      `${quoteIdent(c.key)}::pg_catalog.text AS simetra_key`,
      ...columns,
    ].join(", ")} FROM ${relation(c.table)}) AS r WHERE ${c.where}`
  } else {
    rows = `SELECT t.${quoteIdent(c.key)}::pg_catalog.text AS simetra_key ${folderStructureFrom(c)}`
  }
  return `WITH violations AS (${rows}) SELECT (SELECT pg_catalog.count(*) FROM violations) AS n, ARRAY(SELECT DISTINCT simetra_key FROM violations ORDER BY simetra_key LIMIT ${FOLDER_KEY_LIMIT}) AS keys`
}

/** Умова рядків, які пише заповнення довідника з групами. */
export const folderFillWhere = (c: Omit<FolderFillCount, "table">): string => {
  const folder = c.folder === undefined ? "false" : quoteIdent(c.folder)
  return c.count === "folders"
    ? folder
    : `NOT ${folder} AND ${nullDatum(quoteIdent(c.column))}`
}

/**
 * Умова `WHERE` рядків, які порушать `NOT NULL` (`undefined` — кожен рядок).
 * Вираз генерованої колонки посилається лише на колонки свого рядка, тож
 * його можна обчислити над таблицею до кроку. `column` — уже в лапках.
 */
export function notNullViolation(
  c: NotNullCount,
  column: string
): string | undefined {
  if (c.count === "expression") return nullDatum(`(${c.expression})`)
  return c.count === "nulls" ? nullDatum(column) : undefined
}

/**
 * Заповнення `NULL` default колонки перед `NOT NULL` (платформна спека
 * §6.6). Імена — ті, в яких діє крок (після кроків наміру).
 */
export interface BackfillFacts {
  table: { schema: string; name: string }
  column: string
  /** Рядки з `NULL` на плані. */
  rowsAtPlan: number
  /**
   * Прийнята таблиця: заповнення потребує дозволу за id кроку, бо там дані
   * споживача.
   */
  permission: boolean
  /** Текст default бажаної колонки: пункт дозволу показує його до згоди. */
  default: string
  /**
   * Показаний перелік тригерів користувача таблиці (платформна спека §6.6):
   * живі на плані разом зі створеними кроками до заповнення, без платформних
   * за визначенням (`isPlatformTrigger`). Раннер вимикає лише тригери з
   * цього переліку; живий тригер поза ним — відмова.
   */
  triggers: DataTable["triggers"]
  /**
   * Довідник з групами: `items` — default дістають лише елементи; `folders` —
   * колонку щойно додав сам план, і її default у груп знімається. Наявного
   * значення групи план не стирає: для нього — відмова. `uncounted` — ознаку
   * групи дає крок даних промоції, тож план груп не рахував.
   */
  folder?: { column: string; rows: "items" | "folders"; uncounted?: true }
}

/** Синтетична дія заповнення серед дій двигуна (`backfillAction`). */
export type BackfillAction = EngineAction & { backfill: BackfillFacts }

/** Дія плану до класифікації: дія двигуна чи вставлене заповнення. */
export type PlanAction = EngineAction | BackfillAction

const isBackfill = (action: PlanAction): action is BackfillAction =>
  "backfill" in action

/**
 * Види, чиє знищення — втрата даних навіть тоді, коли пізніший крок
 * відтворює об'єкт: відтворена таблиця порожня, а послідовність починає
 * лічильник наново.
 */
const DATA_KINDS: ReadonlySet<string> = new Set([
  "table",
  "column",
  "sequence",
  "materializedView",
])

/** Об'єкти без даних: зняти й створити знову в тому самому плані — заміна. */
const REPLACEABLE_KINDS: ReadonlySet<string> = new Set([
  "constraint",
  "index",
  "policy",
  "trigger",
  "rule",
  "function",
  "procedure",
  "view",
])

/** Вид ідентичності — префікс рядка StableId до першої `:`. */
const kindOf = (id: string): string => id.split(":", 1)[0]!

/**
 * Підкоманди `ALTER TABLE`, що знімають гарантію. Режим `REPLICA` вимикає
 * тригер чи правило для звичайних сесій (вони спрацьовують лише за
 * `session_replication_role = replica`) — те саме, що `DISABLE`. `ENABLE` і
 * `ENABLE ALWAYS` гарантію лише повертають чи посилюють.
 */
const RELAXING_ALTERS: ReadonlySet<string> = new Set([
  "AT_DropNotNull",
  "AT_DropConstraint",
  "AT_DisableRowSecurity",
  "AT_NoForceRowSecurity",
  "AT_DisableTrig",
  "AT_DisableTrigAll",
  "AT_DisableTrigUser",
  "AT_EnableReplicaTrig",
  "AT_DisableRule",
  "AT_EnableReplicaRule",
])

/** Видалення об'єктів, що тримають інваріанти, а не дані. */
const RELAXING_DROPS: ReadonlySet<string> = new Set([
  "OBJECT_POLICY",
  "OBJECT_TRIGGER",
  "OBJECT_RULE",
])

/** Підкоманди `ALTER TABLE`, що перевіряють наявні рядки. */
const SCANNING_ALTERS: ReadonlySet<string> = new Set([
  "AT_SetNotNull",
  "AT_ValidateConstraint",
])

/**
 * `ALTER DOMAIN` має ті самі зміни гарантій, що й таблиця, — на всіх
 * колонках домену одразу. Підтип — літера з `gram.y`: `N` DROP NOT NULL,
 * `X` DROP CONSTRAINT, `O` SET NOT NULL, `C` ADD CONSTRAINT, `V` VALIDATE.
 */
const RELAXING_DOMAIN_ALTERS: ReadonlySet<string> = new Set(["N", "X"])
const SCANNING_DOMAIN_ALTERS: ReadonlySet<string> = new Set(["O", "V"])

/** Що оператор робить із даними й гарантіями, від найсильнішого. */
type Effect = "destructive" | "relaxation" | "validationScan"

interface Named {
  schema: string
  name: string
}

/** Що про вихідний стан знає модель цілі, а оператор — ні. */
interface Facts {
  /** Індекси, які модель цілі знає, з їхньою унікальністю. */
  indexes: readonly (Named & { unique: boolean })[]
  tables: readonly CatalogTable[]
  /** Ідентичності `table:<схема>.<ім'я>`, які створює сам план. */
  createdTables: ReadonlySet<string>
  /** Тип колонки вихідного стану; `undefined` — колонки не видно або тип не розібрано. */
  columnType(table: CatalogTable, column: string): ColumnType | undefined
  /** Зняття політики чи тригера, що нічого не послаблює (`harmlessDrops`). */
  harmless(stmt: Node): boolean
}

/**
 * Ім'я з дерева, кваліфіковане чи ні. Двигун кваліфікує все, тож
 * некваліфіковане ім'я шукається в усіх схемах цілі: краще суворіший клас,
 * ніж пропущене послаблення чи сканування.
 */
const find = <T extends Named>(
  list: readonly T[],
  schema: string | undefined,
  name: string
): T | undefined =>
  list.find(
    (n) => n.name === name && (schema === undefined || n.schema === schema)
  )

/** `NOT VALID` — обмеження без сканування наявних рядків. */
function scansOnAdd(def: Node | undefined): boolean {
  return !(
    def !== undefined &&
    "Constraint" in def &&
    def.Constraint.skip_validation === true
  )
}

const sameType = (a: ColumnType, b: ColumnType): boolean =>
  a.name === b.name &&
  a.mods.length === b.mods.length &&
  a.mods.every((m, i) => m === b.mods[i])

/**
 * `USING` без втрат — лише відсутній або `<та сама колонка>::<новий тип>`:
 * будь-який інший вираз може змінити значення.
 */
function isPlainUsing(
  using: Node | undefined,
  column: string,
  to: ColumnType
): boolean {
  if (using === undefined) return true
  if (!("TypeCast" in using)) return false
  const { arg, typeName } = using.TypeCast
  if (arg === undefined || !("ColumnRef" in arg)) return false
  const fields = arg.ColumnRef.fields ?? []
  const cast = typeOf(typeName)
  return (
    fields.length === 1 &&
    stringsOf(fields)[0] === column &&
    cast !== undefined &&
    sameType(cast, to)
  )
}

/**
 * Зміна типу колонки втрачає дані, якщо перехід не з переліку без втрат.
 * Старий тип — з моделі вихідного стану: колонки там не видно (атрибут
 * типізованої таблиці в `ALTER TYPE … ALTER ATTRIBUTE`, стороння таблиця),
 * тож доказу збереження немає — `destructive`.
 */
function changesTypeLossily(
  table: CatalogTable | undefined,
  cmd: AlterTableCmd,
  facts: Facts
): boolean {
  const column = cmd.name
  const def =
    cmd.def !== undefined && "ColumnDef" in cmd.def
      ? cmd.def.ColumnDef
      : undefined
  const from =
    table === undefined || column === undefined
      ? undefined
      : facts.columnType(table, column)
  const to = typeOf(def?.typeName)
  return (
    from === undefined ||
    to === undefined ||
    column === undefined ||
    !isLossless(from, to) ||
    !isPlainUsing(def?.raw_default, column, to)
  )
}

function statementEffects(stmt: Node, facts: Facts): Effect[] {
  if ("AlterTableStmt" in stmt) {
    const { relation, cmds } = stmt.AlterTableStmt
    const table =
      relation?.relname === undefined
        ? undefined
        : find(facts.tables, relation.schemaname, relation.relname)
    return (cmds ?? []).flatMap((node): Effect[] => {
      if (!("AlterTableCmd" in node)) return []
      const cmd = node.AlterTableCmd
      const { subtype, def } = cmd
      if (subtype === undefined) return []
      // І `ALTER TABLE … ALTER TYPE`, і `ALTER TYPE … ALTER ATTRIBUTE … TYPE`
      if (subtype === "AT_AlterColumnType")
        return changesTypeLossily(table, cmd, facts) ? ["destructive"] : []
      if (RELAXING_ALTERS.has(subtype)) return ["relaxation"]
      if (
        SCANNING_ALTERS.has(subtype) ||
        (subtype === "AT_AddConstraint" && scansOnAdd(def))
      )
        return ["validationScan"]
      return []
    })
  }
  if ("AlterDomainStmt" in stmt) {
    const { subtype, def } = stmt.AlterDomainStmt
    if (subtype === undefined) return []
    if (RELAXING_DOMAIN_ALTERS.has(subtype)) return ["relaxation"]
    if (
      SCANNING_DOMAIN_ALTERS.has(subtype) ||
      (subtype === "C" && scansOnAdd(def))
    )
      return ["validationScan"]
    return []
  }
  if ("DropStmt" in stmt) {
    const { removeType, objects } = stmt.DropStmt
    if (removeType !== undefined && RELAXING_DROPS.has(removeType))
      return facts.harmless(stmt) ? [] : ["relaxation"]
    if (removeType !== "OBJECT_INDEX") return []
    // Унікальність знятого індексу знає лише модель цілі: в операторі її
    // немає. Індекса, якого модель не бачить (опції зберігання, tablespace,
    // `ON ONLY` модель не несе), класифікатор не вважає неунікальним: краще
    // зайвий дозвіл, ніж знята без дозволу гарантія унікальності — те саме
    // правило, що «старого типу колонки не видно — destructive»
    const relaxing = (objects ?? []).some((object) => {
      const names = "List" in object ? stringsOf(object.List.items) : []
      const name = names.at(-1)
      const known =
        name === undefined ? undefined : find(facts.indexes, names.at(-2), name)
      return known === undefined || known.unique
    })
    return relaxing ? ["relaxation"] : []
  }
  if ("IndexStmt" in stmt) {
    const { unique, relation } = stmt.IndexStmt
    if (unique !== true || relation?.relname === undefined) return []
    // Унікальний індекс на таблиці, яку створює сам план, нічого не сканує.
    // Таблицю, якої модель не знає і план не створює, вважаємо наявною:
    // невідоме отримує найсуворіший клас
    const { schemaname, relname } = relation
    const createdHere =
      find(facts.tables, schemaname, relname) === undefined &&
      [...facts.createdTables].some((id) =>
        schemaname === undefined
          ? id.endsWith(`.${relname}`)
          : // eslint-disable-next-line no-restricted-syntax -- StableId двигуна з `plan.actions[].produces`, не ідентичність одиниці
            id === `table:${schemaname}.${relname}`
      )
    return createdHere ? [] : ["validationScan"]
  }
  return []
}

function parsed(step: string, sql: string, parse: SqlParser): Node[] {
  const result = parse(sql)
  // SQL двигуна, якого не розбирає парсер тієї самої мажорної версії, — дефект
  // адаптера: без дерева ні клас, ні CASCADE не визначити
  if (!result.ok)
    throw new Error(`plan step ${step} does not parse: ${result.message}`)
  return result.statements.map((s) => s.stmt)
}

/**
 * Базовий клас без винятку «заміна»: перший збіг зверху за таблицею
 * класів кроків (платформна спека §6.6). Зміна типу з втратами — вище за `tableRewrite`: переписування
 * таблиці не каже, чи збереглися значення.
 */
function baseClass(
  action: EngineAction,
  stmts: readonly Node[],
  facts: Facts
): StepClass {
  const lost = action.destroys.filter((id) => DATA_KINDS.has(kindOf(id)))
  // Похідна колонка (нормалізована колонка пошуку) даних не несе: її
  // значення обчислює база з колонки-джерела, тож її зняття — не втрата.
  // Лише коли все зняте з даними — ці колонки: решта лишається втратою
  const derivedOnly =
    isDerivedDrop(action) &&
    lost.length === action.destroyed.filter((r) => r.kind === "column").length
  if ((action.dataLoss || lost.length > 0) && !derivedOnly) return "destructive"
  const effects = stmts.flatMap((stmt) => statementEffects(stmt, facts))
  if (effects.includes("destructive")) return "destructive"
  if (action.rewriteRisk) return "tableRewrite"
  if (effects.includes("relaxation")) return "relaxation"
  if (effects.includes("validationScan")) return "validationScan"
  return "catalogOnly"
}

/**
 * Заміна: крок знімає лише об'єкти без даних, і кожен знову створює пізніший
 * крок. Порожній `destroys` (DROP NOT NULL, DISABLE TRIGGER) заміною не є:
 * відтворювати нічого, гарантія просто знята.
 */
function isReplacement(
  action: EngineAction,
  later: readonly EngineAction[]
): boolean {
  if (action.destroys.length === 0) return false
  const produced = new Set(later.flatMap((a) => a.produces))
  return action.destroys.every(
    (id) => REPLACEABLE_KINDS.has(kindOf(id)) && produced.has(id)
  )
}

/** Колонка, що лишається на місці; `to` — у назвах двигуна. */
interface KeptColumn {
  schema: string
  to: { table: string; column: string }
}

/**
 * Що план групи вже назвав людині (`RuleFindings.judged`, спека промоції §8.1), у
 * назвах двигуна: крок, який робить лише це, другої згоди не просить.
 */
export interface JudgedRules {
  /** `NOT NULL` колонки, що лишається на місці. */
  notNull: readonly KeptColumn[]
  /** Identity колонки, що лишається на місці. */
  identity: readonly KeptColumn[]
  /** Ключі таблиць поза групою. */
  foreignKeys: readonly { schema: string; table: string; name: string }[]
  /** Послідовності колонок групи, якими поза нею ніхто не користується. */
  sequences: readonly { schema: string; name: string }[]
  /** Таблиці групи, політики яких більше не діють на власника. */
  unforced: readonly { schema: string; to: string }[]
}

/**
 * Клас, у якому крок робить лише назване: `destructive` — коли з ним гине
 * послідовність, про яку вже сказано, інакше `relaxation`. `undefined` — у кроці є
 * ще щось: будь-яка інша підкоманда лишає його класу.
 */
function judgedClass(
  stmts: readonly Node[],
  judged: JudgedRules
): "destructive" | "relaxation" | undefined {
  const commands = stmts.flatMap((stmt) => {
    if ("DropStmt" in stmt) return [judgedDrop(stmt.DropStmt, judged)]
    if (!("AlterTableStmt" in stmt)) return [undefined]
    const { relation, cmds = [], objtype } = stmt.AlterTableStmt
    return objtype !== "OBJECT_TABLE" || cmds.length === 0
      ? [undefined]
      : cmds.map((node) =>
          "AlterTableCmd" in node
            ? judgedCommand(
                {
                  schema: relation?.schemaname,
                  table: relation?.relname,
                },
                node.AlterTableCmd,
                judged
              )
            : undefined
        )
  })
  if (commands.length === 0 || commands.includes(undefined)) return undefined
  return commands.every((c) => c === "destructive")
    ? "destructive"
    : "relaxation"
}

/** `DROP SEQUENCE`, кожну послідовність якого підсумок рахує знятою. */
function judgedDrop(
  { removeType, objects = [] }: DropStmt,
  judged: JudgedRules
): "destructive" | undefined {
  return removeType === "OBJECT_SEQUENCE" &&
    objects.length > 0 &&
    objects.every((object) => {
      const names = "List" in object ? stringsOf(object.List.items) : []
      return judged.sequences.some(
        (s) =>
          names.length === 2 && s.schema === names[0] && s.name === names[1]
      )
    })
    ? "destructive"
    : undefined
}

/** `undefined` — підкоманди план не називав. */
function judgedCommand(
  at: { schema?: string; table?: string },
  cmd: AlterTableCmd,
  judged: JudgedRules
): "destructive" | "relaxation" | undefined {
  const named = (columns: readonly KeptColumn[]): boolean =>
    columns.some(
      (c) =>
        c.schema === at.schema &&
        c.to.table === at.table &&
        c.to.column === cmd.name
    )
  switch (cmd.subtype) {
    case "AT_DropNotNull":
      return named(judged.notNull) ? "relaxation" : undefined
    case "AT_DropIdentity":
      return named(judged.identity) ? "destructive" : undefined
    case "AT_DropConstraint":
      return judged.foreignKeys.some(
        (k) =>
          k.schema === at.schema && k.table === at.table && k.name === cmd.name
      )
        ? "relaxation"
        : undefined
    case "AT_NoForceRowSecurity":
      return judged.unforced.some(
        (t) => t.schema === at.schema && t.to === at.table
      )
        ? "relaxation"
        : undefined
    default:
      return undefined
  }
}

/** Імена обмежень таблиці моделі каталогу: ключ, унікальні, `CHECK`, FK. */
export const constraintNames = (t: CatalogTable): string[] => [
  ...(t.primaryKey === undefined ? [] : [t.primaryKey.name]),
  ...t.uniques.map((u) => u.name),
  ...t.checks.map((c) => c.name),
  ...t.foreignKeys.map((f) => f.name),
]

/**
 * Чи об'єкт належить останньому застосованому стану (`applied`, каталог
 * marker цілі): лише такий об'єкт платформа створила сама. Індекс — за
 * схемою й іменем; обмеження — за таблицею й іменем (обмеження домену — за
 * доменом); default — за колонкою таблиці, що має default; тригер і
 * політика — за ідентичністю одиниці; тип — серед перерахувань; решта видів
 * одиниць (функція, процедура, агрегат, в'юха, домен) — за класом, схемою й
 * іменем (перевантаження з тим самим іменем вважається своїм). Виду, якого
 * модель каталогу не несе (правило, колляція, складений тип, стороння
 * таблиця), платформа не створює, тож він своїм не буває.
 */
function inApplied(ref: EngineObjectRef, applied: CatalogModel): boolean {
  switch (ref.kind) {
    case "index":
      return applied.tables.some(
        (t) =>
          t.schema === ref.schema && t.indexes.some((i) => i.name === ref.name)
      )
    case "constraint": {
      const table = applied.tables.find(
        (t) => t.schema === ref.schema && t.name === ref.table
      )
      if (table !== undefined) return constraintNames(table).includes(ref.name)
      // Обмеження домену двигун адресує полем `table` з іменем домену, а
      // домен — одиниця каталогу з обмеженнями в її тексті: власний домен
      // несе й власні обмеження
      return applied.units.some(
        (u) =>
          u.class === "domain" &&
          u.schema === ref.schema &&
          u.name === ref.table
      )
    }
    case "trigger":
    case "policy":
      return applied.units.some(
        (u) =>
          u.class === ref.kind &&
          // Посилання двигуна несе сирі частини, одиниця — ідентичність за
          // `quoteIdent`: склеєні без лапок, вони розійшлися б на імені у
          // верхньому регістрі, і власний тригер став би чужим
          u.identity ===
            unitIdentity(ref.kind, ref.schema, ref.table ?? "", ref.name)
      )
    case "default":
      return applied.tables.some(
        (t) =>
          t.schema === ref.schema &&
          t.name === ref.table &&
          t.columns.some((c) => c.name === ref.name && c.default !== undefined)
      )
    case "type":
      return applied.enumTypes.some(
        (e) => e.schema === ref.schema && e.name === ref.name
      )
    case "function":
    case "procedure":
    case "aggregate":
    case "view":
    case "domain":
      return applied.units.some(
        (u) =>
          u.class === ref.kind && u.schema === ref.schema && u.name === ref.name
      )
    default:
      return false
  }
}

/**
 * Об'єкт, який дія двигуна перевизначає на місці (`CREATE OR REPLACE`,
 * `ALTER POLICY`, `OWNER TO`, `SET DEFAULT`): дія `alter`, що нічого не
 * створює й не знімає. Двигун ставить суб'єкт дії першим — `produces[0] ??
 * destroys[0] ?? consumes[0]`, а дія на місці вживає сам об'єкт першим, а
 * його залежності — після (pg-delta, `plan/phases/action-emitter.js`;
 * опору звіряє тест на джерелі двигуна). Суб'єкт без схеми й імені (грант,
 * коментар, роль) структурного посилання не має, тож об'єктом не є.
 */
export function redefined(
  action: Pick<
    EngineAction,
    "verb" | "produces" | "destroys" | "consumes" | "consumed"
  >
): EngineObjectRef | undefined {
  if (action.verb !== "alter") return undefined
  if (action.produces.length > 0 || action.destroys.length > 0) return undefined
  const [subject] = action.consumes
  const [ref] = action.consumed
  // Структурне посилання — того самого суб'єкта лише тоді, коли його вид
  // збігається: посилання без схеми й імені `consumed` пропускає
  if (subject === undefined || ref === undefined) return undefined
  return kindOf(subject) === ref.kind ? ref : undefined
}

const sameRef = (a: EngineObjectRef, b: EngineObjectRef): boolean =>
  a.kind === b.kind &&
  a.schema === b.schema &&
  a.table === b.table &&
  a.name === b.name

/**
 * Id кроків двигуна, що знімають чи перевизначають на місці чужий об'єкт
 * без даних (платформна спека §6.6): будь-якого виду поза видами з даними
 * (`DATA_KINDS`), якого немає в останньому застосованому стані (`applied`;
 * першого застосування — жодного). Такий об'єкт створила не платформа, тож
 * його зняття потребує дозволу, хоч би його й створював знову пізніший
 * крок під тим самим ім'ям (виняток «заміна» для нього не діє), і так само
 * його перевизначення на місці. Об'єкт, який створює раніша дія того самого
 * плану, — власний. `original` повертає посилання до імен `applied`
 * (перейменування наміру промоції); без нього імена дій — імена `applied`.
 * Рахується з дій двигуна до `classifySteps`, бо результат — його вхід;
 * злиття дій у кроки його не змінює. `offset` — кількість кроків перед
 * діями двигуна.
 *
 * Дія, що створює об'єкт, який уже є в живій цілі (`live`, вихідний стан
 * плану в іменах дій), а раніша дія плану його не знімала, — теж
 * перевизначення на місці: так виглядає `CREATE OR REPLACE TRIGGER`, яким
 * `triggerReplacements` заміняє пару `DROP` + `CREATE`. Злиття міняє лише
 * права, яких треба кроку, а не те, що він робить з чужим об'єктом, тож
 * клас і дозвіл лишаються ті, що в пари.
 */
export function foreignChanges(
  actions: readonly Pick<
    EngineAction,
    | "verb"
    | "produces"
    | "destroys"
    | "consumes"
    | "consumed"
    | "produced"
    | "destroyed"
  >[],
  applied: CatalogModel | undefined,
  live: CatalogModel,
  offset: number,
  original: (ref: EngineObjectRef) => EngineObjectRef = (ref) => ref
): Set<string> {
  const foreign = (ref: EngineObjectRef) =>
    !DATA_KINDS.has(ref.kind) &&
    (applied === undefined || !inApplied(original(ref), applied))
  const out = new Set<string>()
  const created: EngineObjectRef[] = []
  const removed: EngineObjectRef[] = []
  actions.forEach((action, i) => {
    const altered = redefined(action)
    const replaced = action.produced.filter(
      (r) =>
        inApplied(r, live) &&
        !removed.some((d) => sameRef(d, r)) &&
        !created.some((c) => sameRef(c, r))
    )
    if (
      action.destroyed.some(foreign) ||
      replaced.some(foreign) ||
      (altered !== undefined &&
        foreign(altered) &&
        !created.some((c) => sameRef(c, altered)))
    )
      out.add(stepId(offset + i))
    created.push(...action.produced)
    removed.push(...action.destroyed)
  })
  return out
}

/** Ідентифікатори тексту: рядкові літерали знято, ідентифікатор у лапках — як є, без лапок — у нижньому регістрі. */
function identifiersOf(text: string): Set<string> {
  const out = new Set<string>()
  for (const m of text
    .replace(/'(?:[^']|'')*'/g, " ")
    .matchAll(/"((?:[^"]|"")+)"|([A-Za-z_][A-Za-z0-9_$]*)/g))
    out.add(m[1] !== undefined ? m[1].replace(/""/g, '"') : m[2]!.toLowerCase())
  return out
}

/** Частина `USING (…)` тексту політики; `undefined` — вираз не задано. */
function usingOf(sql: string): string | undefined {
  const at = sql.search(/\bUSING\b/i)
  return at < 0 ? undefined : sql.slice(at + "USING".length)
}

/**
 * Id кроків двигуна, що лишають `<t>_public_read` таблиці без умови
 * публікації (Р-D1-14, «умовний → рядковий»): політика в `applied` у виразі
 * `USING` читала колонку своєї таблиці (умова публікації), а нова дія
 * створює чи перевизначає її з виразом без жодної колонки таблиці. Ключ —
 * текст політики, а не колонка `published`: умову знімає зміна політики, і
 * вона ж лишається за наявності нового реквізиту з тим самим фізичним
 * іменем, коли жодного `DROP COLUMN` у плані немає. Дозвіл за id окремий
 * від дозволу на видалення колонки: це інший крок. Зайвий дозвіл на хибній
 * тривозі безпечний, тому розбір тексту тут навмисно грубий. `original` і
 * `offset` — як у `foreignChanges`.
 */
export function conditionalToPlain(
  actions: readonly Pick<
    EngineAction,
    | "verb"
    | "sql"
    | "produces"
    | "destroys"
    | "consumes"
    | "consumed"
    | "produced"
  >[],
  applied: CatalogModel | undefined,
  offset: number,
  original: (ref: EngineObjectRef) => EngineObjectRef = (ref) => ref
): Set<string> {
  const out = new Set<string>()
  if (applied === undefined) return out
  actions.forEach((action, i) => {
    const refs = [...action.produced, redefined(action)].filter(
      (r): r is EngineObjectRef =>
        r !== undefined &&
        r.kind === "policy" &&
        r.table !== undefined &&
        r.name === accessPolicyNames({ name: r.table }).publicRead
    )
    const now = usingOf(action.sql)
    if (now === undefined) return
    for (const ref of refs) {
      const was = original(ref)
      const table = applied.tables.find(
        (t) => t.schema === was.schema && t.name === was.table
      )
      const unit = applied.units.find(
        (u) =>
          u.class === "policy" &&
          u.identity ===
            unitIdentity("policy", was.schema, was.table ?? "", was.name)
      )
      const before = unit === undefined ? undefined : usingOf(unit.sql)
      if (table === undefined || before === undefined) continue
      // Лише колонки публікації: інакше будь-який ідентифікатор виразу
      // (`current_user_id`, `simetra`) збігся б із колонкою-реквізитом таблиці
      // і рядкова політика `authenticated` лишилась би без дозволу. Копії в ТЧ
      // мають ті самі фізичні імена (Р-D1-9).
      const publication = new Set([
        publishedColumn().physicalName,
        deletionMarkColumn().physicalName,
      ])
      const columns = new Set(
        table.columns.map((c) => c.name).filter((n) => publication.has(n))
      )
      const reads = (text: string) =>
        [...identifiersOf(text)].some((id) => columns.has(id))
      if (reads(before) && !reads(now)) out.add(stepId(offset + i))
    }
  })
  return out
}

/**
 * Тип колонки з моделі: рядок `format_type()` розбирає той самий парсер, що
 * й оператор, тож обидва боки зводяться до одного дерева типу.
 */
function columnTypeReader(
  parse: SqlParser
): (table: CatalogTable, column: string) => ColumnType | undefined {
  return (table, column) => {
    const type = table.columns.find((c) => c.name === column)?.type
    return type === undefined ? undefined : typeOf(parseType(type, parse))
  }
}

/**
 * Id кроку за його позицією в плані: `s1`, `s2`, … Одне місце для правила —
 * за цими id дають дозвіл і їх називають діагностики плану.
 */
export const stepId = (index: number): string => `s${index + 1}`

/**
 * Крок наміру платформи (спека промоції §8): лише перейменування й
 * інші зміни каталогу без даних, тож клас і блокування сталі. Виняток —
 * `DROP NOT NULL` перед кроком даних (`withFreedColumns`): його клас
 * `relaxation`, як у дії двигуна, бо він просить дозвіл. Таблиці —
 * у старих іменах: раннер блокує їх до першого кроку, коли нових імен ще
 * немає.
 */
export function intentStep(
  sql: string,
  lockedTables: LockedTable[]
): Omit<PlanStep, "id"> {
  return {
    origin: "intent",
    sql,
    verb: "alter",
    class: "catalogOnly",
    lockClass: "accessExclusive",
    transactionality: "transactional",
    newSegmentBefore: false,
    lockedTables,
    produces: [],
    consumes: [],
    destroys: [],
    produced: [],
    destroyed: [],
    consumed: [],
    dataLoss: false,
    rewriteRisk: false,
    guards: [],
  }
}

/**
 * Колонка, яку дія робить `NOT NULL`. `filled` — `ADD COLUMN` сам дає
 * значення наявним рядкам (default, identity чи generated); `generated` —
 * значення дає вираз генерованої колонки, і він може бути `NULL`.
 */
export interface NotNullColumn {
  schema?: string
  table: string
  column: string
  via: "setNotNull" | "addColumn"
  filled: boolean
  generated: boolean
}

const hasConstraint = (
  constraints: readonly Node[] | undefined,
  types: ReadonlySet<string>
): boolean =>
  (constraints ?? []).some(
    (n) => "Constraint" in n && types.has(n.Constraint.contype ?? "")
  )

const NOT_NULL: ReadonlySet<string> = new Set(["CONSTR_NOTNULL"])
const GENERATED: ReadonlySet<string> = new Set(["CONSTR_GENERATED"])
const FILLING: ReadonlySet<string> = new Set([
  "CONSTR_DEFAULT",
  "CONSTR_IDENTITY",
  "CONSTR_GENERATED",
])

/**
 * Колонки, які оператори дії роблять `NOT NULL`: `SET NOT NULL` і
 * `ADD COLUMN … NOT NULL` — з дерева, а не з тексту, тож ні коментар, ні
 * ім'я колонки кроку не дають (платформна спека §6.6).
 */
export function notNullColumns(stmts: readonly Node[]): NotNullColumn[] {
  return stmts.flatMap((stmt): NotNullColumn[] => {
    if (!("AlterTableStmt" in stmt)) return []
    const { relation, cmds, objtype } = stmt.AlterTableStmt
    if (objtype !== "OBJECT_TABLE" || relation?.relname === undefined) return []
    const at = { schema: relation.schemaname, table: relation.relname }
    return (cmds ?? []).flatMap((node): NotNullColumn[] => {
      if (!("AlterTableCmd" in node)) return []
      const { subtype, name, def } = node.AlterTableCmd
      if (subtype === "AT_SetNotNull" && name !== undefined)
        return [
          {
            ...at,
            column: name,
            via: "setNotNull",
            filled: false,
            generated: false,
          },
        ]
      if (
        subtype === "AT_AddColumn" &&
        def !== undefined &&
        "ColumnDef" in def &&
        def.ColumnDef.colname !== undefined &&
        (def.ColumnDef.is_not_null === true ||
          hasConstraint(def.ColumnDef.constraints, NOT_NULL))
      )
        return [
          {
            ...at,
            column: def.ColumnDef.colname,
            via: "addColumn",
            filled:
              def.ColumnDef.raw_default !== undefined ||
              def.ColumnDef.identity !== undefined ||
              hasConstraint(def.ColumnDef.constraints, FILLING),
            generated: hasConstraint(def.ColumnDef.constraints, GENERATED),
          },
        ]
      return []
    })
  })
}

/**
 * Предикат «у колонці NULL» для заповнення, його підрахунку й сторожа
 * `SET NOT NULL` (платформна спека §6.6). Не `IS NULL`: для композитного типу
 * `ROW(NULL, NULL) IS NULL` істинне, хоча `attnotnull` такий рядок пропускає,
 * тож заповнення перезаписало б значення споживача. `IS NOT DISTINCT FROM
 * NULL` перевіряє сам datum і для решти типів поводиться як `IS NULL`; одна
 * форма для всіх типів, бо крок однаково сканує таблицю під ACCESS EXCLUSIVE.
 * `column` — уже взяте в лапки ім'я.
 */
export const nullDatum = (column: string): string =>
  `${column} IS NOT DISTINCT FROM NULL`

/**
 * Синтетична дія заповнення (платформна спека §6.6): `DEFAULT` бере default
 * колонки на момент кроку, тож текст виразу не копіюється, а умова
 * `nullDatum` не торкається наявних значень. У довіднику з групами default
 * дістають лише елементи, а колонку, яку щойно додав план, групи втрачають
 * (`BackfillFacts.folder`). Замок — `ACCESS EXCLUSIVE`: наступний
 * `SET NOT NULL` однаково бере його на цій таблиці.
 */
export function backfillAction(facts: BackfillFacts): BackfillAction {
  const table = `${quoteIdent(facts.table.schema)}.${quoteIdent(facts.table.name)}`
  const column = quoteIdent(facts.column)
  const { folder } = facts
  const rows =
    folder === undefined
      ? nullDatum(column)
      : folderFillWhere({
          column: facts.column,
          count: folder.rows === "folders" ? "folders" : "itemNulls",
          folder: folder.column,
        })
  return {
    sql: `UPDATE ${table} SET ${column} = ${folder?.rows === "folders" ? "NULL" : "DEFAULT"} WHERE ${rows}`,
    verb: "alter",
    produces: [],
    consumes: [],
    destroys: [],
    produced: [],
    destroyed: [],
    consumed: [],
    transactionality: "transactional",
    newSegmentBefore: false,
    lockedTables: [facts.table],
    lockClass: "accessExclusive",
    dataLoss: false,
    rewriteRisk: false,
    backfill: facts,
  }
}

/**
 * Класи кроків із прапорів двигуна й дерева розбору. `target` — модель
 * каталогу цілі, тобто вихідного стану плану: лише вона знає, чи знятий
 * індекс унікальний, чи таблиця вже існує і який тип мала колонка.
 * `offset` — кількість кроків наміру перед кроками двигуна: нумерація
 * наскрізна, тож дозвіл на `s<N>` однозначний у всьому плані.
 * `noReplacement` — id кроків, для яких виняток «заміна» не діє: під
 * промоцією прийнятий об'єкт, перевизначений під тим самим ім'ям, — це
 * видалення плюс створення (спека промоції §8).
 * Дія з позначкою `DerivedDrop` (`planDerivedColumns`), що знімає з даних
 * лише похідні колонки, не `destructive`.
 * `own` вмикає суд зняття власних політик і тригерів (`harmlessDrops`); без
 * нього кожне таке зняття — послаблення, як під промоцією, де об'єкти прийняті.
 * `judged` — те, що план групи вже назвав: такий крок, як і заміна, дозволу за
 * id не просить.
 */
export function classifySteps(
  actions: readonly PlanAction[],
  target: CatalogModel,
  parse: SqlParser,
  offset = 0,
  o: {
    noReplacement?: ReadonlySet<string>
    foreign?: ReadonlySet<string>
    conditionalToPlain?: ReadonlySet<string>
    own?: OwnState
    judged?: JudgedRules
  } = {}
): PlanStep[] {
  const trees = actions.map((action, index) =>
    isBackfill(action) ? [] : parsed(stepId(offset + index), action.sql, parse)
  )
  const facts: Facts = {
    indexes: target.tables.flatMap((t) =>
      t.indexes.map((i) => ({
        schema: t.schema,
        name: i.name,
        unique: i.unique,
      }))
    ),
    tables: target.tables,
    createdTables: new Set(
      actions.flatMap((a) => a.produces.filter((id) => id.startsWith("table:")))
    ),
    columnType: columnTypeReader(parse),
    harmless:
      o.own === undefined
        ? () => false
        : harmlessDrops({ stmts: trees.flat(), target, state: o.own, parse }),
  }
  return actions.map((action, index): PlanStep => {
    const id = stepId(offset + index)
    // Заповнення змінює лише `NULL`, тож це крок даних без втрати; сторожів
    // приведення в нього немає
    if (isBackfill(action))
      return {
        id,
        origin: "backfill",
        ...stepFields(action),
        class: "dataStep",
        guards: [],
        backfill: action.backfill,
      }
    const base = baseClass(action, trees[index]!, facts)
    // Виняток не перекриває втрату даних: `destructive` сюди не доходить.
    // Зняття чужого об'єкта — щонайменше послаблення з дозволом, а виняток
    // «заміна» для нього не діє
    const foreign =
      o.foreign?.has(id) === true || o.conditionalToPlain?.has(id) === true
    const cls: StepClass = foreign
      ? base === "destructive"
        ? base
        : "relaxation"
      : (base === "relaxation" &&
            o.noReplacement?.has(id) !== true &&
            isReplacement(action, actions.slice(index + 1))) ||
          (o.judged !== undefined &&
            judgedClass(trees[index]!, o.judged) === base)
        ? "catalogOnly"
        : base
    return {
      id,
      origin: "engine",
      ...stepFields(action),
      class: cls,
      guards: guardsOf(typeGuards({ id, sql: action.sql }, target, parse)),
    }
  })
}

const stepFields = (
  action: EngineAction
): Omit<PlanStep, "id" | "origin" | "class" | "guards"> => ({
  sql: action.sql,
  verb: action.verb,
  lockClass: action.lockClass,
  transactionality: action.transactionality,
  newSegmentBefore: action.newSegmentBefore,
  lockedTables: action.lockedTables,
  produces: action.produces,
  consumes: action.consumes,
  destroys: action.destroys,
  produced: action.produced,
  destroyed: action.destroyed,
  consumed: action.consumed,
  dataLoss: action.dataLoss,
  rewriteRisk: action.rewriteRisk,
})

/**
 * Сторожі кроку; відмову побудувати сторожа план збирає окремо тим самим
 * `typeGuards`, тож крок без сторожів тут ще не означає «перевіряти нічого».
 */
const guardsOf = (result: ReturnType<typeof typeGuards>): string[] =>
  "guards" in result ? result.guards : []

const isCascade = (behavior: string | undefined): boolean =>
  behavior === "DROP_CASCADE"

/** `OBJECT_FOREIGN_TABLE` → `FOREIGN TABLE`. */
const objectWords = (objtype: string | undefined): string =>
  objtype === "OBJECT_MATVIEW"
    ? "MATERIALIZED VIEW"
    : (objtype ?? "").replace(/^OBJECT_/, "").replace(/_/g, " ")

/**
 * Оператори, у яких `CASCADE` знищує чи відбирає залежне, яке план не
 * називає (платформна спека §6.6): DROP, видалення колонки, атрибута чи
 * обмеження, TRUNCATE, REVOKE привілеїв і ролей. `ADD`/`RENAME ATTRIBUTE
 * … CASCADE` і `ALTER ATTRIBUTE … TYPE … CASCADE` лише поширюють зміну на
 * типізовані таблиці; останню класифікує правило зміни типу.
 */
function cascadeVerbs(stmt: Node): string[] {
  if ("DropStmt" in stmt)
    return isCascade(stmt.DropStmt.behavior)
      ? [`DROP ${objectWords(stmt.DropStmt.removeType)}`]
      : []
  if ("DropOwnedStmt" in stmt)
    return isCascade(stmt.DropOwnedStmt.behavior) ? ["DROP OWNED"] : []
  if ("TruncateStmt" in stmt)
    return isCascade(stmt.TruncateStmt.behavior) ? ["TRUNCATE"] : []
  if ("GrantStmt" in stmt)
    return stmt.GrantStmt.is_grant !== true &&
      isCascade(stmt.GrantStmt.behavior)
      ? ["REVOKE"]
      : []
  // `REVOKE роль FROM роль … CASCADE` відкликає й членство чи гранти, видані
  // через цю роль, — так само залежне, якого план не називає
  if ("GrantRoleStmt" in stmt)
    return stmt.GrantRoleStmt.is_grant !== true &&
      isCascade(stmt.GrantRoleStmt.behavior)
      ? ["REVOKE ROLE"]
      : []
  if ("AlterDomainStmt" in stmt)
    return stmt.AlterDomainStmt.subtype === "X" &&
      isCascade(stmt.AlterDomainStmt.behavior)
      ? ["ALTER DOMAIN … DROP CONSTRAINT"]
      : []
  if ("AlterTableStmt" in stmt) {
    const { objtype, cmds } = stmt.AlterTableStmt
    const alter = `ALTER ${objectWords(objtype)}`
    return (cmds ?? []).flatMap((node) => {
      if (!("AlterTableCmd" in node)) return []
      const { subtype, behavior } = node.AlterTableCmd
      if (!isCascade(behavior)) return []
      if (subtype === "AT_DropConstraint") return [`${alter} … DROP CONSTRAINT`]
      if (subtype === "AT_DropColumn")
        return [
          `${alter} … DROP ${objtype === "OBJECT_TYPE" ? "ATTRIBUTE" : "COLUMN"}`,
        ]
      return []
    })
  }
  return []
}

/**
 * Відмови, які не знімає жоден дозвіл: `CASCADE` знищив би залежні об'єкти,
 * яких план не називає, а нетранзакційний крок і крок після межі коміту не
 * вміщаються в одну транзакцію раннера. `commitBoundaryAfter` без
 * споживача лишається в транзакції: на PG17 `ADD VALUE` у ній дозволено.
 */
export function lintSteps(
  steps: readonly PlanStep[],
  parse: SqlParser
): EngineDiagnostic[] {
  return steps.flatMap((step) => {
    const verbs = [
      ...new Set(parsed(step.id, step.sql, parse).flatMap(cascadeVerbs)),
    ]
    return [
      ...(verbs.length > 0
        ? [
            applyDiagnostic("apply.cascade", "error", {
              step: step.id,
              verb: verbs.join(", "),
            }),
          ]
        : []),
      ...(step.transactionality === "nonTransactional"
        ? [
            applyDiagnostic("apply.non-transactional", "error", {
              step: step.id,
            }),
          ]
        : []),
      ...(step.newSegmentBefore
        ? [applyDiagnostic("apply.commit-boundary", "error", { step: step.id })]
        : []),
    ]
  })
}

const NEEDS_PERMISSION: ReadonlySet<StepClass> = new Set<StepClass>([
  "destructive",
  "relaxation",
])

/**
 * Токен `allow`, що приймає дрейф плану (платформна спека §6.6). Не
 * збігається з жодним id кроку, бо ті мають форму `s<N>`.
 */
export const DRIFT_PERMISSION = "drift"

/**
 * Види пунктів дозволу — префікси токенів — у порядку перегляду: спершу зміна
 * доступу, потім семантика видалення й оновлення, далі видалене з дозволом і
 * ремонт наявних значень. Єдиний перелік: з нього виведено тип токена, схему
 * артефакту й вхід `allow` інструмента `apply`, тож план не видасть пункту,
 * якого вхід не приймає.
 */
export const PERMISSION_KINDS = [
  "access:",
  "delete:",
  "update:",
  "remove:",
  "repair:",
  "loss:",
] as const
export type PermissionKind = (typeof PERMISSION_KINDS)[number]
export type PermissionToken = `${PermissionKind}${string}`

/**
 * Пункт дозволу плану: токен `access:` (розширення прав, платформна спека
 * §6.6, і зміна доступу промоції), `delete:`, `update:`, `remove:`,
 * `repair:` чи `loss:` (його дає звіт репетиції; спека промоції §8) і те, що людина переглядає перед дозволом.
 */
export interface PermissionItem {
  token: PermissionToken
  summary: string[]
}

/** Що в плані дозволяють: кроки, дрейф і пункти дозволу. */
export interface PermissionSubject {
  steps: readonly PlanStep[]
  drift: DriftReport | null
  permissionItems: readonly PermissionItem[]
}

const groupOf = (token: string): number =>
  PERMISSION_KINDS.findIndex((prefix) => token.startsWith(prefix))

/**
 * Порядок пунктів дозволу: група, усередині — за кодовими одиницями, а не
 * за локаллю, щоб порядок не залежав від машини.
 */
export function comparePermissionItems(
  a: PermissionItem,
  b: PermissionItem
): number {
  const group = groupOf(a.token) - groupOf(b.token)
  if (group !== 0) return group
  return a.token < b.token ? -1 : a.token > b.token ? 1 : 0
}

/**
 * Чи крок потребує дозволу: клас, що знімає гарантію чи губить дані, або
 * заповнення прийнятої таблиці (платформна спека §6.6).
 */
const needsPermission = (step: PlanStep): boolean =>
  NEEDS_PERMISSION.has(step.class) || step.backfill?.permission === true

/**
 * Пункти, яким потрібен явний дозвіл: дрейф першим — його переглядають до
 * кроків, бо кроки показують, що станеться з об'єктами, які дрейфнули, —
 * далі пункти дозволу (`access:`, `delete:`, `update:`, `remove:`,
 * `repair:`), бо вони кажуть, чим стане таблиця, а не як туди дійти, і
 * насамкінець id кроків у порядку плану.
 */
export function requiredPermissions(plan: PermissionSubject): string[] {
  const items = [...plan.permissionItems]
    .sort(comparePermissionItems)
    .map((i) => i.token)
  return [
    ...(plan.drift === null ? [] : [DRIFT_PERMISSION]),
    ...new Set(items),
    ...plan.steps.filter(needsPermission).map((s) => s.id),
  ]
}

/** Скільки рядків зміни доступу називає відмова; решту показує план. */
const ACCESS_LINE_LIMIT = 20

/**
 * Дозволи `allow` проти плану. Пункти рахуються тут із кроків, дрейфу й
 * `permissionItems`, а не беруться з поля `requiredPermissions` артефакту:
 * поле лише показ. Зайвий пункт — теж відмова: дозвіл на крок, якого немає
 * чи який дозволу не потребує, на дрейф чи пункт, яких план не має,
 * означає, що автор дозволяв інший план.
 */
export function checkPermissions(
  plan: PermissionSubject,
  allow: readonly string[]
): EngineDiagnostic[] {
  const required = requiredPermissions(plan)
  const allowed = new Set(allow)
  const missing = required.filter((id) => !allowed.has(id))
  const unknown = [...allowed].filter((id) => !required.includes(id))
  // Зміну доступу відмова називає сама: токен каже лише об'єкт, а право й роль —
  // рядки пункту (платформна спека §6.6)
  const access = plan.permissionItems.filter(
    (i) => i.token.startsWith("access:") && missing.includes(i.token)
  )
  const lines = access.flatMap((i) => i.summary)
  return [
    ...(missing.length > 0
      ? [
          applyDiagnostic("apply.permission-required", "error", {
            items: missing.join(", "),
            ...(lines.length === 0
              ? {}
              : {
                  access: lines
                    .slice(0, ACCESS_LINE_LIMIT)
                    .concat(lines.length > ACCESS_LINE_LIMIT ? ["…"] : [])
                    .join("; "),
                }),
            // `--allow` ділить за комою, тож ім'я з комою проходить лише
            // списком MCP — тоді ним ідуть усі відсутні пункти
            ...(missing.some((token) => token.includes(","))
              ? { allowList: JSON.stringify(missing) }
              : lines.length === 0
                ? {}
                : { allow: access.map((i) => i.token).join(",") }),
          }),
        ]
      : []),
    ...(unknown.length > 0
      ? [
          applyDiagnostic("apply.permission-unknown", "error", {
            items: unknown.join(", "),
          }),
        ]
      : []),
  ]
}

export type DataStepKind = (typeof DATA_STEP_KINDS)[number]

/** Режими тригера користувача, які раннер вимикає на час запису. */
export const DATA_TRIGGER_MODES = ["O", "A"] as const

/**
 * Таблиця кроків даних секції промоції: одна
 * тимчасова таблиця й один `UPDATE` на таблицю одиниці. Кроки даних — не
 * `PlanStep`: між операторами є умови (звірка тригерів, рівність
 * лічильників), тож SQL рендерять функції нижче з цих полів — одне джерело
 * правди для раннера й виводу `plan`.
 */
export interface DataTable {
  /** `simetra_fill_<n>`: `n` — порядок таблиці серед таблиць із кроками. */
  temp: string
  /** Старі імена: обчислення йде до кроків наміру. */
  before: { schema: string; table: string; key: string }
  /** Нові імена: запис іде після кроків наміру. */
  after: { schema: string; table: string; key: string }
  columns: {
    /** `d<N>` наскрізно в порядку `record.dataSteps`. */
    step: string
    /** Нове ім'я колонки-цілі. */
    column: string
    /** Тип колонки на момент запису, форма `record.typeChanges`. */
    type: string
    /** Вираз у старих іменах. */
    expression: string
    kind: DataStepKind
    /** SQL сторожа приведення до `type` (спека промоції §7.2). */
    guard: string
  }[]
  /** Тригери користувача, які запис вимикає, за іменем. */
  triggers: { name: string; enabled: (typeof DATA_TRIGGER_MODES)[number] }[]
}

export type DataColumn = DataTable["columns"][number]
