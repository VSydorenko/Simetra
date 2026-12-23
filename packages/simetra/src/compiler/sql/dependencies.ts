import { attributeNames, callableAsAttribute } from "./attribute-names"
import type { Node } from "libpg-query"
import type { PhysicalSnapshot, SqlUnitClass } from "simetra/model"
import { compareStrings, diagnostic, type Diagnostic } from "../diagnostics"
import { keyIdentity, qualifiedName, unitIdentity } from "./identity"
import { relationNameText, type SqlParser } from "./parse"
import {
  grantObjects,
  pgNamespaceKeys,
  targetParts,
  type PgName,
  type PgSpace,
  type SqlUnit,
} from "./units"

/** Вузол порядку створення: об'єкт моделі або SQL-одиниця. */
export type CreationNode =
  | { type: "enumType"; schema: string; name: string }
  | { type: "table"; schema: string; name: string }
  | { type: "unit"; identity: string }

/** Порядок типів вузлів у tie-break. */
const TYPE_ORDER: Readonly<Record<CreationNode["type"], number>> = {
  enumType: 0,
  table: 1,
  unit: 2,
}

/** Посилання з дерева розбору: ім'я як у тексті, кваліфіковане чи ні. */
interface Reference {
  space: PgSpace
  names: readonly string[]
}

interface GraphNode {
  label: string
  node: CreationNode
  schema: string
  /** `name` вузла моделі або ідентичність одиниці — друга частина tie-break. */
  key: string
  unit?: SqlUnit
}

/**
 * Опції агрегату, що називають функцію-складову: у дереві вони — `TypeName` чи
 * рядок, а не виклик.
 */
const AGGREGATE_COMPONENTS: ReadonlySet<string> = new Set([
  "sfunc",
  // Застаріле написання `sfunc`, яке Postgres досі приймає.
  "sfunc1",
  "finalfunc",
  "combinefunc",
  "serialfunc",
  "deserialfunc",
  "msfunc",
  "minvfunc",
  "mfinalfunc",
])

/**
 * Імена функцій-складових оператора `CREATE AGGREGATE`, частинами. Одне читання
 * для графа залежностей, судді виразів і читань `SECURITY DEFINER`: складова
 * виконується в ролі власника агрегату. Рядок у
 * лапках (`SFUNC = 'f'`) Postgres теж приймає і читає як ціле ім'я без схеми,
 * тож крапка в ньому схеми не відділяє.
 */
export function aggregateComponents(define: unknown): string[][] {
  return defElems((define as { definition?: unknown })?.definition).flatMap(
    ({ defname, arg }) => {
      if (!AGGREGATE_COMPONENTS.has(String(defname))) return []
      const { TypeName: type, String: text } = (arg ?? {}) as {
        TypeName?: { names?: unknown }
        String?: { sval?: string }
      }
      if (type !== undefined) return [strings(type.names)]
      return text?.sval === undefined ? [] : [[text.sval]]
    }
  )
}

/**
 * Простір імен цілі гранту чи коментаря за типом об'єкта. Індекс — у
 * просторі відношень під міткою таблиці-власника.
 */
const TARGET_SPACES: Readonly<Record<string, PgSpace>> = {
  OBJECT_TABLE: "rel",
  OBJECT_VIEW: "rel",
  OBJECT_MATVIEW: "rel",
  OBJECT_SEQUENCE: "rel",
  OBJECT_FOREIGN_TABLE: "rel",
  OBJECT_INDEX: "rel",
  OBJECT_COLUMN: "rel",
  OBJECT_TRIGGER: "rel",
  OBJECT_POLICY: "rel",
  OBJECT_RULE: "rel",
  OBJECT_TABCONSTRAINT: "rel",
  OBJECT_DOMAIN: "type",
  OBJECT_TYPE: "type",
  OBJECT_DOMCONSTRAINT: "type",
}

/** Ціль — член відношення чи домену: остання частина імені — сам член. */
const MEMBER_TARGETS: ReadonlySet<string> = new Set([
  "OBJECT_COLUMN",
  "OBJECT_TRIGGER",
  "OBJECT_POLICY",
  "OBJECT_RULE",
  "OBJECT_TABCONSTRAINT",
  "OBJECT_DOMCONSTRAINT",
])

/** Коментар тригера чи політики залежить і від самої одиниці. */
const UNIT_COMMENTS: Readonly<Record<string, SqlUnitClass>> = {
  OBJECT_TRIGGER: "trigger",
  OBJECT_POLICY: "policy",
}

