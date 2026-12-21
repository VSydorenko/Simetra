import {
  encodeId,
  FactBase,
  plan as enginePlan,
  type Action,
  type Fact,
  type PlanOptions,
  type StableId,
} from "@supabase/pg-delta"
import { readSqlUnits, type SqlParser } from "simetra/compiler"
import {
  quoteIdent,
  type CatalogUnit,
  type DatabaseProvider,
} from "simetra/model"
import { PROVIDER_PUBLIC_SCHEMA_GRANTS } from "simetra/schema"
import { unknownKeys, type MappingIssue } from "./map-tables"

/**
 * SQL-одиниці з фактів класів, які модель тримає дослівно (спека П2
 * §9). Текст — з дефініції факту (`pg_get_functiondef`,
 * `pg_get_triggerdef`), з payload для дій двигуна без власної цілі (GRANT,
 * `OWNED BY`, `REPLICA IDENTITY`) або з дії плану «база без застосунку →
 * факт»; ідентичність дає той самий класифікатор, що й у компіляторі
 * (`readSqlUnits`). Факт — одна пара (об'єкт, роль) чи (publication,
 * таблиця), тож і одиниця — одна пара.
 */

/** Дії плану за кожним фактом, який вони створюють (`produces`). */
export type ProducedBy = ReadonlyMap<string, readonly Action[]>

/**
 * План «база без керованих фактів → база»: двигун сам друкує оператор
 * створення кожного керованого факту. Керовані факти й усі їхні нащадки
 * прибрано з джерела, тож план створює саме застосунок і нічого більше.
 */
export function producedBy(
  raw: FactBase,
  view: FactBase,
  options: PlanOptions
): ProducedBy {
  const managed = new Set(
    view
      .facts()
      .filter((f) => !view.isReferenceOnly(f.id))
      .map((f) => encodeId(f.id))
  )
  const removed = (fact: Fact): boolean => {
    for (let id: StableId | undefined = fact.id; id !== undefined;) {
      if (managed.has(encodeId(id))) return true
      id = raw.get(id)?.parent
    }
    return false
  }
  const kept = raw.facts().filter((f) => !removed(f))
  const keys = new Set(kept.map((f) => encodeId(f.id)))
  const edges = raw.edges.filter(
    (e) => keys.has(encodeId(e.from)) && keys.has(encodeId(e.to))
  )
  const actions = enginePlan(
    new FactBase(kept, edges, raw.source),
    raw,
    options
  ).actions
  const out = new Map<string, Action[]>()
  for (const action of actions) {
    for (const id of action.produces) {
      const key = encodeId(id)
      out.set(key, [...(out.get(key) ?? []), action])
    }
  }
  return out
}

const qualified = (schema: string, name: string) =>
  `${quoteIdent(schema)}.${quoteIdent(name)}`

/** Адреса об'єкта в `GRANT … ON <адреса>`; `undefined` — граматики немає. */
export function grantTarget(target: StableId): string | undefined {
  switch (target.kind) {
    case "table":
    case "view":
    case "materializedView":
    case "foreignTable":
      return `TABLE ${qualified(target.schema, target.name)}`
    case "sequence":
      return `SEQUENCE ${qualified(target.schema, target.name)}`
    case "type":
      return `TYPE ${qualified(target.schema, target.name)}`
    case "domain":
      return `DOMAIN ${qualified(target.schema, target.name)}`
    case "schema":
      return `SCHEMA ${quoteIdent(target.name)}`
    case "language":
      return `LANGUAGE ${quoteIdent(target.name)}`
    case "fdw":
      return `FOREIGN DATA WRAPPER ${quoteIdent(target.name)}`
    case "server":
      return `FOREIGN SERVER ${quoteIdent(target.name)}`
    // Агрегат — теж функція `pg_proc`: `GRANT … ON FUNCTION` його приймає.
    // Типи аргументів — у формі `format_type`, валідній як SQL
    case "function":
    case "aggregate":
    case "procedure":
      return `${target.kind === "procedure" ? "PROCEDURE" : "FUNCTION"} ${qualified(target.schema, target.name)}(${target.args.join(", ")})`
    default:
      return undefined
  }
}

