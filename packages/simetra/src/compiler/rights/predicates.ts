import {
  quoteIdent,
  tabularParentColumn,
  type Dml,
  type ObjectTable,
} from "simetra/model"
import type {
  AccessContract,
  CarrierContract,
  OwnershipContract,
  ProjectionExtent,
  QualifiedName,
  RightsContract,
  TableRightsContract,
} from "../contracts"
import { rootFamilyKey } from "../contracts"
import { CURRENT_USER } from "../membership-functions"
import { COMMAND_FUNCTIONS } from "./command-units"
import { uniformExtents } from "./contracts"
import { RIGHTS_FUNCTIONS, call, uuidLiteral } from "./functions"
import { sqlLiteral } from "../stages/model"
import { must } from "./references"
import { styleFreeColumn } from "../standard-column"

/**
 * Дія контексту команди: замість літерала дії предикат кличе
 * `command_action()`, тож політики запису кореневого рядка не множаться на
 * кількість дій об'єкта.
 */
export const COMMAND_ACTION: unique symbol = Symbol("command action")

/**
 * Умова предиката прав (`docs/architecture/rights.md` «Форма предиката»).
 * `column` — `<колонка> = ANY(ARRAY(SELECT <множина>))`, `grantDependent` —
 * множина з гранту (скоупи чи контейнери з правом); `currentUser` — `<колонка>
 * = (SELECT current_user_id())`; `boolean` — `(SELECT <вираз>)`, завжди з
 * гранту. Множина — виклик функції, а не готовий текст: пояснення прав бере ту
 * саму умову й підставляє варіант функції для іншого користувача без текстової
 * заміни в SQL.
 *
 * Умови публічного читання (`publicReadConditions`): `rowLiteral` — логічне поле
 * умови публікації рядка дорівнює сталій, `validUser` — `current_user_id()` не
 * NULL. Поле, а не колонка: вузол той самий для шапки й ТЧ, а колонку своєї
 * таблиці бере рендер.
 */
export type RightsCondition =
  | {
      kind: "column"
      column: string
      set: SetCall
      grantDependent: boolean
    }
  | { kind: "currentUser"; column: string }
  | { kind: "boolean"; expression: string }
  | { kind: "rowLiteral"; field: "published" | "deletionMark"; value: boolean }
  | { kind: "validUser" }

/**
 * Умова предиката прав: без умов публічного читання — їх дає лише
 * `publicReadConditions`, тож функції над предикатами (пояснення, сигнал) їх
 * не судять.
 */
export type PredicateCondition = Exclude<
  RightsCondition,
  { kind: "rowLiteral" } | { kind: "validUser" }
>

/** Виклик функції множини з аргументами-сталими. */
export interface SetCall {
  fn: QualifiedName
  args: readonly string[]
  /** Поле рядка табличної функції, що несе значення множини. */
  field?: string
}

/**
 * Предикат прав: AND умов, з яких рівно одна залежить від гранту. Виняток —
 * `as_container` (неявне читання рядка контейнера, спека прав контейнера §1):
 * одна умова над контейнерами з призначенням актора, і вона не грант. Предикати
 * однієї дії з'єднує OR — одна `PERMISSIVE`-політика на предикат.
 */
export interface RightsPredicate {
  extent:
    | ProjectionExtent
    | { container: string; inner: ProjectionExtent }
    | "as_container"
  /** Колонка носія власності, виміру чи (для `any` у контейнері) прив'язки. */
  carrier?: string
  conditions: PredicateCondition[]
}

/**
 * Команда SQL, яку судить предикат: читання чи DML запису. Форма предиката від
 * неї залежить лише на `INSERT` кореня виду скоупу
 * (`docs/architecture/rights.md` «Політики запису й ядро команди»).
 */
export type PredicateDml = "select" | Dml

/** Умова обсягу без гранту: «мій» рядок за носієм; `any` — без неї. */
interface Inner {
  extent: ProjectionExtent
  carrier?: string
  mine: PredicateCondition[]
}

