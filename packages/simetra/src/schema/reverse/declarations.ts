import {
  FUNCTIONS_SCHEMA_FILE,
  FUNCTION_CLASSES,
  callersOfRole,
  closedShellProblem,
  PUBLIC,
  diagnostic,
  grantFacts,
  guardArgsOf,
  identityKey,
  isSecurityDefiner,
  isTriggerFunction,
  metadataRights,
  ownsTarget,
  readSqlUnits,
  type Diagnostic,
  type IdSource,
  type Node,
  type PlpgsqlParser,
  type PolicyFunction,
  type SchemaPathResolver,
  type SqlParser,
  type VerbatimUnit,
} from "simetra/compiler"
import {
  FUNCTIONS_FILE_SUFFIX,
  SQL_FUNCTION_CALLERS,
  formatSqlFunctionsFile,
  quoteIdent,
  sqlFunctionsFileSchema,
  type CatalogUnit,
  type MetadataKind,
  type SqlFunctionCaller,
  type SqlFunctionDeclaration,
} from "simetra/model"
import type { ExecuteFacts, FunctionExecuteFact } from "./execute-facts"
import { isGeneratedPath } from "./identity"
import { explicitVolatility } from "./units"

/**
 * Декларації definer-функцій у зворотній генерації (спека декларацій функцій
 * §5.5): викликачі — з фактів каталогу бази (одиниці extract не несуть
 * типового `PUBLIC`, ADP, грантора й опції передачі), `check` — з доведеного
 * запобіжника тіла, дослівні гранти `EXECUTE` задекларованої функції не
 * пишуться.
 */

/** Пара `(schema, name)` кортежем: ім'я в лапках може містити крапку. */
const tupleKey = (schema: string, name: string) =>
  JSON.stringify([schema, name])

/** Об'єкт теки за міткою виду: ім'я для `check.object` і дії за словом чи UUID. */
export interface KindContract {
  kind: MetadataKind
  name: string
  /** Рядок дії в запобіжнику (слово чи UUID) → ім'я дії в метаданих. */
  actions: ReadonlyMap<string, string>
}

export type KindsByLabel = ReadonlyMap<string, KindContract[]>

/** Мітки видів об'єктів скомпільованої теки — з контрактів прав. */
export function kindsByLabel(
  metadata: ReturnType<typeof metadataRights>
): KindsByLabel | undefined {
  if (metadata === undefined) return undefined
  const found = new Map<string, KindContract[]>()
  for (const contract of metadata.rights) {
    const object = metadata.objects.find((o) => o.id === contract.objectId)
    if (object === undefined) continue
    const list = found.get(contract.kindLabel) ?? []
    list.push({
      kind: object.kind,
      name: object.name,
      actions: new Map(contract.actions.map((a) => [a.action, a.name])),
    })
    found.set(contract.kindLabel, list)
  }
  return found
}

/** Записана декларація: файл, запис і куди писати `check`-діагностику. */
export interface WrittenDeclaration {
  /** `<основа>.functions.json` поруч із `.sql` функції. */
  path: string
  schema: string
  name: string
  declaration: SqlFunctionDeclaration
}

