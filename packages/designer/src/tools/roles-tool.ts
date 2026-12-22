import { existsSync } from "node:fs"
import pg from "pg"
import { diagnostic, readProjectFile, type Diagnostic } from "simetra/compiler"
import {
  PLATFORM_LOGIN_ROLES,
  PROVIDER_LOGIN_ROLES,
  PROVIDER_OWNER_ROLES,
  sortLanguageOf,
} from "simetra/model"
import {
  ensurePostgresCluster,
  postgresClusterSet,
  type ApplyDatabase,
  type PlatformRoleOutcome,
  type PostgresClusterOutcome,
} from "simetra/schema"
import { z } from "zod"
import { isLocalHost } from "../testing/development"
import { failureDiagnostics, withDatabase } from "../io/database"
import { readMetadataDir } from "../io/metadata-dir"
import { fromEngine, required } from "./database-tools"
import { defineTool, type DatabaseContext, type RunOutcome } from "./types"

const PROJECT_FILE = "project.meta.json"

/**
 * Що `roles` свідомо не зробив, і чому: грант на таблицю ідентичності, якої ще
 * немає (ім'я — `<схема>.<таблиця>:TRIGGER`).
 */
export interface SkippedRole {
  name: string
  reason: "identity-table-missing"
}

/** Роль входу, якій `roles` поставив пароль розробника, і його змінна. */
export interface DevPassword {
  role: string
  variable: string
}

export interface RolesData {
  roles: PlatformRoleOutcome[]
  skipped: SkippedRole[]
  /** Лише з `devPasswords`: створені ролі входу, яким поставлено пароль. */
  passwords?: DevPassword[]
}

const [AUTH_ROLE] = PROVIDER_LOGIN_ROLES
if (AUTH_ROLE === undefined)
  throw new Error("the platform data has no auth login role")

/**
 * Змінні середовища з паролями розробника ролей входу
 * (спека профілю §3.4): імена ролей — з даних T0, змінні — ті самі, що в
 * стеку розробки (`login-secrets.env`).
 */
export const DEV_PASSWORD_VARIABLES: readonly DevPassword[] = [
  {
    role: PROVIDER_OWNER_ROLES,
    variable: "SIMETRA_OWNER_DEV_PASSWORD",
  },
  { role: AUTH_ROLE, variable: "SIMETRA_AUTH_DEV_PASSWORD" },
  {
    role: PLATFORM_LOGIN_ROLES.runtime,
    variable: "SIMETRA_RUNTIME_DEV_PASSWORD",
  },
  {
    role: PLATFORM_LOGIN_ROLES.signals,
    variable: "SIMETRA_SIGNALS_DEV_PASSWORD",
  },
]

/**
 * Паролі розробника за роллю або відмови до будь-якого з'єднання: хост, який
 * візьме `pg` (`?host=`, `PGHOST` теж), — лише ця машина, бо відомий пароль
 * на спільному сервері відкрив би його; кожна змінна задана й не порожня.
 * Значення в діагностики не потрапляють — лише імена змінних і хост.
 */
export function devPasswordsFrom(
  env: Readonly<Record<string, string | undefined>>,
  url: string
):
  | { ok: true; passwords: Map<string, string> }
  | { ok: false; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = []
  let host: string | undefined
  try {
    host = new pg.Client({ connectionString: url }).host
  } catch {
    // Рядок, який не розбирається, не показується: він несе облікові дані
    host = undefined
  }
  if (!isLocalHost(host))
    diagnostics.push(
      diagnostic("roles.dev-passwords-remote", "", "", {
        host: host === undefined || host === "" ? "(none)" : host,
      })
    )
  const passwords = new Map<string, string>()
  for (const { role, variable } of DEV_PASSWORD_VARIABLES) {
    const value = env[variable]
    if (value === undefined || value === "")
      diagnostics.push(
        diagnostic("roles.dev-password-missing", "", "", { variable })
      )
    else passwords.set(role, value)
  }
  return diagnostics.length > 0
    ? { ok: false, diagnostics }
    : { ok: true, passwords }
}