/**
 * Спільний порядок створення таблиць моделі й SQL-одиниць (спека П2 §8.3):
 * детермінований топологічний порядок залежностей часу створення.
 * Розширення — перші вузли взагалі: їхні типи й функції потрібні колонкам і
 * `DEFAULT`, а залежності від них не відстежуються. Серед решти готових
 * вузлів tie-break — (тип вузла, схема, ім'я чи ідентичність); він лише
 * впорядковує незалежні вузли, тож кожна залежність — ребро.
 *
 * Посилання на об'єкти поза моделлю (`auth.users`, вбудовані функції)
 * ігноруються; некваліфіковане ім'я Postgres резолвить за `search_path`,
 * якого компілятор не знає, тож воно дає ребро до кожного однойменного
 * об'єкта моделі: пропущене ребро ламало б порядок. Ім'я CTE у своїй області
 * видимості (після визначення, у рекурсивному — і в тілі) — не відношення моделі. Тіла plpgsql не аналізуються — Postgres
 * не перевіряє їх при створенні.
 *
 * Згенерована одиниця несе явні ребра `requires` до вузлів, яких вимагає її
 * тіло plpgsql: генератор знає тіло, а граф його не читає.
 *
 * Обмеження FK поза порядком створення (спека П2 §8.3): рендер виводить їх
 * окремими `ALTER TABLE … ADD CONSTRAINT` після всіх таблиць, тож взаємні
 * посилання таблиць циклом не є. Будь-який цикл решти ребер —
 * `sql.dependency-cycle`.
 */
export function creationOrder(
  physical: PhysicalSnapshot,
  units: readonly SqlUnit[],
  parse: SqlParser,
  fileOf: (unit: SqlUnit) => string
): { order: CreationNode[]; diagnostics: Diagnostic[] } {
  const graph = new Graph(physical, units, parse)
  return graph.sort(fileOf)
}

/** Ім'я з посилання: схема — лише коли текст її пише. */
export interface ReferencedName {
  schema?: string
  name: string
}

/**
 * Посилання одиниці на відношення (простір `rel`) тим самим збиранням, що
 * будує порядок створення: текст, що згадує ім'я в літералі чи коментарі,
 * посиланням не є. Ім'я, яке одиниця створює, — не посилання; цілі гранту й
 * коментаря — посилання. Тіла plpgsql не читаються (див. `creationOrder`).
 */
export function unitRelations(
  unit: Pick<SqlUnit, "tree">,
  parse: SqlParser
): ReferencedName[] {
  return names(unitReferences(unit, parse), "rel")
}

/**
 * Типи, які називає одиниця (простір `type`): приведення, типи аргументів
 * цілі гранту чи коментаря на функції. Таблиця — ще й складений тип, тож
 * `NULL::<таблиця>` чи `f(<таблиця>)` посилається на неї саме тут.
 */
export function unitTypes(
  unit: Pick<SqlUnit, "tree">,
  parse: SqlParser
): ReferencedName[] {
  return names(unitReferences(unit, parse), "type")
}

/**
 * Виклики функцій одиниці (простір `proc`): `FuncCall` дерева, `CALL`,
 * функція тригера й тіло `LANGUAGE sql`. Тіла plpgsql не читаються — їхні
 * вирази передає `textCalls`.
 */
export function unitCalls(
  unit: Pick<SqlUnit, "tree">,
  parse: SqlParser
): ReferencedName[] {
  return names(unitReferences(unit, parse), "proc")
}

/** Виклики функцій у тексті оператора; нерозбірний текст викликів не має. */
export function textCalls(text: string, parse: SqlParser): ReferencedName[] {
  return names(new ReferenceCollector(parse).statementReferences(text), "proc")
}

/**
 * Імена всіх просторів у тексті оператора: тіло plpgsql граф не читає, тож
 * генератор, що знає тіло, називає ребра `requires` з виразів тіла. Текст
 * розбирається раз, а простір обирає читач: розбір — найдорожча частина
 * компіляції.
 */
export function textNames(
  text: string,
  parse: SqlParser
): (space: PgSpace) => ReferencedName[] {
  const refs = new ReferenceCollector(parse).statementReferences(text)
  return (space) => names(refs, space)
}