export interface DeclareInput {
  /** Одиниці каталогу після фільтра платформи. */
  units: readonly CatalogUnit[]
  facts: ExecuteFacts | undefined
  defaultSchema: string
  parse: SqlParser
  plpgsql: PlpgsqlParser
  newId: IdSource
  schemaPath: SchemaPathResolver
  /**
   * `.sql` функції, що ляже у власний файл теки: ідентичність → шлях.
   * Функція в sidecar таблиці чи в колізії шляхів сюди не потрапляє.
   */
  functionPaths: ReadonlyMap<string, string>
  /** `.sql` кожної підпрограми, sidecar таблиці включно: ідентичність → шлях. */
  routinePaths: ReadonlyMap<string, string>
  /** Ідентичності одиниць, які описує збережений файл (`describedElsewhere`). */
  described: ReadonlySet<string>
  existing: ReadonlyMap<string, string>
  /**
   * Функції наявної теки з виведеним `EXECUTE` (`functionExecute` її
   * компіляції): ідентичність одиниці → призначення і форма. Форма платформи
   * (функція множини, функція значень виміру, обробник підписки) декларації
   * не отримує — декларація на неї `sql.declaration-platform-form`; кожна з
   * них, як і invoker-функція із задекларованим чи модульним `EXECUTE`,
   * проходить перевірку чужих грантів і звуження.
   */
  derivedExecute: ReadonlyMap<
    string,
    { purposes: readonly string[]; form?: string }
  >
  /**
   * Функції політик боргу (спека декларацій функцій §5.8), прийняті й
   * відмовлені: ідентичність одиниці → призначення й зовнішні ролі `EXECUTE`
   * за ролями `TO`; кличеться лише коли є definer-функція. Їх визнає розпізнавач
   * компілятора на чернетці підсумкової теки, тож тека виходу, скомпільована,
   * визнає ті самі функції (інакше живий `EXECUTE` губився б мовчки).
   */
  policyFunctions: () => Promise<
    ReadonlyMap<
      string,
      Pick<PolicyFunction, "purposes" | "externalRoles"> & { refused: boolean }
    >
  >
  /**
   * Мітки видів підсумкової теки з контрактів прав її метаданих; кличеться
   * лише коли є що розв'язувати. `undefined` — метадані контрактів не дають.
   */
  kinds: () => Promise<KindsByLabel | undefined>
}

export interface FunctionDeclarations {
  /** Нові `<основа>.functions.json`: шлях → вміст. */
  files: Map<string, string>
  /** Одиниці `GRANT`/`REVOKE EXECUTE`, які відтворює генератор: у теку не йдуть. */
  dropped: Set<CatalogUnit>
  /**
   * Зовнішні ролі відмовлених функцій політик: `EXECUTE` їм виведе генератор,
   * щойно автор виправить форму (`lostExecute`).
   */
  pending: Map<string, readonly string[]>
  diagnostics: Diagnostic[]
  written: WrittenDeclaration[]
}

const FACTED: ReadonlySet<string> = new Set(["function", "procedure"])

/** Форми, які кличе лише платформа: жодна роль не має на них `EXECUTE`. */
const OWNER_ONLY_FORMS: ReadonlySet<string | undefined> = new Set([
  "setFunction",
  "dimension",
])

/** Файл декларацій у канонічній формі; `$schema` — як у решти службових файлів. */
export function renderFunctionsFile(
  path: string,
  entries: readonly SqlFunctionDeclaration[],
  schemaPath: SchemaPathResolver
): string {
  return formatSqlFunctionsFile({
    $schema: schemaPath(path, FUNCTIONS_SCHEMA_FILE),
    functions: [...entries],
  })
}

interface FunctionTree {
  parameters?: unknown[]
  returnType?: { names?: { String?: { sval?: string } }[]; setof?: boolean }
}

/** Без аргументів у списку ідентичності (`OUT` її не входять). */
function nullary(unit: VerbatimUnit): boolean {
  const fn = (unit.tree as { CreateFunctionStmt?: FunctionTree })
    .CreateFunctionStmt
  return (fn?.parameters ?? []).every(
    (p) =>
      (p as { FunctionParameter?: { mode?: string } }).FunctionParameter
        ?.mode === "FUNC_PARAM_OUT"
  )
}

/** Без аргументів і `RETURNS SETOF uuid`: ознака функції множини скоупу. */
function setOfUuid(unit: VerbatimUnit): boolean {
  const fn = (unit.tree as { CreateFunctionStmt?: FunctionTree })
    .CreateFunctionStmt
  const names = (fn?.returnType?.names ?? []).map((n) => n.String?.sval)
  return (
    fn !== undefined &&
    (fn.parameters ?? []).length === 0 &&
    fn.returnType?.setof === true &&
    names.at(-1) === "uuid" &&
    (names.length === 1 || (names.length === 2 && names[0] === "pg_catalog"))
  )
}

interface Derived {
  callers: SqlFunctionCaller[]
  /** Ролі без сесії, що мали дієвий `EXECUTE`, — у викликачі не йдуть. */
  anonymous: string[]
}

/**
 * Викликачі з дієвого `EXECUTE` ролей профілю (знімок): роль має `EXECUTE`
 * **і** `USAGE` на схему — інакше компілятор додав би їй `USAGE` разом з
 * виведеним грантом і розширив доступ. Роль без сесії викликачем не стає:
 * definer-функції без сесії немає.
 */
