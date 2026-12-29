import {
  CommandFailure,
  metadataRefSchema,
  PINNED_SESSION_SETTINGS,
  type CommandError,
  type Operation,
  type ServerReadQuery,
  type RuntimeCatalog,
  type RuntimeObject,
  type SessionClaims,
} from "simetra/model"
import { expect, vi } from "vitest"
import {
  createCommandRuntime,
  type CommandRuntime,
  type CommandRuntimeOptions,
} from "../runtime"
import { recordingSink } from "./diagnostics-support"
import { fakeDatabase, type Answer, type Call } from "./fake-database"
import { COMPANY, ID, catalog, rootCatalog } from "./fixtures"

/**
 * Обв'язка тестів команд: оператори транзакції цілими рядками, відповіді
 * бази за замовчуванням і рантайм на порт-фейку.
 */

export const USER = "44444444-4444-4444-8444-444444444444"
// Claim аноніма — явно: сесію без нього рантайм відмовляє ще до бази.
export const session = {
  sub: "user-1",
  role: "simetra_user",
  is_anonymous: false,
}
export const CLIENT = { kind: "Catalog" as const, name: "Client" }
export const RIGHTS = { kind: "Catalog" as const, name: "RightsRole" }
export const TICKET = { kind: "Catalog" as const, name: "Ticket" }
export const ROLE_ASSIGNMENT = {
  kind: "Catalog" as const,
  name: "RoleAssignment",
}

export const BEGIN = {
  text: "BEGIN ISOLATION LEVEL READ COMMITTED",
  params: [],
}
/** Вираз оператора claims, що закріплює одне налаштування T0 (спека П4 §6.5 крок 2). */
export const pinnedSetting = ({
  name,
  value,
}: {
  name: string
  value: string
}) => `pg_catalog.set_config('${name}', '${value.replaceAll("'", "''")}', true)`
// Закріплені налаштування — з переліку T0 у його порядку (спека П4 §6.5 крок 2).
export const CLAIMS = {
  text:
    "SELECT pg_catalog.set_config('request.jwt.claims', $1, true), " +
    PINNED_SESSION_SETTINGS.map(pinnedSetting).join(", "),
  params: [JSON.stringify(session)],
}
/** `statement_timeout` окремим оператором: межа читання, прелюдія бюджету команди. */
export const statementTimeout = (ms: string) => ({
  text: "SELECT pg_catalog.set_config('statement_timeout', $1, true)",
  params: [ms],
})
/**
 * Claims команди: claims читання плюс межі часу транзакції. Типово — бюджет
 * 60 с (стеля оператора 30 с, простій і `transaction_timeout` — 61 с) і
 * `lock_timeout` 5 с.
 */
export const commandClaims = (
  statement = "30000",
  lock = "5000",
  idle = "61000"
) => ({
  text:
    CLAIMS.text +
    // Скидання режиму злиття сигналів: той самий оператор.
    ", pg_catalog.set_config('simetra.signal_mode', '', true)" +
    ", pg_catalog.set_config('statement_timeout', $2, true)" +
    ", pg_catalog.set_config('lock_timeout', $3, true)" +
    ", pg_catalog.set_config('idle_in_transaction_session_timeout', $4, true)" +
    ", CASE WHEN pg_catalog.current_setting('server_version_num')::int >= 170000" +
    " THEN pg_catalog.set_config('transaction_timeout', $4, true) END" +
    // «Зараз» спроби — тим самим оператором.
    ", pg_catalog.to_char(pg_catalog.transaction_timestamp() AT TIME ZONE 'UTC'," +
    ` 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS now`,
  params: [JSON.stringify(session), statement, lock, idle],
})
/** Налаштування режиму `codeSnapshot`: як у команди, а роль — останньою. */
export const codeSnapshotSetup = (
  role: string,
  ...limits: Parameters<typeof commandClaims>
) => {
  const { text, params } = commandClaims(...limits)
  return {
    text: `${text}, pg_catalog.set_config('role', $5, true)`,
    params: [...params, role],
  }
}
/** `BEGIN` транзакції серверного читання: один знімок на всі частини. */
export const READ_BEGIN = {
  text: "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
  params: [],
}
/**
 * Налаштування транзакції читання одним оператором: claims, стеля оператора,
 * запобіжник `transaction_timeout` (бюджет + 1 с) і роль останньою. Типово —
 * бюджет і стеля 15 с під роллю команд (запасний шлях).
 */
