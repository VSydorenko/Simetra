import {
  PLATFORM_SCHEMA,
  RIGHTS_COLUMNS,
  SERVICE_USER_KINDS,
} from "simetra/model"
import type { CompiledModel } from "../compile"
import type { SqlUnit } from "../sql/units"
import { standardColumn } from "../standard-column"
import { readerKey, verbatimSetFunctions } from "./reader-key"
import {
  block as block_,
  andArgs,
  blocks,
  columnRef,
  conjunctsOf,
  equalsColumns,
  existsQuery,
  fromItem,
  isNullTest,
  sameRef,
  conjunctsFor,
  notArg,
  qualifiedName,
  type Block,
  type ColumnsOf,
  type Item,
  type Node,
} from "./reader-sql"
import type {
  RelationKind,
  BodyNames,
  Judgement,
  RowShape,
  KeyContext,
  KeyObservation,
  ModelReads,
  ObservedRelation,
  UnitParse,
} from "./reader-types"
import { LOCALS } from "../plpgsql-text"

/**
 * Межа тенанта дослівної функції виду — платформні обгортки, що кличуть її
 * дослівно: їхній викликач судиться (iv), як викликач самої функції.
 */
const BOUNDARY_FUNCTIONS = ["rights_scope_set", "rights_scope_set_live"]

/** Таблиця знімка множин межі (`scopeSets`): її читач — теж читач межі. */
const BOUNDARY_SNAPSHOT = "rights_tx_scope_sets"

/**
 * Ланцюг межі — закрита множина читачів за ключем: живий факт множини, факт
 * зі знімком і заповнення знімка `scopeSets` переносять множину дослівної
 * функції без обгортки; судить її лише споживач (`scopeSetSelect`, (iv)).
 * Новий читач, що кличе функцію межі без обгортки, — червоне.
 */
export const BOUNDARY_PLUMBING: ReadonlySet<string> = new Set([
  "rights:function:rights_scope_set_live(uuid)",
  "rights:function:rights_scope_set(uuid)",
  // Та сама обгортка без знімка актора дає генератор членства (Р-F1-3).
  "membership:function:rights_scope_set(uuid)",
  // Заповнення знімка `scopeSets`: функція знімка кожної таблиці фактів.
  ...[
    "globalAssignments",
    "membership",
    "scopeAssignments",
    "table",
    "users",
  ].map(
    (role) => `rightsGuards:function:public.<${role}>_simetra_rights_snapshot()`
  ),
])

/**
 * Множини учасників поточного чи названого користувача з колонкою `member`:
 * з'єднання з ними за `member` — суд (iii), коли функція сама — читач
 * `readJudged` таблиці.
 */
const MEMBER_SETS = [
  "rights_my_scopes",
  "rights_my_scopes_live",
  "rights_scopes_of",
]

const SERVICE_SCOPE = "rights_service_scope"
const SERVICE_USERS = "service_users"

// --- Ключ рівня службового користувача -------------------------------------

type TableKind =
  | { kind: "membershipCatalog"; key: string }
  | { kind: "globalAssignments" }
  | { kind: "scopeAssignments"; member: string }
  | {
      kind: "membershipSource"
      user: string
      scope: string
      key: string
      scopeKindId: string
    }
  | { kind: "globalSource"; user: string }
  | { kind: "scopedSource"; member: string }
  | { kind: "boundarySnapshot" }

