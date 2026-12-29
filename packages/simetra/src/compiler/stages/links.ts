import {
  KIND_REGISTRY,
  MEMBERSHIP_SET_FUNCTION,
  standardLogicalName,
  isObjectOrigin,
  type MetadataRef,
  type MovementDecl,
  type PhysicalSnapshot,
  type Project,
  type Role,
  type SubscriptionSpec,
} from "simetra/model"
import type { Node } from "libpg-query"
import { derivedFunctions, type DerivedFunction } from "../contracts"
import { diagnostic, toPointer, type Diagnostic } from "../diagnostics"
import { movementWrapperName } from "../movement-functions"
import { invitationKinds } from "../rights/invitations"
import { subscriptionStatements } from "../subscription-units"
import { CURRENT_USER_FUNCTION } from "../platform/names"
import { closedShellProblem } from "../sql/closed-forms"
import {
  checkDeclaredCallers,
  checkDefaultPrivilegesExecute,
  type DeclaredFunction,
} from "../sql/declarations"
import { qualifiedName } from "../sql/identity"
import { selectOfCall } from "../sql/select-of-call"
import { checkDefinerReads } from "../sql/definer-reads"
import { checkGeneratedCalls } from "../sql/function-body"
import { checkDimensionFunctions } from "../rights/dimension-functions"
import {
  declarationsOf,
  isMembershipCatalog,
  roleLevel,
  scopeKindOf,
} from "../rights/facts"
import {
  nullaryFunction,
  setFunctionClosedProblem,
  volatilityProblem,
} from "../sql/function-shape"
import {
  adoptedReaders,
  blockHeadKey,
  checkDomainChecks,
  checkHeads,
  headFunctionIdentities,
  headScope,
  queryHeads,
} from "../sql/heads"
import { checkSessionTime } from "../sql/session-time"
import type { SqlParser } from "../sql/parse"
import { nonContentStandardNames } from "../mechanics-units"
import type { PlpgsqlFunction, PlpgsqlParser } from "../sql/plpgsql"
import { sideEffectOf } from "../sql/query-shape"
import { plpgsqlExpressionTrees } from "../sql/rewrite/plpgsql-body"
import { functionIdentity } from "../sql/identity"
import {
  checkPolicyFunctionHeads,
  type PolicyFunctions,
} from "../sql/policy-functions"
import type { ReferencedName } from "../sql/dependencies"
import { queryReads } from "../sql/reads"
import { type VerbatimUnit } from "../sql/units"
import { objectKey, type ParsedObject } from "./files"
import { registerTargetError, type ResolvedReference } from "./identity"
import { mainTableIn } from "./model"
import { recordColumnsOf, transitionWrittenOf } from "../standard-column"

/**
 * Стадія 5 (спека П2 §8.2): зв'язки між частинами моделі, які не видно в
 * одному файлі: повнота й вигляд джерел рухів, функцій множини скоупів і
 * функцій значень вимірів доступу в SQL-одиницях, судження голів дозвільним
 * переліком (`docs/architecture/application-sql.md` «Голови»), виклики
 * згенерованих функцій, що пишуть, читання таблиць під RLS від імені власника,
 * викликачі задекларованих функцій і типові привілеї на функції.
 * `adoptedReaders` — обробники, що читають прийняту таблицю: факт того самого
 * судді голів, з якого контракт підписки бере запобіжник агента.
 */
export function checkLinks(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  project: Project,
  physical: PhysicalSnapshot,
  units: readonly VerbatimUnit[],
  parse: SqlParser,
  plpgsql: PlpgsqlParser,
  membershipFunctions: ReadonlySet<string>,
  rightsTables: ReadonlySet<string>,
  declared: readonly DeclaredFunction[],
  policies: PolicyFunctions
): { diagnostics: Diagnostic[]; adoptedReaders: ReadonlySet<string> } {
  const scope = headScope(
    objects,
    references,
    project,
    physical,
    units,
    membershipFunctions,
    parse,
    plpgsql
  )
  // Голова з діагностикою оболонки не судиться далі: друга діагностика на
  // одну причину була б шумом.
  const skip = new Set<string>()
  const heads = new Set([
    ...headFunctionIdentities(objects, project, units),
    ...policies.functions.map((f) => f.unit.identity),
  ])
  const shells = [
    ...checkMovementSources(objects, references),
    ...checkMovementQueries(
      objects,
      references,
      project,
      physical,
      units,
      parse,
      plpgsql,
      skip
    ),
    ...checkSetFunctions(objects, project, units, plpgsql, skip),
    ...checkSubscriptionHandlers(
      objects,
      project,
      physical,
      units,
      parse,
      plpgsql,
      skip
    ),
    ...checkDimensionFunctions(
      project,
      units,
      rightsTables,
      scope,
      plpgsql,
      skip
    ),
  ]
  const queries = queryHeads(project)
  const diagnostics = [
    ...shells,
    // Голова з діагностикою підпису чи оболонки (`skip`) не судиться далі.
    ...checkSessionTime(
      units.filter(
        (u) =>
          u.class === "function" &&
          queries.has(u.identity) &&
          !skip.has(u.identity)
      ),
      units,
      parse,
      plpgsql
    ),
    ...checkPolicyCurrentUser(units),
    ...checkHeads(objects, project, units, scope, skip),
    // Функція політики — корінь голови (спека декларацій функцій §5.8): її
    // оболонку налаштувань і тіло судить той самий суддя голів.
    ...checkPolicyFunctionHeads(policies.functions, scope),
    ...checkDomainChecks(units, scope),
    // У голові такий виклик — уже `call` судді голів: одна діагностика.
    ...checkGeneratedCalls(
      units.filter((u) => !heads.has(u.identity)),
      closedGenerated(objects, references, project, physical),
      parse,
      plpgsql
    ),
    ...checkDefinerReads(
      objects,
      project,
      physical,
      units,
      parse,
      plpgsql,
      declared,
      policies
    ),
    // Правила викликачів і типових привілеїв (спека декларацій функцій §5.1)
    // стоять поруч із `checkDefinerReads`: попередження Р30 задекларованої
    // функції має бути видно разом із її помилкою.
    ...checkDeclaredCallers(declared, units),
    ...checkDefaultPrivilegesExecute(units),
    ...checkRootCreatorSubscriptions(objects, references, project),
    ...checkInvitationSubscriptions(objects, references, project),
  ]
  return {
    diagnostics,
    adoptedReaders: adoptedReaders(objects, project, physical.tables, scope),
  }
}

