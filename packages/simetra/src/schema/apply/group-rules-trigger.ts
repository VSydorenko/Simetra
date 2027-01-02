/**
 * Суд тригера: чи бажаний стан тримає реакцію прийнятого тригера. Тригери
 * порівнюються деревом оператора, бо текст `pg_get_triggerdef` відрізняється
 * від згенерованого.
 */

import {
  type CatalogModel,
  type PhysicalSnapshot,
  type AttributeCase,
  type CatalogUnit,
  serviceDateColumns,
} from "simetra/model"
import {
  type SqlParser,
  contentChangeCondition,
  authorTableColumns,
  platformTriggers,
  type PlatformTrigger,
  withoutLocations,
} from "simetra/compiler"
import type { Node, CreateTrigStmt } from "libpg-query"
import { textCast, strings } from "./group-rules-expressions"

/** Бажаний бік суду тригера. */
export interface TriggerTarget {
  desired: CatalogModel
  parse: SqlParser
  /**
   * Дерево `contentChangeCondition` бажаної таблиці (нове ім'я) з копіями
   * носіїв; таблиця без копій умови не має. `author` — з колонками
   * авторства в `watched`, як у тригерів механіки й авторства
   * (`docs/architecture/write-core.md` «Авторство й порядок
   * `BEFORE`-тригерів»); без нього — як у підписок.
   */
  content(
    schema: string,
    table: string,
    watched: "author" | "none"
  ): Node | undefined
  /** Таблиця тригера в новому імені. */
  schema: string
  table: string
  /** Нові колонки, що тримають стару. */
  newColumns(column: string): readonly string[]
}

/** `Context.content` бажаної моделі. */
export const contentConditions =
  (p: {
    physical: Pick<PhysicalSnapshot, "tables">
    attributeCase: AttributeCase
    parse: SqlParser
  }): TriggerTarget["content"] =>
  (schema, table, watched) => {
    const found = p.physical.tables.find(
      (t) => t.schema === schema && t.name === table
    )
    const when =
      found === undefined
        ? undefined
        : contentChangeCondition(
            found,
            p.attributeCase,
            watched === "author"
              ? authorTableColumns(found, p.attributeCase)
              : []
          )
    return when === undefined ? undefined : whenTree(when, p.parse)
  }

/**
 * Дерево умови `WHEN` з тексту умови: розбір цілого оператора тригера, бо
 * окремого виразу libpg-query не розбирає. Умову дав компілятор, тож збій —
 * порушений інваріант.
 */
function whenTree(when: string, parse: SqlParser): Node {
  const parsed = parse(
    `CREATE TRIGGER t BEFORE UPDATE ON t FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION f()`
  )
  const stmt = parsed.ok ? parsed.statements[0]?.stmt : undefined
  const tree =
    stmt !== undefined && "CreateTrigStmt" in stmt
      ? stmt.CreateTrigStmt.whenClause
      : undefined
  if (tree === undefined)
    throw new Error(`internal: content condition does not parse: ${when}`)
  return tree
}

/** Розібрані оператори одиниць класу `cls` моделі. */
export function statementsOf(
  model: CatalogModel,
  cls: CatalogUnit["class"],
  parse: SqlParser
): { unit: CatalogUnit; stmt: Node }[] {
  return model.units
    .filter((u) => u.class === cls)
    .flatMap((unit) => {
      const parsed = parse(unit.sql)
      // Одиниці моделі вже розібрав extract: збій — порушений інваріант
      if (!parsed.ok)
        throw new Error(`${cls} unit does not parse: ${parsed.message}`)
      return parsed.statements.map((s) => ({ unit, stmt: s.stmt }))
    })
}

/** Біти `CreateTrigStmt.timing` і `events` (`trigger.h` Postgres). */
const TRIGGER_BEFORE = 2

const TRIGGER_INSERT = 4

const TRIGGER_UPDATE = 16

/** Службова дата оновлення, яку тримає механіка рядка, — з реєстру. */
const UPDATED_AT = serviceDateColumns().find(
  (c) => c.logicalName === "updatedAt"
)!.physicalName