function derivedCallers(fact: FunctionExecuteFact): Derived {
  const purposes = new Set<SqlFunctionCaller>()
  const anonymous: string[] = []
  for (const [role, executes] of Object.entries(fact.executeByRole)) {
    if (!executes || fact.schemaUsageByRole[role] !== true) continue
    for (const purpose of callersOfRole(role) ?? []) {
      if (!(SQL_FUNCTION_CALLERS as readonly string[]).includes(purpose))
        continue
      if (purpose === "anonymous") anonymous.push(role)
      else purposes.add(purpose as SqlFunctionCaller)
    }
  }
  return {
    callers: SQL_FUNCTION_CALLERS.filter((p) => purposes.has(p)),
    anonymous,
  }
}

/** Причина `introspect.execute-narrowed`. */
type NarrowedReason = "anonymous" | "outside-assignments"

/**
 * Ролі профілю з дієвим `EXECUTE` (і `USAGE` на схему), яким виведені
 * призначення `purposes` права не дають: план їх відкличе. Дієвий `EXECUTE` —
 * зі знімка, тож гранту одиницею, типовим привілеям провайдера й типовому
 * `PUBLIC` відповідає одна діагностика. Роль без `USAGE` викликати функцію й
 * так не може: відкликання нічого не звужує.
 */
function narrowedRoles(
  fact: FunctionExecuteFact,
  purposes: readonly string[]
): { role: string; reason: NarrowedReason }[] {
  const found: { role: string; reason: NarrowedReason }[] = []
  for (const [role, executes] of Object.entries(fact.executeByRole)) {
    if (!executes || fact.schemaUsageByRole[role] !== true) continue
    const own = callersOfRole(role) ?? []
    if (own.some((p) => purposes.includes(p))) continue
    found.push({
      role,
      reason: own.includes("anonymous") ? "anonymous" : "outside-assignments",
    })
  }
  return found
}

/**
 * Запис ACL, якого жоден оператор теки не відтворить: грантор не власник чи
 * опція передачі. Власник — сам собі, поза рахунком.
 */
function foreignGrants(
  fact: FunctionExecuteFact
): { role: string; reason: string }[] {
  return fact.acl.flatMap((entry) => {
    const reasons = [
      ...(entry.grantor !== fact.owner
        ? [`granted by ${entry.grantor}, not by the owner`]
        : []),
      ...(entry.grantable ? ["with grant option"] : []),
    ]
    return entry.grantee === fact.owner || reasons.length === 0
      ? []
      : [{ role: entry.grantee, reason: reasons.join("; ") }]
  })
}

/** Факти грантів одиниць каталогу, кожен зі своєю одиницею й числом отримувачів. */
function grantsOf<U extends Pick<CatalogUnit, "class" | "sql">>(
  units: readonly U[],
  parse: SqlParser
) {
  return units
    .filter((u) => u.class === "grant")
    .flatMap((unit) => {
      const read = readSqlUnits(
        [{ file: "", text: unit.sql, schema: "" }],
        parse,
        []
      ).units
      const [fact] = grantFacts(read, parse)
      const { grantees = [] } =
        (read[0]?.tree as { GrantStmt?: { grantees?: unknown[] } } | undefined)
          ?.GrantStmt ?? {}
      return fact === undefined
        ? []
        : [{ unit, fact, grantees: grantees.length }]
    })
}

/**
 * Дослівні `GRANT`/`REVOKE EXECUTE` функції, чий ACL виводить генератор: усі
 * `REVOKE` і `GRANT`, кожного отримувача якого генератор відтворює — `PUBLIC`,
 * роль профілю чи зовнішня роль `externalRoles`. Звуження ролей профілю
 * називають факти (`narrowedRoles`). Решта грантів лишається дослівною: чи сміє
 * роль мати це право, судить компіляція теки. Отримувач без імені
 * (`CURRENT_USER`) у `roles` не потрапляє й теж не похідний. Оператор і на інші
 * об'єкти лишається: разом із ним зник би їхній грант.
 */
