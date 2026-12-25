import {
  MEMBERSHIP_SET_FUNCTION,
  makeObjectName,
  quoteIdent,
  isObjectOrigin,
  type GrantPurpose,
  type PhysicalSnapshot,
  type PhysicalTable,
  type Project,
  type ScopeKind,
} from "simetra/model"
import { qualified, type QualifiedName } from "./contracts"
import { compareStrings } from "./diagnostics"
import { dollarTag } from "./movement-functions"
import {
  CURRENT_PIN,
  CURRENT_USER_FUNCTION,
  VERBATIM_SCOPE_SET_FUNCTION,
} from "./platform/names"
import { executeGrants } from "./sql/execute-grants"
import type { SqlParser } from "./sql/parse"
import { generatedUnit, type SqlUnit } from "./sql/units"
import {
  SNAPSHOT_TABLES,
  dispatcherFunction,
  snapshotDispatcher,
} from "./rights/actor-snapshot"
import type { ScopeSetFunction } from "./rights/functions"
import type { ParsedObject } from "./stages/files"
import { keyColumnOf, membershipUserOf, sqlLiteral } from "./stages/model"

/**
 * Поточний користувач у згенерованому SQL — лише некорельований підзапит
 * (спека користувачів С9): планувальник обчислює його раз на запит, а не на
 * рядок.
 */
export const CURRENT_USER = `(SELECT ${quoteIdent(CURRENT_USER_FUNCTION.schema)}.${quoteIdent(CURRENT_USER_FUNCTION.name)}())`

/**
 * Умова закріплення скоупу над значенням скоупу `scope` (Р-F1-1, Р-F1-4):
 * без claim `pin` — усе, з ним — лише значення закріплення. Перетин, а не
 * підстановка: закріплення за чужим скоупом нічого не додає. Читач — лише
 * некорельований підзапит (`CURRENT_PIN`), тож план рахує його раз на запит.
 */
export function withinPin(scope: string): string {
  return `(${CURRENT_PIN} IS NULL OR ${scope} = ${CURRENT_PIN})`
}

/** Мітки імен функцій членства — алгоритм імен Postgres від таблиці довідника. */
const MY_MEMBER_LABEL = "my_member"
const MEMBER_SCOPES_LABEL = "member_scopes"

/**
 * Ролі, яким відкрито виконання функцій членства (спека користувачів §8):
 * анонімна отримує помилку доступу. Роль команд читає членство у функціях прав
 * і командах (`docs/architecture/rights.md` «Функції прав»).
 */
const MEMBER_ROLES: readonly GrantPurpose[] = ["user", "command"]

/**
 * Імена функцій членства — спільні для генератора, контракту й перевірки
 * колізій стадії 4.
 */
export function membershipFunctionNames(table: PhysicalTable): {
  myMember: QualifiedName
  memberScopes: QualifiedName
} {
  const name = (label: string) => ({
    schema: table.schema,
    name: makeObjectName(table.name, undefined, label),
  })
  return {
    myMember: name(MY_MEMBER_LABEL),
    memberScopes: name(MEMBER_SCOPES_LABEL),
  }
}

/** Вид скоупу обирає функцію множини, згенеровану з членства. */
export function choosesMembership(kind: ScopeKind): boolean {
  return kind.setFunction === MEMBERSHIP_SET_FUNCTION
}

/** Резолвлене членство довідника: таблиця, колонки й імена функцій. */
export interface Membership {
  object: ParsedObject
  scopeKind: ScopeKind
  table: PhysicalTable
  keyColumn: string
  scopeColumn: string
  userColumn: string
  myMember: QualifiedName
  /** Лише коли вид скоупу обирає `setFunction: "membership"`. */
  setFunction?: QualifiedName
}

/**
 * Довідники членства моделі (спека користувачів §8). Викликається лише на
 * моделі без помилок: стадія 4 гарантує скоуплений довідник із власною
 * скоуп-колонкою й скалярним посиланням на «Користувачі», тож відсутність
 * таблиці чи колонки — дефект компілятора.
 */
export function membershipsOf(
  objects: readonly ParsedObject[],
  physical: PhysicalSnapshot,
  project: Pick<Project, "scopeKinds">
): Membership[] {
  return objects
    .flatMap((object): Membership[] => {
      const user = membershipUserOf(object)
      if (user === undefined) return []
      const { scope } = object.data as { scope?: string }
      const scopeKind = must(
        project.scopeKinds.find((kind) => kind.name === scope),
        `scope kind of ${object.name}`
      )
      const table = must(
        physical.tables.find(
          (t) =>
            isObjectOrigin(t.origin) &&
            t.origin.objectId === object.id &&
            t.origin.tabularSectionId === undefined &&
            t.origin.part === undefined
        ),
        `table of ${object.name}`
      )
      const column = (
        match: (c: PhysicalTable["columns"][number]) => boolean
      ) => must(table.columns.find(match), `column of ${object.name}`).name
      const names = membershipFunctionNames(table)
      return [
        {
          object,
          scopeKind,
          table,
          keyColumn: must(keyColumnOf(object), `key of ${object.name}`),
          scopeColumn: column((c) => c.origin.scopeKindId === scopeKind.id),
          userColumn: column((c) => c.origin.elementId === user.id),
          myMember: names.myMember,
          ...(choosesMembership(scopeKind)
            ? { setFunction: names.memberScopes }
            : {}),
        },
      ]
    })
    .sort((a, b) => compareStrings(a.object.id ?? "", b.object.id ?? ""))
}