/**
 * Підписка запису на довідник членства чи «Призначення ролей» виду з творцем
 * кореня (`docs/architecture/rights-administration.md` «Системні об'єкти
 * прав»): функція гранту вставляє туди рядки творця від імені власника, тож
 * SQL-обробник ішов би повз команду й бачив би рядок, якого команда не
 * перевіряла. Хук команди довідника бачить ту саму чернетку до запису. Подія
 * запису завжди має тригер `INSERT` (з `whenChanged` — окремий), а подія
 * видалення вставки не зачіпає.
 */
function checkRootCreatorSubscriptions(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  project: Project
): Diagnostic[] {
  const kinds = new Set(
    declarationsOf(objects, "role").flatMap((object) => {
      const level = roleLevel(object, references)
      return (object.data as Role).rootCreator && level?.level === "scope"
        ? [level.scopeKindId]
        : []
    })
  )
  if (kinds.size === 0) return []
  const targets = new Map<string, { name: string; scopeKind: string }>()
  for (const object of objects) {
    const scopeKindId = scopeKindOf(object, references)
    if (scopeKindId === undefined || !kinds.has(scopeKindId)) continue
    const writtenByGrant =
      isMembershipCatalog(object) ||
      KIND_REGISTRY[object.kind].rightsSystem?.(object.data) ===
        "roleAssignments"
    const kind = project.scopeKinds.find((k) => k.id === scopeKindId)
    if (writtenByGrant && object.id !== undefined && kind !== undefined) {
      targets.set(object.id, { name: object.name, scopeKind: kind.name })
    }
  }
  return subscriptionTargetDiagnostics(
    objects,
    references,
    targets,
    "INSERT",
    "rights.root-creator-subscription"
  )
}

/**
 * Підписка запису на довідник членства виду з запрошеннями (спека запрошень
 * §8): прийняття оновлює рядок учасника від імені власника, тож SQL-обробник
 * ішов би повз команду. `whenChanged` не звільняє: умова судить рядок після
 * тригерів `BEFORE`, і правило не вгадує, які колонки зміняться.
 */
function checkInvitationSubscriptions(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  project: Project
): Diagnostic[] {
  const kindNames = new Map(project.scopeKinds.map((k) => [k.id, k.name]))
  const targets = new Map(
    invitationKinds(objects, references, project).flatMap(
      ({ scopeKindId, membership }) => {
        const object = objects.find((o) => o.id === membership)
        const scopeKind = kindNames.get(scopeKindId)
        return object === undefined || scopeKind === undefined
          ? []
          : [[membership, { name: object.name, scopeKind }] as const]
      }
    )
  )
  // Прийняття — `UPDATE`, а не вставка, як у творця кореня.
  return subscriptionTargetDiagnostics(
    objects,
    references,
    targets,
    "UPDATE",
    "rights.invitation-subscription"
  )
}

/**
 * Діагностика на кожне джерело підписки, чий тригер спрацьовує на `statement`
 * на об'єкті з `targets` (id → ім'я джерела й вид скоупу): одне правило для
 * таблиць, які платформа пише від імені власника.
 */
function subscriptionTargetDiagnostics(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  targets: ReadonlyMap<string, { name: string; scopeKind: string }>,
  statement: "INSERT" | "UPDATE",
  code: "rights.root-creator-subscription" | "rights.invitation-subscription"
): Diagnostic[] {
  if (targets.size === 0) return []
  return objects.flatMap((object) => {
    const spec = KIND_REGISTRY[object.kind].subscription?.(object.data)
    if (
      spec === undefined ||
      !subscriptionStatements(spec.event).includes(statement)
    ) {
      return []
    }
    return spec.sources.flatMap((source) => {
      const id = references.find(
        (r) =>
          r.from.file === object.file &&
          r.from.pointer === source.pointer &&
          r.role === "eventSubscription.source"
      )?.to.id
      const target = id === undefined ? undefined : targets.get(id)
      return target === undefined
        ? []
        : [
            diagnostic(code, object.file, source.pointer, {
              source: target.name,
              scopeKind: target.scopeKind,
            }),
          ]
    })
  })
}

/**
 * Згенеровані функції схем застосунку, яких SQL застосунку не кличе
 * (`docs/architecture/application-sql.md` «Виклики функцій платформи»):
 * оболонка проведення, перерахунок підсумків, обгортки рухів, функції носіїв і
 * ефектів пишуть, а двійник віртуальної таблиці читає доданки замість чисел.
 * Функція членства лише читає; недійсне членство не генерується, а його помилку
 * вже названо.
 */
function closedGenerated(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  project: Project,
  physical: PhysicalSnapshot
): DerivedFunction[] {
  return derivedFunctions(
    objects,
    references,
    physical,
    movementWrapperName,
    project.scopeKinds,
    project.naming.attributeCase
  ).filter((fn) => fn.reads !== true && fn.membership !== true)
}