function unitReferences(
  unit: Pick<SqlUnit, "tree">,
  parse: SqlParser
): Reference[] {
  const tree = unit.tree as Record<string, Record<string, unknown>>
  const refs: Reference[] = []
  new ReferenceCollector(parse).collect(
    unit.tree,
    refs,
    NO_CTES,
    createdName(tree)
  )
  const comment = tree.CommentStmt
  if (comment !== undefined) {
    refs.push(...targetReferences(String(comment.objtype), [comment.object]))
  }
  const grant = tree.GrantStmt
  if (grant?.targtype === "ACL_TARGET_OBJECT") {
    refs.push(...targetReferences(String(grant.objtype), grant.objects))
  }
  return refs
}

function names(refs: readonly Reference[], space: PgSpace): ReferencedName[] {
  return refs.flatMap((ref) => {
    const name = ref.names.at(-1)
    if (ref.space !== space || name === undefined || name === "") return []
    const schema = ref.names.at(-2)
    return [schema === undefined ? { name } : { schema, name }]
  })
}

/** Класи, що ділять простір `pg_proc`. */
const ROUTINES: ReadonlySet<SqlUnitClass> = new Set([
  "function",
  "procedure",
  "aggregate",
])

/** Вирази таблиці, які Postgres зв'язує під час її створення. */
function tableExpressions(table: PhysicalSnapshot["tables"][number]): string[] {
  return [
    ...table.columns.flatMap((c) => [
      ...(c.default === undefined ? [] : [c.default]),
      ...(c.generated === undefined ? [] : [c.generated.expression]),
    ]),
    ...table.checks.map((c) => c.expression),
    ...table.indexes.flatMap((index) => [
      ...(index.where === undefined ? [] : [index.where]),
      ...index.keys.flatMap((key) =>
        "expression" in key ? [key.expression] : []
      ),
    ]),
  ]
}

class Graph {
  private readonly nodes = new Map<string, GraphNode>()
  /** Залежний → залежності. */
  private readonly deps = new Map<string, Set<string>>()
  private readonly index = new Map<PgSpace, Map<string, string[]>>([
    ["rel", new Map()],
    ["proc", new Map()],
    ["type", new Map()],
  ])
  /** Одиниці `REVOKE` за ціллю: `<objtype>|<ім'я об'єкта>`. */
  private readonly revokes = new Map<string, string[]>()
  private readonly collector: ReferenceCollector

  constructor(
    physical: PhysicalSnapshot,
    private readonly units: readonly SqlUnit[],
    parse: SqlParser
  ) {
    this.collector = new ReferenceCollector(parse)
    for (const type of physical.enumTypes) {
      const label = this.add({ type: "enumType", ...pick(type) }, type.name)
      this.registerAll(
        pgNamespaceKeys({ type: "enumType", ...pick(type) }),
        label
      )
    }
    for (const table of physical.tables) {
      const label = this.add({ type: "table", ...pick(table) }, table.name)
      // Таблиця — ще й складений тип (`RETURNS SETOF <таблиця>`); її індекси
      // ділять із нею простір відношень, тож ціль `COMMENT ON INDEX`
      // створюється разом із таблицею.
      this.registerAll(pgNamespaceKeys({ type: "table", table }), label)
    }
    for (const unit of units) this.addUnit(unit)

    for (const table of physical.tables) this.tableEdges(table)
    for (const unit of units) this.collectRevokes(unit)
    for (const unit of units) this.unitEdges(unit)
    for (const unit of units) this.requiredEdges(unit)
    for (const unit of units)
      if (unit.class === "defaultPrivileges") this.defaultPrivilegeEdges(unit)
    this.attributeEdges(physical, parse)
  }

  /**
   * Ребра записів `x.f`, яким Postgres може кликати функцію `f`: у деревах
   * дослівних одиниць і виразах таблиць. Той самий запис буває й колонкою, тож
   * ребро додається останнім і лише тоді, коли не замикає циклу: порядок воно
   * виправляє, а відмовити моделі через збіг імен не може.
   */
  private attributeEdges(physical: PhysicalSnapshot, parse: SqlParser): void {
    const callable = new Map<string, string[]>()
    for (const unit of this.units) {
      if (!ROUTINES.has(unit.class) || !callableAsAttribute(unit)) continue
      callable.set(unit.name, [
        ...(callable.get(unit.name) ?? []),
        unit.identity,
      ])
    }
    const add = (label: string, tree: unknown) => {
      for (const name of new Set(attributeNames(tree)))
        for (const target of callable.get(name) ?? [])
          if (!this.reaches(target, label)) this.edge(label, target)
    }
    for (const table of physical.tables) {
      const label = labelOf({ type: "table", ...pick(table) })
      for (const expression of tableExpressions(table)) {
        const parsed = parse(`SELECT (${expression})`)
        if (parsed.ok) add(label, parsed.statements)
      }
    }
    // Згенеровані одиниці функцій записом `x.f` не кличуть.
    for (const unit of this.units)
      if (unit.generator === undefined && unit.class !== "extension")
        add(unit.identity, unit.tree)
  }