/** Те, що тригер робить, з дерева `CreateTrigStmt`. */
export interface TriggerShape {
  name: string
  /** Функція: некваліфіковане ім'я — у схемі одиниці, як `unitTargets`. */
  function: { schema: string; name: string }
  timing: number
  events: number
  row: boolean
  /** `UPDATE OF <колонки>`. */
  columns: string[]
  when: Node | undefined
  args: string[]
  /**
   * Тригер обмеження чи з `REFERENCING`: такого генератори не дають, тож він
   * ні з чим не зрівняється.
   */
  special: boolean
}

/** Тригери моделі на таблиці (`schema`, `table`). */
export function triggersOn(
  model: CatalogModel,
  schema: string,
  table: string,
  parse: SqlParser
): TriggerShape[] {
  return statementsOf(model, "trigger", parse).flatMap(({ unit, stmt }) => {
    if (!("CreateTrigStmt" in stmt)) return []
    const { relation } = stmt.CreateTrigStmt
    if (
      (relation?.schemaname ?? unit.schema) !== schema ||
      relation?.relname !== table
    )
      return []
    return [triggerShape(stmt.CreateTrigStmt, unit.schema)]
  })
}

/** `schema` — де шукати функцію, яку оператор назвав без схеми. */
export function triggerShape(
  node: CreateTrigStmt,
  schema: string
): TriggerShape {
  const fn = strings(node.funcname)
  return {
    name: node.trigname ?? "",
    function: { schema: fn.at(-2) ?? schema, name: fn.at(-1) ?? "" },
    timing: node.timing ?? 0,
    events: node.events ?? 0,
    row: node.row === true,
    columns: strings(node.columns),
    when: node.whenClause,
    args: strings(node.args),
    special:
      node.isconstraint === true ||
      (node.transitionRels ?? []).length > 0 ||
      node.constrrel !== undefined,
  }
}