/**
 * Поточний користувач у `USING` і `WITH CHECK` дослівної політики — лише
 * некорельований підзапит `(select simetra.current_user_id())` (С9): голий
 * виклик рахується на кожен рядок, бо `SECURITY DEFINER` не інлайниться, а
 * підзапит без жодної іншої частини стає init plan і рахується раз на запит.
 * Лінтер провайдера цієї функції не знає, тож перевіряє платформа. Ім'я
 * порівнюється з деревом розбору: парсер уже звів неквотовані імена до
 * нижнього регістру, тож `SIMETRA.Current_User_Id()` і
 * `"simetra"."current_user_id"()` — той самий виклик, а `"Simetra"` — інша
 * схема. Лише одиниці з файлів: згенерованих політик ще немає (П3), а
 * генератор писатиме обгортку сам.
 */
function checkPolicyCurrentUser(units: readonly VerbatimUnit[]): Diagnostic[] {
  const found: Diagnostic[] = []
  for (const unit of units) {
    if (unit.class !== "policy") continue
    const policy = (unit.tree as { CreatePolicyStmt?: Record<string, unknown> })
      .CreatePolicyStmt
    if (policy === undefined) continue
    for (const [key, clause] of [
      ["qual", "USING"],
      ["with_check", "WITH CHECK"],
    ] as const) {
      if (hasBareCurrentUser(policy[key], new Set())) {
        found.push(
          diagnostic("sql.bare-current-user", unit.file, "", {
            policy: unit.identity,
            clause,
            line: unit.line,
          })
        )
      }
    }
  }
  return found
}

function isCurrentUserCall(node: unknown): boolean {
  const call = (node as { FuncCall?: { funcname?: unknown[] } } | null)
    ?.FuncCall
  const names = (call?.funcname ?? []).map(
    (n) => (n as { String?: { sval?: string } }).String?.sval
  )
  return (
    names.length === 2 &&
    names[0] === CURRENT_USER_FUNCTION.schema &&
    names[1] === CURRENT_USER_FUNCTION.name
  )
}

/**
 * Виклик у дозволеній обгортці: `EXPR_SUBLINK` форми С9 (спільний предикат
 * `selectOfCall`) над викликом поточного користувача. Повертає вузол виклику,
 * щоб обхід не вважав його голим.
 */
function wrappedCall(node: Record<string, unknown>): unknown {
  const sublink = node.SubLink as
    { subLinkType?: string; subselect?: { SelectStmt?: object } } | undefined
  if (sublink?.subLinkType !== "EXPR_SUBLINK") return undefined
  const select = sublink.subselect?.SelectStmt
  if (
    selectOfCall(select) !==
    qualifiedName(CURRENT_USER_FUNCTION.schema, CURRENT_USER_FUNCTION.name)
  ) {
    return undefined
  }
  const [target] = (select as { targetList: { ResTarget: { val: unknown } }[] })
    .targetList
  return target?.ResTarget.val
}

/**
 * Чи є в дереві виклик поточного користувача поза обгорткою. Обгорнутий
 * виклик запам'ятовується за вузлом, а обхід іде далі: решта дерева
 * перевіряється так само. Аргументів у виклику немає — функція їх не бере,
 * тож у коректному SQL перевіряти нічого.
 */
function hasBareCurrentUser(value: unknown, wrapped: Set<unknown>): boolean {
  if (Array.isArray(value)) {
    return value.some((item) => hasBareCurrentUser(item, wrapped))
  }
  if (typeof value !== "object" || value === null) return false
  if (isCurrentUserCall(value) && !wrapped.has(value)) return true
  const node = value as Record<string, unknown>
  const call = wrappedCall(node)
  if (call !== undefined) wrapped.add(call)
  return Object.values(node).some((child) => hasBareCurrentUser(child, wrapped))
}

/**
 * Блок рухів — рівно один `SelectStmt` (`WITH … SELECT` і `UNION ALL` теж
 * він), що лише читає: тіло обгортки — `LANGUAGE sql`, і довільний оператор
 * там виконувався б під час читання рухів. Тому й усередині `SELECT` заборонені
 * CTE, що змінюють дані, `SELECT … INTO` і блокування рядків (`FOR UPDATE`,
 * `FOR SHARE`). Без `ORDER BY` порядок рядків недетермінований, тому лише
 * попередження: запит лишається чинним.
 */
function checkMovementQueries(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  project: Project,
  physical: PhysicalSnapshot,
  units: readonly VerbatimUnit[],
  parse: SqlParser,
  plpgsql: PlpgsqlParser,
  skip: Set<string>
): Diagnostic[] {
  const found: Diagnostic[] = []
  const registers = lazy(() =>
    accumulationRegisterNames(objects, references, project, physical)
  )
  for (const object of objects) {
    for (const block of object.movementBlocks ?? []) {
      const parsed = parse(block.sql)
      const select =
        parsed.ok && parsed.statements.length === 1
          ? (parsed.statements[0]!.stmt as Record<string, unknown>)
          : undefined
      const stmt = select?.SelectStmt as { sortClause?: unknown[] } | undefined
      const effect = stmt === undefined ? undefined : sideEffectOf(stmt)
      if (effect !== undefined || stmt === undefined) {
        skip.add(blockHeadKey(block))
      }
      if (effect !== undefined) {
        found.push(
          diagnostic("posting.query-not-select", block.file, "", {
            line: block.line,
            detail: effect,
          })
        )
      } else if (stmt === undefined) {
        found.push(
          diagnostic("posting.query-not-select", block.file, "", {
            line: block.line,
            ...(parsed.ok
              ? {}
              : {
                  detail: `${parsed.message} (line ${block.line + 1 + lineOf(block.sql, parsed.offset)} of the file)`,
                }),
          })
        )
      } else {
        if ((stmt.sortClause ?? []).length === 0) {
          found.push(
            diagnostic("posting.query-order-missing", block.file, "", {
              line: block.line,
            })
          )
        }
        const read = registerRead(
          parsed.ok ? parsed.statements[0]!.stmt : undefined,
          registers(),
          units,
          parse,
          plpgsql
        )
        if (read !== undefined) {
          found.push(
            diagnostic("posting.movements-reads-register", block.file, "", {
              line: block.line,
              relation: read.name,
              register: read.register,
            })
          )
        }
      }
    }
  }
  return found
}

