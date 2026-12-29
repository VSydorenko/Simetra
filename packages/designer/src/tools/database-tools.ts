import { stat } from "node:fs/promises"
import {
  compile,
  diagnostic,
  loadSqlParser,
  renderMessage,
  type CompiledModel,
  type Diagnostic,
  identityParts,
  isRepairError,
  unitIdentity,
} from "simetra/compiler"
import {
  ATTRIBUTE_CASES,
  logicalTypeOf,
  type AttributeCase,
  type CatalogColumn,
  type CatalogDifference,
  type CatalogUnit,
  PLATFORM_SCHEMA,
  PROVIDER_SCHEMAS,
} from "simetra/model"
import {
  applyStateOf,
  checkOwnerMembership,
  checkRoles,
  compareWithDesired,
  deferredColumns,
  desiredForApply,
  engineScope,
  folderReference,
  foreignExecute,
  foreignExecuteDiagnostic,
  readApplyState,
  readShadowEnvironment,
  reverseGenerate,
  type EngineAction,
  type EngineDiagnostic,
  type EngineScope,
  type SchemaEngine,
} from "simetra/schema"
import { z } from "zod"
import { failureDiagnostics, withDatabase } from "../io/database"
import { renderDiff } from "../io/report"
import { readMetadataDir } from "../io/metadata-dir"
import { schemaPathResolver } from "../io/schema-path"
import { UsageError } from "../io/usage-error"
import { defineTool, type DatabaseResource, type RunOutcome } from "./types"

const PROJECT_FILE = "project.meta.json"

/**
 * Двигун вантажиться лише викликом інструмента бази: `simetra compile` і
 * MCP-сервер без бази не тягнуть pg-delta.
 */
export async function loadEngine(): Promise<SchemaEngine> {
  const { createPgDeltaEngine } = await import("../schema-engine")
  return createPgDeltaEngine()
}

/** Резолвер `invoke` гарантує ресурс для інструмента з віссю бази. */
export function required(
  database: DatabaseResource | undefined
): DatabaseResource {
  if (database === undefined)
    throw new Error("invoke passes the database to a database tool")
  return database
}

/**
 * Діагностика двигуна у формі компілятора: без файлу (стосується бази, не
 * теки), з параметрами, з яких звіт будує текст потрібною мовою. Ідентичність
 * об'єкта й код двигуна — у параметрах, щоб JSON-вивід їх ніс. Підказка — тут,
 * як у `diagnostic()`: структурований вивід MCP віддає діагностику як є, а
 * готові команди відмови лежать саме в ній.
 */
export function fromEngine(d: EngineDiagnostic): Diagnostic {
  const params = {
    ...(d.object === undefined ? {} : { object: d.object }),
    ...(d.engineCode === undefined ? {} : { engineCode: d.engineCode }),
    ...d.params,
  }
  const { hint } = renderMessage({ code: d.code, params })
  return {
    code: d.code,
    severity: d.severity,
    file: "",
    pointer: "",
    message: d.message,
    ...(hint === undefined ? {} : { hint }),
    params,
  }
}

export const hasErrors = (diagnostics: readonly { severity: string }[]) =>
  diagnostics.some((d) => d.severity === "error")

/** Тека, якої ще немає, — порожня тека: `introspect` створює проєкт. */
async function readFolder(dir: string): Promise<Map<string, string>> {
  const exists = await stat(dir).then(
    () => true,
    () => false
  )
  return exists ? readMetadataDir(dir) : new Map()
}

const schemaName = z.string().min(1).max(63)