/**
 * Предикати дії над таблицею об'єкта (правило некорельованої форми,
 * `docs/architecture/rights.md` «Форма предиката»): кожна множина — функція від
 * сталих, тож обчислюється раз на запит, а AND множини з гранту й множини, що
 * залежить лише від користувача, не дає декартового добутку. На кожен
 * підтриманий обсяг і кожен його носій — один предикат на рівні скоупу
 * (нескоуплений об'єкт — булева перевірка права) і один у контейнері, якщо
 * об'єкт до нього прив'язаний.
 *
 * Таблиця — основна, ТЧ чи похідна таблиця регістра; для двох
 * останніх `main` — основна таблиця об'єкта. Носій береться з колонки самої
 * таблиці (`carrierColumn`): політика ТЧ і похідної таблиці — та сама
 * некорельована форма, що й власника, без підзапиту до іншої таблиці
 * (`docs/architecture/rights.md` «Копії носіїв»).
 *
 * `INSERT` основної таблиці кореня виду скоупу — булева форма права
 * створення (`rootCreatePredicates`), бо новий id ще не входить у жодну
 * множину скоупів.
 */
export function rightsPredicates(
  contract: TableRightsContract,
  action: string | typeof COMMAND_ACTION,
  table: ObjectTable,
  main: ObjectTable,
  dml: PredicateDml
): RightsPredicate[] {
  if (
    dml === "insert" &&
    contract.root === true &&
    table.schema === contract.table.schema &&
    table.name === contract.table.name
  ) {
    return rootCreatePredicates(contract)
  }
  // Дія контексту має обсяги будь-якої дії об'єкта лише тому, що набір
  // обсягів у всіх дій один: інакше політика мовчки розійшлася б з
  // правом. Вираз контексту — скалярний підзапит без посилань на рядок, тож
  // множини лишаються некорельованими (`docs/architecture/rights.md` «Форма
  // предиката»).
  const extents =
    action === COMMAND_ACTION
      ? uniformExtents(contract.actions, contract.kindLabel)
      : must(contract.actions.find((a) => a.action === action)).extents
  const F = RIGHTS_FUNCTIONS
  const head = actionHead(contract, action)
  const own = extents.some((e) => e.form === "own")
  const dimensions = new Set(
    extents.flatMap((e) => (e.form === "dimension" ? [e.dimensionId] : []))
  )
  const column = (carrier: CarrierContract) =>
    carrierColumn(contract, carrier, table, main)
  const inners: Inner[] = [
    { extent: "any", mine: [] },
    ...(own ? contract.ownership : []).map((carrier): Inner => ({
      extent: "own",
      carrier: column(carrier),
      mine: [ownerCondition(carrier, column(carrier))],
    })),
    ...contract.access
      .filter(({ dimensionId }) => dimensions.has(dimensionId))
      .map(({ dimensionId, carrier }): Inner => ({
        extent: { dimensionId },
        carrier: column(carrier),
        mine: [
          {
            kind: "column",
            column: column(carrier),
            set: { fn: F.dimensionValues, args: [uuidLiteral(dimensionId)] },
            grantDependent: false,
          },
        ],
      })),
  ]

  // Корінь виду скоупу несе скоуп у колонці `id`, рядок його ТЧ — у
  // `parent_id`: колонку дає модель (`origin.scopeKindId`), а не ім'я.
  const scope =
    contract.scopeKindId === undefined
      ? undefined
      : must(
          table.columns.find(
            (c) => c.origin.scopeKindId === contract.scopeKindId
          )
        ).name
  const atScope = inners.map(({ extent, carrier, mine }): RightsPredicate => ({
    extent,
    ...(carrier === undefined ? {} : { carrier }),
    conditions: [...mine, scopeGrant(extent, head, scope)],
  }))

  // Неявне читання рядка контейнера (спека прав контейнера §1): не грант, тож
  // лише `read` основної таблиці, без ТЧ і частин. Множина — контейнери з
  // дієвим призначенням актора; поле композиту, а не колонка псевдоніма, тож
  // підзапит не має жодного посилання на колонку (некорельована форма,
  // `docs/architecture/rights.md` «Форма предиката»).
  const asContainer: RightsPredicate[] =
    action === "read" &&
    dml === "select" &&
    contract.container === true &&
    table.schema === contract.table.schema &&
    table.name === contract.table.name
      ? [
          {
            extent: "as_container",
            conditions: [
              {
                kind: "column",
                column: must(rootFamilyKey(table, main)),
                set: {
                  fn: F.containerHeld,
                  args: [sqlLiteral(contract.kindLabel)],
                  field: "container",
                },
                grantDependent: false,
              },
            ],
          },
        ]
      : []
  const binding = contract.binding
  if (binding === undefined) return [...atScope, ...asContainer]
  const bound = column(binding.carrier)
  const inContainer = inners.map(
    ({ extent, carrier, mine }): RightsPredicate => ({
      extent: { container: binding.containerId, inner: extent },
      carrier: carrier ?? bound,
      conditions: [...mine, containerGrant(extent, head, bound)],
    })
  )
  return [...atScope, ...inContainer, ...asContainer]
}