/**
 * Єдиний привілей, який Postgres дає `PUBLIC` на свіжий об'єкт виду (таблиця
 * 5.2 документації); той самий перелік, що й у двигуна, який його не
 * експортує.
 */
const PUBLIC_DEFAULT: Partial<Record<StableId["kind"], string>> = {
  type: "USAGE",
  domain: "USAGE",
  language: "USAGE",
  function: "EXECUTE",
  procedure: "EXECUTE",
  aggregate: "EXECUTE",
}

/** Вид об'єкта в `pg_default_acl` (`defaclobjtype`) за видом факту. */
const ADP_OBJTYPE: Partial<Record<StableId["kind"], string>> = {
  table: "r",
  view: "r",
  materializedView: "r",
  foreignTable: "r",
  sequence: "S",
  function: "f",
  procedure: "f",
  aggregate: "f",
  type: "T",
  domain: "T",
}

interface PrivilegeSet {
  privileges: string[]
  grantable: string[]
}

interface DefaultEntry extends PrivilegeSet {
  schema: string
  objtype: string
  grantee: string
}

/**
 * Що об'єкт отримує при створенні без жодного `GRANT`: права власника,
 * `PUBLIC` за видом і типові привілеї (ADP) його схеми для ролі-власника.
 * Грант, що дорівнює цьому, неявний і одиницею не є (спека П2
 * §9); відмінний — явна одиниця. Правило однакове для обох сторін
 * звірки, бо обидві — extract.
 */
export interface AclDefaults {
  /** Роль, що створює об'єкти без явного власника (ребро `owner` прибрано). */
  owner: string
  entries: readonly DefaultEntry[]
}

export function aclDefaultsOf(view: FactBase, owner: string): AclDefaults {
  const entries: DefaultEntry[] = []
  for (const fact of view.facts()) {
    const id = fact.id
    if (id.kind !== "defaultPrivilege" || view.isReferenceOnly(id)) continue
    // Глобальні типові привілеї межа керування відсікає (політика §6.9), тож
    // тут лише ADP схем ролі-власника
    if (id.role !== owner || id.schema === null) continue
    entries.push({
      schema: id.schema,
      objtype: id.objtype,
      grantee: id.grantee,
      privileges: strings(fact.payload.privileges),
      grantable: strings(fact.payload.grantable),
    })
  }
  return { owner, entries }
}

/** ADP схеми, що стосуються об'єкта; порожньо — об'єкт поза ADP. */
function defaultsFor(target: StableId, defaults: AclDefaults): DefaultEntry[] {
  const objtype = ADP_OBJTYPE[target.kind]
  if (objtype === undefined || !("schema" in target)) return []
  return defaults.entries.filter(
    (e) => e.schema === target.schema && e.objtype === objtype
  )
}

/**
 * Гранти схеми з пресету провайдера: базовий стан `public` дає провайдер, і
 * тінь засіяна саме ним, тож рівне пресету — не одиниця застосунку, а
 * відмінність від нього — явна одиниця (спека промоції §9.9).
 */
function presetGrants(
  schema: StableId,
  provider: DatabaseProvider
): (typeof PROVIDER_PUBLIC_SCHEMA_GRANTS)[DatabaseProvider] {
  return schema.kind === "schema" && schema.name === "public"
    ? PROVIDER_PUBLIC_SCHEMA_GRANTS[provider]
    : []
}

/** Права, які пара (об'єкт, отримувач) має без жодного `GRANT`. */
function expectedPrivileges(
  fact: Fact,
  defaults: AclDefaults,
  provider: DatabaseProvider
): PrivilegeSet {
  const id = fact.id as Extract<StableId, { kind: "acl" }>
  const ownerDefault = fact.payload._ownerDefault
  if (Array.isArray(ownerDefault))
    return { privileges: strings(ownerDefault), grantable: [] }
  if (id.column !== undefined) return { privileges: [], grantable: [] }
  const adp = defaultsFor(id.target, defaults).find(
    (e) => e.grantee === id.grantee
  )
  const builtin =
    id.grantee === "PUBLIC" ? PUBLIC_DEFAULT[id.target.kind] : undefined
  const preset = presetGrants(id.target, provider).find(
    (g) => g.grantee === id.grantee
  )
  // Об'єднання, а не вибір: ADP схеми лише додає права, а для рядка схеми
  // двигун синтезує порожній маркер `PUBLIC`, який відкликання не означає —
  // «або-або» губило б вбудований `EXECUTE`/`USAGE` і явний `REVOKE … FROM PUBLIC`
  return {
    privileges: [
      ...new Set([
        ...(builtin === undefined ? [] : [builtin]),
        ...(adp?.privileges ?? []),
        ...(preset?.privileges ?? []),
      ]),
    ],
    grantable: adp?.grantable ?? [],
  }
}