function lazy<T>(make: () => T): () => T {
  let value: T | undefined
  return () => (value ??= make())
}

/** Згенеровані імена регістрів накопичення: `схема.ім'я` → ім'я регістра. */
interface RegisterNames {
  relations: ReadonlyMap<string, string>
  functions: ReadonlyMap<string, string>
}

/**
 * Таблиці (рухів, підсумків, оборотів за місяць) і згенеровані функції
 * (віртуальні таблиці, перерахунок, код ключа) регістрів накопичення.
 * Регістр накопичення — за фактом реєстру видів (`additiveResources`), не за
 * іменем виду; регістр відомостей запит рухів читати може.
 */
function accumulationRegisterNames(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[],
  project: Project,
  physical: PhysicalSnapshot
): RegisterNames {
  const registers = objects.filter(
    (o) => KIND_REGISTRY[o.kind].registerKeys?.(o.data).additiveResources
  )
  const relations = new Map<string, string>()
  const functions = new Map<string, string>()
  for (const register of registers) {
    for (const table of physical.tables) {
      if (
        isObjectOrigin(table.origin) &&
        table.origin.objectId === register.id
      ) {
        relations.set(`${table.schema}.${table.name}`, register.name)
      }
    }
  }
  const byFile = new Map(registers.map((r) => [r.file, r.name]))
  for (const fn of derivedFunctions(
    objects,
    references,
    physical,
    movementWrapperName,
    project.scopeKinds,
    project.naming.attributeCase
  )) {
    const register = byFile.get(fn.file)
    if (register !== undefined)
      functions.set(`${fn.schema}.${fn.name}`, register)
  }
  return { relations, functions }
}

/**
 * Перше читання регістра накопичення запитом рухів: прямо або транзитивно
 * через код моделі — спільним обходом `queryReads`. Запит не читає регістрів, бо його
 * виконують один раз до замків ключів: інакше множина ключів залежала б від
 * незамкнених залишків (`docs/architecture/posting.md` «Привілейований шлях»).
 * Виклик судить кожне перевантаження імені, як і суддя голів (`heads.ts`).
 * Він же відмовляє викликові поза моделлю в самому запиті, а в тілі функції
 * такий виклик і непрочитаний текст відмовляє перелік операторів тіла
 * (`sql.function-body-statement`).
 */
function registerRead(
  tree: unknown,
  names: RegisterNames,
  units: readonly VerbatimUnit[],
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): { name: string; register: string } | undefined {
  const find = (set: ReadonlyMap<string, string>, ref: ReferencedName) => {
    for (const [name, register] of set) {
      // Некваліфіковане ім'я Postgres резолвить за `search_path`, якого
      // компілятор не знає: fail-closed за голим іменем.
      if (
        ref.schema === undefined
          ? name.split(".").at(-1) === ref.name
          : name === `${ref.schema}.${ref.name}`
      )
        return { name, register }
    }
    return undefined
  }
  if (tree === undefined) return undefined
  const { relations, calls } = queryReads(tree, units, parse, plpgsql)
  for (const [set, refs] of [
    [names.relations, relations],
    [names.functions, calls],
  ] as const)
    for (const ref of refs) {
      const hit = find(set, ref)
      if (hit !== undefined) return hit
    }
  return undefined
}

/** 0-базний рядок усередині тексту за індексом UTF-16. */
function lineOf(text: string, offset: number): number {
  return text.slice(0, offset).split("\n").length - 1
}

/**
 * Функція множини скоупу має бути в SQL-одиницях проєкту: як застосунок
 * визначає доступні значення, знає лише він. Підпис перевіряється за деревом
 * розбору, а не за текстом. Виняток — `setFunction: "membership"`: функцію
 * генерує компілятор з довідника членства виду, тож перевіряється лише
 * наявність такого довідника.
 */
function checkSetFunctions(
  objects: readonly ParsedObject[],
  project: Project,
  units: readonly VerbatimUnit[],
  plpgsql: PlpgsqlParser,
  skip: Set<string>
): Diagnostic[] {
  const found: Diagnostic[] = []
  project.scopeKinds.forEach((kind, index) => {
    const pointer = toPointer(["scopeKinds", index, "setFunction"])
    const declared = kind.setFunction
    if (declared === MEMBERSHIP_SET_FUNCTION) {
      const catalog = objects.some((object) => {
        const { membership, scope } = object.data as {
          membership?: unknown
          scope?: string
        }
        return membership !== undefined && scope === kind.name
      })
      if (!catalog) {
        found.push(
          diagnostic("scope.membership-missing", "project.meta.json", pointer, {
            kind: kind.name,
          })
        )
      }
      return
    }
    const schema = declared.schema ?? project.defaultSchema
    const name = declared.name
    const fn = nullaryFunction(units, schema, name, {
      type: "uuid",
      setof: true,
    })
    const before = found.length
    if (fn === undefined) {
      found.push(
        diagnostic("scope.set-function-missing", "project.meta.json", pointer, {
          function: `${schema}.${name}`,
        })
      )
      return
    }
    const problem = typeof fn === "string" ? fn : volatilityProblem(fn)
    const reason =
      problem !== undefined || typeof fn === "string"
        ? undefined
        : setFunctionClosedProblem(fn, units, schema, name, plpgsql)
    if (reason !== undefined) {
      found.push(
        diagnostic(
          "scope.set-function-signature",
          "project.meta.json",
          pointer,
          { function: `${schema}.${name}`, reason }
        )
      )
    } else if (problem !== undefined) {
      found.push(
        diagnostic(
          "scope.set-function-signature",
          "project.meta.json",
          pointer,
          {
            function: `${schema}.${name}`,
            problem,
          }
        )
      )
    }
    if (found.length > before) skip.add(functionIdentity(schema, name, []))
  })
  return found
}