export function prepareServiceLevel(
  model: CompiledModel,
  reads: ModelReads
): KeyContext | undefined {
  const c = model.contracts
  // Без «Користувачів» службових користувачів немає (спека М9 §5.2).
  if (c.users === undefined) return undefined
  const users = c.users
  const style = model.project.naming.attributeCase
  const tables = new Map<string, TableKind>()
  const name = (q: { schema: string; name: string }) => `${q.schema}.${q.name}`
  const physical = (q: { schema: string; name: string }) =>
    model.physical.tables.find(
      (t) => t.schema === q.schema && t.name === q.name
    )!
  for (const m of c.membership)
    tables.set(name(m.table), { kind: "membershipCatalog", key: m.keyColumn })
  tables.set(`${PLATFORM_SCHEMA}.${BOUNDARY_SNAPSHOT}`, {
    kind: "boundarySnapshot",
  })
  for (const r of c.rightsCatalogs) {
    tables.set(
      name(r.assignments.table),
      r.level.level === "global"
        ? { kind: "globalAssignments" }
        : {
            kind: "scopeAssignments",
            member: standardColumn(
              physical(r.assignments.table),
              RIGHTS_COLUMNS.subject,
              style
            ).name,
          }
    )
  }
  for (const s of c.membershipSources)
    tables.set(name(s.table), {
      kind: "membershipSource",
      user: s.user,
      scope: s.scope,
      key: s.member,
      scopeKindId: s.scopeKindId,
    })
  for (const s of c.assignmentSources) {
    // Рядок, що зберігається глобально (глобальне джерело й нескоуплений
    // контейнер), називає користувача сам; скоуплений — учасника.
    const scoped =
      s.assignedOn.level === "scope" ||
      (s.assignedOn.level === "container" &&
        c.rights.find(
          (r) =>
            s.assignedOn.level === "container" &&
            r.objectId === s.assignedOn.containerId
        )?.scopeKindId !== undefined)
    tables.set(
      name(s.table),
      scoped
        ? { kind: "scopedSource", member: s.member }
        : { kind: "globalSource", user: s.member }
    )
  }
  const appFunctions = new Set(
    [
      ...verbatimSetFunctions(model),
      ...c.accessDimensions.flatMap((d) =>
        "function" in d.values ? [d.values.function] : []
      ),
    ].map(name)
  )
  const boundary = new Set([
    ...appFunctions,
    ...BOUNDARY_FUNCTIONS.map((f) => `${PLATFORM_SCHEMA}.${f}`),
  ])
  const writeRules = writeRuleTables(reads, tables)
  const factTable = model.physical.tables.some(
    (t) => t.origin.part === "serviceUsers"
  )
  const memberSets = new Map<string, boolean>()
  const memberSet = (fn: string): boolean => {
    const known = memberSets.get(fn)
    if (known !== undefined) return known
    // Цикл викликів не доводить нічого (fail-closed).
    memberSets.set(fn, false)
    const unit = reads.units.find(
      (u) => u.class === "function" && `${u.schema}.${u.name}` === fn
    )
    let judged = false
    if (unit !== undefined) {
      const parsed = reads.read(unit)
      const observed = observe(unit, parsed, readerKey(unit, model))
      judged =
        observed === undefined
          ? parsed.complete &&
            parsed.calls.some((c) => {
              const name = `${c.schema ?? "?"}.${c.name}`
              return (
                name !== fn &&
                MEMBER_SETS.some((m) => name === `${PLATFORM_SCHEMA}.${m}`) &&
                memberSet(name)
              )
            })
          : parsed.complete &&
            observed.relations.every((r) => r.judgedBy !== undefined)
    }
    memberSets.set(fn, judged)
    return judged
  }
  // Колонки, що називають рядок: ключ таблиці; на каталозі призначень рівня
  // скоупу — ще суб'єкт і кастомна роль (учасник набору видачі, ключ
  // перевірки ролі).
  const rowColumns = new Map<string, RowColumns>()
  for (const [table, kind] of tables) {
    const physicalTable = model.physical.tables.find(
      (t) => `${t.schema}.${t.name}` === table
    )
    rowColumns.set(table, {
      key: physicalTable?.primaryKey?.columns ?? [],
      ...(kind.kind === "scopeAssignments"
        ? {
            member: standardColumn(
              physicalTable!,
              RIGHTS_COLUMNS.subject,
              style
            ).name,
            pending: standardColumn(
              physicalTable!,
              RIGHTS_COLUMNS.customRole,
              style
            ).name,
          }
        : {}),
    })
  }
  const tableColumns = new Map(
    model.physical.tables.map((t) => [
      `${t.schema}.${t.name}`,
      t.columns.map((c) => c.name),
    ])
  )
  const functionColumns = new Map<string, string[]>()
  for (const u of reads.units) {
    if (u.class !== "function") continue
    const fn = (u.tree as { CreateFunctionStmt?: Node }).CreateFunctionStmt
    const out = ((fn?.parameters ?? []) as Node[]).flatMap((p) => {
      const param = p.FunctionParameter as Node | undefined
      return param?.mode === "FUNC_PARAM_TABLE" ||
        param?.mode === "FUNC_PARAM_OUT"
        ? [String(param.name)]
        : []
    })
    const key = `${u.schema}.${u.name}`
    functionColumns.set(key, [...(functionColumns.get(key) ?? []), ...out])
  }
  const columnsOf: ColumnsOf = (ref) => {
    if (ref.table !== undefined) {
      if (!ref.table.startsWith("?.")) return tableColumns.get(ref.table) ?? []
      const bare = `.${ref.table.slice(2)}`
      return [...tableColumns].flatMap(([n, c]) => (n.endsWith(bare) ? c : []))
    }
    if (ref.fn === undefined) return []
    if (!ref.fn.startsWith("?.")) return functionColumns.get(ref.fn) ?? []
    const bare = `.${ref.fn.slice(2)}`
    return [...functionColumns].flatMap(([n, c]) => (n.endsWith(bare) ? c : []))
  }
  const env: Env = {
    setKinds: new Map(
      model.scopeKinds
        .filter((k) =>
          model.project.scopeKinds.some(
            (d) => d.id === k.id && typeof d.setFunction !== "string"
          )
        )
        .map((k) => [name(k.setFunction), k.id])
    ),
    columnsOf,
    rowColumns,
    setBoundary: new Set([
      ...verbatimSetFunctions(model).map(name),
      ...BOUNDARY_FUNCTIONS.map((f) => `${PLATFORM_SCHEMA}.${f}`),
    ]),
    memberSet,
    tables,
    boundary,
    writeRules,
    users: {
      table: name(users.table),
      key: users.keyColumn,
      kind: users.kindColumn,
    },
    factTable,
  }
  const transitions = transitionTables(reads.units)
  function observe(
    unit: SqlUnit,
    parsed: UnitParse,
    reader: string
  ): KeyObservation | undefined {
    if (!EXECUTED.has(unit.class)) return undefined
    const scope: Scope = {
      ...env,
      transitions: transitions.get(`${unit.schema}.${unit.name}`) ?? new Map(),
      plumbing: BOUNDARY_PLUMBING.has(reader),
      names: reads.names(unit),
      reader,
    }
    const relations: ObservedRelation[] = []
    for (const statement of parsed.statements)
      relations.push(...judgeStatement(statement, scope))
    // Повнота: виклик функції домену поза позицією, яку судить блок
    // (`FROM` чи список виводу), — нерозсуджене відношення.
    const judgedCalls = relations.filter((r) => boundary.has(r.name)).length
    const allCalls = parsed.calls.filter((r) =>
      boundary.has(`${r.schema ?? "?"}.${r.name}`)
    ).length
    for (let i = judgedCalls; i < allCalls; i++)
      relations.push({ name: "call outside FROM", kind: "callOutsideFrom" })
    // Нерозібране тіло з домену не видно: неповний розбір — сам читач
    // (fail-closed), поки не має рядка `exempt`.
    if (relations.length === 0 && parsed.complete) return undefined
    return { relations }
  }
  return { observe }
}