/**
 * Чи судить предикат сам рядок, а не грант: неявне читання рядка контейнера
 * (спека прав контейнера §1). Перевірка без рядка — право без рядка й
 * `rights_require` без цілі — його не містить. Одне визначення для обох, тож
 * правило не розійдеться.
 */
export const judgedByRow = (predicate: RightsPredicate): boolean =>
  predicate.extent === "as_container"

/**
 * The row-free form of an action's right (`docs/architecture/realtime.md`
 * «Авторизація каналу»): the grant part of each scope-level predicate of
 * `rightsPredicates` — the scope sets of `any`, `own` and a dimension, or
 * `has_right` with the same extents for an unscoped object. No "mine" condition
 * and no container: a container right does not reach a whole scope.
 *
 * `dml` — the form of the predicates: `insert` of a scope kind root is the
 * boolean form of the create right, because the new scope is in no set yet.
 */
export function rowFreeGrants(
  contract: TableRightsContract,
  action: string,
  main: ObjectTable,
  dml: PredicateDml = "select"
): PredicateCondition[] {
  return grantConditions(contract, action, main, dml, false)
}

/**
 * The grant part of each container-level predicate of an action: the binding
 * column in a set of containers with the right, one per extent. The column names
 * the row of the object; a check without a row compares the sets with the key of
 * a container row (`renderGrantOver`).
 */
export function rowFreeContainerGrants(
  contract: TableRightsContract,
  action: string,
  main: ObjectTable
): PredicateCondition[] {
  return grantConditions(contract, action, main, "select", true)
}

/** Умови з гранту предикатів одного рівня: скоупу чи контейнера. */
function grantConditions(
  contract: TableRightsContract,
  action: string,
  main: ObjectTable,
  dml: PredicateDml,
  inContainer: boolean
): PredicateCondition[] {
  // Той самий будівник, що й політика читання: умова з гранту — остання в
  // предикаті, а умова «мій» і носій рядка — без рядка не мають сенсу.
  const grants = new Map<string, PredicateCondition>()
  for (const predicate of rightsPredicates(contract, action, main, main, dml)) {
    // Неявне читання дає лише `SELECT` власного рядка контейнера (спека прав
    // контейнера §5), а не цілий скоуп: право без рядка його не містить.
    const container =
      typeof predicate.extent !== "string" && "container" in predicate.extent
    if (judgedByRow(predicate) || container !== inContainer) continue
    const grant = must(predicate.conditions.at(-1))
    // Кілька носіїв власності дають ту саму множину `own`.
    grants.set(JSON.stringify(grant), grant)
  }
  return [...grants.values()]
}

/**
 * `INSERT` кореня виду скоупу (`docs/architecture/rights.md` «Політики запису й
 * ядро команди»): булева форма над `has_right` без колонки скоупу. Дія — завжди
 * літерал `'create'`, а не дія виклику чи `command_action()`: `has_right` рахує
 * й рядки рівня скоупу будь-якого тенанта, тож з дією контексту вставку кореня
 * під `update` пропустило б право `update` чужого кореня. `own` — лише автор
 * рядка (`createdBy`, власний носій): інших власників новий корінь ще не має, а
 * `create@own` без автора відхиляє стадія 4. Обсяг виміру кореня не дає жоден
 * грант (стадія 4), тож його предиката немає.
 */