  /** Чи залежить `from` від `to`, прямо чи транзитивно. */
  private reaches(from: string, to: string): boolean {
    const seen = new Set([from])
    for (const label of seen) {
      if (label === to) return true
      for (const dependency of this.deps.get(label)!) seen.add(dependency)
    }
    return false
  }

  /**
   * Типові привілеї діють на об'єкти, створені після них, тож ADP схеми `s`
   * передує кожному вузлу в `s`, а глобальне ADP (без `IN SCHEMA`) — усім.
   * Це ребра, а не tie-break: інакше таблиці моделі (вони йдуть перед
   * одиницями) і одиниці з меншою ідентичністю створювалися б без цих прав.
   */
  private defaultPrivilegeEdges(unit: SqlUnit): void {
    const tree = unit.tree as {
      AlterDefaultPrivilegesStmt?: { options?: Node[] }
    }
    const schemas = new Set(
      (tree.AlterDefaultPrivilegesStmt?.options ?? []).flatMap((o) =>
        "DefElem" in o && o.DefElem.defname === "schemas" && o.DefElem.arg
          ? strings(
              "List" in o.DefElem.arg
                ? o.DefElem.arg.List.items
                : [o.DefElem.arg]
            )
          : []
      )
    )
    for (const node of this.nodes.values()) {
      const cls = node.unit?.class
      if (cls === "defaultPrivileges" || cls === "extension") continue
      if (schemas.size === 0 || schemas.has(node.schema))
        this.edge(node.label, unit.identity)
    }
  }

  /**
   * Явні ребра згенерованої одиниці. Вузол, якого немає в моделі, — дефект
   * генератора: ребро в нікуди тихо зламало б сортування.
   */
  private requiredEdges(unit: SqlUnit): void {
    for (const node of unit.requires ?? []) {
      const label = labelOf(node)
      if (!this.nodes.has(label)) {
        throw new Error(`internal: ${unit.identity} requires unknown ${label}`)
      }
      this.edge(unit.identity, label)
    }
  }

  private add(node: CreationNode, key: string, unit?: SqlUnit): string {
    const schema = node.type === "unit" ? (unit?.schema ?? "") : node.schema
    const label = labelOf(node)
    this.nodes.set(label, {
      label,
      node,
      schema,
      key,
      ...(unit === undefined ? {} : { unit }),
    })
    this.deps.set(label, new Set())
    return label
  }

  private addUnit(unit: SqlUnit): void {
    const label = this.add(
      { type: "unit", identity: unit.identity },
      unit.identity,
      unit
    )
    this.registerAll(pgNamespaceKeys({ type: "unit", unit }), label)
  }

  /** Імена об'єкта в просторах Postgres — одне джерело з перевіркою конфліктів. */
  private registerAll(names: readonly PgName[], label: string): void {
    for (const { space, schema, name } of names) {
      this.register(space, schema, name, label)
    }
  }

  /** Під кваліфікованим ім'ям і під голим — для некваліфікованих посилань. */
  private register(
    space: PgSpace,
    schema: string,
    name: string,
    label: string
  ) {
    const byName = this.index.get(space)!
    // Ключі — за правилом ідентичності: сирий `схема.ім'я` зливав би
    // `"a.b".c` з `a."b.c"`, а голе `"a.b"` — з кваліфікованим `a.b`.
    for (const key of [qualifiedName(schema, name), qualifiedName(name)]) {
      const labels = byName.get(key) ?? []
      labels.push(label)
      byName.set(key, labels)
    }
  }

  private resolve(ref: Reference): string[] {
    const name = ref.names.at(-1)
    if (name === undefined || name === "") return []
    const key =
      ref.names.length > 1
        ? qualifiedName(ref.names.at(-2)!, name)
        : qualifiedName(name)
    return this.index.get(ref.space)!.get(key) ?? []
  }

  private edge(dependent: string, dependency: string): void {
    if (dependent !== dependency) this.deps.get(dependent)!.add(dependency)
  }