function derivedGrants(
  identity: string,
  grants: ReturnType<typeof grantsOf<CatalogUnit>>,
  externalRoles: readonly string[]
): CatalogUnit[] {
  const own = new Set([`function|${identityKey(identity)}`])
  const derived = (role: string) =>
    role === PUBLIC ||
    callersOfRole(role) !== undefined ||
    externalRoles.includes(role)
  return grants.flatMap(({ unit, fact, grantees }) =>
    fact.keys.length > 0 &&
    fact.keys.every((key) => ownsTarget(own, key)) &&
    (!fact.grant ||
      (fact.roles.size === grantees && [...fact.roles].every(derived)))
      ? [unit]
      : []
  )
}

/**
 * Втрачений `EXECUTE` (спека декларацій функцій §5.5): отримувач ACL поза
 * профілем, якого не називає жоден `GRANT` скомпільованої теки, дослівний чи
 * згенерований. Один суд для кожної функції застосунку; чи сміє роль мати
 * право, вирішує компіляція. Ролі профілю тут не судяться: їхнє звуження —
 * `introspect.execute-narrowed`.
 */
export function lostExecute(o: {
  facts: ExecuteFacts | undefined
  /** Одиниці застосунку з каталогу бази. */
  units: readonly CatalogUnit[]
  /** Одиниці скомпільованої теки. */
  compiled: readonly Pick<CatalogUnit, "class" | "sql">[]
  /** Зовнішні ролі, яким `EXECUTE` дасть ремонт: ідентичність → ролі. */
  pending: ReadonlyMap<string, readonly string[]>
  parse: SqlParser
}): Diagnostic[] {
  // Тригерну функцію Postgres не дає викликати напряму: її `EXECUTE` нікому
  // нічого не відкриває, тож і втратою не є
  const app = o.units.filter(
    (u) =>
      FACTED.has(u.class) &&
      !readSqlUnits(
        [{ file: "", text: u.sql, schema: "" }],
        o.parse,
        []
      ).units.some(isTriggerFunction)
  )
  const byKey = new Map(
    app.map((u) => [`function|${identityKey(u.identity)}`, u])
  )
  const names = new Set(app.map((u) => tupleKey(u.schema, u.name)))
  const grants = grantsOf(o.compiled, o.parse).filter(({ fact }) => fact.grant)
  return (o.facts?.functions ?? []).flatMap((fact) => {
    // Функції поза одиницями застосунку — платформні. Факт з іменем
    // застосунку, чий підпис не зіставлено з жодною одиницею, доказу не має:
    // кожен його отримувач — втрата, а не пропуск
    if (!names.has(tupleKey(fact.schema, fact.name))) return []
    const key = factKey(fact, o.parse)
    const unit = key === undefined ? undefined : byKey.get(key)
    const own = new Set(key === undefined || unit === undefined ? [] : [key])
    const pending = unit === undefined ? [] : o.pending.get(unit.identity)
    return [...new Set(fact.acl.map((a) => a.grantee))]
      .filter(
        (role) =>
          role !== fact.owner &&
          role !== PUBLIC &&
          callersOfRole(role) === undefined &&
          pending?.includes(role) !== true &&
          !grants.some(
            (g) =>
              g.fact.roles.has(role) &&
              g.fact.keys.some((k) => ownsTarget(own, k))
          )
      )
      .map((role) =>
        diagnostic("introspect.definer-foreign-grant", "", "", {
          function: `${fact.schema}.${fact.name}(${fact.identityArguments})`,
          role,
          reason:
            "no GRANT statement names the role: the privilege comes from the default privileges of the schema",
        })
      )
  })
}

/**
 * Ключ гранту функції факту: аргументи ідентичності каталогу читає той самий
 * розбір, що й `GRANT … ON FUNCTION`, тож типи й перевантаження збігаються з
 * ключами одиниць без лічби за іменем.
 */
function factKey(
  fact: FunctionExecuteFact,
  parse: SqlParser
): string | undefined {
  const target = `${quoteIdent(fact.schema)}.${quoteIdent(fact.name)}(${fact.identityArguments})`
  const [grant] = grantsOf(
    [{ class: "grant", sql: `GRANT EXECUTE ON ROUTINE ${target} TO PUBLIC` }],
    parse
  )
  return grant?.fact.keys[0]
}

/**
 * Декларація наявної теки. Вона авторська, де б не лежала: з неї виводиться
 * `EXECUTE`, тож прийом не сміє мовчки зняти її обмеження (спека §5.5).
 */
interface AuthoredDeclaration {
  file: string
  pointer: string
  declaration: SqlFunctionDeclaration
}