/**
 * Обробник підписки — функція без аргументів з `RETURNS trigger` у закритій
 * оболонці (спека промоції §9.3–§9.4) будь-де в `.sql` проєкту; тригер на неї
 * генерує `compiler/subscription-units.ts`. Як і функція множини, підпис
 * читається з дерева розбору, а не з тексту.
 */
function checkSubscriptionHandlers(
  objects: readonly ParsedObject[],
  project: Project,
  physical: PhysicalSnapshot,
  units: readonly VerbatimUnit[],
  parse: SqlParser,
  plpgsql: PlpgsqlParser,
  skip: Set<string>
): Diagnostic[] {
  const found: Diagnostic[] = []
  for (const object of objects) {
    const spec = KIND_REGISTRY[object.kind].subscription?.(object.data)
    if (spec === undefined) continue
    const schema = spec.handler.schema ?? project.defaultSchema
    const { name } = spec.handler
    const fn = `${schema}.${name}`
    const identity = functionIdentity(schema, name, [])
    const handler = nullaryFunction(units, schema, name, {
      type: "trigger",
      setof: false,
    })
    if (handler === undefined) {
      skip.add(identity)
      found.push(
        diagnostic("subscription.handler-missing", object.file, "/handler", {
          function: fn,
        })
      )
    } else if (typeof handler === "string") {
      skip.add(identity)
      found.push(
        diagnostic("subscription.handler-signature", object.file, "/handler", {
          function: fn,
          problem: handler,
        })
      )
    } else {
      // Обробник не буває боргом (спека промоції §9.4): оболонка перевіряється
      // тут, хоч би де лежав файл, — у спільному `sql/` теж.
      const unit = units.find((u) => u.identity === identity)
      const problem =
        unit === undefined
          ? undefined
          : closedShellProblem(
              { tree: unit.tree as Node, sql: unit.sql },
              plpgsql
            )
      if (problem !== undefined) {
        skip.add(identity)
        found.push(
          diagnostic(
            "subscription.handler-not-closed",
            object.file,
            "/handler",
            { function: fn, problem }
          )
        )
      } else if (unit !== undefined) {
        const mechanics = beforeWriteMechanics(spec, objects, project, physical)
        const carriers = beforeWriteCarriers(spec, objects, physical)
        const recordKey = beforeWriteRecordKey(spec, objects, project, physical)
        const scope = beforeWriteScope(spec, objects, project, physical)
        // Рядок таблиці провайдера тригери платформи переносять у
        // «Користувачі» (`docs/architecture/application-sql.md` «Голови»), тож
        // `RETURN OLD` чи копія запису змінили б таблицю виду повз команду й
        // без механіки в джерела.
        const provider =
          spec.event === "beforeWrite" &&
          spec.sources.some((source) => "providerTable" in source)
        const parsed =
          mechanics.size === 0 &&
          carriers.copies.size === 0 &&
          recordKey.size === 0 &&
          scope.size === 0 &&
          !provider
            ? undefined
            : plpgsql(unit.sql)
        if (parsed?.ok === true && parsed.fn !== undefined) {
          const forbidden = new Set([
            ...mechanics,
            ...carriers.assigned,
            ...recordKey,
            ...scope,
          ])
          for (const { problem, column } of assignmentProblems(
            parsed.fn,
            forbidden,
            parse
          )) {
            if (column !== undefined && carriers.assigned.has(column)) {
              found.push(
                diagnostic(
                  "subscription.handler-assigns-carrier",
                  object.file,
                  "/handler",
                  { column }
                )
              )
              continue
            }
            // Підміна рядка колонки не має, тож її називає перша непорожня
            // множина: без механіки в джерелах вона ламає лише ключ запису
            // чи скоуп.
            const hit = (columns: ReadonlySet<string>) =>
              column === undefined ? columns.size > 0 : columns.has(column)
            found.push(
              diagnostic(
                hit(mechanics)
                  ? "subscription.handler-assigns-mechanics"
                  : hit(recordKey)
                    ? "subscription.handler-assigns-record-key"
                    : hit(scope)
                      ? "subscription.handler-assigns-scope"
                      : "subscription.handler-assigns-mechanics",
                object.file,
                "/handler",
                { function: fn, problem }
              )
            )
          }
          for (const column of copyReads(parsed.fn, carriers.copies, parse)) {
            found.push(
              diagnostic(
                "subscription.handler-reads-carrier",
                object.file,
                "/handler",
                { column }
              )
            )
          }
        }
      }
    }
  }
  return found
}

/**
 * Фізичні імена колонок механіки й переходів джерел підписки `beforeWrite`
 * (спека промоції §9.3, `docs/architecture/write-core.md` «Авторство й порядок
 * `BEFORE`-тригерів»); порожньо для іншої події. Результат `AFTER`-обробника
 * Postgres ігнорує, а `beforeDelete` не має `NEW`, тож зламати механіку може
 * лише `beforeWrite`. Колонки — з реєстру виду, як і в самої механіки: таблиця
 * провайдера й `CustomTable` їх не мають, хоч би як звалися їхні колонки.
 */