export const introspectTool = defineTool({
  name: "introspect",
  description:
    "Read the live database into metadata: tables become CustomTable, enums PgEnum, the rest verbatim .sql; known ids are kept. Connection: server environment. Scope: existing metadata's schemas plus `schemas` (required without project.meta.json). Existing metadata loads into one throwaway shadow (like `diff`); a shadow that cannot be built is an error. Writes nothing if anything is unrepresentable or fails to compile, except repair-class errors.",
  input: z.strictObject({
    schemas: z.array(schemaName).min(1).optional().meta({
      description:
        "Schemas to read; required when the directory has no project.meta.json. The first is the default schema of a new project.",
    }),
    project: z
      .strictObject({
        name: z.string().min(1).optional(),
        attributeCase: z.enum(ATTRIBUTE_CASES).optional(),
      })
      .optional()
      .meta({
        description:
          "Name and attribute case of a new project; an existing project.meta.json is never rewritten, and a value that differs from it is an error.",
      }),
  }),
  files: "write",
  database: "read",
  data: "none",
  destructive: false,
  async run({ dir, database }, input) {
    const existing = await readFolder(dir)
    // Режим ремонту: тека, записана попереднім прийомом з помилками класу
    // ремонту, законна, і повторний прийом над нею працює
    const compiled = existing.has(PROJECT_FILE)
      ? await compile(existing, { repair: true })
      : undefined
    if (compiled !== undefined && compiled.model === undefined)
      return { ok: false, changes: [], diagnostics: compiled.diagnostics }
    const providerSchemas = new Set(PROVIDER_SCHEMAS)
    const foreign = (input.schemas ?? []).filter((s) => providerSchemas.has(s))
    if (foreign.length > 0)
      throw new UsageError(
        `Provider schemas are not introspected: ${foreign.join(", ")}. Nothing changed.`
      )
    // Системний шар платформи не метадані застосунку: його вміст породжує
    // компілятор, тож зворотна генерація не має його «усиновлювати».
    if ((input.schemas ?? []).includes(PLATFORM_SCHEMA))
      throw new UsageError(
        `Schema ${PLATFORM_SCHEMA} belongs to the platform and is not introspected. Nothing changed.`
      )

    let project: {
      name: string
      defaultSchema: string
      attributeCase: AttributeCase
    }
    let scope: EngineScope
    if (compiled?.model !== undefined) {
      // Межа — та сама, що в `diff`: схеми наявної теки, плюс названі
      const own = compiled.model.project
      // Файл проєкту не переписується: без явного входу діють його значення,
      // а явно назване інше значення генератор звітує помилкою
      // `introspect.project-mismatch`, і нічого не пишеться
      project = {
        name: input.project?.name ?? own.name,
        defaultSchema: own.defaultSchema,
        attributeCase: input.project?.attributeCase ?? own.naming.attributeCase,
      }
      const modelScope = (await engineScope(compiled.model)).scope
      // Схему платформи межа теки теж не несе: шар у ній породжує
      // компілятор, а marker і ledger — стан застосування, тож прочитаними
      // вони стали б `CustomTable` у зарезервованій схемі
      scope = {
        ...modelScope,
        schemas: [...new Set([...modelScope.schemas, ...(input.schemas ?? [])])]
          .filter((schema) => schema !== PLATFORM_SCHEMA)
          .sort(),
      }
    } else {
      if (input.schemas === undefined)
        throw new UsageError(
          `${dir} has no ${PROJECT_FILE}, so there is no scope to read: pass schemas, e.g. {"schemas": ["public"]}. Nothing changed.`
        )
      project = {
        name: input.project?.name ?? "App",
        defaultSchema: input.schemas[0]!,
        attributeCase: input.project?.attributeCase ?? "camelCase",
      }
      scope = { schemas: [...new Set(input.schemas)].sort() }
    }

    const engine = await loadEngine()
    const { createApplyDatabase } = await import("../schema-engine")
    const reader = createApplyDatabase({ readOnly: true })
    const read = await withDatabase(
      required(database),
      "introspect",
      async (db) => {
        // Стан застосування — ознака бази Simetra (спека П2 §9): її об'єкти
        // виду без теки не стають SQL застосунку. Схема `simetra` поза
        // межею прийому, тож стан читається окремо, до витягу й тіні:
        // пошкоджений стан — відмова без жодної з них
        const state = await reader.transaction(
          db.target,
          "rollback",
          readApplyState
        )
        if (state.status === "corrupt") return { state }
        return {
          state,
          // Перепис `EXECUTE` — власною транзакцією, а не у знімку extract: право,
          // змінене після знімка, дало б хибний рядок «не виведено»
          reachable: await reader.transaction(db.target, "rollback", (tx) =>
            foreignExecute(tx, scope.schemas)
          ),
          // Факти `EXECUTE` — з тим самим знімком, що й extract (спека декларацій функцій §5.5)
          ...(await engine.extractWithExecuteFacts(db.target, scope)),
          // Еталон наявної теки — форма каталогу її тіні (одна тінь на
          // виклик): згенеровані одиниці теки каталог пише інакше, ніж
          // генератор
          reference: await folderReference(
            engine,
            reader,
            { target: db.target },
            existing
          ),
        }
      }
    )
    if (!read.ok)
      return { ok: false, changes: [], diagnostics: failureDiagnostics(read) }
    if (!("extracted" in read.value))
      return {
        ok: false,
        changes: [],
        diagnostics: [fromEngine(read.value.state.diagnostic)],
      }
    const { state, reachable, extracted, facts, reference } = read.value
    // Лише попередження: тека пишеться, а відмовить `plan`
    const foreignGate = foreignExecuteDiagnostic(reachable, "warning")
    const extractDiagnostics = [
      ...extracted.diagnostics,
      ...reference.diagnostics,
      ...(foreignGate === undefined ? [] : [foreignGate]),
    ].map(fromEngine)
    // Невиражене в extract (EXCLUDE, чужий власник) — уже втрата: генератор
    // не побачить того, чого немає в моделі, тож запис зупиняє і воно
    const reversed = await reverseGenerate(extracted.model, {
      project,
      existing,
      newId: () => crypto.randomUUID(),
      schemaPath: schemaPathResolver(dir),
      parse: await loadSqlParser(),
      executeFacts: facts,
      ...(reference.catalog === undefined
        ? {}
        : { reference: reference.catalog }),
      // Лише знімок: вузький читач reverse сам перевіряє його форму, і
      // знімок іншої форми — гучна відмова до запису
      ...(state.status === "applied"
        ? { marker: { snapshot: state.marker.snapshot } }
        : {}),
    })
    // Знімок розійшовся зі свіжим каталогом за відбитком прав або виведене
    // зі знімка — з перевіркою привілеїв бази. Це помилка поза класом
    // ремонту, тож нічого не пишеться, а `introspect` треба повторити.
    const changed = [
      ...(facts.catalogChanged
        ? [
            diagnostic("introspect.definer-acl-changed", "", "", {
              check: "fingerprint",
            }),
          ]
        : []),
      ...facts.crossCheckFailures.map((f) =>
        diagnostic("introspect.definer-acl-changed", "", "", {
          check: "privilege",
          function: `${f.schema}.${f.name}(${f.identityArguments})`,
          role: f.role,
          privilege: f.privilege,
        })
      ),
    ]
    const diagnostics = [
      ...extractDiagnostics,
      ...reversed.diagnostics,
      ...changed,
    ]
    const ok = !hasErrors(diagnostics)
    // Тека лише з помилками класу ремонту записується (спека декларацій
    // функцій §5.1): `ok` лишається `false`, а `written` каже `invoke` писати.
    // Будь-яка інша помилка — нічого не записано, як і досі.
    const repairOnly =
      !ok &&
      diagnostics.every((d) => d.severity !== "error" || isRepairError(d))
    return {
      ok,
      ...(repairOnly ? { written: true as const } : {}),
      changes: ok || repairOnly ? reversed.changes : [],
      diagnostics,
      data: { schemas: [...scope.schemas] },
    }
  },
  present: {},
})