/**
 * Мова сортування з файлу проєкту або відмова для теки без придатного файлу. Без проєкту невідомо, чий це кластер, тож ролі не створюються
 * зовсім, а не частково. Читається лише файл проєкту, тим самим читачем, що й
 * `compile`: маршрут прийому кличе `roles` першим, коли решти теки ще немає.
 */
export async function readRolesProject(
  dir: string
): Promise<
  { ok: true; sortLanguage: string } | { ok: false; diagnostics: Diagnostic[] }
> {
  const text = existsSync(dir)
    ? (await readMetadataDir(dir)).get(PROJECT_FILE)
    : undefined
  if (text === undefined)
    return {
      ok: false,
      diagnostics: [diagnostic("project.missing", PROJECT_FILE, "")],
    }
  const read = readProjectFile(text)
  return read.project === undefined
    ? { ok: false, diagnostics: read.diagnostics }
    : { ok: true, sortLanguage: sortLanguageOf(read.project) }
}

/** Ім'я бази з адреси цілі; порожнє, коли адреса бази не називає. */
function databaseOf(url: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname.replace(/^\//, ""))
  } catch {
    return ""
  }
}

/**
 * Підсумок підготовки кластера як рядки інструмента: створене й наявне — за іменем, а
 * доповнене членство — на рядку самої ролі входу (`present` з `added`), а не
 * окремою «роллю».
 */
export function clusterRoles(
  value: PostgresClusterOutcome
): PlatformRoleOutcome[] {
  const outcome = (
    names: string[],
    kind: "created" | "present"
  ): PlatformRoleOutcome[] =>
    names.map((name) => {
      const parents = value.added?.find((a) => a.role === name)?.parents
      return {
        server: "target" as const,
        name,
        outcome: kind,
        ...(parents === undefined ? {} : { added: parents }),
      }
    })
  return [
    ...outcome(value.created, "created"),
    ...outcome(value.present, "present"),
  ]
}

/**
 * Готує ролі й кластер: суперкористувач працює через службову базу того самого
 * сервера, ціль і шаблон тіней.
 */
export async function runRoles(
  dbs: ApplyDatabase,
  db: DatabaseContext,
  sortLanguage: string,
  options: { devPasswords?: Readonly<Record<string, string | undefined>> } = {}
): Promise<{
  roles: PlatformRoleOutcome[]
  skipped: SkippedRole[]
  diagnostics: Diagnostic[]
  passwords?: DevPassword[]
}> {
  const database = databaseOf(db.target.url)
  if (database === "")
    return {
      roles: [],
      skipped: [],
      diagnostics: [
        diagnostic("database.failed", "", "", {
          tool: "roles",
          database: db.describe,
          error: "the database address names no database",
        }),
      ],
    }
  const dev =
    options.devPasswords === undefined
      ? undefined
      : devPasswordsFrom(options.devPasswords, db.target.url)
  if (dev?.ok === false)
    return { roles: [], skipped: [], diagnostics: dev.diagnostics }
  const set = postgresClusterSet(database, sortLanguage)
  // pg-delta тягнеться лише тут: відмова вище його не вантажить
  const { withDatabaseName } = await import("@supabase/pg-delta")
  const result = await ensurePostgresCluster(
    dbs,
    {
      maintenance: { url: withDatabaseName(db.target.url, "postgres") },
      target: db.target,
      template: { url: withDatabaseName(db.target.url, set.template) },
    },
    set,
    dev === undefined ? {} : { passwords: dev.passwords }
  )
  if (!result.ok)
    return {
      roles: [],
      skipped: [],
      diagnostics: result.error.map(fromEngine),
    }
  return {
    roles: clusterRoles(result.value),
    skipped: result.value.skipped.map((name) => ({
      name,
      reason: "identity-table-missing" as const,
    })),
    diagnostics: [],
    ...(dev === undefined
      ? {}
      : {
          passwords: DEV_PASSWORD_VARIABLES.filter((v) =>
            result.value.passwords?.includes(v.role)
          ),
        }),
  }
}