  private edges(dependent: string, refs: readonly Reference[]): void {
    for (const ref of refs) {
      for (const dependency of this.resolve(ref)) {
        this.edge(dependent, dependency)
      }
    }
  }

  // --- Ребра таблиць -------------------------------------------------------

  private tableEdges(table: PhysicalSnapshot["tables"][number]): void {
    const label = labelOf({ type: "table", ...pick(table) })
    for (const column of table.columns)
      this.edges(label, this.collector.typeReferences(column.type))
    for (const expression of tableExpressions(table)) {
      this.edges(
        label,
        this.collector.statementReferences(`SELECT (${expression})`)
      )
    }
  }

  // --- Ребра одиниць -------------------------------------------------------

  private unitEdges(unit: SqlUnit): void {
    // Розширення — перші; що використовує їх, не відстежується.
    if (unit.class === "extension") return
    const label = unit.identity
    const tree = unit.tree as Record<string, Record<string, unknown>>
    const refs: Reference[] = []
    this.collector.collect(unit.tree, refs, NO_CTES, createdName(tree))
    this.edges(label, refs)

    const comment = tree.CommentStmt
    if (comment !== undefined) {
      const objtype = String(comment.objtype)
      this.edges(label, targetReferences(objtype, [comment.object]))
      const cls = UNIT_COMMENTS[objtype]
      if (cls !== undefined) {
        const target = keyIdentity(cls, unit.name)
        if (this.nodes.has(target)) this.edge(label, target)
      }
    }
    const grant = tree.GrantStmt
    if (grant?.targtype === "ACL_TARGET_OBJECT") {
      this.edges(label, targetReferences(String(grant.objtype), grant.objects))
      // Табличний REVOKE знімає й колонкові гранти, тож грант на тій самій
      // цілі, виконаний раніше за нього, пропав би.
      if (grant.is_grant === true) {
        for (const key of grantTargets(unit, grant)) {
          for (const revoke of this.revokes.get(key) ?? []) {
            this.edge(label, revoke)
          }
        }
      }
    }
  }

  private collectRevokes(unit: SqlUnit): void {
    const grant = (unit.tree as Record<string, Record<string, unknown>>)
      .GrantStmt
    if (grant?.targtype !== "ACL_TARGET_OBJECT" || grant.is_grant === true) {
      return
    }
    for (const key of grantTargets(unit, grant)) {
      this.revokes.set(key, [...(this.revokes.get(key) ?? []), unit.identity])
    }
  }

  // --- Сортування ----------------------------------------------------------

  sort(fileOf: (unit: SqlUnit) => string): {
    order: CreationNode[]
    diagnostics: Diagnostic[]
  } {
    const all = [...this.nodes.values()].sort(compareNodes)
    const extensions = all.filter((n) => n.unit?.class === "extension")
    const order: CreationNode[] = extensions.map((n) => n.node)
    const diagnostics: Diagnostic[] = []

    const rest = all.filter((n) => n.unit?.class !== "extension")
    const emitted = new Set(extensions.map((n) => n.label))
    const dependents = new Map<string, string[]>()
    const pending = new Map<string, number>()
    for (const node of rest) {
      let count = 0
      for (const dependency of this.deps.get(node.label)!) {
        if (emitted.has(dependency)) continue
        count++
        const list = dependents.get(dependency) ?? []
        list.push(node.label)
        dependents.set(dependency, list)
      }
      pending.set(node.label, count)
    }
    const ready = rest.filter((n) => pending.get(n.label) === 0)

    const emit = (node: GraphNode) => {
      emitted.add(node.label)
      order.push(node.node)
      for (const dependent of dependents.get(node.label) ?? []) {
        const left = pending.get(dependent)! - 1
        pending.set(dependent, left)
        if (left === 0 && !emitted.has(dependent)) {
          insertSorted(ready, this.nodes.get(dependent)!)
        }
      }
    }

    while (emitted.size < this.nodes.size) {
      const next = ready.shift()
      if (next !== undefined) {
        if (!emitted.has(next.label)) emit(next)
        continue
      }
      const remaining = rest.find((n) => !emitted.has(n.label))!
      const cycle = this.findCycle(remaining, emitted)
      diagnostics.push(cycleDiagnostic(cycle, fileOf))
      // Цикл названо; розриваємо його на першій одиниці, щоб знайти решту.
      emit(cycle[0]!)
    }
    return { order, diagnostics }
  }