export interface DiffData {
  /** Дії плану «база → метадані» в порядку двигуна. */
  plan: EngineAction[]
  differences: CatalogDifference[]
  diagnostics: Diagnostic[]
  /**
   * `absent` — у базі немає жодного об'єкта стану застосування (схема
   * `simetra`, marker, ledger): їх створить перше застосування, тож у плані й
   * відмінностях їх немає. Частковий стан — `present` і звичайна різниця.
   */
  applyState: "absent" | "present"
  /** Немає ні дій, ні відмінностей, ні помилок. */
  empty: boolean
}

type Qualified = { schema: string; name: string }

/** Імена фільтра (`schema.table` чи `table`) у таблиці обох моделей. */
function resolveTables(
  filter: readonly string[],
  known: readonly Qualified[]
): { tables: Qualified[]; unknown: string[] } {
  const tables: Qualified[] = []
  const unknown: string[] = []
  for (const entry of filter) {
    const dot = entry.indexOf(".")
    const hits = known.filter((t) =>
      dot < 0
        ? t.name === entry
        : t.schema === entry.slice(0, dot) && t.name === entry.slice(dot + 1)
    )
    if (hits.length === 0) unknown.push(entry)
    tables.push(...hits)
  }
  return { tables, unknown }
}

/**
 * Чи стосується ідентичність двигуна однієї з таблиць: сама таблиця, її
 * колонки, обмеження, тригери, політики, типові значення, пов'язані з нею
 * індекси, енами й послідовності (`related`) і обгортки (`comment:(…)`,
 * `acl:(…)`) над будь-чим із цього. Індекс, енам і послідовність у Postgres
 * адресуються схемою, а не таблицею, тож зв'язок з таблицею дають моделі.
 */