const grantee = (role: string) =>
  role === "PUBLIC" ? "PUBLIC" : quoteIdent(role)

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.map(String) : []

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((x) => b.includes(x))

/**
 * Оператори ACL-пари з payload: дія двигуна для неї цілі не має. Пара, рівна
 * правам свіжого об'єкта (власник, `PUBLIC`, ADP схеми, пресет провайдера), —
 * не одиниця (спека П2 §9);
 * відкликане з них — `REVOKE`; зайве — `GRANT` усіх прав пари; пара, якій і
 * бракує очікуваного, і є зайве, — обидва: один `GRANT` відкликаного не
 * виражає й мовчки зберіг би його. Опція гранту — частина ідентичності
 * одиниці (атом `select*`), тож права з опцією й без неї — окремі оператори:
 * `GRANT … WITH GRANT OPTION` додає опцію, `REVOKE GRANT OPTION FOR` знімає
 * типову, якої пара не має. Порожній масив — одиниці немає.
 */
function aclStatement(
  fact: Fact,
  defaults: AclDefaults,
  provider: DatabaseProvider,
  issues: MappingIssue[]
): string[] {
  unknownKeys(fact, issues)
  const id = fact.id as Extract<StableId, { kind: "acl" }>
  const target = grantTarget(id.target)
  if (target === undefined) {
    issues.push({
      object: id,
      property: "target",
      detail: `privileges on ${id.target.kind} have no GRANT form`,
    })
    return []
  }
  const privileges = strings(fact.payload.privileges)
  const grantable = strings(fact.payload.grantable)
  const expected = expectedPrivileges(fact, defaults, provider)
  const column = id.column === undefined ? "" : ` (${quoteIdent(id.column)})`
  const list = (privs: readonly string[]) =>
    privs.map((p) => `${p}${column}`).join(", ")
  const to = grantee(id.grantee)
  const extra = privileges.filter((p) => !expected.privileges.includes(p))
  const missing = expected.privileges.filter((p) => !privileges.includes(p))
  // `GRANT` опцію не відкликає, а `REVOKE` прав прибирає їх разом з опцією:
  // типова опція на правах, що лишилися, але пара її не має, — окреме
  // відкликання самої опції
  const narrowed = expected.grantable.filter(
    (p) => privileges.includes(p) && !grantable.includes(p)
  )
  // Зайве — `GRANT` усіх прав пари (без опції й з нею окремо); без зайвого
  // лише опція, ширша за типову, — `GRANT … WITH GRANT OPTION` саме її
  const granted =
    extra.length > 0
      ? { plain: privileges.filter((p) => !grantable.includes(p)), grantable }
      : {
          plain: [],
          grantable: grantable.filter((p) => !expected.grantable.includes(p)),
        }
  // Відкликання раніше за грант на тому самому об'єкті дає граф створення
  // компілятора, а не порядок тут
  return [
    ...(missing.length > 0
      ? [`REVOKE ${list(missing)} ON ${target} FROM ${to}`]
      : []),
    ...(narrowed.length > 0
      ? [`REVOKE GRANT OPTION FOR ${list(narrowed)} ON ${target} FROM ${to}`]
      : []),
    ...(granted.plain.length > 0
      ? [`GRANT ${list(granted.plain)} ON ${target} TO ${to}`]
      : []),
    ...(granted.grantable.length > 0
      ? [
          `GRANT ${list(granted.grantable)} ON ${target} TO ${to} WITH GRANT OPTION`,
        ]
      : []),
  ]
}