function beforeWriteMechanics(
  spec: SubscriptionSpec,
  objects: readonly ParsedObject[],
  project: Project,
  physical: PhysicalSnapshot
): ReadonlySet<string> {
  if (spec.event !== "beforeWrite") return new Set()
  const style = project.naming.attributeCase
  // Авторство — механіка (`docs/architecture/write-core.md` «Авторство й
  // порядок `BEFORE`-тригерів»): під командою його примушує тригер авторства,
  // тож присвоєння в обробнику або губилося б, або підмінило б автора поза
  // командою.
  const standard = nonContentStandardNames(style)
  const names = new Set<string>()
  for (const source of spec.sources) {
    if (!("ref" in source)) continue
    const target = objects.find(
      (o) =>
        objectKey(o.kind, o.name) ===
        objectKey(source.ref.kind, source.ref.name)
    )
    if (target === undefined) continue
    const kind = KIND_REGISTRY[target.kind]
    // Колонки факту ролі «мови» (Р-B2-12): BEFORE-тригери йдуть за іменем, тож
    // обробник після тригера стану обійшов би матрицю переходів.
    const fixed = kind.languagesCatalog?.(target.data)
      ? new Set([
          ...(kind.fixedColumns?.(target.data)?.insert ?? []),
          ...(kind.fixedColumns?.(target.data)?.update ?? []),
          kind.languageState?.(target.data)?.stateColumn,
        ])
      : undefined
    // Колонки переходів пише лише дія-перехід. Грант роль команд тримає, а
    // присвоєння в тригері — ні, і тригер ефектів на `INSERT` звіряє лише самі
    // колонки переходів, без решти їхніх шапок (`posted_at`).
    // Набір — той самий, що й у гранту `INSERT`: лише наявні колонки таблиці.
    const table = mainTableIn(physical.tables, target.id ?? "")
    if (table !== undefined) {
      for (const name of transitionWrittenOf(target, table, style)) {
        names.add(name.toLowerCase())
      }
    }
    for (const def of kind.standardColumns(target.data, undefined)) {
      if (
        standard.has(standardLogicalName(def, style)) ||
        fixed?.has(def.logicalName)
      ) {
        names.add(def.physicalName.toLowerCase())
      }
    }
  }
  return names
}

/**
 * Колонки ключа запису (скоуп, виміри, період) незалежних регістрів серед
 * джерел підписки `beforeWrite`. Тригера ефектів регістр не має, тож ключ
 * тримає лише колонковий грант, а Postgres звіряє його зі списком `SET`, а не з
 * присвоєнням тригера: звичайна зміна поля перенесла б запис на інший ключ.
 */
function beforeWriteRecordKey(
  spec: SubscriptionSpec,
  objects: readonly ParsedObject[],
  project: Project,
  physical: PhysicalSnapshot
): ReadonlySet<string> {
  const names = new Set<string>()
  if (spec.event !== "beforeWrite") return names
  for (const source of spec.sources) {
    if (!("ref" in source)) continue
    const target = objects.find(
      (o) =>
        objectKey(o.kind, o.name) ===
        objectKey(source.ref.kind, source.ref.name)
    )
    if (target === undefined) continue
    const kernel = KIND_REGISTRY[target.kind].commandKernel?.(target.data)
    const table = mainTableIn(physical.tables, target.id ?? "")
    if (kernel !== "recordSet" || table === undefined) continue
    const { key } = recordColumnsOf(target, table, project.naming.attributeCase)
    for (const column of key) names.add(column.name.toLowerCase())
  }
  return names
}

/**
 * Носії скоупу джерел підписки `beforeWrite` (`docs/architecture/scope.md`
 * «Носій скоупу»): скоуп рядка називає команда, у кореня — його ключ. Прийняту
 * таблицю пише SQL застосунку, а не команда, тож правило її не стосується.
 * Регістр з реєстратором джерелом бути не може (`subscription.source-movements`).
 */
function beforeWriteScope(
  spec: SubscriptionSpec,
  objects: readonly ParsedObject[],
  project: Project,
  physical: PhysicalSnapshot
): ReadonlySet<string> {
  const names = new Set<string>()
  if (spec.event !== "beforeWrite") return names
  // Глобальний корінь («Користувачі») лишається без скоупу, тож походження його
  // ключа скоупу не називає — називає вид скоупу.
  const roots = new Set(
    project.scopeKinds.flatMap(({ root }) =>
      "object" in root ? [objectKey(root.object.kind, root.object.name)] : []
    )
  )
  for (const source of spec.sources) {
    if (!("ref" in source)) continue
    const key = objectKey(source.ref.kind, source.ref.name)
    const target = objects.find((o) => objectKey(o.kind, o.name) === key)
    if (target === undefined) continue
    // `undefined` — регістр приймає рухи документа, тобто джерелом не буває
    if (registerTargetError(target) === undefined) continue
    if (KIND_REGISTRY[target.kind].declared) continue
    const table = mainTableIn(physical.tables, target.id ?? "")
    if (roots.has(key)) {
      for (const name of table?.primaryKey?.columns ?? []) {
        names.add(name.toLowerCase())
      }
    }
    for (const { name, origin } of table?.columns ?? []) {
      if (origin.scopeKindId !== undefined) names.add(name.toLowerCase())
    }
  }
  return names
}