export const readSetup = (
  role = "simetra_command",
  statement = "15000",
  guard = "16000",
  claims: object = session
) => ({
  text:
    CLAIMS.text +
    ", pg_catalog.set_config('statement_timeout', $2, true)" +
    ", CASE WHEN pg_catalog.current_setting('server_version_num')::int >= 170000" +
    " THEN pg_catalog.set_config('transaction_timeout', $3, true) END" +
    ", pg_catalog.set_config('role', $4, true)",
  params: [JSON.stringify(claims), statement, guard, role],
})
/** The database clock the default answers give to a command. */
export const HARNESS_NOW = "2026-06-15T09:30:00.123456Z"
/** The row version epoch the default answers give. */
export const HARNESS_EPOCH = "f".repeat(64)

/** Епоха версій бази — оператор після налаштування, уже під роллю читання. */
export const EPOCH = {
  text: 'SELECT "simetra"."row_version_epoch"() AS epoch',
  params: [],
}
export const ROLE = { text: 'SET LOCAL ROLE "simetra_command"', params: [] }
export const CURRENT_USER = {
  text: 'SELECT "simetra"."current_user_id"() AS user_id',
  params: [],
}
export const COMMIT = { text: "COMMIT", params: [] }
export const ROLLBACK = { text: "ROLLBACK", params: [] }
export const OPEN: Call[] = [
  { connect: true },
  BEGIN,
  commandClaims(),
  ROLE,
  CURRENT_USER,
]

export const context = (
  action: string,
  object: string,
  root: string,
  prefix = "",
  day = ""
) => ({
  text:
    "SELECT pg_catalog.set_config('simetra.command', $1, true), " +
    "pg_catalog.set_config('simetra.number_prefix', $2, true), " +
    "pg_catalog.set_config('simetra.document_day', $3, true)",
  params: [JSON.stringify({ action, object, root }), prefix, day],
})
export const call = (fn: string, args: string, params: (string | null)[]) => ({
  text: `SELECT "public"."${fn}"(${args}) AS r`,
  params,
})
export const SAVE = "$1::jsonb, $2::bigint, $3::jsonb"

/** Допуск нового рядка: перша дія `create` об'єкта з `beforeWrite`. */
export const admitCreate = (table: string, scope: string | null = COMPANY) => ({
  text: `SELECT "public"."${table}_admit"($1::text, $2::uuid, $3::uuid)`,
  params: ["create", null, scope],
})
/** Аргументи `<t>_lock` — першої дії зміни рядка об'єкта з `beforeWrite`. */
export const LOCK = "$1::text, $2::uuid, $3::bigint, $4::jsonb, $5::text[]"

/** Рядок ядра клієнта: `version` — числом, як `to_jsonb` дає `integer`. */
export const coreRow = (id = ID, version = 1) =>
  JSON.stringify({ id, version, code: "A", company_id: COMPANY })

/** Відповідь `save` за полями: рядок ядра й версія під його замком. */
export const fieldSave = (row: string, previousVersion: number) =>
  JSON.stringify({
    row: JSON.parse(row) as unknown,
    previousVersion: String(previousVersion),
  })

export type Override = (
  text: string,
  params: readonly (string | null)[]
) => Answer | undefined

/** Рядок фактів ролі входу без жодного привілею: рантайм створюється. */
export const LOGIN_FACTS_NONE = {
  owner: "f",
  superuser: "f",
  bypassrls: "f",
  createrole: "f",
  server_files: "f",
  read_all_data: "f",
  write_all_data: "f",
  database_owner: "f",
  provider_login: "f",
}

/**
 * Відповідь `simetra.applied_runtime_catalog()` бази, застосованої з
 * `applied`: порт віддає `jsonb` текстом.
 */
export const appliedCatalogAnswer = (applied: RuntimeCatalog): Answer => ({
  rows: [{ applied: JSON.stringify({ catalog: applied }) }],
})

/**
 * Відповіді бази за замовчуванням; `override` — лише те, про що кейс.
 * `applied` — застосований каталог: за замовчуванням каталог фікстури.
 */
export function answer(
  text: string,
  applied = catalog,
  params: readonly (string | null)[] = []
): Answer {
  if (text.includes("current_user_id")) return { rows: [{ user_id: USER }] }
  if (text === commandClaims().text) return { rows: [{ now: HARNESS_NOW }] }
  if (text.includes("applied_runtime_catalog"))
    return appliedCatalogAnswer(applied)
  // Факти про схему й функцію каталогу: база застосована.
  if (text.includes("AS function_exists")) {
    return { rows: [{ schema_exists: "t", function_exists: "t" }] }
  }
  // Факти ролі входу — раніше за членство: той самий `pg_has_role` у тексті.
  if (text.includes("AS provider_login")) return { rows: [LOGIN_FACTS_NONE] }
  if (text.includes("pg_has_role")) return { rows: [{ member: "t" }] }
  // База з епохою: без неї команда відкочується (`docs/architecture/client-write.md` «Версія рядка»).
  if (text.includes("row_version_epoch"))
    return { rows: [{ epoch: HARNESS_EPOCH }] }
  if (text.includes("rights_role_")) {
    return { rows: [{ r: JSON.stringify({ id: ID, version: 1, code: "R" }) }] }
  }
  // Форму відповіді `save` визначає лише `p_expected_values` (`write-core.md` «Зміна шапки»).
  if (text.includes('_save"(') && params[2] != null) {
    return { rows: [{ r: fieldSave(coreRow(), 7) }] }
  }
  if (text.endsWith("AS r")) return { rows: [{ r: coreRow() }] }
  return {}
}

