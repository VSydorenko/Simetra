import { existsSync } from "node:fs"
import pg from "pg"
import { diagnostic, readProjectFile, type Diagnostic } from "simetra/compiler"
import {
  PLATFORM_LOGIN_ROLES,
  PROVIDER_LOGIN_ROLES,
  PROVIDER_OWNER_ROLES,
  type DatabaseProvider,
} from "simetra/model"
import {
  ensurePlatformRoles,
  ensurePostgresCluster,
  platformRoleSet,
  postgresClusterSet,
  type ApplyDatabase,
  type PlatformRoleOutcome,
  type PlatformRoleSet,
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
 * Що `roles` свідомо не зробив, і чому: роль входу без файлу проєкту чи
 * грант на таблицю ідентичності, якої ще немає (ім'я — `<схема>.<таблиця>:TRIGGER`).
 */
export interface SkippedRole {
  name: string
  reason: "no-project-file" | "identity-table-missing"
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

const [AUTH_ROLE] = PROVIDER_LOGIN_ROLES.postgres
if (AUTH_ROLE === undefined)
  throw new Error("the postgres profile data has no auth login role")

/**
 * Змінні середовища з паролями розробника ролей входу профілю `postgres`
 * (спека профілю §3.4): імена ролей — з даних T0, змінні — ті самі, що в
 * стеку розробки (`login-secrets.env`).
 */
export const DEV_PASSWORD_VARIABLES: readonly DevPassword[] = [
  {
    role: PROVIDER_OWNER_ROLES.postgres,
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

/** Набір ролей теки проєкту й провайдер, з якого його складено. */
export interface ProjectRoles {
  /** `undefined` — файлу проєкту немає. */
  provider: DatabaseProvider | undefined
  roles: PlatformRoleSet
}

/**
 * Набір ролей теки проєкту (спека П4 §6.2): провайдер — з файлу проєкту, тим самим
 * читачем, що й `compile`. Без файлу ролі входу пропускаються явно — пропуск
 * видно у виводі, бо без провайдера невідомо, членом яких ролей запиту
 * роль рантайму мусить бути.
 */
export async function projectRoleSet(
  dir: string
): Promise<
  | ({ ok: true; skipped: SkippedRole[] } & ProjectRoles)
  | { ok: false; diagnostics: Diagnostic[] }
> {
  // Теки немає — файлу проєкту теж: ролі грантів від моделі не залежать
  const text = existsSync(dir)
    ? (await readMetadataDir(dir)).get(PROJECT_FILE)
    : undefined
  if (text === undefined)
    return {
      ok: true,
      provider: undefined,
      roles: platformRoleSet(undefined),
      // Пропущено кожну роль входу: без провайдера `roles` не створює жодної
      skipped: Object.values(PLATFORM_LOGIN_ROLES).map((name) => ({
        name,
        reason: "no-project-file" as const,
      })),
    }
  const read = readProjectFile(text)
  if (read.project === undefined)
    return { ok: false, diagnostics: read.diagnostics }
  return {
    ok: true,
    provider: read.project.database.provider,
    roles: platformRoleSet(read.project.database.provider),
    skipped: [],
  }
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
 * Готує ролі (і, у профілі `postgres`, кластер) за провайдером проєкту.
 * `postgres` готує суперкористувач через службову базу того самого сервера,
 * ціль і шаблон; окремий сервер тіней там не підтримано.
 * Решта провайдерів і проєкт без файлу — ролі на цілі й на сервері тіні.
 */
export async function runRoles(
  dbs: ApplyDatabase,
  db: DatabaseContext,
  project: ProjectRoles,
  options: { devPasswords?: Readonly<Record<string, string | undefined>> } = {}
): Promise<{
  roles: PlatformRoleOutcome[]
  skipped: SkippedRole[]
  diagnostics: Diagnostic[]
  passwords?: DevPassword[]
}> {
  // Паролі розробника — лише в профілі `postgres`: решта провайдерів ролей
  // входу з паролем не створює, і мовчазний пропуск сховав би, що їх немає
  if (options.devPasswords !== undefined && project.provider !== "postgres")
    return {
      roles: [],
      skipped: [],
      diagnostics: [
        diagnostic(
          "roles.dev-passwords-unsupported",
          "",
          "",
          project.provider === undefined ? {} : { provider: project.provider }
        ),
      ],
    }
  if (project.provider === "postgres") {
    if (db.shadowBase !== undefined)
      return {
        roles: [],
        skipped: [],
        diagnostics: [diagnostic("plan.shadow-base-unsupported", "", "")],
      }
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
    const set = postgresClusterSet(database)
    // pg-delta тягнеться лише тут: запуск без цієї гілки його не вантажить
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
  const ran = await ensurePlatformRoles(
    dbs,
    [
      { server: "target", db: db.target },
      ...(db.shadowBase === undefined
        ? []
        : [{ server: "shadow" as const, db: db.shadowBase }]),
    ],
    project.roles
  )
  // Відмова ролі входу (`roles.admin-option-missing`,
  // `roles.membership-grant-denied`) приходить разом зі створеними ролями
  // грантів та іншими ролями входу: показуються обидва
  return {
    roles: ran.created,
    skipped: [],
    diagnostics: (ran.refusal ?? []).map(fromEngine),
  }
}

/**
 * Платформні ролі кластерні, тож у бажаному стані бази їх немає, і план їх
 * не створює (спека П4 §6.2, спека designer §3.2): їх створює окремий крок з правом
 * `CREATEROLE`. Ролі грантів задає платформа; файл проєкту потрібен лише
 * ролі входу — її членство в ролі запиту залежить від провайдера.
 */
export const rolesTool = defineTool({
  name: "roles",
  description:
    "Create the platform roles: NOLOGIN roles that generated SQL grants to on the target and the shadow server, and the login roles (the runtime and the signals consumer) on the target only, each a member of its parents WITH INHERIT FALSE, SET TRUE; the signals login role also gets a role setting (ALTER ROLE … SET) that makes its consumer group the role of every new session. Reads `database.provider` from the project file; without it the login roles are skipped, and the output says so. An existing role is only checked, its role setting included; the one change is a missing membership of an existing login role in a parent of its profile, added WITH INHERIT FALSE, SET TRUE and named in the output. Needs CREATEROLE, and ADMIN OPTION on every parent role of a login role (without it that login role alone is refused, a missing membership with the GRANT statement to run); refuses before creating anything when a server lacks CREATEROLE or a role has an unsafe shape. With the provider `postgres` it prepares the cluster instead, as a superuser (a superuser URL of the target database): the owner, auth, grant and request roles, the target database owned by the owner, the schemas `extensions`, `better_auth` and `agent_oauth`, `plpgsql_check`, and the sealed template for shadows. It refuses before writing when the session is not a superuser, a database or role has an unsafe shape, a Simetra login role can connect to another database, or the server lacks plpgsql_check; a separate shadow server is not supported there. devPasswords (postgres, local database only) sets the password of each login role it creates from SIMETRA_{OWNER,AUTH,RUNTIME,SIGNALS}_DEV_PASSWORD.",
  input: z.strictObject({ devPasswords: z.boolean().optional() }),
  files: "read",
  database: "write",
  data: "none",
  destructive: false,
  async run(
    { dir, database, env },
    input
  ): Promise<RunOutcome<RolesData, "read">> {
    const set = await projectRoleSet(dir)
    if (!set.ok) return { ok: false, changes: [], diagnostics: set.diagnostics }
    const { createApplyDatabase } = await import("../schema-engine")
    const ran = await withDatabase(required(database), "roles", (db) =>
      runRoles(
        createApplyDatabase({ readOnly: false }),
        db,
        set,
        input.devPasswords === true ? { devPasswords: env ?? {} } : {}
      )
    )
    if (!ran.ok)
      return { ok: false, changes: [], diagnostics: failureDiagnostics(ran) }
    const data: RolesData = {
      roles: ran.value.roles,
      skipped: [...set.skipped, ...ran.value.skipped],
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
            // Пропуск ролі входу не мовчазний: без провайдера невідомо,
            // членом якої ролі запиту вона мусить бути
            ...data.skipped.map((x) => {
              if (x.reason === "no-project-file")
                return `target: ${x.name} skipped: the directory has no project.meta.json, so database.provider is unknown; run roles in a metadata directory with a project file to create it`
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