/**
 * Класи одиниць, чиї запити виконуються: тіло, подання, вираз політики.
 * Грант, коментар чи тригер лише називають об'єкт — це не читання.
 */
const EXECUTED: ReadonlySet<string> = new Set([
  "function",
  "procedure",
  "view",
  "materializedView",
  "policy",
])

/**
 * Перехідні таблиці тригерних функцій (`REFERENCING NEW TABLE AS …`): у
 * тілі функції ім'я — рядки таблиці тригера, тож воно судиться як вона.
 */
function transitionTables(
  units: readonly SqlUnit[]
): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>()
  for (const u of units) {
    if (u.class !== "trigger") continue
    const t = (u.tree as { CreateTrigStmt?: Node }).CreateTrigStmt
    const fn = qualifiedName(t?.funcname)
    if (t === undefined || fn === undefined) continue
    const relation = t.relation as { schemaname?: string; relname?: string }
    const names = out.get(fn) ?? new Map<string, string>()
    for (const rel of (t.transitionRels ?? []) as Node[]) {
      const name = (rel.TriggerTransition as Node | undefined)?.name
      if (typeof name === "string")
        names.set(name, `${relation.schemaname}.${relation.relname}`)
    }
    out.set(fn, names)
  }
  return out
}

interface Scope extends Env {
  /** Перехідні таблиці одиниці: ім'я → таблиця тригера. */
  transitions: ReadonlyMap<string, string>
  /** Одиниця — ланка ланцюга межі (`BOUNDARY_PLUMBING`). */
  plumbing: boolean
  /** Зовнішні імена тіла: параметри, змінні, ім'я функції. */
  names: BodyNames
  /** Ключ читача одиниці — для іменованих форм. */
  reader: string
}

/** Колонки, що називають рядок таблиці, за формою ролі. */
interface RowColumns {
  key: readonly string[]
  member?: string
  pending?: string
}

interface Env {
  tables: ReadonlyMap<string, TableKind>
  /** Колонки таблиць моделі й виходу функцій моделі. */
  columnsOf: ColumnsOf
  /** Вид скоупу дослівної функції множини за її ім'ям. */
  setKinds: ReadonlyMap<string, string>
  /** Колонки, що називають рядок таблиці. */
  rowColumns: ReadonlyMap<string, RowColumns>
  /** Функції множини межі (без функцій виміру): їх переносить ланцюг межі. */
  setBoundary: ReadonlySet<string>
  boundary: ReadonlySet<string>
  writeRules: ReadonlySet<string>
  users: { table: string; key: string; kind: string }
  factTable: boolean
  /**
   * Множина учасників платформи судиться сама: її одиниця — читач, кожне
   * відношення якого судиться, чи одиниця поза доменом, що лише кличе таку
   * множину (знімок транзакції над живим варіантом).
   */
  memberSet(fn: string): boolean
}

/**
 * Таблиці каталогів з правилом запису: тригер на таблиці кличе функцію, що
 * читає `simetra.service_users`, на `INSERT` і на `UPDATE` (події — з
 * дерева `CREATE TRIGGER`).
 */
function writeRuleTables(
  reads: ModelReads,
  tables: ReadonlyMap<string, TableKind>
): Set<string> {
  const INSERT = 1 << 2
  const UPDATE = 1 << 4
  // Правило запису — лише одиниця ефектів таблиці (спека М9 §5.2): інша
  // тригерна функція, що читає факт (знімок прав), правилом не є.
  const readsFact = new Set(
    reads.units
      .filter(
        (u) =>
          u.class === "function" &&
          u.generator === "effects" &&
          reads
            .read(u)
            .relations.some(
              (r) => r.schema === PLATFORM_SCHEMA && r.name === SERVICE_USERS
            )
      )
      .map((u) => `${u.schema}.${u.name}`)
  )
  const events = new Map<string, number>()
  for (const u of reads.units) {
    if (u.class !== "trigger" || u.generator !== "effects") continue
    const t = (u.tree as { CreateTrigStmt?: Node }).CreateTrigStmt
    if (t === undefined) continue
    const relation = t.relation as { schemaname?: string; relname?: string }
    const fn = qualifiedName(t.funcname)
    if (fn === undefined || !readsFact.has(fn)) continue
    const table = `${relation.schemaname}.${relation.relname}`
    events.set(table, (events.get(table) ?? 0) | Number(t.events ?? 0))
  }
  return new Set(
    [...events]
      .filter(
        ([table, e]) =>
          tables.has(table) && (e & INSERT) !== 0 && (e & UPDATE) !== 0
      )
      .map(([table]) => table)
  )
}