/**
 * Колонки носіїв прав на основних таблицях джерел підписки `beforeWrite`
 * (`docs/architecture/rights.md` «Копії носіїв»): `copies` — копії носіїв,
 * `assigned` — копії й колонки першого кроку шляху, з яких тригер носіїв їх
 * виводить. Порядок `BEFORE`-тригерів задають імена, тож обробник, що спрацював
 * після тригера носіїв, присвоєнням копії чи кроку розійшовся б із джерелом, а
 * копії в `NEW` до тригера носіїв на `INSERT` — значення запиту, а не виведені.
 * Підписок на таблицях ТЧ не буває, тож лише основна таблиця; `AFTER` не змінює
 * рядка, і обмеження його не стосується.
 */
function beforeWriteCarriers(
  spec: SubscriptionSpec,
  objects: readonly ParsedObject[],
  physical: PhysicalSnapshot
): { copies: ReadonlySet<string>; assigned: ReadonlySet<string> } {
  const copies = new Set<string>()
  const assigned = new Set<string>()
  if (spec.event !== "beforeWrite") return { copies, assigned }
  for (const source of spec.sources) {
    if (!("ref" in source)) continue
    const target = objects.find(
      (o) =>
        objectKey(o.kind, o.name) ===
        objectKey(source.ref.kind, source.ref.name)
    )
    const table = physical.tables.find(
      (t) =>
        target?.id !== undefined &&
        isObjectOrigin(t.origin) &&
        t.origin.objectId === target.id &&
        t.origin.tabularSectionId === undefined &&
        t.origin.part === undefined
    )
    for (const column of table?.columns ?? []) {
      const copyOf = column.origin.copyOf
      if (copyOf === undefined) continue
      copies.add(column.name.toLowerCase())
      assigned.add(column.name.toLowerCase())
      assigned.add(copyOf.through.toLowerCase())
    }
  }
  return { copies, assigned }
}

/**
 * Пряме читання копії `NEW.<копія>` у будь-якому виразі обробника
 * (`docs/architecture/rights.md` «Копії носіїв»). Запис цілком
 * (`to_jsonb(NEW)`, `NEW.*`, `NEW` аргументом) — звичайний патерн журналу, тож
 * дозволений. Ціль присвоєння — не читання: її судить перевірка присвоєнь.
 * Динамічний SQL сюди не доходить: його відкидає закрита оболонка. Нерозбірний
 * вираз — теж: розбір тіла оболонки вже пройшов.
 */
function copyReads(
  fn: PlpgsqlFunction,
  copies: ReadonlySet<string>,
  parse: SqlParser
): string[] {
  if (copies.size === 0) return []
  const read = new Set<string>()
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    if (typeof value !== "object" || value === null) return
    const node = value as Record<string, unknown>
    const ref = node.ColumnRef as
      { fields?: { String?: { sval?: string } }[] } | undefined
    const fields = (ref?.fields ?? []).map((f) => f.String?.sval?.toLowerCase())
    const [record, column] = fields
    if (
      fields.length === 2 &&
      record === "new" &&
      column !== undefined &&
      copies.has(column)
    ) {
      read.add(column)
    }
    for (const inner of Object.values(node)) visit(inner)
  }
  for (const tree of plpgsqlExpressionTrees(fn, parse)) visit(tree)
  return [...read]
}

/**
 * Чим обробник ламає механіку чи носії: запис у `NEW` цілком (`NEW :=`,
 * `SELECT … INTO NEW`) чи в заборонену колонку (`column`), або `RETURN` не
 * `NEW` і не `NULL`. Рядок, що
 * його повертає пізніший `BEFORE`-тригер, і є рядком для запису, тож `RETURN
 * OLD` чи копія запису затерли б версію й дату, які поставила механіка.
 *
 * Спосіб зібрати `NEW`, якого дерево не показує, — відмова, а не пропуск:
 * змінна чи псевдонім з ім'ям `new` затіняє запис тригера (тоді `RETURN new`
 * повертає інше), а `CALL` з `NEW` аргументом пише в нього через `INOUT`
 * без цілі в дереві.
 */
function assignmentProblems(
  fn: PlpgsqlFunction,
  forbidden: ReadonlySet<string>,
  parse: SqlParser
): { problem: string; column?: string }[] {
  const problems: { problem: string; column?: string }[] = []
  // Запис тригера `new` є в списку змінних завжди; другий — уже затінення.
  const shadows =
    fn.variables.filter((v) => v.name.toLowerCase() === "new").length -
    1 +
    fn.aliases.filter((a) => a.toLowerCase() === "new").length
  if (shadows > 0) problems.push({ problem: "declares a variable named NEW" })
  for (const statement of fn.statements) {
    if (statement.type === "declare") continue
    for (const name of statement.target?.variable.split(", ") ?? []) {
      const [record, column, ...rest] = name.toLowerCase().split(".")
      if (
        record === "new" &&
        rest.length === 0 &&
        (column === undefined || forbidden.has(column))
      ) {
        problems.push({
          problem: name.toLowerCase(),
          ...(column === undefined ? {} : { column }),
        })
      }
    }
    if (statement.type === "call") {
      for (const e of statement.expressions) {
        const passed = callPassesNew(e.query, forbidden, fn.aliases, parse)
        if (passed !== undefined) problems.push({ problem: e.query, ...passed })
      }
    }
    if (statement.type !== "return") continue
    const { returns } = statement
    const allowed =
      returns !== undefined &&
      ("null" in returns || returns.variable.toLowerCase() === "new")
    // `RETURN;` без виразу не повертає ні запису, ні копії.
    if (!allowed && statement.expressions.length > 0) {
      problems.push({
        problem: `RETURN ${statement.expressions.map((e) => e.query).join(" ")}`,
      })
    }
  }
  return problems
}