/**
 * Функції членства й їхні гранти (спека користувачів §8) — згенеровані
 * одиниці без файлу, як обгортки рухів. Обидві функції — `LANGUAGE sql
 * STABLE SECURITY DEFINER SET search_path = ''`: функцію множини викликає
 * політика RLS над таблицею з RLS, тож виклик від імені запиту зациклив би
 * політику, а порожній `search_path` не лишає простору для підміни імен.
 * Виконання — лише ролям `MEMBER_ROLES`: дефолт Postgres дає його `PUBLIC`, а
 * провайдер — своїм ролям типовими привілеями схеми (`executeGrants`).
 * Зі знімком актора (`snapshot`, `docs/architecture/rights-administration.md`
 * «Знімок прав актора») обидві функції читають мої скоупи знімка транзакції,
 * коли його знято, — факт `scopes`.
 */
export function buildMembershipFunctions(
  objects: readonly ParsedObject[],
  physical: PhysicalSnapshot,
  project: Project,
  parse: SqlParser,
  snapshot: boolean,
  scopeSetFunctions: readonly ScopeSetFunction[]
): SqlUnit[] {
  const units: SqlUnit[] = []
  for (const membership of membershipsOf(objects, physical, project)) {
    const owned = (sql: string, schema: string): SqlUnit => ({
      ...generatedUnit(sql, schema, parse),
      ownerObjectId: membership.object.id ?? "",
      module: project.name,
      generator: "membership",
    })
    const functions = [
      {
        fn: membership.myMember,
        signature: `${qualified(membership.myMember)}(uuid)`,
        sql: myMemberFunction(membership, snapshot),
      },
      ...(membership.setFunction === undefined
        ? []
        : [
            {
              fn: membership.setFunction,
              signature: `${qualified(membership.setFunction)}()`,
              sql: memberScopesFunction(
                membership,
                membership.setFunction,
                snapshot
              ),
            },
          ]),
    ]
    for (const { fn, signature, sql } of functions) {
      units.push(
        owned(sql, fn.schema),
        ...executeGrants(signature, MEMBER_ROLES).map((grant) =>
          owned(grant, fn.schema)
        )
      )
    }
  }
  // Без знімка функцій прав може не бути зовсім (жодної `Role`), а межа
  // дослівного виду й SQL застосунку (Р-F1-10) кличуть обгортку завжди: її дає
  // цей генератор у кожному проєкті з видами скоупу, і без дослівного виду —
  // з порожньою множиною (`docs/architecture/rights.md` «Політики читання»), а
  // не відсутньою функцією на застосуванні. Одиниця без власника — вона спільна
  // для всіх видів.
  if (!snapshot && project.scopeKinds.length > 0) {
    const fn = VERBATIM_SCOPE_SET_FUNCTION
    const ownerless = (sql: string): SqlUnit => ({
      ...generatedUnit(sql, fn.schema, parse),
      module: project.name,
      generator: "membership",
    })
    units.push(
      ownerless(
        closedFunction(
          `${qualified(fn)}(p_scope_kind uuid)`,
          "SETOF uuid",
          verbatimScopeSetBody(fn, scopeSetFunctions)
        )
      ),
      ...executeGrants(`${qualified(fn)}(uuid)`, MEMBER_ROLES).map(ownerless)
    )
  }
  return units.sort((a, b) => compareStrings(a.identity, b.identity))
}

/**
 * Множина дослівних функцій видів під умовою виду `p_scope_kind` функції `fn`
 * і закріпленням (Р-F1-3): одне тіло для закритої обгортки й живого факту
 * `scopeSets` (`rights_scope_set_live`), з якого пишеться знімок. Дослівна
 * функція знає лише поточного користувача, тож варіанта `_of` немає. `NULL` з
 * функції застосунку — не скоуп: межі він нічого не відкриває, а знімок прав
 * клієнта з ним не проходить свою схему. Відсіяно тут, тож і для всіх читачів.
 */
export function verbatimScopeSetBody(
  fn: QualifiedName,
  functions: readonly ScopeSetFunction[]
): string {
  if (functions.length === 0) return "SELECT NULL::uuid WHERE false"
  return functions
    .map((set) =>
      [
        `SELECT f.value`,
        `FROM ${qualified(set.fn)}() AS f(value)`,
        `WHERE ${quoteIdent(fn.name)}.p_scope_kind = ${sqlLiteral(set.scopeKindId)}::uuid`,
        `  AND f.value IS NOT NULL`,
        `  AND ${withinPin("f.value")}`,
      ].join("\n")
    )
    .join("\nUNION ALL\n")
}