function rootCreatePredicates(contract: RightsContract): RightsPredicate[] {
  const create = must(contract.actions.find((a) => a.action === "create"))
  const grant = (extent: ProjectionExtent): PredicateCondition => ({
    kind: "boolean",
    expression: call(RIGHTS_FUNCTIONS.hasRight, [
      sqlLiteral("create"),
      sqlLiteral(contract.kindLabel),
      ...extentArgs(extent),
    ]),
  })
  const author = create.extents.some((e) => e.form === "own")
    ? contract.ownership.find(
        (carrier) =>
          carrier.via === undefined && carrier.value === contract.rootAuthor
      )
    : undefined
  return [
    { extent: "any", conditions: [grant("any")] },
    ...(author === undefined
      ? []
      : [
          {
            extent: "own" as const,
            carrier: author.value,
            conditions: [ownerCondition(author, author.value), grant("own")],
          },
        ]),
  ]
}

/**
 * Колонка таблиці з кінцевим значенням носія (`docs/architecture/rights.md`
 * «Копії носіїв»). Основна таблиця — `value` (для шляху — його копія). ТЧ —
 * копія з `copyOf.column === value` власника; носій-ключ (значення — сам ключ
 * власника) копії не має, його значення в ТЧ — `parent_id`. Похідна таблиця
 * регістра — колонка з тим самим `origin.elementId` (носій регістра — завжди
 * його вимір). Колонки немає — дефект моделі: краще гучна помилка, ніж
 * мовчазний предикат на чужій колонці.
 */
export function carrierColumn(
  contract: TableRightsContract,
  carrier: CarrierContract,
  table: ObjectTable,
  main: ObjectTable
): string {
  const same = (t: { schema: string; name: string }) =>
    t.schema === contract.table.schema && t.name === contract.table.name
  if (same(table)) return carrier.value
  if (!same(main)) throw new Error("internal: rights predicate without main")
  if (table.origin.tabularSectionId !== undefined) {
    const copy = table.columns.find(
      (c) =>
        c.origin.copyOf !== undefined &&
        same(c.origin.copyOf.table) &&
        c.origin.copyOf.column === carrier.value
    )
    if (copy !== undefined) return copy.name
    const key = main.primaryKey?.columns
    if (key?.length === 1 && key[0] === carrier.value) {
      return styleFreeColumn(table, tabularParentColumn()).name
    }
    throw new Error(`internal: no carrier copy of ${carrier.value}`)
  }
  const elementId = must(
    main.columns.find((c) => c.name === carrier.value)?.origin.elementId
  )
  return must(table.columns.find((c) => c.origin.elementId === elementId)).name
}

/**
 * Текст умови для `USING`/`WITH CHECK` політики. `row` — змінна рядка
 * plpgsql (`v_old`, `v_new`): ядро команди перевіряє право тим самим текстом
 * над станом «до» чи «після», а не другою реалізацією формули
 * (`docs/architecture/rights.md` «Політики запису й ядро команди»). `published`
 * — колонки умови публікації таблиці (`AccessContract.published`), на які
 * `rowLiteral` відображає своє логічне поле.
 */
export function renderCondition(
  condition: RightsCondition,
  row?: string,
  published?: AccessContract["published"]
): string {
  const at = (column: string) =>
    row === undefined ? quoteIdent(column) : `${row}.${quoteIdent(column)}`
  switch (condition.kind) {
    case "column":
      return `${at(condition.column)} = ANY (ARRAY(SELECT ${setQuery(condition.set)}))`
    case "currentUser":
      return `${at(condition.column)} = ${CURRENT_USER}`
    case "boolean":
      return `(SELECT ${condition.expression})`
    case "rowLiteral": {
      // Без колонок таблиці умову не відрендерити — ніколи не `true`.
      if (published === undefined) {
        throw new Error(
          `internal: no publication column for ${condition.field}`
        )
      }
      const column = at(
        condition.field === "published" ? published.column : published.mark
      )
      return condition.value ? column : `NOT ${column}`
    }
    case "validUser":
      return `${CURRENT_USER} IS NOT NULL`
  }
}

/**
 * Умова з гранту над значенням, яке не є носієм рядка: параметр скоупу чи ключ
 * контейнера. Булева форма (`has_right`) значення не має.
 */
export function renderGrantOver(
  condition: PredicateCondition,
  column: string,
  row?: string
): string {
  return condition.kind === "column"
    ? renderCondition({ ...condition, column }, row)
    : renderCondition(condition, row)
}