function touchesTables(
  tables: readonly Qualified[],
  related: ReadonlySet<string>,
  language: "engine" | "unit"
): (id: string) => boolean {
  // `StableId` двигуна й ідентичність одиниці — різні мови: двигун
  // лишає великі літери без лапок, одиниця їх ставить. Рядки не змішуємо.
  const own = new Set(
    tables.map((t) =>
      language === "unit"
        ? unitIdentity("table", t.schema, t.name)
        : // eslint-disable-next-line no-restricted-syntax -- StableId двигуна, не ідентичність одиниці
          `table:${t.schema}.${t.name}`
    )
  )
  const prefixes = tables.map((t) => `${t.schema}.${t.name}.`)
  const inTable = (key: string): boolean => {
    if (language === "engine") return prefixes.some((p) => key.startsWith(p))
    const parts = identityParts(`:${key}`)
    return (
      parts.length >= 3 &&
      tables.some((t) => t.schema === parts[0] && t.name === parts[1])
    )
  }
  const sub = /^(column|constraint|trigger|rule|policy|default):(.*)$/
  const touches = (id: string): boolean => {
    if (own.has(id) || related.has(id)) return true
    const m = sub.exec(id)
    if (m !== null) return inTable(m[2]!)
    const wrapped = /^(?:comment|acl|securityLabel):\((.*)\)/.exec(id)
    return wrapped !== null && touches(wrapped[1]!)
  }
  return touches
}

/**
 * Ціль дії — те, що вона створює чи знищує. Лише в дій без них (GRANT,
 * `ENABLE RLS`, `REPLICA IDENTITY`) ціль видно в `consumes`; інакше
 * `consumes` — залежності, і FK чужої таблиці потрапив би у фільтр таблиці,
 * на яку посилається.
 */
function targetsOf(a: EngineAction): string[] {
  const own = [...a.produces, ...a.destroys]
  return own.length > 0 ? own : a.consumes
}

/** Частини `a.b.c` з лапками Postgres; `undefined` — не ім'я. */
function nameParts(text: string): string[] | undefined {
  const parts: string[] = []
  const part = /\s*(?:"((?:[^"]|"")+)"|([A-Za-z_][\w$]*))\s*(\.|$)/y
  while (part.lastIndex < text.length) {
    const m = part.exec(text)
    if (m === null) return undefined
    parts.push(
      m[1] === undefined ? m[2]!.toLowerCase() : m[1].replace(/""/g, '"')
    )
    if (m[3] === "") break
  }
  return parts.length > 0 ? parts : undefined
}