/** Записи наявної теки за функцією; дубль лишається дублем — його назве компіляція. */
function authoredDeclarations(
  existing: ReadonlyMap<string, string>,
  defaultSchema: string
): Map<string, AuthoredDeclaration[]> {
  const found = new Map<string, AuthoredDeclaration[]>()
  for (const [file, text] of existing) {
    if (!file.endsWith(FUNCTIONS_FILE_SUFFIX)) continue
    parseFile(text)?.functions.forEach((declaration, index) => {
      const key = tupleKey(
        declaration.function.schema ?? defaultSchema,
        declaration.function.name
      )
      found.set(key, [
        ...(found.get(key) ?? []),
        { file, pointer: `/functions/${index}`, declaration },
      ])
    })
  }
  return found
}

/**
 * Призначення з живим `EXECUTE` (і `USAGE` на схему), роль без сесії включно:
 * invoker-функції вона викликачем бути може.
 */
function livePurposes(fact: FunctionExecuteFact): ReadonlySet<string> {
  return new Set(
    Object.entries(fact.executeByRole).flatMap(([role, executes]) =>
      executes && fact.schemaUsageByRole[role] === true
        ? (callersOfRole(role) ?? [])
        : []
    )
  )
}

function parseFile(text: string) {
  try {
    const parsed = sqlFunctionsFileSchema.safeParse(JSON.parse(text))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

/**
 * Кроки 1–6 спеки §5.5 для кожної definer-функції теки. Кожна definer-функція
 * мусить мати факт `EXECUTE` (fail-closed: без нього «без викликачів» було б
 * мовчазним звуженням), і ACL кожної перевіряється на гранти, яких декларація
 * не відтворює, — з декларацією чи без.
 */
export async function declareFunctions(
  input: DeclareInput
): Promise<FunctionDeclarations> {
  const { facts, parse, plpgsql } = input
  const result: FunctionDeclarations = {
    files: new Map(),
    dropped: new Set(),
    diagnostics: [],
    written: [],
    pending: new Map(),
  }
  const functionLike = input.units.filter(
    (u) =>
      u.class === "function" ||
      u.class === "procedure" ||
      u.class === "aggregate" ||
      u.class === "functionSettings"
  )
  const read = readSqlUnits(
    // Текст з явними типовими атрибутами, яких вимагає закрита оболонка, а
    // каталог не друкує (`explicitVolatility`): інакше definer-функція з
    // типовою VOLATILE мовчки лишалася б без декларації
    functionLike.map((u) => ({
      file: u.identity,
      text: explicitVolatility(u, parse),
      schema: "",
    })),
    parse,
    []
  ).units
  const verbatim = new Map(read.map((u) => [u.identity, u]))
  const parsed = [...verbatim.values()]
  const namedCount = (
    schema: string,
    name: string,
    classes: ReadonlySet<string> = FUNCTION_CLASSES
  ) =>
    input.units.filter(
      (u) => classes.has(u.class) && u.schema === schema && u.name === name
    ).length
  const authored = authoredDeclarations(input.existing, input.defaultSchema)
  const report = (
    code: Parameters<typeof diagnostic>[0],
    file: string,
    params: Record<string, string | number>
  ) => result.diagnostics.push(diagnostic(code, file, "", params))
  const checked = new Set<string>()
  const grants = grantsOf(input.units, parse)
  const pending: {
    declaration: SqlFunctionDeclaration
    resolve: (kinds: KindsByLabel | undefined) => void
  }[] = []

  // Авторський запис згенерованого шляху йде у вихід дослівно, доки функція є
  // в базі, і за її `.sql`. Чи сміє він бути (перевантаження, оболонка, форма
  // платформи), судить компіляція: тут він мовчки не зникає
  for (const [key, records] of authored)
    for (const { file, declaration } of records) {
      const [schema, name] = JSON.parse(key) as [string, string]
      const own = functionLike.filter(
        (u) =>
          FUNCTION_CLASSES.has(u.class) &&
          u.schema === schema &&
          u.name === name
      )
      if (own.length === 0) continue
      // Гранти виводить генератор, де б запис не лежав. Без факту назвати
      // відкликане нічим, тож грант лишається, і його відмовить компіляція
      if (facts?.functions.some((f) => f.schema === schema && f.name === name))
        for (const { identity } of own)
          for (const grant of derivedGrants(identity, grants, []))
            result.dropped.add(grant)
      if (!isGeneratedPath(file)) continue
      const homes = own.flatMap((u) => {
        const path = input.routinePaths.get(u.identity)
        return path === undefined
          ? []
          : [path.replace(/\.sql$/, FUNCTIONS_FILE_SUFFIX)]
      })
      const path = homes.includes(file) ? file : (homes[0] ?? file)
      result.written.push({ path, schema, name, declaration })
    }
  /** Розбіжності викликачів з базою: одна відмова на прогін. */
  const drifts: { at: AuthoredDeclaration; text: string }[] = []
  const drift = (
    label: string,
    records: readonly AuthoredDeclaration[],
    actual: Iterable<string>,
    agrees: (declared: readonly string[]) => boolean
  ) => {
    for (const at of records) {
      const { callers } = at.declaration
      if (agrees(callers)) continue
      const list = (of: Iterable<string>) => `[${[...of].sort().join(", ")}]`
      drifts.push({ at, text: `${label} ${list(callers)} / ${list(actual)}` })
    }
  }

  for (const catalogUnit of functionLike) {
    if (catalogUnit.class !== "function" && catalogUnit.class !== "procedure")
      continue
    const unit = verbatim.get(catalogUnit.identity)
    // Тригерну функцію Postgres не дає викликати напряму: це не RPC, ролям
    // API вона не відкрита, і факт її `EXECUTE` нічого не вирішує
    if (unit === undefined || isTriggerFunction(unit)) continue
    const definer = isSecurityDefiner(unit, parsed)
    const { schema, name } = unit
    const label = `${schema}.${name}`
    const named = facts?.functions.filter(
      (f) => f.schema === schema && f.name === name
    )
    const count = namedCount(schema, name)
    // Факт саме цієї функції, а не кожного перевантаження імені: ключ факту —
    // аргументи ідентичності каталогу, тож з перевантаженнями впевнено
    // відомий лише факт функції без аргументів (форми й функції політик такі)
    const ownFacts =
      named === undefined
        ? []
        : count === 1
          ? named
          : nullary(unit)
            ? named.filter((f) => f.identityArguments === "")
            : []
    const foreign = (fact: FunctionExecuteFact) => {
      for (const grant of foreignGrants(fact))
        report("introspect.definer-foreign-grant", "", {
          function: `${label}(${fact.identityArguments})`,
          role: grant.role,
          reason: grant.reason,
        })
    }
    const narrowed = (
      fact: FunctionExecuteFact,
      purposes: readonly string[]
    ) => {
      for (const { role, reason } of narrowedRoles(fact, purposes))
        report("introspect.execute-narrowed", "", {
          function: label,
          role,
          reason,
        })
    }
    const elsewhere = input.derivedExecute.get(catalogUnit.identity)
    const records = authored.get(tupleKey(schema, name))
    // Ширший живий `EXECUTE` invoker-функції називає `narrowed`: план його
    // відкличе. Оголошений викликач без `EXECUTE` — розбіжність
    const invokerDrift = (fact: FunctionExecuteFact) => {
      const live = livePurposes(fact)
      drift(label, records ?? [], live, (callers) =>
        callers.every((c) => live.has(c))
      )
    }
    // Функція політики збереженої теки — не форма метаданих: її призначення
    // дають поточні політики-викликачі, а похідні гранти прибирає та сама
    // гілка, що й при прийомі з нуля (нижче), тож тут її не пропускаємо
    if (
      elsewhere !== undefined &&
      elsewhere.form !== "policyFunction" &&
      (elsewhere.form !== undefined || !definer)
    ) {
      // Форма метаданих чи invoker-функція з виведеним `EXECUTE` фактів не
      // вимагають, але за наявним фактом чужі гранти й звуження живого
      // `EXECUTE` називає те саме правило, що й для декларацій
      for (const fact of ownFacts) {
        foreign(fact)
        narrowed(fact, elsewhere.purposes)
        if (elsewhere.form === undefined) invokerDrift(fact)
        // База, розгорнута до правила «лише власник», ще тримає `EXECUTE`
        // ролей профілю на функції множини чи значень виміру. Дослівним він
        // став би `sql.generated-grant` і зупинив прийом, тож у теку не йде:
        // план його відкличе, а роль з `USAGE` на схему щойно названо. Без
        // факту назвати нічого, і грант лишається, щоб право не зникло мовчки
        if (OWNER_ONLY_FORMS.has(elsewhere.form))
          for (const owned of derivedGrants(unit.identity, grants, []))
            result.dropped.add(owned)
      }
      continue
    }
    if (!definer) {
      // Тека без файлів поза генератором моделі не має, тож виведеного
      // `EXECUTE` (`derivedExecute`) немає: викликачів називає сам запис
      if (elsewhere === undefined && records !== undefined)
        for (const fact of ownFacts) {
          foreign(fact)
          narrowed(
            fact,
            records.flatMap((r) => r.declaration.callers)
          )
          invokerDrift(fact)
        }
      continue
    }
    // Факти є лише в функцій і процедур, не в агрегатів
    const withFacts = namedCount(schema, name, FACTED)
    // Факт кожної definer-функції обов'язковий; перевантаження — рівно стільки
    // фактів, скільки функцій (ключ факту — аргументи ідентичності каталогу,
    // а не текст одиниці).
    // Перевантаження ділять ім'я: помилку фактів і чужі гранти — раз на ім'я
    const nameKey = tupleKey(schema, name)
    const firstOfName = !checked.has(nameKey)
    checked.add(nameKey)
    if (named === undefined || named.length !== withFacts) {
      if (firstOfName)
        report("introspect.definer-acl-changed", "", {
          check: "fact",
          function: label,
        })
      continue
    }
    const policy = (await input.policyFunctions()).get(catalogUnit.identity)
    const args = guardArgsOf(unit, plpgsql, parse)
    const shell = closedShellProblem(
      { tree: unit.tree as Node, sql: unit.sql },
      plpgsql
    )
    const sqlPath = input.functionPaths.get(unit.identity)
    for (const fact of firstOfName ? named : []) foreign(fact)
    // Відмовлена функція політики — той самий випадок: декларація на неї стала б
    // помилкою, щойно автор виправить форму, а гранти ролям `TO` виведе генератор.
    // Із запобіжником у тілі це RPC, яку кличе ще й політика: їй потрібна
    // декларація. Збережену декларацію судять гілки нижче
    if (
      policy !== undefined &&
      !(policy.refused && (args !== undefined || records !== undefined))
    ) {
      if (policy.refused)
        result.pending.set(unit.identity, policy.externalRoles)
      // Форма платформи: декларації немає, а `EXECUTE` виводить генератор,
      // тож гранти ролям профілю й зовнішнім ролям політик-викликачів —
      // похідні й у теку не йдуть; ті, що план відкличе, названо за фактами.
      // Грант іншої ролі чи неназваному отримувачу лишається дослівним: його
      // судить компіляція теки
      for (const fact of ownFacts) narrowed(fact, policy.purposes)
      for (const grant of derivedGrants(
        unit.identity,
        grants,
        policy.externalRoles
      ))
        result.dropped.add(grant)
      continue
    }
    const fact = named[0]!
    const derived = derivedCallers(fact)

    if (records !== undefined || input.described.has(unit.identity)) {
      // Авторський запис не переписується: ні права, відкликаного в базі, він
      // не повертає, ні ширшого за оголошене не бере — розбіжність вирішує автор
      if (count === 1)
        drift(
          label,
          records ?? [],
          derived.callers,
          (callers) =>
            [...callers].sort().join() === [...derived.callers].sort().join()
        )
      // Викликачем без сесії запис definer-функції бути не може, але план
      // відкличе цей `EXECUTE`: про це теж попереджаємо
      // Функція модуля виду без запису: призначення дає компіляція теки
      narrowed(
        fact,
        records === undefined
          ? (elsewhere?.purposes ?? derived.callers)
          : derived.callers
      )
      continue
    }
    // Перевантаження, процедура, sidecar таблиці, оболонка поза закритою
    // формою: декларації немає, гранти лишаються дослівними, а
    // запобіжник у тілі компіляція відмовить — причину називаємо тут
    const blocker =
      count !== 1
        ? "the function is overloaded"
        : unit.class !== "function"
          ? "a procedure cannot be declared"
          : sqlPath === undefined
            ? "the function has no file of its own"
            : shell !== undefined
              ? `the shell is not closed (${shell})`
              : undefined
    if (blocker !== undefined || sqlPath === undefined) {
      if (args !== undefined)
        report("introspect.definer-check-unknown", "", {
          function: label,
          reason: `the call guard cannot be declared: ${blocker ?? "no file"}`,
        })
      continue
    }
    // Лише власник і без запобіжника: декларації немає, `REVOKE` лишається
    // дослівним; із запобіжником — декларація без викликачів, інакше виклик
    // запобіжника поза формою відмовила б компіляція. Анонімна роль без сесії
    // теж не пропуск: дослівний `GRANT … TO anon` ніхто б не відкликав, тож
    // функція отримує декларацію без викликачів і попередження (§5.5 п.2)
    if (
      derived.callers.length === 0 &&
      derived.anonymous.length === 0 &&
      args === undefined
    )
      continue

    narrowed(fact, derived.callers)
    const path = sqlPath.replace(/\.sql$/, FUNCTIONS_FILE_SUFFIX)
    const onBehalfOfUser = derived.callers.some(
      (c) => c === "user" || c === "command"
    )
    const unknown = (reason: string, guarded = false) => {
      if (onBehalfOfUser || guarded)
        report("introspect.definer-check-unknown", path, {
          function: label,
          reason,
        })
      return undefined
    }
    const declaration: SqlFunctionDeclaration = {
      id: input.newId(),
      function: { schema, name },
      callers: derived.callers,
    }
    if (args === undefined) {
      unknown("no call guard of the proven form as the first statement")
    } else {
      // Мітку й дію розв'язують контракти прав метаданих теки (`metadataRights`), а їх
      // будують, коли зібрано всі функції
      pending.push({
        declaration,
        resolve: (kinds) => {
          // Мітка виду унікальна в теці (`identity.kind-label-duplicate`)
          const [contract] = kinds?.get(args.kindLabel) ?? []
          const action = contract?.actions.get(args.action)
          if (kinds === undefined)
            unknown("the metadata do not build rights contracts", true)
          else if (contract === undefined)
            unknown(
              `kind label ${args.kindLabel} is not an object of the folder`,
              true
            )
          else if (action === undefined)
            unknown(
              `action ${args.action} is not an action of ${contract.kind} ${contract.name}`,
              true
            )
          else
            declaration.check = {
              action,
              object: { kind: contract.kind, name: contract.name },
              ...(args.target === null
                ? {}
                : args.form === "require"
                  ? { row: args.target }
                  : { scope: args.target }),
            }
        },
      })
    }
    if (setOfUuid(unit))
      report("introspect.definer-platform-form-candidate", path, {
        function: label,
      })

    result.written.push({ path, schema, name, declaration })

    // Гранти цієї функції відтворює генератор; зовнішніх ролей декларація не
    // знає, тож їхні лишаються дослівними (ADR-0160)
    for (const grant of derivedGrants(unit.identity, grants, []))
      result.dropped.add(grant)
  }

  if (pending.length > 0) {
    const kinds = await input.kinds()
    for (const item of pending) item.resolve(kinds)
  }

  const [first] = drifts
  if (first !== undefined)
    result.diagnostics.push(
      diagnostic(
        "introspect.definer-callers-drift",
        first.at.file,
        first.at.pointer,
        { functions: drifts.map((d) => d.text).join("; ") }
      )
    )

  const byPath = new Map<string, SqlFunctionDeclaration[]>()
  for (const w of result.written)
    byPath.set(w.path, [...(byPath.get(w.path) ?? []), w.declaration])
  for (const [path, entries] of byPath) {
    const text = renderFunctionsFile(path, entries, input.schemaPath)
    // Ті самі записи — той самий текст: форматування автора прийом не чіпає
    const before = input.existing.get(path)
    const same =
      before !== undefined &&
      renderFunctionsFile(
        path,
        parseFile(before)?.functions ?? [],
        input.schemaPath
      ) === text
    result.files.set(path, same ? before : text)
  }
  // Файл, якого схема не прочитала, теж авторський: його помилку назве компіляція
  for (const [path, text] of input.existing)
    if (
      path.endsWith(FUNCTIONS_FILE_SUFFIX) &&
      isGeneratedPath(path) &&
      parseFile(text) === undefined
    )
      result.files.set(path, text)
  return result
}