  /**
   * Цикл серед невипущених вузлів: готових немає, тож у кожного з них є
   * невипущена залежність, і хода назад замикається. Повертає вузли від
   * першої одиниці циклу за порядком.
   */
  private findCycle(
    start: GraphNode,
    emitted: ReadonlySet<string>
  ): GraphNode[] {
    const path: GraphNode[] = []
    const seen = new Map<string, number>()
    let current = start
    while (!seen.has(current.label)) {
      seen.set(current.label, path.length)
      path.push(current)
      current = [...this.deps.get(current.label)!]
        .filter((dependency) => !emitted.has(dependency))
        .map((dependency) => this.nodes.get(dependency)!)
        .sort(compareNodes)[0]!
    }
    const cycle = path.slice(seen.get(current.label))
    const units = cycle.filter((n) => n.unit !== undefined).sort(compareNodes)
    const first = cycle.indexOf(units[0] ?? cycle[0]!)
    return [...cycle.slice(first), ...cycle.slice(0, first)]
  }
}

/**
 * Збирач посилань з дерева розбору: ним будуються ребра порядку створення, і
 * ним же операції (промоція) читають, на які відношення й функції посилається
 * одиниця, — одне правило резолву, а не друге прочитання тексту.
 */
class ReferenceCollector {
  constructor(private readonly parse: SqlParser) {}

  /** Тип колонки у формі `format_type()`: імена дає той самий парсер. */
  typeReferences(type: string): Reference[] {
    return this.statementReferences(`SELECT NULL::${type}`)
  }

  statementReferences(text: string): Reference[] {
    const parsed = this.parse(text)
    // Невалідний вираз — не справа порядку: його не створить і Postgres.
    if (!parsed.ok) return []
    const refs: Reference[] = []
    for (const statement of parsed.statements) {
      this.collect(statement.stmt, refs, NO_CTES)
    }
    return refs
  }

  /**
   * Посилання з дерева розбору. Форма вузла, а не шлях до нього: `RangeVar`
   * і `TypeName` бувають і обгорнутими вузлами, і прямими полями
   * (`CreateTrigStmt.relation`, `TypeCast.typeName`). `ctes` — імена CTE в
   * області видимості: некваліфіковане таке ім'я — CTE, а не відношення.
   * `created` — вузол імені, яке оператор створює: це не посилання.
   */
  collect(
    value: unknown,
    refs: Reference[],
    ctes: ReadonlySet<string>,
    created?: unknown
  ): void {
    if (Array.isArray(value)) {
      for (const item of value) this.collect(item, refs, ctes, created)
      return
    }
    if (typeof value !== "object" || value === null || value === created) {
      return
    }
    const node = value as Record<string, unknown>
    // Область CTE (як у Postgres): тіло CTE бачить лише попередні CTE свого
    // `WITH`, а `WITH RECURSIVE` — усі, зокрема себе; решта оператора бачить
    // усі. Ім'я поза областю — справжнє відношення, і ребро до нього потрібне.
    const own = cteNames(node.withClause)
    if (own.length > 0) {
      const withClause = node.withClause as {
        ctes: unknown[]
        recursive?: boolean
      }
      withClause.ctes.forEach((cte, index) => {
        const visible =
          withClause.recursive === true ? own : own.slice(0, index)
        this.collect(cte, refs, new Set([...ctes, ...visible]), created)
      })
      ctes = new Set([...ctes, ...own])
    }

    const cte =
      typeof node.relname === "string" &&
      node.schemaname === undefined &&
      ctes.has(node.relname)
    if (typeof node.relname === "string" && !cte) {
      refs.push({
        space: "rel",
        names: [
          ...(typeof node.schemaname === "string" ? [node.schemaname] : []),
          node.relname,
        ],
      })
    }
    if (Array.isArray(node.names) && "typemod" in node) {
      const names = strings(node.names)
      // `t.col%TYPE` — тип колонки відношення.
      refs.push(
        node.pct_type === true
          ? { space: "rel", names: names.slice(0, -1) }
          : { space: "type", names }
      )
    }
    if (Array.isArray(node.objname)) {
      refs.push({ space: "proc", names: strings(node.objname) })
    }
    const call = node.FuncCall as Record<string, unknown> | undefined
    if (call !== undefined) {
      const names = strings(call.funcname)
      refs.push({ space: "proc", names })
      if (names.at(-1) === "nextval") {
        const sequence = this.sequenceArgument(call.args)
        if (sequence !== undefined) refs.push(sequence)
      }
    }
    // `CALL` несе виклик полем `funccall` без обгортки `FuncCall`: без цього
    // процедура не була б ні залежністю, ні викликом для суддів (`unitCalls`).
    const callStmt = node.CallStmt as { funccall?: { funcname?: unknown } }
    if (callStmt?.funccall !== undefined) {
      refs.push({ space: "proc", names: strings(callStmt.funccall.funcname) })
    }
    const cast = node.TypeCast as Record<string, unknown> | undefined
    if (cast !== undefined) {
      const relation = this.regclassArgument(cast)
      if (relation !== undefined) refs.push(relation)
    }
    const trigger = node.CreateTrigStmt as Record<string, unknown> | undefined
    if (trigger !== undefined) {
      refs.push({ space: "proc", names: strings(trigger.funcname) })
    }
    const define = node.DefineStmt as Record<string, unknown> | undefined
    if (define?.kind === "OBJECT_AGGREGATE") {
      for (const names of aggregateComponents(define)) {
        refs.push({ space: "proc", names })
      }
    }
    const fn = node.CreateFunctionStmt as Record<string, unknown> | undefined
    if (fn !== undefined) this.sqlBody(fn, refs)
    for (const element of defElems(node.options)) {
      // `OWNED BY [схема.]таблиця.колонка` у `CREATE`/`ALTER SEQUENCE`.
      if (element.defname !== "owned_by") continue
      const arg = element.arg as Record<string, Record<string, unknown>>
      const names = strings(arg?.List?.items)
      if (names.length > 1) {
        refs.push({ space: "rel", names: names.slice(0, -1) })
      }
    }

    for (const [key, child] of Object.entries(node)) {
      if (key === "withClause" && own.length > 0) continue
      this.collect(child, refs, ctes, created)
    }
  }