/** Чи бажаний стан тримає реакцію тригера `adopted`, поданого новими іменами. */
export function replacedTrigger(
  adopted: TriggerShape,
  c: TriggerTarget
): { replaced: boolean; narrowed?: string[] } {
  const { schema, table } = c
  if (adopted.special || !adopted.row) return { replaced: false }
  const desired = triggersOn(c.desired, schema, table, c.parse)
  const content = c.content(schema, table, "none")
  // Платформні тригери оновлення (механіка, авторство) стежать і за
  // авторством (`docs/architecture/write-core.md` «Авторство й порядок
  // `BEFORE`-тригерів»), підписки — ні: дві різні умови
  const authored = c.content(schema, table, "author")
  // Умова змісту таблиці з копіями носіїв еквівалентна «без `WHEN`»
  // (спека промоції §9.3): вона придушує лише поширення копій платформою. Впізнається
  // лише рівністю дерева з умовою бажаної таблиці — власна умова `… OR NOT
  // …` іншого набору колонок платформною не є
  const sameCondition =
    (expected: Node | undefined) => (when: Node | undefined) =>
      expected !== undefined &&
      when !== undefined &&
      sameTree(withoutRowOperandCasts(when), expected)
  const isContent = sameCondition(content)
  const isAuthoredContent = sameCondition(authored)
  // На таблиці з копіями механіка оновлення — окремий тригер з умовою змісту
  const contentUpdate = (t: TriggerShape) =>
    t.timing === TRIGGER_BEFORE &&
    t.events === TRIGGER_UPDATE &&
    t.row &&
    !t.special &&
    t.columns.length === 0 &&
    isAuthoredContent(t.when)
  // Платформний тригер — за іменем і функцією з реєстру таблиці; тригер
  // оновлення з копіями носіїв — лише разом з умовою змісту. Платформний
  // тригер прийнятого не замінює, навіть коли той кличе функцію з тим самим
  // іменем
  const registry = platformTriggers({ schema, name: table })
  const matches = (e: PlatformTrigger) => (t: TriggerShape) =>
    t.name === e.trigger &&
    sameFunction(t.function, e.function) &&
    (!e.contentUpdate || contentUpdate(t))
  const platform = (t: TriggerShape) => registry.some((e) => matches(e)(t))
  const mechanics = registry.filter((e) => e.family === "mechanics")
  const touch = (t: TriggerShape) =>
    mechanics.some((e) => !e.contentUpdate && matches(e)(t))
  const touchUpdate = (t: TriggerShape) =>
    mechanics.some((e) => e.contentUpdate && matches(e)(t))

  // Механіка спрацьовує й на вставку — ширше за `moddatetime`, і це
  // посилення: дата й версія правильні й на вставці (спека промоції §8).
  // Аргумент тригера — рядок, перейменування колонки його не переписує, тож
  // ім'я колонки береться з мапінгу запису. На таблиці з копіями оновлення
  // тримає лише `<t>_simetra_touch_update` з умовою змісту.
  if (
    adopted.function.name === "moddatetime" &&
    adopted.timing === TRIGGER_BEFORE &&
    adopted.events === TRIGGER_UPDATE &&
    adopted.columns.length === 0 &&
    adopted.when === undefined &&
    adopted.args.length === 1 &&
    c.newColumns(adopted.args[0]!).includes(UPDATED_AT)
  )
    return {
      replaced: desired.some(content === undefined ? touch : touchUpdate),
    }

  const found = subscriptionShapes(
    desired.filter((t) => !platform(t)),
    isContent
  )
    .filter(
      (s) =>
        !s.special &&
        s.row &&
        sameFunction(s.function, adopted.function) &&
        s.timing === adopted.timing &&
        s.events === adopted.events &&
        sameList(s.args, adopted.args) &&
        s.columns.length === 0
    )
    .some((s) =>
      adopted.columns.length === 0
        ? sameTree(s.when, adopted.when)
        : adopted.when === undefined &&
          sameSet(changedColumns(s.when), adopted.columns)
    )
  if (!found) return { replaced: false }
  return adopted.columns.length === 0
    ? { replaced: true }
    : { replaced: true, narrowed: adopted.columns }
}

/**
 * Логічні тригери підписок: `whenChanged` чи джерело з копіями носіїв дає
 * пару — `<name>` на `UPDATE` з умовою й `<name>_insert` на `INSERT` без неї
 * (`subscriptionTriggerNames`), і разом вони спрацьовують на обидві події.
 * Пара з умовою змісту (`isContent`) — це підписка без умови (спека промоції §9.3). Без
 * пари тригер — сам по собі.
 */
function subscriptionShapes(
  triggers: readonly TriggerShape[],
  isContent: (when: Node | undefined) => boolean
): TriggerShape[] {
  const byName = new Map(triggers.map((t) => [t.name, t]))
  const paired = new Set<string>()
  const shapes = triggers.map((t) => {
    const insert = byName.get(`${t.name}_insert`)
    // Половина `UPDATE` пари — лише з умовою форми `whenChanged` чи з умовою
    // змісту: інакше два боргові тригери `x` з довільним `WHEN` і `x_insert`
    // зійшли б за пару
    const content = isContent(t.when)
    if (
      insert === undefined ||
      t.events !== TRIGGER_UPDATE ||
      (changedColumns(t.when) === undefined && !content) ||
      insert.events !== TRIGGER_INSERT ||
      insert.when !== undefined ||
      insert.columns.length > 0 ||
      insert.special !== t.special ||
      insert.row !== t.row ||
      insert.timing !== t.timing ||
      !sameFunction(insert.function, t.function) ||
      !sameList(insert.args, t.args)
    )
      return t
    paired.add(insert.name)
    return {
      ...t,
      events: TRIGGER_UPDATE | TRIGGER_INSERT,
      ...(content ? { when: undefined } : {}),
    }
  })
  return shapes.filter((s) => !paired.has(s.name))
}