/** Вид функції домену: дослівна множина, функція виміру чи межа платформи. */
function functionKind(fn: string, env: Env): RelationKind {
  return env.setKinds.has(fn)
    ? "setFunction"
    : env.setBoundary.has(fn)
      ? "platformBoundary"
      : "dimensionFunction"
}

/** Відношення домену в кожному блоці оператора з їхнім судом. */
function judgeStatement(statement: unknown, scope: Scope): ObservedRelation[] {
  const resolve = (range: Node): string | undefined =>
    range.schemaname === undefined
      ? scope.transitions.get(range.relname as string)
      : undefined
  const out: ObservedRelation[] = []
  for (const block of blocks(statement, resolve, scope.columnsOf)) {
    for (const call of block.targetCalls)
      if (scope.boundary.has(call))
        out.push({ name: call, kind: functionKind(call, scope) })
    const refused = block.renamed
    for (const item of block.items) {
      if (item.fn !== undefined) {
        if (!scope.boundary.has(item.fn)) continue
        const judgedBy: Judgement | undefined = refused
          ? undefined
          : wrapped(item, block, scope)
            ? "serviceScope"
            : scope.plumbing && scope.setBoundary.has(item.fn)
              ? "boundaryPlumbing"
              : undefined
        out.push({
          name: item.fn,
          kind: functionKind(item.fn, scope),
          ...(judgedBy === undefined ? {} : { judgedBy }),
        })
        continue
      }
      if (item.table === undefined) continue
      const kind = tableKind(item.table, scope)
      if (kind === undefined) continue
      const table = resolved(item.table, scope)
      if (refused) {
        out.push({ name: table, kind: kind.kind })
        continue
      }
      const judgedBy = judgeTable(item, kind, block, scope)
      out.push({
        name: table,
        kind: kind.kind,
        ...(judgedBy !== undefined
          ? { judgedBy }
          : rowRole(item, block, scope.rowColumns.get(table), scope)),
      })
    }
  }
  return out
}

function tableKind(table: string, env: Env): TableKind | undefined {
  if (!table.startsWith("?.")) return env.tables.get(table)
  // Некваліфіковане ім'я — збіг у будь-якій схемі (fail-closed).
  const bare = table.slice(2)
  for (const [name, kind] of env.tables)
    if (name.endsWith(`.${bare}`)) return kind
  return undefined
}

function judgeTable(
  item: Item,
  kind: TableKind,
  block: Block,
  env: Scope
): Judgement | undefined {
  const name = resolved(item.table!, env)
  switch (kind.kind) {
    case "membershipCatalog":
    case "globalAssignments":
      return env.writeRules.has(name) ? "writeRule" : undefined
    case "membershipSource":
      return hasFactPredicate(block, item, kind.user, env, {
        scope: kind.scope,
        scopeKindId: kind.scopeKindId,
      })
        ? "fact"
        : undefined
    case "globalSource":
      return hasFactPredicate(block, item, kind.user, env, {
        global: true,
      })
        ? "fact"
        : undefined
    case "boundarySnapshot":
      return wrapped(item, block, env)
        ? "serviceScope"
        : env.plumbing
          ? "boundaryPlumbing"
          : undefined
    case "scopeAssignments":
    case "scopedSource":
      return memberJoined(item, kind.member, block, env)
        ? "memberJoin"
        : undefined
  }
}

function resolved(table: string, env: Env): string {
  if (!table.startsWith("?.")) return table
  const bare = table.slice(2)
  return [...env.tables.keys()].find((n) => n.endsWith(`.${bare}`)) ?? table
}

/**
 * Роль рядка під перевіркою — закрита граматика, решта відкидається:
 * перехідна таблиця тригера (записані рядки) чи кон'юнкт, що судить
 * відношення, рівно `<псевдонім>.<колонка рядка> = <зовнішнє>`,
 * `… = ANY (<зовнішнє>)` чи `… IN (<зовнішнє>, …)`. Колонка рядка — ключ
 * таблиці (`key`), суб'єкт (`member`) чи кастомна роль (`pending`) каталогу
 * призначень рівня скоупу; зовнішнє — `externalValue`. Іменовані форми
 * (`NAMED_FORMS`) — поза граматикою, лише у своєму читачі й відношенні.
 */