/**
 * Платформні ролі кластерні, тож у бажаному стані бази їх немає, і план їх
 * не створює (`docs/architecture/cluster-roles.md` «Хто створює», спека
 * designer §3.2): їх створює окремий крок з правом суперкористувача.
 */
export const rolesTool = defineTool({
  name: "roles",
  description:
    "Prepare the database cluster for the application, as a superuser (a superuser URL of the target database): the owner, auth, grant and request roles, the login roles (the runtime and the signals consumer), each a member of its parents WITH INHERIT FALSE, SET TRUE, the target database owned by the owner and sorted by `sortLanguage` of the project, the schemas `extensions`, `better_auth` and `agent_oauth`, `plpgsql_check`, and the sealed template for shadows. The signals login role also gets a role setting (ALTER ROLE … SET) that makes its consumer group the role of every new session. Needs project.meta.json in the metadata directory, no other file: without it nothing is created. An existing role is only checked, its role setting included; the one change is a missing membership of an existing login role in one of its parents, added WITH INHERIT FALSE, SET TRUE and named in the output. Refuses before writing when the session is not a superuser, a database or role has an unsafe shape, a Simetra login role can connect to another database, the database or the template sorts by another language than `sortLanguage`, or the server lacks plpgsql_check or an ICU collation of that language. devPasswords (local database only) sets the password of each login role it creates from SIMETRA_{OWNER,AUTH,RUNTIME,SIGNALS}_DEV_PASSWORD.",
  input: z.strictObject({ devPasswords: z.boolean().optional() }),
  files: "read",
  database: "write",
  data: "none",
  destructive: false,
  async run(
    { dir, database, env },
    input
  ): Promise<RunOutcome<RolesData, "read">> {
    const project = await readRolesProject(dir)
    if (!project.ok)
      return { ok: false, changes: [], diagnostics: project.diagnostics }
    const { createApplyDatabase } = await import("../schema-engine")
    const ran = await withDatabase(required(database), "roles", (db) =>
      runRoles(
        createApplyDatabase({ readOnly: false }),
        db,
        project.sortLanguage,
        input.devPasswords === true ? { devPasswords: env ?? {} } : {}
      )
    )
    if (!ran.ok)
      return { ok: false, changes: [], diagnostics: failureDiagnostics(ran) }
    const data: RolesData = {
      roles: ran.value.roles,
      skipped: ran.value.skipped,
      ...(ran.value.passwords === undefined
        ? {}
        : { passwords: ran.value.passwords }),
    }
    return {
      ok: ran.value.diagnostics.length === 0,
      changes: [],
      diagnostics: ran.value.diagnostics,
      data,
    }
  },
  present: {
    // Лише термінал: MCP показує загальні рядки, структура — у `structuredContent`
    text: (data, v) =>
      data === undefined || v.channel === "mcp"
        ? undefined
        : [
            ...data.roles.map(
              (x) =>
                `${x.server}: ${x.name} ${x.outcome}${x.added === undefined ? "" : `; added membership in ${x.added.join(", ")}`}`
            ),
            ...data.skipped.map((x) => {
              // Ім'я пропуску — `<таблиця>:<привілей>`; ім'я таблиці двокрапки не має
              const at = x.name.lastIndexOf(":")
              return `target: ${x.name.slice(0, at)}: ${x.name.slice(at + 1)} not granted yet — run the Better Auth migration, then simetra roles again`
            }),
            ...(data.passwords ?? []).map(
              (x) => `target: ${x.role} password set from ${x.variable}`
            ),
            ...(v.diagnostics.length > 0 ? [v.report] : []),
          ].join("\n"),
  },
})