/**
 * ADP схеми дає права отримувачу на кожен новий об'єкт; якщо в об'єкта такого
 * отримувача немає зовсім (об'єкт старший за ADP або права відкликано), ACL-
 * факту теж немає — тож відкликання видно лише з боку ADP. `object` — і факт,
 * і послідовність identity-колонки, яка окремим фактом не є.
 */
export function revokedDefaultStatements(
  view: FactBase,
  object: StableId,
  defaults: AclDefaults
): string[] {
  const target = grantTarget(object)
  if (target === undefined) return []
  return defaultsFor(object, defaults)
    .filter(
      (e) =>
        e.privileges.length > 0 &&
        view.get({ kind: "acl", target: object, grantee: e.grantee }) ===
          undefined
    )
    .map(
      (e) =>
        `REVOKE ${e.privileges.join(", ")} ON ${target} FROM ${grantee(e.grantee)}`
    )
}

/**
 * Отримувач пресету, якого в ACL схеми немає зовсім, ACL-факту теж не має.
 * Для видів, чий `acldefault` містить `PUBLIC` (функції, типи), відкликаний
 * `PUBLIC` двигун позначає порожнім маркером; для схем — ні (`acldefault('n')`
 * без `PUBLIC`), тож відкликання видно лише з боку пресету.
 */
export function revokedPresetStatements(
  view: FactBase,
  schema: StableId,
  provider: DatabaseProvider
): string[] {
  const target = grantTarget(schema)
  if (target === undefined) return []
  return presetGrants(schema, provider)
    .filter(
      (g) =>
        view.get({ kind: "acl", target: schema, grantee: g.grantee }) ===
        undefined
    )
    .map(
      (g) =>
        `REVOKE ${g.privileges.join(", ")} ON ${target} FROM ${grantee(g.grantee)}`
    )
}

const REPLICA_IDENTITY: Readonly<Record<string, string>> = {
  f: "FULL",
  n: "NOTHING",
}

/**
 * `REPLICA IDENTITY` таблиці — одиниця класу `replicaIdentity` (спека П2
 * §9); типове значення (`d`) одиниці не дає.
 */
export function replicaIdentityStatement(
  table: Fact,
  issues: MappingIssue[]
): string {
  const id = table.id as { schema: string; name: string }
  const mode = String(table.payload.replicaIdentity)
  if (mode === "d") return ""
  const target = `ALTER TABLE ${qualified(id.schema, id.name)} REPLICA IDENTITY`
  if (mode === "i" && typeof table.payload.replicaIdentityIndex === "string")
    return `${target} USING INDEX ${quoteIdent(table.payload.replicaIdentityIndex)}`
  const form = REPLICA_IDENTITY[mode]
  if (form === undefined) {
    issues.push({
      object: table.id,
      property: "replicaIdentity",
      detail: `replica identity "${mode}" has no statement form`,
    })
    return ""
  }
  return `${target} ${form}`
}

/** Чи `id` — сам факт або його нащадок: дія може створювати й дочірні факти. */
function within(view: FactBase, id: StableId, root: string): boolean {
  for (let cur: StableId | undefined = id; cur !== undefined;) {
    if (encodeId(cur) === root) return true
    cur = view.get(cur)?.parent
  }
  return false
}

/**
 * Одна дія плану на факт: інакше текст одиниці не
 * однозначний — гучна помилка.
 */
function actionStatement(
  view: FactBase,
  fact: Fact,
  produced: ProducedBy,
  issues: MappingIssue[]
): string {
  const key = encodeId(fact.id)
  const actions = produced.get(key) ?? []
  const [action] = actions
  if (action === undefined || actions.length > 1) {
    issues.push({
      object: fact.id,
      property: "sql",
      detail: `the engine plans ${actions.length} statements for this object, expected one`,
    })
    return ""
  }
  const foreign = action.produces.filter((id) => !within(view, id, key))
  if (foreign.length > 0) {
    issues.push({
      object: fact.id,
      property: "sql",
      detail: `the statement also creates ${foreign.map(encodeId).join(", ")}`,
    })
    return ""
  }
  return action.sql
}