/**
 * Операнд `old.c` чи `new.c` без `::text`, який Postgres дописує колонці
 * `varchar` у `pg_get_triggerdef`; `cast` — чи він там був. Інше приведення —
 * вираз над колонкою, а не сама колонка, тож воно лишається.
 */
function rowOperand(node: Node): { cast: boolean; node: Node } {
  if (
    "TypeCast" in node &&
    textCast(node.TypeCast) &&
    "ColumnRef" in node.TypeCast.arg!
  ) {
    const [row] = strings(node.TypeCast.arg.ColumnRef.fields)
    if (row === "old" || row === "new")
      return { cast: true, node: node.TypeCast.arg }
  }
  return { cast: false, node }
}

/** Умова `WHEN` без `::text` над `old.c`/`new.c` (`withoutRowTextCasts`). */
export function withoutRowOperandCasts(node: Node): Node {
  if ("BoolExpr" in node)
    return {
      BoolExpr: {
        ...node.BoolExpr,
        args: node.BoolExpr.args?.map(withoutRowOperandCasts),
      },
    }
  if ("A_Expr" in node) {
    const { lexpr, rexpr } = node.A_Expr
    return {
      A_Expr: {
        ...node.A_Expr,
        ...(lexpr === undefined ? {} : { lexpr: rowOperand(lexpr).node }),
        ...(rexpr === undefined ? {} : { rexpr: rowOperand(rexpr).node }),
      },
    }
  }
  return node
}

/**
 * Колонки умови `whenChanged`: лише `OLD.c IS DISTINCT FROM NEW.c`, з'єднані
 * `OR`. Інша умова — `undefined`: вона не з `whenChanged`. Тінь друкує умову
 * над `varchar` як `(old.c)::text IS DISTINCT FROM (new.c)::text`, тож
 * `::text` знімається, але лише з обох боків разом: однобічне приведення —
 * не та умова, яку дає `whenChanged`.
 */
export function changedColumns(when: Node | undefined): string[] | undefined {
  if (when === undefined) return undefined
  const parts =
    "BoolExpr" in when && when.BoolExpr.boolop === "OR_EXPR"
      ? (when.BoolExpr.args ?? [])
      : [when]
  const columns: string[] = []
  for (const part of parts) {
    if (!("A_Expr" in part)) return undefined
    const { kind, name, lexpr, rexpr } = part.A_Expr
    if (kind !== "AEXPR_DISTINCT" || strings(name).join(".") !== "=")
      return undefined
    if (lexpr === undefined || rexpr === undefined) return undefined
    const left = rowOperand(lexpr)
    const right = rowOperand(rexpr)
    if (left.cast !== right.cast) return undefined
    const was = left.node
    const now = right.node
    if (!("ColumnRef" in was) || !("ColumnRef" in now)) return undefined
    const [oldRow, oldColumn, ...restOld] = strings(was.ColumnRef.fields)
    const [newRow, newColumn, ...restNew] = strings(now.ColumnRef.fields)
    if (
      oldRow !== "old" ||
      newRow !== "new" ||
      oldColumn === undefined ||
      oldColumn !== newColumn ||
      restOld.length > 0 ||
      restNew.length > 0
    )
      return undefined
    columns.push(oldColumn)
  }
  return columns
}

const sameFunction = (
  a: { schema: string; name: string },
  b: { schema: string; name: string }
): boolean => a.schema === b.schema && a.name === b.name

export const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i])

export const sameSet = (
  a: readonly string[] | undefined,
  b: readonly string[]
): boolean =>
  a !== undefined &&
  a.every((v) => b.includes(v)) &&
  b.every((v) => a.includes(v))

/**
 * Умови рівні за деревом без позицій: libpg-query не має депарсу, а текст
 * `pg_get_triggerdef` відрізняється від згенерованого дужками й регістром.
 */
const sameTree = (a: Node | undefined, b: Node | undefined): boolean =>
  JSON.stringify(a === undefined ? null : withoutLocations(a)) ===
  JSON.stringify(b === undefined ? null : withoutLocations(b))