function rowRole(
  item: Item,
  block: Block,
  columns: RowColumns | undefined,
  scope: Scope
): { role?: RowShape } {
  if (item.transition === true) return { role: "transition" }
  if (columns === undefined) return {}
  const shapeOf = (column: string): RowShape | undefined =>
    columns.key.includes(column)
      ? "key"
      : column === columns.member
        ? "member"
        : column === columns.pending
          ? "pending"
          : undefined
  const external = (node: unknown) =>
    externalValue(node, scope.names, block.bound)
  for (const c of conjunctsFor(block, item)) {
    const expr = (c as Node).A_Expr as Node | undefined
    if (expr === undefined || operator(expr) !== "=") continue
    const ref = columnRef(expr.lexpr)
    if (ref?.length !== 2 || ref[0] !== item.alias) continue
    const shape = shapeOf(ref[1]!)
    if (shape === undefined) continue
    const accepted =
      expr.kind === "AEXPR_OP" || expr.kind === "AEXPR_OP_ANY"
        ? external(expr.rexpr)
        : expr.kind === "AEXPR_IN"
          ? listItems(expr.rexpr).length > 0 &&
            listItems(expr.rexpr).every(external)
          : false
    if (accepted) return { role: shape }
  }
  const named = NAMED_FORMS.filter(
    (f) => f.reader === scope.reader && f.alias === item.alias
  )
  if (named.some((f) => namedForm(f.form, item, block, columns, scope)))
    return { role: "key" }
  return {}
}

/** Ім'я оператора `A_Expr`. */
function operator(expr: Node): string {
  return ((expr.name ?? []) as { String?: { sval?: string } }[])
    .map((n) => n.String?.sval)
    .join(".")
}

function listItems(node: unknown): unknown[] {
  if (Array.isArray(node)) return node
  return ((node as { List?: { items?: unknown[] } } | undefined)?.List?.items ??
    []) as unknown[]
}

/**
 * Зовнішнє значення — закрита граматика: стала, параметр (`$1`), приведення
 * такого значення, ім'я тіла (параметр, змінна, `<мітка>.<змінна>`,
 * `запис.поле`, `функція.параметр`), яке не затіняє псевдонім відношення запиту. Виклик
 * функції, підзапит, вираз і будь-який інший вузол — відмова.
 */
function externalValue(
  node: unknown,
  names: BodyNames,
  bound: ReadonlySet<string>
): boolean {
  const n = node as Node | undefined
  if (n === undefined || n === null) return false
  const kinds = Object.keys(n)
  if (kinds.length !== 1) return false
  switch (kinds[0]) {
    case "A_Const":
    case "ParamRef":
      return true
    case "TypeCast":
      return externalValue((n.TypeCast as Node).arg, names, bound)
    case "ColumnRef": {
      const ref = columnRef(n)
      if (ref === undefined || ref.includes("*")) return false
      const head = ref[0]!
      // Ім'я, яке зв'язує запит (псевдонім чи колонка), — не змінна.
      if (bound.has(head)) return false
      if (ref.length === 1) return names.variables.has(head)
      if (ref.length !== 2) return false
      return (
        names.variables.has(head) ||
        (head === LOCALS && names.variables.has(ref[1]!)) ||
        (head === names.functionName && names.params.has(ref[1]!))
      )
    }
    default:
      return false
  }
}

/**
 * Іменовані форми рядка під перевіркою — закритий перелік за ключем читача
 * й псевдонімом відношення (`docs/architecture/rights-administration.md`
 * «Аналіз прав»): набір id, який граматика зовнішнього значення не приймає, бо
 * його дає підзапит. Кожна форма перевіряє своє дерево дослівно; будь-яке
 * відхилення — відмова.
 */
const NAMED_FORMS: readonly {
  reader: string
  alias: string
  form: NamedForm
}[] = [
  // Набір видачі запрошення учасника на COMMIT (спека запрошень §4–§5).
  {
    reader: "rightsGuards:function:rights_tx_check()",
    alias: "l",
    form: "invitationIssueSet",
  },
  // Призначення учасника провізії на COMMIT (спека М9 §5.2, крок 3).
  {
    reader: "rightsGuards:function:rights_tx_check()",
    alias: "l",
    form: "memberAssignments",
  },
  // Набір видачі зі змінної запису запрошення при прийнятті (спека
  // запрошень §5): id — елементи масиву змінної тіла.
  {
    reader: "catalogCommand:function:invitation_accept(bytea)",
    alias: "l",
    form: "variableIssueSet",
  },
  // Те саме — входи набору видачі (`issueInputs`) у носіях `fullAccess`.
  {
    reader: "catalogCommand:function:invitation_accept(bytea)",
    alias: "a",
    form: "variableIssueSet",
  },
]

/** Змінна запису запрошення з набором видачі (`invitation_accept`). */
const ISSUE_SET_VARIABLE = "v_assignments"

type NamedForm = "invitationIssueSet" | "memberAssignments" | "variableIssueSet"