/**
 * «Мій учасник у скоупі»: ключ рядка членства поточного користувача. Шукає
 * лише за непорожнім користувачем — запрошення без облікового запису нічиїм
 * учасником не є. Параметр кваліфіковано іменем функції: колонка з тим самим
 * іменем у тілі SQL-функції перемогла б параметр.
 */
function myMemberFunction(membership: Membership, snapshot: boolean): string {
  const { myMember } = membership
  const user = `m.${quoteIdent(membership.userColumn)}`
  const scope = `${quoteIdent(myMember.name)}.p_scope`
  const live = [
    `SELECT m.${quoteIdent(membership.keyColumn)}`,
    `FROM ${qualified(membership.table)} m`,
    `WHERE m.${quoteIdent(membership.scopeColumn)} = ${scope}`,
    `  AND ${user} IS NOT NULL`,
    `  AND ${user} = ${CURRENT_USER}`,
    `  AND ${withinPin(`m.${quoteIdent(membership.scopeColumn)}`)}`,
  ].join("\n")
  const signature = `${qualified(myMember)}(p_scope uuid)`
  // Під знімком — диспетчер гілок (`docs/architecture/rights.md`
  // «Функції прав»): SQL-функцію з двома гілками Postgres планував би на кожен
  // виклик цілою.
  return snapshot
    ? dispatcherFunction(
        signature,
        "uuid",
        snapshotDispatcher(
          "scopes",
          `${catalogScopes(membership, "s.member")}\n  AND s.scope = ${scope}`,
          live,
          true
        )
      )
    : closedFunction(signature, "uuid", live)
}

/**
 * Рядки моїх скоупів знімка з довідника членства виду
 * (`docs/architecture/rights-administration.md` «Знімок прав актора»): лише
 * рядки довідника — функції членства не бачать прийнятих джерел. Довідник
 * членства один на вид, тож вид рядка називає й довідник.
 */
function catalogScopes(membership: Membership, column: string): string {
  return [
    `SELECT ${column}`,
    `FROM ${qualified(SNAPSHOT_TABLES.scopes)} s`,
    `WHERE s.xid = txid_current_if_assigned()`,
    `  AND s.catalog`,
    `  AND s.scope_kind_id = '${must(membership.scopeKind.id, "scope kind id")}'::uuid`,
  ].join("\n")
}

/** Функція множини виду скоупу: значення скоупу, де поточний користувач — учасник. */
function memberScopesFunction(
  membership: Membership,
  fn: QualifiedName,
  snapshot: boolean
): string {
  // Закріплення — лише в живій гілці поточного користувача: спільне тіло
  // бере й `rights_scope_set_of`, а чужі множини не закріплюються (Р-F1-5).
  const live = `${memberScopesBody(membership, CURRENT_USER)}\n  AND ${withinPin(`m.${quoteIdent(membership.scopeColumn)}`)}`
  const signature = `${qualified(fn)}()`
  return snapshot
    ? dispatcherFunction(
        signature,
        "SETOF uuid",
        snapshotDispatcher("scopes", catalogScopes(membership, "s.scope"), live)
      )
    : closedFunction(signature, "SETOF uuid", live)
}

/**
 * Тіло функції множини членства для користувача `user` — одне для функції
 * поточного користувача й для її варіанта аналізу прав `rights_scope_set_of`
 * (`docs/architecture/rights.md` «Функції прав»): друга реалізація розійшлася б
 * із політикою, яку пояснює.
 */
export function memberScopesBody(
  membership: {
    table: QualifiedName
    scopeColumn: string
    userColumn: string
  },
  user: string
): string {
  const column = `m.${quoteIdent(membership.userColumn)}`
  return [
    `SELECT m.${quoteIdent(membership.scopeColumn)}`,
    `FROM ${qualified(membership.table)} m`,
    `WHERE ${column} IS NOT NULL`,
    `  AND ${column} = ${user}`,
  ].join("\n")
}

/**
 * Форма згенерованої sql-функції: `definer` — функція, яку кличе політика чи
 * команда (`STABLE SECURITY DEFINER`); `data` — стала платформи без читання
 * таблиць (`IMMUTABLE`, від імені того, хто кличе: її кличуть лише функції
 * `definer` від власника, `docs/architecture/rights.md` «Функції прав»).
 */
export type ClosedFunctionShape = "definer" | "data"

/**
 * Закрита оболонка згенерованої sql-функції: `SET search_path = ''` і
 * рядкове тіло під `$тег$`, а не тіло стандарту SQL, — його імена зв'язуються
 * під час створення з `search_path` сесії.
 */
export function closedFunction(
  signature: string,
  returns: string,
  body: string,
  shape: ClosedFunctionShape = "definer"
): string {
  const tag = dollarTag(body)
  const attributes =
    shape === "definer" ? "STABLE SECURITY DEFINER" : "IMMUTABLE"
  return (
    `CREATE OR REPLACE FUNCTION ${signature}\n` +
    `RETURNS ${returns}\n` +
    `LANGUAGE sql ${attributes}\n` +
    `SET search_path = ''\n` +
    `AS ${tag}\n${body}\n${tag};`
  )
}

/** Модель без помилок гарантує наявність; відсутність — дефект компілятора. */
function must<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`internal: missing ${what}`)
  return value
}