/**
 * Енами й послідовності названих таблиць. Вони адресуються схемою, а не
 * таблицею, тож зв'язок дають колонки (тип, identity, `nextval` у типовому
 * значенні) і `OWNED BY` одиниць — з обох моделей: енам нової колонки є
 * лише в бажаній, видаленої — лише в цільовій.
 */
function dependentIds(
  keys: ReadonlySet<string>,
  models: readonly NarrowModel[]
): { engine: Set<string>; unit: Set<string> } {
  const enums = new Set(
    models.flatMap((m) => m.enumTypes.map((e) => `${e.schema}.${e.name}`))
  )
  // Те саме в двох мовах: `StableId` двигуна для плану й діагностики,
  // ідентичність одиниці — для шляхів `units.…`
  const ids = new Set<string>()
  const unitIds = new Set<string>()
  const sequence = (schema: string, parts: string[] | undefined) => {
    if (parts === undefined || parts.length > 2) return
    const qualified = parts.length === 2 ? parts : [schema, parts[0]!]
    const key = qualified.join(".")
    // eslint-disable-next-line no-restricted-syntax -- StableId двигуна, не ідентичність одиниці
    ids.add(`sequence:${key}`).add(`sequenceOwnedBy:${key}`)
    unitIds
      .add(unitIdentity("sequence", ...qualified))
      .add(unitIdentity("sequenceOwnedBy", ...qualified))
  }
  for (const table of models.flatMap((m) => m.tables)) {
    if (!keys.has(`${table.schema}.${table.name}`)) continue
    for (const column of table.columns) {
      const type = logicalTypeOf(column.type.replace(/(\[\])+$/, ""), enums)
      if (type.form === "enum") ids.add(`type:${type.schema}.${type.name}`)
      if (column.identity !== undefined)
        sequence(table.schema, [column.identity.sequence])
      const next = /nextval\('((?:[^']|'')+)'::regclass\)/.exec(
        column.default ?? ""
      )
      if (next !== null)
        sequence(table.schema, nameParts(next[1]!.replace(/''/g, "'")))
    }
  }
  for (const unit of models.flatMap((m) => m.units)) {
    if (unit.class !== "sequenceOwnedBy") continue
    const owner = /OWNED\s+BY\s+(.+?)\s*;?\s*$/i.exec(unit.sql)
    const parts = owner === null ? undefined : nameParts(owner[1]!)
    // `schema.table.column` або `table.column` у схемі послідовності
    const table =
      parts === undefined
        ? undefined
        : parts.length === 3
          ? `${parts[0]}.${parts[1]}`
          : parts.length === 2
            ? `${unit.schema}.${parts[0]}`
            : undefined
    if (table !== undefined && keys.has(table))
      sequence(unit.schema, identityParts(unit.identity))
  }
  return { engine: ids, unit: unitIds }
}

/**
 * Чи належить ідентичність двигуна якійсь таблиці моделей, її індексу чи
 * енаму: лише тоді фільтр може судити, що вона поза названими таблицями.
 * Функція, в'юха, роль чи грант-одиниця таблиці не мають — їх не відкидаємо.
 */
function attributable(models: readonly NarrowModel[]): (id: string) => boolean {
  const indexes = new Set(
    models.flatMap((m) =>
      m.tables.flatMap((t) =>
        t.indexes.map((i) => `index:${t.schema}.${i.name}`)
      )
    )
  )
  const enums = new Set(
    models.flatMap((m) => m.enumTypes.map((e) => `type:${e.schema}.${e.name}`))
  )
  const tableKinds = /^(?:table|column|constraint|trigger|rule|policy|default):/
  const check = (id: string): boolean => {
    const wrapped = /^(?:comment|acl|securityLabel):\((.*)\)/.exec(id)
    if (wrapped !== null) return check(wrapped[1]!)
    return tableKinds.test(id) || indexes.has(id) || enums.has(id)
  }
  return check
}