/**
 * `<псевдонім>.<ключ> = ANY (ARRAY(<підзапит форми>))`:
 * - `invitationIssueSet` — `SELECT (e.value ->> 'id')::uuid FROM
 *   simetra.invitations i CROSS JOIN LATERAL jsonb_array_elements(
 *   i.assignments) e WHERE i.member = <зовнішнє> …`;
 * - `memberAssignments` — `SELECT a.<ключ> FROM <та сама таблиця> a WHERE
 *   a.<суб'єкт> = <зовнішнє> …`;
 * - `variableIssueSet` — `SELECT (e.value ->> 'id')::uuid FROM
 *   jsonb_array_elements(<зовнішнє>) e`.
 */
function namedForm(
  form: NamedForm,
  item: Item,
  block: Block,
  columns: RowColumns,
  scope: Scope
): boolean {
  const names = scope.names
  const key = columns.key.length === 1 ? columns.key[0]! : undefined
  if (key === undefined || columns.member === undefined) return false
  const subject = columns.member
  return conjunctsFor(block, item).some((c) => {
    const expr = (c as Node).A_Expr as Node | undefined
    if (expr?.kind !== "AEXPR_OP_ANY" || operator(expr) !== "=") return false
    if (!sameRef(columnRef(expr.lexpr), [item.alias, key])) return false
    const link = (expr.rexpr as Node).SubLink as Node | undefined
    if (link?.subLinkType !== "ARRAY_SUBLINK") return false
    const select = (link.subselect as Node).SelectStmt as Node | undefined
    if (select === undefined || select.op !== "SETOP_NONE") return false
    const from = (select.fromClause ?? []) as Node[]
    const where = conjunctsOf(select.whereClause)
    const targets = (select.targetList ?? []) as Node[]
    if (from.length !== 1 || targets.length !== 1) return false
    // Імена, які зв'язує підзапит разом з охопними блоками.
    const bound = block_(
      select.fromClause,
      undefined,
      undefined,
      [block],
      new Map(),
      () => undefined,
      scope.columnsOf,
      false
    ).bound
    const filtered = (alias: string, column: string) =>
      where.some((w) => {
        const e = (w as Node).A_Expr as Node | undefined
        return (
          e?.kind === "AEXPR_OP" &&
          operator(e) === "=" &&
          sameRef(columnRef(e.lexpr), [alias, column]) &&
          externalValue(e.rexpr, names, bound)
        )
      })
    const target = (targets[0]!.ResTarget as Node).val
    if (form === "memberAssignments") {
      const range = from[0]!.RangeVar as Node | undefined
      const alias = (range?.alias as Node | undefined)?.aliasname
      return (
        range !== undefined &&
        `${range.schemaname}.${range.relname}` === item.table &&
        typeof alias === "string" &&
        (range.alias as Node).colnames === undefined &&
        sameRef(columnRef(target), [alias, key]) &&
        filtered(alias, subject)
      )
    }
    if (form === "variableIssueSet") {
      const lateral = from[0]!.RangeFunction as Node | undefined
      const e = (lateral?.alias as Node | undefined)?.aliasname
      const fn = (
        (lateral?.functions as { List?: { items?: Node[] } }[] | undefined)?.[0]
          ?.List?.items?.[0] as Node | undefined
      )?.FuncCall as Node | undefined
      return (
        typeof e === "string" &&
        (lateral!.alias as Node).colnames === undefined &&
        (lateral!.functions as unknown[]).length === 1 &&
        fn !== undefined &&
        qualifiedName(fn.funcname) === "?.jsonb_array_elements" &&
        ((fn.args ?? []) as unknown[]).length === 1 &&
        sameRef(columnRef((fn.args as unknown[])[0]), [
          LOCALS,
          ISSUE_SET_VARIABLE,
        ]) &&
        externalValue((fn.args as unknown[])[0], names, bound) &&
        where.length === 0 &&
        issueSetTarget(target, e)
      )
    }
    const join = from[0]!.JoinExpr as Node | undefined
    const invitations = (join?.larg as Node | undefined)?.RangeVar as
      Node | undefined
    const lateral = (join?.rarg as Node | undefined)?.RangeFunction as
      Node | undefined
    if (
      join?.jointype !== "JOIN_INNER" ||
      join.quals !== undefined ||
      invitations === undefined ||
      lateral === undefined ||
      `${invitations.schemaname}.${invitations.relname}` !==
        `${PLATFORM_SCHEMA}.invitations` ||
      lateral.lateral !== true
    )
      return false
    const i = (invitations.alias as Node | undefined)?.aliasname as
      string | undefined
    const e = (lateral.alias as Node | undefined)?.aliasname as
      string | undefined
    const fn = (
      (lateral.functions as { List?: { items?: Node[] } }[] | undefined)?.[0]
        ?.List?.items?.[0] as Node | undefined
    )?.FuncCall as Node | undefined
    if (
      i === undefined ||
      e === undefined ||
      (lateral.functions as unknown[]).length !== 1 ||
      fn === undefined ||
      qualifiedName(fn.funcname) !== "?.jsonb_array_elements" ||
      ((fn.args ?? []) as unknown[]).length !== 1 ||
      !sameRef(columnRef((fn.args as unknown[])[0]), [i, "assignments"])
    )
      return false
    return issueSetTarget(target, e) && filtered(i, "member")
  })
}