  /**
   * Тіло `LANGUAGE sql` у формі рядка Postgres перевіряє при створенні
   * (`check_function_bodies`), тож воно — залежності функції. Тіло
   * `BEGIN ATOMIC`/`RETURN` уже розібране в дереві й обходиться загально.
   */
  private sqlBody(fn: Record<string, unknown>, refs: Reference[]): void {
    const options = defElems(fn.options)
    const language = options.find((o) => o.defname === "language")
    const arg = language?.arg as Record<string, Record<string, unknown>>
    if (String(arg?.String?.sval ?? "").toLowerCase() !== "sql") return
    const as = options.find((o) => o.defname === "as")?.arg as
      Record<string, Record<string, unknown>> | undefined
    const [body] = strings(as?.List?.items)
    if (body === undefined) return
    refs.push(...this.statementReferences(body))
  }

  /**
   * Рядок, приведений до `regclass` (`'app.t'::regclass`, `CAST(… AS
   * regclass)`, `regclass '…'`): Postgres резолвить ім'я під час створення й
   * тримає залежність від відношення, тож це посилання на нього.
   */
  private regclassArgument(
    cast: Record<string, unknown>
  ): Reference | undefined {
    const typeName = cast.typeName as { names?: unknown } | undefined
    const type = strings(typeName?.names)
    if (
      type.at(-1) !== "regclass" ||
      !(type.length === 1 || (type.length === 2 && type[0] === "pg_catalog"))
    ) {
      return undefined
    }
    let arg = cast.arg as Record<string, Record<string, unknown>> | undefined
    while (arg?.TypeCast !== undefined || arg?.CollateClause !== undefined) {
      arg = (arg.TypeCast ?? arg.CollateClause)!.arg as
        Record<string, Record<string, unknown>> | undefined
    }
    const literal = arg?.A_Const?.sval as { sval?: string } | undefined
    if (literal?.sval === undefined) return undefined
    return relationText(literal.sval)
  }

  /** `nextval('s')` чи `nextval('s'::regclass)`: ім'я послідовності — рядок. */
  private sequenceArgument(args: unknown): Reference | undefined {
    if (!Array.isArray(args)) return undefined
    let arg = args[0] as Record<string, Record<string, unknown>> | undefined
    if (arg?.TypeCast !== undefined) {
      arg = arg.TypeCast.arg as Record<string, Record<string, unknown>>
    }
    const literal = arg?.A_Const?.sval as { sval?: string } | undefined
    if (literal?.sval === undefined) return undefined
    return relationText(literal.sval)
  }
}