/**
 * Звуження звірки до названих таблиць (§10.3 спеки П2: звірка документа з
 * його ТЧ і регістрами, а не всієї бази) разом з їхніми енамами й
 * послідовностями. Діагностика двигуна (без файлу) відкидається лише тоді,
 * коли її об'єкт належить іншій таблиці; без атрибуції вона лишається, бо
 * помилка, яку не віднести до таблиці, може стосуватися й названих.
 */
export function narrow(
  data: Omit<DiffData, "empty" | "applyState">,
  tables: readonly Qualified[],
  models: readonly NarrowModel[]
): Omit<DiffData, "empty" | "applyState"> {
  const keys = new Set(tables.map((t) => `${t.schema}.${t.name}`))
  const indexes = new Set(
    models.flatMap((m) =>
      m.tables
        .filter((t) => keys.has(`${t.schema}.${t.name}`))
        .flatMap((t) => t.indexes.map((i) => `index:${t.schema}.${i.name}`))
    )
  )
  const dependent = dependentIds(keys, models)
  const owned = attributable(models)
  const touches = touchesTables(
    tables,
    new Set([...indexes, ...dependent.engine]),
    "engine"
  )
  const touchesUnit = touchesTables(tables, dependent.unit, "unit")
  const tablePaths = [...keys].map((k) => `tables.${k}`)
  const enumPaths = new Set(
    [...dependent.engine]
      .filter((id) => id.startsWith("type:"))
      .map((id) => `enumTypes.${id.slice("type:".length)}`)
  )
  return {
    plan: data.plan.filter((a) => targetsOf(a).some(touches)),
    differences: data.differences.filter(
      (d) =>
        tablePaths.some((p) => d.path === p || d.path.startsWith(`${p}.`)) ||
        enumPaths.has(d.path) ||
        (d.path.startsWith("units.") &&
          touchesUnit(d.path.slice("units.".length)))
    ),
    diagnostics: data.diagnostics.filter((d) => {
      const object = d.params?.object
      return (
        d.file !== "" ||
        typeof object !== "string" ||
        !owned(object) ||
        touches(object)
      )
    }),
  }
}

type NarrowModel = {
  tables: {
    schema: string
    name: string
    columns: Pick<CatalogColumn, "type" | "default" | "identity">[]
    indexes: { name: string }[]
  }[]
  enumTypes: Qualified[]
  units: Pick<CatalogUnit, "class" | "identity" | "schema" | "sql">[]
}