/** Вихід підзапиту набору видачі — рівно `(<e>.value ->> 'id')::uuid`. */
function issueSetTarget(target: unknown, e: string): boolean {
  const cast = (target as Node | undefined)?.TypeCast as Node | undefined
  const expr = (cast?.arg as Node | undefined)?.A_Expr as Node | undefined
  const name = (
    (cast?.typeName as Node | undefined)?.names as
      { String?: { sval?: string } }[] | undefined
  )
    ?.map((n) => n.String?.sval)
    .join(".")
  const value = (expr?.rexpr as Node | undefined)?.A_Const as
    { sval?: { sval?: string } } | undefined
  return (
    name === "uuid" &&
    expr?.kind === "AEXPR_OP" &&
    operator(expr) === "->>" &&
    sameRef(columnRef(expr.lexpr), [e, "value"]) &&
    value?.sval?.sval === "id"
  )
}

/**
 * (iii): умова блоку `<учасник>.<ключ> = <псевдонім>.<колонка учасника>`, де
 * учасник — відношення того самого блоку, що саме судиться (i) чи (ii):
 * довідник членства з правилом запису, джерело членства з предикатом факту
 * чи множина учасників платформи.
 */
function memberJoined(
  item: Item,
  column: string,
  block: Block,
  env: Env
): boolean {
  return [block, ...block.outer].some((home) =>
    home.items.some((member) => {
      if (member === item) return false
      const key = memberKey(member, home, env)
      if (key === undefined) return false
      return conjunctsFor(block, item).some((c) =>
        equalsColumns(c, [member.alias, key], [item.alias, column])
      )
    })
  )
}

/** Ключова колонка відношення-учасника, що судиться саме; інакше `undefined`. */
function memberKey(member: Item, block: Block, env: Env): string | undefined {
  if (member.table !== undefined) {
    const kind = tableKind(member.table, env)
    if (kind?.kind === "membershipCatalog")
      return env.writeRules.has(resolved(member.table, env))
        ? kind.key
        : undefined
    if (kind?.kind === "membershipSource")
      return hasFactPredicate(block, member, kind.user, env, {
        scope: kind.scope,
        scopeKindId: kind.scopeKindId,
      })
        ? kind.key
        : undefined
  }
  // Перелік псевдонімів колонок функції перейменовує її вихід: `member`
  // псевдоніма — вже не обов'язково учасник (fail-closed).
  const fn =
    member.fn !== undefined
      ? member.columns === undefined
        ? member.fn
        : undefined
      : member.cte === undefined || member.columns !== undefined
        ? undefined
        : cteSet(member.cte)
  if (
    fn !== undefined &&
    MEMBER_SETS.some((m) => fn === `${PLATFORM_SCHEMA}.${m}`) &&
    env.memberSet(fn)
  )
    return "member"
  return undefined
}

/** CTE, що лише переносить рядки однієї множини учасників платформи. */
function cteSet(query: Node): string | undefined {
  const select = query.SelectStmt as Node | undefined
  const from = select?.fromClause as unknown[] | undefined
  if (from?.length !== 1) return undefined
  const item = fromItem(from[0], new Map(), () => undefined)
  if (item?.fn === undefined || item.columns !== undefined) return undefined
  // Колонка `member` CTE — рівно `member` множини, а не перейменована інша.
  const member = ((select!.targetList ?? []) as Node[]).some((t) => {
    const target = t.ResTarget as Node | undefined
    const ref = columnRef(target?.val)
    return (
      (target?.name ?? ref?.[1]) === "member" &&
      sameRef(ref, [item.alias, "member"])
    )
  })
  return member ? item.fn : undefined
}

/**
 * (i): кон'юнкт блоку — предикат рівня факту над `<alias>.<user>`:
 * `NOT EXISTS («Користувачі» службового виду)` без таблиці факту чи
 * `NOT (EXISTS (…) AND NOT EXISTS (SELECT … FROM simetra.service_users f
 * WHERE f.user_id = <user> AND <рівень>))` з нею. Рівень — скоуп рядка
 * джерела членства чи глобальний.
 */
function hasFactPredicate(
  block: Block,
  item: Item,
  user: string,
  env: Env,
  level: { scope: string; scopeKindId: string } | { global: true }
): boolean {
  const alias = item.alias
  const userRef = [alias, user]
  return conjunctsFor(block, item).some((c) => {
    const not = notArg(c)
    if (not === undefined) return false
    if (!env.factTable) return isServiceUserExists(not, userRef, env)
    const parts = andArgs(not)
    if (parts.length !== 2) return false
    const [service, noFact] = parts
    const factQuery = existsQuery(notArg(noFact))
    if (!isServiceUserExists(service, userRef, env) || factQuery === undefined)
      return false
    const from = factQuery.fromClause as unknown[] | undefined
    const fact =
      from?.length === 1
        ? fromItem(from[0], new Map(), () => undefined)
        : undefined
    if (fact?.table !== `${PLATFORM_SCHEMA}.${SERVICE_USERS}`) return false
    const where = conjunctsOf(factQuery.whereClause)
    const at = (left: string[], right: string[]) =>
      where.some((w) => equalsColumns(w, left, right))
    if (!at([fact.alias, "user_id"], userRef)) return false
    return "global" in level
      ? where.some((w) => isNullTest(w, [fact.alias, "scope_kind_id"]))
      : at([fact.alias, "scope"], [alias, level.scope]) &&
          where.some((w) => {
            // Вид скоупу поряд зі скоупом: однаковий uuid скоупу різних видів
            // інакше дав би чужий рівень.
            const e = (w as Node).A_Expr as Node | undefined
            return (
              e?.kind === "AEXPR_OP" &&
              operator(e) === "=" &&
              sameRef(columnRef(e.lexpr), [fact.alias, "scope_kind_id"]) &&
              uuidLiteral(e.rexpr) === level.scopeKindId
            )
          })
  })
}