/** Об'єкт каталогу за сирим `object` входу; кидаючий геттер — не відомий. */
function rawObjectOf(
  catalog: RuntimeCatalog,
  raw: unknown
): RuntimeObject | undefined {
  try {
    const ref = metadataRefSchema.safeParse(
      (raw as { object?: unknown } | null | undefined)?.object
    )
    if (!ref.success) return undefined
    return catalog.objects.find(
      (o) => o.kind === ref.data.kind && o.name === ref.data.name
    )
  } catch {
    return undefined
  }
}

/**
 * Спільна перевірка правила `object` (`docs/architecture/data-read.md` «Дві форми»): помилка з `path` чи
 * `attributes` називає відомий каталогу `object`, і ключ запису в її шляху —
 * `keyName`, а не структурне `id`. Винятки — немає об'єкта, до якого
 * прив'язати: `path: "object"` невідомого об'єкта і відмови схеми до розбору
 * операції, коли сирий `object` входу (у пакеті — операції за індексом
 * шляху чи `operationIndex`) не знаходиться в каталозі.
 */
export function expectErrorObject(
  catalog: RuntimeCatalog,
  input: unknown,
  error: CommandError
): void {
  if (error.path === undefined && error.attributes === undefined) return
  if (error.object === undefined) {
    // Невідомий об'єкт чи регістр запиту: прив'язати шлях нема до чого.
    if (error.path === "object" || error.path === "register") return
    const [head = ""] = (error.path ?? "").split(".")
    const raws = !Array.isArray(input)
      ? [input]
      : error.operationIndex !== undefined
        ? [(input as unknown[])[error.operationIndex]]
        : /^\d+$/.test(head)
          ? [(input as unknown[])[Number(head)]]
          : (input as unknown[])
    expect(
      raws.every((raw) => rawObjectOf(catalog, raw) === undefined),
      `error without object: ${JSON.stringify(error)}`
    ).toBe(true)
    return
  }
  const { kind, name } = error.object
  // Помилка читання регістра називає регістр (`docs/architecture/registers.md`): шлях — відносно
  // джерела, правило ключа об'єкта до нього не застосовне.
  if (catalog.registers?.some((r) => r.kind === kind && r.name === name)) {
    return
  }
  const object = catalog.objects.find((o) => o.kind === kind && o.name === name)
  expect(object, `object outside the catalog: ${kind}.${name}`).toBeDefined()
  // Шлях застосунку з `ctx.reject` — довільний: правило ключа його не чіпає.
  if (error.code === "command.rejected" || error.path === undefined) return
  const keys = [
    object!.keyName,
    ...object!.tabularSections.map((s) => s.keyName),
  ]
  if (!keys.includes("id")) {
    expect(
      error.path.split("."),
      `structural id in ${error.path}`
    ).not.toContain("id")
  }
}

/** Відмова виклику — через {@link expectErrorObject}, далі як була. */
async function checked<T>(
  catalog: RuntimeCatalog,
  input: unknown,
  call: Promise<T>
): Promise<T> {
  try {
    return await call
  } catch (error) {
    if (error instanceof CommandFailure) {
      expectErrorObject(catalog, input, error.error)
    }
    throw error
  }
}

/** Рантайм, кожна відмова якого проходить спільну перевірку `object`. */
export const checkedRuntime = (
  runtime: CommandRuntime,
  catalog: RuntimeCatalog
): CommandRuntime => ({
  catalog: runtime.catalog,
  withRequest: (context) =>
    checkedRuntime(runtime.withRequest(context), catalog),
  run: (session: SessionClaims, input, options) =>
    checked(catalog, input, runtime.run(session, input, options)),
  read: <Q extends ServerReadQuery>(session: SessionClaims, query: Q) =>
    checked(catalog, query, runtime.read(session, query)),
  // Відмова частини — тим самим правилом, що й відмова читання її запиту.
  readParts: async (session, parts, options) => {
    const result = await checked(
      catalog,
      parts,
      runtime.readParts(session, parts, options)
    )
    result.items.forEach((item, i) => {
      const part = parts[i]!
      if (!item.ok && part.type === "query") {
        expectErrorObject(catalog, part.query, item.error)
      }
    })
    return result
  },
  report: (...args) => runtime.report(...args),
  fill: (session, input) =>
    checked(catalog, input, runtime.fill(session, input)),
  rightsSnapshot: (session) => runtime.rightsSnapshot(session),
  authorizeChannels: (session, channels) =>
    runtime.authorizeChannels(session, channels),
  checkUpload: (...args) => runtime.checkUpload(...args),
  attachFile: (...args) => runtime.attachFile(...args),
  reconcileFiles: (store, options) => runtime.reconcileFiles(store, options),
  bindFileStore: (store) => runtime.bindFileStore(store),
  rebindFileStore: (store) => runtime.rebindFileStore(store),
  acceptInvitation: (...args) => runtime.acceptInvitation(...args),
  workspaces: (...args) => runtime.workspaces(...args),
  principalEnroll: (...args) => runtime.principalEnroll(...args),
  principalSession: (...args) => runtime.principalSession(...args),
  systemSession: (...args) => runtime.systemSession(...args),
  principalKeys: (...args) => runtime.principalKeys(...args),
})