/** Оператори одиниць факту; порожній масив — факт одиниці не дає. */
export function unitStatements(
  view: FactBase,
  fact: Fact,
  produced: ProducedBy,
  defaults: AclDefaults,
  provider: DatabaseProvider,
  issues: MappingIssue[]
): string[] {
  switch (fact.id.kind) {
    case "function":
    case "procedure":
      // `pg_get_functiondef` уже містить `SET` функції (`functionSettings`
      // компілятора база тримає всередині дефініції)
      return [String(fact.payload.def)]
    case "trigger":
      if (fact.payload.enabled !== "O")
        issues.push({
          object: fact.id,
          property: "enabled",
          detail: `trigger firing mode "${String(fact.payload.enabled)}" has no unit class`,
        })
      return [String(fact.payload.def)]
    case "acl":
      return aclStatement(fact, defaults, provider, issues)
    case "sequence": {
      // Текст послідовності — з дії двигуна, а `OWNED BY` — окрема дія без
      // цілі, тож її форму звіряємо з payload тут
      unknownKeys(fact, issues)
      const statements = [actionStatement(view, fact, produced, issues)]
      const owner = fact.payload.ownedBy as {
        schema: string
        table: string
        column: string
      } | null
      const id = fact.id as { schema: string; name: string }
      if (
        owner !== null &&
        owner !== undefined &&
        !sameSet(Object.keys(owner), ["schema", "table", "column"])
      )
        issues.push({
          object: fact.id,
          property: "ownedBy",
          detail: `owned-by ${JSON.stringify(owner)} has an unknown form`,
        })
      else if (owner !== null && owner !== undefined)
        statements.push(
          `ALTER SEQUENCE ${qualified(id.schema, id.name)} OWNED BY ${qualified(owner.schema, owner.table)}.${quoteIdent(owner.column)}`
        )
      return statements
    }
    case "defaultPrivilege": {
      // ADP схеми лише додає до глобальних і вбудованих типових прав і
      // відкликати їх не може (ALTER DEFAULT PRIVILEGES у документації
      // Postgres): порожній маркер `PUBLIC` на рядку схеми двигун синтезує
      // сам, стану він не несе, тож `REVOKE … FROM PUBLIC` з нього — зайва одиниця
      const id = fact.id as Extract<StableId, { kind: "defaultPrivilege" }>
      if (
        id.schema !== null &&
        id.grantee === "PUBLIC" &&
        strings(fact.payload.privileges).length === 0
      )
        return []
      return [actionStatement(view, fact, produced, issues)]
    }
    case "table":
      return [replicaIdentityStatement(fact, issues)]
    case "extension": {
      // Двигун друкує `CREATE EXTENSION` без `SCHEMA`, а розширення, створене
      // `WITH SCHEMA extensions`, без неї поверталося б голим і ставало б
      // `sql.debt-extension-schema`: схема береться з факту (`extnamespace`)
      const schema = fact.payload.schema
      if (typeof schema !== "string") {
        issues.push({
          object: fact.id,
          property: "schema",
          detail: "the extension fact carries no schema",
        })
        return [""]
      }
      const id = fact.id as { name: string }
      return [
        `CREATE EXTENSION ${quoteIdent(id.name)} SCHEMA ${quoteIdent(schema)}`,
      ]
    }
    default:
      return [actionStatement(view, fact, produced, issues)]
  }
}

/**
 * Одиниця моделі з оператора: клас, ідентичність, схема й ім'я — від
 * класифікатора компілятора, тож обидві сторони порівняння мають одну мову
 * ідентичностей. Оператор поза мовою компілятора — гучна помилка.
 */
export function classifyUnit(
  object: StableId,
  sql: string,
  parse: SqlParser,
  issues: MappingIssue[]
): CatalogUnit | undefined {
  const file = encodeId(object)
  const { units, diagnostics } = readSqlUnits(
    [{ file, text: sql, schema: "" }],
    parse,
    []
  )
  const [unit] = units
  if (unit === undefined || units.length > 1 || diagnostics.length > 0) {
    issues.push({
      object,
      property: "sql",
      detail: `statement is outside the unit language: ${diagnostics.map((d) => d.message).join("; ") || sql}`,
    })
    return undefined
  }
  return {
    class: unit.class,
    identity: unit.identity,
    schema: unit.schema,
    name: unit.name,
    sql: unit.sql,
  }
}