/** Ціль підзапиту множини: виклик функції чи поле рядка табличної функції. */
function setQuery({ fn, args, field }: SetCall): string {
  return field === undefined
    ? call(fn, args)
    : `(${call(fn, args)}).${quoteIdent(field)}`
}

/**
 * «Мій» рядок за носієм власності (`docs/architecture/rights.md` «Обсяг:
 * власність, контейнер, вимір»): мої id учасника — лише свого виду скоупу, бо
 * `id` довідника задає той, хто пише; носій на «Користувачів» — сам поточний
 * користувач.
 */
function ownerCondition(
  carrier: OwnershipContract,
  column: string
): PredicateCondition {
  return "users" in carrier.owner
    ? { kind: "currentUser", column }
    : {
        kind: "column",
        column,
        set: {
          fn: RIGHTS_FUNCTIONS.myMembers,
          args: [uuidLiteral(carrier.owner.membership)],
        },
        grantDependent: false,
      }
}

/** Дія й мітка виду — перші аргументи функцій права. */
function actionHead(
  contract: RightsContract,
  action: string | typeof COMMAND_ACTION
): string[] {
  return [
    action === COMMAND_ACTION
      ? `(SELECT ${call(COMMAND_FUNCTIONS.action)})`
      : sqlLiteral(action),
    sqlLiteral(contract.kindLabel),
  ]
}

/**
 * Множина скоупів з правом дії в обсязі `any` (`docs/architecture/rights.md`
 * «Функції прав»): та сама, що дає грант предиката `create` політики `INSERT`.
 * Функція запобіжника `rights_require_scope` бере її тим самим будівником, а не
 * своїм текстом.
 */
export function anyScopeSet(contract: RightsContract, action: string): SetCall {
  return scopeSet("any", actionHead(contract, action))
}

/**
 * Грант рівня скоупу в обсязі: колонка скоупу в множині скоупів з правом, а
 * нескоуплений об'єкт — булева перевірка `has_right`.
 */
function scopeGrant(
  extent: ProjectionExtent,
  head: string[],
  scope: string | undefined
): PredicateCondition {
  return scope === undefined
    ? {
        kind: "boolean",
        expression: call(RIGHTS_FUNCTIONS.hasRight, [
          ...head,
          ...extentArgs(extent),
        ]),
      }
    : {
        kind: "column",
        column: scope,
        set: scopeSet(extent, head),
        grantDependent: true,
      }
}

/** Грант у контейнері: колонка прив'язки в множині контейнерів з правом. */
function containerGrant(
  extent: ProjectionExtent,
  head: string[],
  carrier: string
): PredicateCondition {
  return {
    kind: "column",
    column: carrier,
    set: {
      fn: RIGHTS_FUNCTIONS.container,
      args: [...head, ...extentArgs(extent)],
    },
    grantDependent: true,
  }
}

/**
 * Право дії в обсязі `any` над рядком без його власного носія (спека прав
 * контейнера §2, переприв'язування): у контейнері `carrier` чи на рівні
 * скоупу `scope` (нескоуплений об'єкт — `has_right`). Ті самі будівники
 * грантів, що й політики, тож множини не розійдуться.
 */
export function anyGrants(
  contract: RightsContract,
  action: string,
  carrier: string,
  scope: string | undefined
): { container: PredicateCondition; scope: PredicateCondition } {
  const head = actionHead(contract, action)
  return {
    container: containerGrant("any", head, carrier),
    scope: scopeGrant("any", head, scope),
  }
}

/**
 * Скоупи з правом в обсязі: своя функція множини на кожну форму
 * (`docs/architecture/rights.md` «Функції прав»).
 */
function scopeSet(extent: ProjectionExtent, head: string[]): SetCall {
  const F = RIGHTS_FUNCTIONS
  if (extent === "any") return { fn: F.any, args: head }
  if (extent === "own") return { fn: F.own, args: head }
  return { fn: F.dim, args: [...head, uuidLiteral(extent.dimensionId)] }
}

/** Обсяг і вимір — останні аргументи `has_right` і `rights_container`. */
function extentArgs(extent: ProjectionExtent): string[] {
  return typeof extent === "string"
    ? [sqlLiteral(extent), "NULL"]
    : [sqlLiteral("dimension"), uuidLiteral(extent.dimensionId)]
}