/** Посилання на відношення, назване текстом `regclass`; каталог відкидається. */
function relationText(text: string): Reference | undefined {
  const names = relationNameText(text)
  if (names === undefined || names.length > 3) return undefined
  return { space: "rel", names: names.slice(-2) }
}

function cycleDiagnostic(
  cycle: readonly GraphNode[],
  fileOf: (unit: SqlUnit) => string
): Diagnostic {
  const first = cycle[0]!
  const labels = [...cycle, first].map((n) => n.label)
  return diagnostic(
    "sql.dependency-cycle",
    first.unit === undefined ? "" : fileOf(first.unit),
    "",
    {
      identity: first.label,
      cycle: labels.join(" -> "),
      ...(first.unit?.line === undefined ? {} : { line: first.unit.line }),
    }
  )
}

function labelOf(node: CreationNode): string {
  return node.type === "unit"
    ? node.identity
    : unitIdentity(node.type, node.schema, node.name)
}

function pick(object: { schema: string; name: string }) {
  return { schema: object.schema, name: object.name }
}

function compareNodes(a: GraphNode, b: GraphNode): number {
  return (
    TYPE_ORDER[a.node.type] - TYPE_ORDER[b.node.type] ||
    compareStrings(a.schema, b.schema) ||
    compareStrings(a.key, b.key)
  )
}

function insertSorted(list: GraphNode[], node: GraphNode): void {
  let low = 0
  let high = list.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (compareNodes(list[middle]!, node) < 0) low = middle + 1
    else high = middle
  }
  list.splice(low, 0, node)
}

const NO_CTES: ReadonlySet<string> = new Set()

/**
 * Вузол імені, яке оператор створює (спека П2 §8.3): некваліфіковане, воно
 * резолвилося б в однойменні об'єкти всіх схем і давало хибний цикл.
 */
function createdName(tree: Record<string, Record<string, unknown>>): unknown {
  const into = tree.CreateTableAsStmt?.into as { rel?: unknown } | undefined
  return tree.ViewStmt?.view ?? tree.CreateSeqStmt?.sequence ?? into?.rel
}

/**
 * Цілі гранту чи коментаря як посилання. Частини імені — з дерева: ім'я в
 * лапках може містити крапку. Без схеми ім'я некваліфіковане й резолвиться
 * як решта таких.
 */
function targetReferences(objtype: string, nodes: unknown): Reference[] {
  const space = TARGET_SPACES[objtype]
  if (space === undefined || !Array.isArray(nodes)) return []
  return nodes.flatMap((node) => {
    if (typeof node !== "object" || node === null) return []
    // Ціль-таблиця чи послідовність — `RangeVar`: `targetParts` дає `[]`, тож
    // посилання порожнє й нічого не резолвить; ребро до неї дає загальний
    // `collect`, який знаходить `RangeVar` в обході дерева.
    const parts = targetParts(node as Node)
    return [
      {
        space,
        names: MEMBER_TARGETS.has(objtype) ? parts.slice(0, -1) : parts,
      },
    ]
  })
}

/**
 * Цілі `GRANT`/`REVOKE` на об'єкти: `<objtype>|<ім'я>`. Ім'я бере вже
 * нормалізоване ім'я одиниці (кваліфіковане схемою), а не текст дерева;
 * колонковий грант має ціль-таблицю, бо колонки лежать у привілеях.
 */
function grantTargets(unit: SqlUnit, grant: Record<string, unknown>): string[] {
  const objtype = String(grant.objtype)
  return grantObjects(unit.name).map((name) => `${objtype}|${name}`)
}

function cteNames(withClause: unknown): string[] {
  const ctes = (withClause as { ctes?: unknown } | undefined)?.ctes
  if (!Array.isArray(ctes)) return []
  return ctes.flatMap((n) => {
    const name = (n as { CommonTableExpr?: { ctename?: string } })
      .CommonTableExpr?.ctename
    return name === undefined ? [] : [name]
  })
}

function strings(nodes: unknown): string[] {
  if (!Array.isArray(nodes)) return []
  return nodes.map((n) => {
    const string = (n as { String?: { sval?: string } }).String
    return string?.sval ?? ""
  })
}

function defElems(nodes: unknown): Record<string, unknown>[] {
  if (!Array.isArray(nodes)) return []
  return nodes.flatMap((n) => {
    const element = (n as { DefElem?: Record<string, unknown> }).DefElem
    return element === undefined ? [] : [element]
  })
}