/**
 * Чи може обробник `beforeWrite` змінити колонки `columns` рядка
 * (`docs/architecture/write-core.md` «Ієрархія»): той самий аналіз присвоєнь,
 * що й діагностика механіки, з будь-якою проблемою як «присвоює» — `NEW :=` чи
 * `RETURN` іншого запису теж підміняють колонку. Нерозбірне тіло — теж
 * «присвоює» (fail-closed): ядро тоді бере замок ієрархії завжди, а не
 * пропускає гонку. `sql` — `CREATE FUNCTION` обробника, `columns` — фізичні
 * імена в нижньому регістрі.
 */
export function handlerAssigns(
  sql: string,
  columns: ReadonlySet<string>,
  parse: SqlParser,
  plpgsql: PlpgsqlParser
): boolean {
  const parsed = plpgsql(sql)
  if (!parsed.ok || parsed.fn === undefined) return true
  return assignmentProblems(parsed.fn, columns, parse).length > 0
}

/**
 * `CALL` згадує `NEW` чи псевдонім будь-де в аргументах. Параметр `INOUT` пише
 * в аргумент-змінну без цілі в дереві, а дістатися `NEW` можна й через
 * псевдонім (`r.version`), і через мітку функції (`f.new.version`): ціль
 * псевдоніма дерево не зберігає, тож підозрілий кожен. Дозволено лише пряме
 * `new.<незаборонена колонка>`; пряма заборонена дає свою `column`. Вкладене
 * теж рахується — суворіше, зате без розбору сигнатури процедури;
 * нерозбірний текст — теж відмова. `undefined` — виклик нічого не пише.
 */
function callPassesNew(
  query: string,
  forbidden: ReadonlySet<string>,
  aliases: readonly string[],
  parse: SqlParser
): { column?: string } | undefined {
  const parsed = parse(query)
  if (!parsed.ok) return {}
  const suspect = new Set(["new", ...aliases.map((a) => a.toLowerCase())])
  const visit = (value: unknown): { column?: string } | undefined => {
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = visit(item)
        if (found !== undefined) return found
      }
      return undefined
    }
    if (typeof value !== "object" || value === null) return undefined
    const node = value as Record<string, unknown>
    const ref = node.ColumnRef as
      { fields?: { String?: { sval?: string } }[] } | undefined
    if (ref !== undefined) {
      // `*` (`A_Star`) імені не має: `NEW.*` упізнає перше поле.
      const fields = (ref.fields ?? []).map((f) =>
        f.String?.sval === undefined ? undefined : f.String.sval.toLowerCase()
      )
      if (fields.some((f) => f !== undefined && suspect.has(f))) {
        const [record, column] = fields
        const direct =
          fields.length === 2 &&
          record === "new" &&
          column !== undefined &&
          !suspect.has(column)
        if (!direct) return {}
        if (forbidden.has(column)) return { column }
      }
    }
    return visit(Object.values(node))
  }
  return visit(parsed.statements.map((s) => s.stmt))
}

/**
 * Кожен оголошений регістр документа має рівно одне джерело рухів: рухи
 * конструктора або один блок запиту. Два джерела чи блок для неоголошеного
 * регістра — помилка, а не тихий вибір одного: інакше обгортка проведення
 * писала б не те, що прочитає автор.
 */
function checkMovementSources(
  objects: readonly ParsedObject[],
  references: readonly ResolvedReference[]
): Diagnostic[] {
  const found: Diagnostic[] = []
  const byKey = new Map(objects.map((o) => [objectKey(o.kind, o.name), o]))
  const blocksByDocument = new Map<string, ResolvedReference[]>()
  for (const reference of references) {
    if (reference.role !== "posting.movementsBlock") continue
    const list = blocksByDocument.get(reference.from.objectId) ?? []
    list.push(reference)
    blocksByDocument.set(reference.from.objectId, list)
  }

  for (const object of objects) {
    const data = object.data as {
      registerMovements?: MetadataRef[]
      posting?: { movements: MovementDecl[] }
    }
    const blocks = blocksByDocument.get(object.id ?? "") ?? []
    const declaredIds = new Set<string>()

    ;(data.registerMovements ?? []).forEach((ref, index) => {
      const register = byKey.get(objectKey(ref.kind, ref.name))
      // Неіснуючий, не регістр чи незалежний регістр — це вже помилка стадій
      // 2 і 4; вимагати від нього джерело рухів — друга діагностика на одну причину.
      if (
        register === undefined ||
        registerTargetError(register) !== undefined
      ) {
        return
      }
      if (register.id !== undefined) declaredIds.add(register.id)

      const constructorCount = (data.posting?.movements ?? []).filter(
        (m) =>
          objectKey(m.register.kind, m.register.name) ===
          objectKey(ref.kind, ref.name)
      ).length
      const blockCount = blocks.filter((b) => b.to.id === register.id).length
      const pointer = toPointer(["registerMovements", index])
      if (constructorCount + blockCount === 0) {
        found.push(
          diagnostic("posting.source-missing", object.file, pointer, {
            name: register.name,
          })
        )
      } else if (blockCount > 1 || (blockCount === 1 && constructorCount > 0)) {
        found.push(
          diagnostic("posting.source-ambiguous", object.file, pointer, {
            name: register.name,
            sources:
              constructorCount > 0
                ? "constructor movements and a query block"
                : "several query blocks",
          })
        )
      }
    })

    for (const block of blocks) {
      if (declaredIds.has(block.to.id)) continue
      const target = objects.find((o) => o.id === block.to.id)
      found.push(
        diagnostic(
          "posting.register-undeclared",
          block.from.file,
          block.from.pointer,
          {
            name: target?.name ?? "",
            line: block.line ?? 0,
          }
        )
      )
    }
  }
  return found
}