/** `EXISTS (SELECT 1 FROM <users> su WHERE su.<key> = <user> AND su.<kind> …)`. */
function isServiceUserExists(
  node: unknown,
  userRef: string[],
  env: Env
): boolean {
  const query = existsQuery(node)
  if (query === undefined) return false
  const from = query.fromClause as unknown[] | undefined
  const users =
    from?.length === 1
      ? fromItem(from[0], new Map(), () => undefined)
      : undefined
  if (users?.table !== env.users.table) return false
  const where = conjunctsOf(query.whereClause)
  return (
    where.some((w) =>
      equalsColumns(w, [users.alias, env.users.key], userRef)
    ) && where.some((w) => isServiceKinds(w, [users.alias, env.users.kind]))
  )
}

/** `<колонка виду> IN (<рівно службові види T0>)`. */
function isServiceKinds(node: unknown, column: readonly string[]): boolean {
  const expr = (node as Node).A_Expr as Node | undefined
  if (
    expr?.kind !== "AEXPR_IN" ||
    operator(expr) !== "=" ||
    !sameRef(columnRef(expr.lexpr), column)
  )
    return false
  const rexpr = expr.rexpr as { List?: { items?: unknown[] } } | unknown[]
  const items = Array.isArray(rexpr) ? rexpr : (rexpr?.List?.items ?? [])
  const values = items.map(
    (v) =>
      ((v as Node).A_Const as { sval?: { sval?: string } } | undefined)?.sval
        ?.sval
  )
  const kinds = [...SERVICE_USER_KINDS].sort()
  return (
    values.length === kinds.length &&
    [...values].sort().every((v, i) => v === kinds[i])
  )
}

/** (iv): кон'юнкт `simetra.rights_service_scope(<вид>, <alias>.<колонка>)`. */
function wrapped(item: Item, block: Block, env: Env): boolean {
  const kind = boundaryKind(item, block, env)
  if (kind === undefined) return false
  // Колонка скоупу множини: перший псевдонім колонки функції чи `scope`
  // таблиці знімка.
  const column = item.fn !== undefined ? item.columns?.[0] : "scope"
  return conjunctsFor(block, item).some((c) => {
    const call = (c as Node).FuncCall as Node | undefined
    if (call === undefined) return false
    if (qualifiedName(call.funcname) !== `${PLATFORM_SCHEMA}.${SERVICE_SCOPE}`)
      return false
    const args = (call.args ?? []) as unknown[]
    return (
      args.length === 2 &&
      uuidLiteral(args[0]) === kind &&
      column !== undefined &&
      sameRef(columnRef(args[1]), [item.alias, column])
    )
  })
}

/**
 * Вид скоупу множини межі: дослівна функція — вид з контракту; функції
 * межі платформи — літерал їхнього аргументу виду; таблиця знімка — літерал
 * умови `scope_kind_id` блоку.
 */
function boundaryKind(item: Item, block: Block, env: Env): string | undefined {
  if (item.fn !== undefined) {
    const own = env.setKinds.get(item.fn)
    if (own !== undefined) return own
    if (!BOUNDARY_FUNCTIONS.some((f) => item.fn === `${PLATFORM_SCHEMA}.${f}`))
      return undefined
    const args = (item.call?.args ?? []) as unknown[]
    return args.length === 1 ? uuidLiteral(args[0]) : undefined
  }
  for (const c of conjunctsFor(block, item)) {
    const e = (c as Node).A_Expr as Node | undefined
    if (
      e?.kind === "AEXPR_OP" &&
      operator(e) === "=" &&
      sameRef(columnRef(e.lexpr), [item.alias, "scope_kind_id"])
    )
      return uuidLiteral(e.rexpr)
  }
  return undefined
}

/** Літерал `'…'::uuid` (чи рядок без приведення); інакше `undefined`. */
function uuidLiteral(node: unknown): string | undefined {
  const n = node as Node | undefined
  const cast = n?.TypeCast as Node | undefined
  if (cast !== undefined) {
    const type = (
      (cast.typeName as Node | undefined)?.names as
        { String?: { sval?: string } }[] | undefined
    )
      ?.map((p) => p.String?.sval)
      .at(-1)
    return type === "uuid" ? uuidLiteral(cast.arg) : undefined
  }
  return (n?.A_Const as { sval?: { sval?: string } } | undefined)?.sval?.sval
}