export async function setup(
  override: Override = () => undefined,
  options: Partial<CommandRuntimeOptions> = {},
  connectError?: unknown
) {
  let connects = 0
  const db = fakeDatabase({
    // База застосована з каталогом, з яким кейс створює рантайм.
    query: (text, params) =>
      override(text, params) ??
      answer(
        text,
        (options.catalog as RuntimeCatalog | undefined) ?? catalog,
        params
      ),
    // Перше з'єднання — створення рантайму.
    connect: () =>
      connectError !== undefined && connects++ > 0
        ? { error: connectError }
        : undefined,
  })
  // Журнал виклику — пакети записів: кожен пакет — один виклик.
  const log = recordingSink()
  const runtime = await createCommandRuntime({
    database: db.database,
    catalog,
    diagnostics: log,
    ...options,
  })
  db.calls.splice(0)
  return {
    db,
    // Каталог опцій — уже прийнятий рантаймом, тож тієї самої форми.
    runtime: checkedRuntime(
      runtime,
      (options.catalog as RuntimeCatalog | undefined) ?? catalog
    ),
    log,
  }
}

export const create = {
  action: "create",
  object: CLIENT,
  id: ID,
  values: { code: "A", company: COMPANY },
} satisfies Operation
export const createCall = call("client_save", SAVE, [
  JSON.stringify({ id: ID, code: "A", company_id: COMPANY }),
  null,
  null,
])

/** `create` призначення — фаза прав — і її фаза в черзі. */
export const assign = (id: string) =>
  ({
    action: "create",
    object: ROLE_ASSIGNMENT,
    id,
    values: { code: "G", company: COMPANY },
  }) satisfies Operation
export const assignPhase = (id: string) => [
  context("administerRights", "role_assignment", id),
  call("role_assignment_save", SAVE, [
    JSON.stringify({ id, code: "G", company_id: COMPANY }),
    null,
    null,
  ]),
]

export const ORGANIZATION = { kind: "Catalog" as const, name: "Organization" }
export const ORG_MEMBER = { kind: "Catalog" as const, name: "OrgMember" }
export const BRANCH = { kind: "Catalog" as const, name: "Branch" }
/** Id кореня й рядка членства, які генерує T3. */
export const ROOT = "55555555-5555-4555-8555-555555555555"
export const MEMBER_ROW = "66666666-6666-4666-8666-666666666666"
export const CREATE_ROOT = "$1::jsonb, $2::jsonb, $3::uuid"

/** Id генерує T3: тест підставляє їх по черзі — корінь, далі рядок членства. */
export const generatedIds = (...ids: string[]) => {
  const spy = vi.spyOn(globalThis.crypto, "randomUUID")
  for (const id of ids)
    spy.mockReturnValueOnce(
      id as `${string}-${string}-${string}-${string}-${string}`
    )
  return spy
}

/** Результат ядра кореня: обидва рядки видимі творцю. */
export const rootResult = (
  root: Record<string, unknown> = { id: ROOT, version: 1, code: "A" },
  member: Record<string, unknown> | null = {
    id: MEMBER_ROW,
    version: 1,
    org_id: ROOT,
    user_id: USER,
    title: "T",
  }
) => JSON.stringify({ root, member })

/** Рантайм над каталогом із коренями; ядро кореня відповідає `rootResult`. */
export const setupRoots = (
  override: Override = () => undefined,
  options: Partial<CommandRuntimeOptions> = {}
) =>
  setup(
    (text, params) =>
      override(text, params) ??
      (text.includes("_create_root")
        ? { rows: [{ r: rootResult() }] }
        : undefined),
    { catalog: rootCatalog, ...options }
  )

export const createOrganization = {
  action: "create",
  object: ORGANIZATION,
  values: { code: "A" },
  creatorMember: { title: "T" },
} satisfies Operation