export const diffTool = defineTool({
  name: "diff",
  description:
    "Compare the live database with the metadata through a throwaway shadow database: the plan from the database to the metadata, catalog differences and diagnostics. The connection comes from the server's environment; the target is only read. `tables` narrows the plan, differences and table-attributed diagnostics to the named tables. While the platform's apply state is absent from the database (`applyState`), creating it is not a difference.",
  input: z.strictObject({
    tables: z
      .array(z.string().min(1))
      .min(1)
      .optional()
      .meta({ description: "Tables to compare: `schema.table` or `table`." }),
  }),
  files: "read",
  database: "read",
  data: "none",
  destructive: false,
  async run({ dir, database }, input): Promise<RunOutcome<DiffData, "read">> {
    const compiled = await compile(await readMetadataDir(dir))
    const model: CompiledModel | undefined = compiled.model
    if (model === undefined)
      return { ok: false, changes: [], diagnostics: compiled.diagnostics }
    const engine = await loadEngine()
    const { createApplyDatabase } = await import("../schema-engine")
    const compared = await withDatabase(
      required(database),
      "diff",
      async (db) => {
        const reader = createApplyDatabase({ readOnly: true })
        // Відкладені колонки цілі знає лише її marker: пошкоджений стан — та
        // сама відмова, що в плані й `introspect`, інакше звірка радила б
        // прибрати їх
        const state = await reader.transaction(
          db.target,
          "rollback",
          readApplyState
        )
        if (state.status === "corrupt") return { refusal: [state.diagnostic] }
        // Той самий бажаний стан і межа, що й у застосування: звірка бачить
        // стан застосування так само, як `apply`
        const desired = await desiredForApply(
          model,
          deferredColumns(state, model, undefined)
        )
        // Та сама передперевірка власників, що в плані: двигун не будує
        // витягу цілі з об'єктом ролі, членом якої роль сесії не є
        const membership = await checkOwnerMembership(
          reader,
          db.target,
          desired.scope,
          "engine.owner-not-member"
        )
        if (membership.refusal !== undefined)
          return { refusal: [membership.refusal] }
        // Усі ролі гранту бажаного SQL — до тіні, як у плані: тінь без ролі
        // впала б сирою помилкою гранту (спека designer §3.2)
        const roles = await checkRoles(
          reader,
          db.target,
          desired.sql,
          model.policyFunctions,
          await loadSqlParser()
        )
        if (roles.refusal !== undefined) return { refusal: roles.refusal }
        // Функції тригерів провайдера поза межею — у тінь до засіву, як у плані
        const seeds = await reader.transaction(db.target, "rollback", (tx) =>
          readShadowEnvironment(tx, desired.scope)
        )
        if (!seeds.ok) return { refusal: seeds.diagnostics }
        return {
          comparison: await compareWithDesired(
            engine,
            { target: db.target, environment: seeds.statements },
            desired.sql,
            desired.scope,
            desired.diagnostics
          ),
        }
      }
    )
    if (!compared.ok)
      return {
        ok: false,
        changes: [],
        diagnostics: [...compiled.diagnostics, ...failureDiagnostics(compared)],
      }
    if (compared.value.refusal !== undefined)
      return {
        ok: false,
        changes: [],
        diagnostics: [
          ...compiled.diagnostics,
          ...compared.value.refusal.map(fromEngine),
        ],
      }
    const comparison = compared.value.comparison
    const diagnostics = [
      ...compiled.diagnostics,
      ...comparison.diagnostics.map(fromEngine),
    ]
    if (comparison.status === "shadow-failed")
      return { ok: false, changes: [], diagnostics }

    const state = applyStateOf(comparison.target, comparison.plan, model)
    // База без жодного застосування збігається з метаданими (критерій
    // прийому після `introspect`): створення стану — справа першого
    // застосування, а не відмінність. Роль у `consumes` гранту — отримувач,
    // а не ціль, тож дію вирішують інші її цілі
    const ownedAction = (a: EngineAction) => {
      const targets = targetsOf(a).filter((id) => !id.startsWith("role:"))
      return targets.length > 0 && targets.every(state.owns)
    }
    let data: Omit<DiffData, "empty" | "applyState"> =
      state.state === "absent"
        ? {
            plan: comparison.plan.actions.filter((a) => !ownedAction(a)),
            differences: comparison.differences.filter(
              (d) => !state.ownsPath(d.path)
            ),
            diagnostics,
          }
        : {
            plan: comparison.plan.actions,
            differences: comparison.differences,
            diagnostics,
          }
    if (input.tables !== undefined) {
      const models = [comparison.target.model, comparison.desired.model]
      const { tables, unknown } = resolveTables(
        input.tables,
        models.flatMap((m) => m.tables)
      )
      if (unknown.length > 0)
        throw new UsageError(
          `Unknown tables in the filter: ${unknown.join(", ")}. They are neither in the database nor in the metadata. Nothing compared.`
        )
      data = narrow(data, tables, models)
    }
    // Код виходу й зведення судять за звуженими діагностиками
    const ok = !hasErrors(data.diagnostics)
    return {
      ok,
      changes: [],
      diagnostics: data.diagnostics,
      data: {
        ...data,
        applyState: state.state,
        empty: ok && data.plan.length === 0 && data.differences.length === 0,
      } satisfies DiffData,
    }
  },
  present: {
    text: (data, v) =>
      data === undefined ? undefined : renderDiff(data, v.report),
  },
})
