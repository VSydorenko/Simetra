import { randomBytes, randomUUID } from "node:crypto"
import { withDatabaseName } from "@supabase/pg-delta"
import pg from "pg"
import {
  buildRuntimeCatalog,
  canonicalSnapshot,
  type CompiledModel,
} from "simetra/compiler"
import {
  CommandFailure,
  LOGIN_ROLE_REQUEST_PURPOSES,
  PLATFORM_ROLES,
  PROVIDER_API_ROLES,
  PROVIDER_IDENTITY_SOURCES,
  PROVIDER_OWNER_ROLES,
  quoteIdent,
  RIGHTS_MAINTENANCE_SETTING,
  SIGNAL_OUTBOX,
  type CommandError,
  type RuntimeCatalog,
  type SessionClaims,
} from "simetra/model"
import {
  buildPlan,
  executePlan,
  type PromotionInput,
  PROVIDER_SHADOW_TEMPLATES,
  renderDesiredState,
  type EngineScope,
  type SchemaEngine,
} from "simetra/schema"
import type { CommandDatabase } from "simetra/server"
import { createApplyDatabase, createPgDeltaEngine } from "../../schema-engine"
import {
  asSessionLogin,
  authLoginRole,
  claimsFor,
  devSecret,
  GAUGE_WRITER_ID,
  LOGIN_SECRETS_FILE,
  loginUrl,
  migrateBetterAuth,
  signUp,
  superuserClient,
  testDatabaseName,
  testDatabaseUrl,
  testOwnerLoginUrl,
  testRoleName,
  testSuperuserUrl,
  setLocalSetting,
} from "../../../../simetra/test/support"
import { dropTestDatabase } from "../../../../simetra/test/db/drop-database"
import { identityGrantSql } from "../../../../simetra/src/schema/apply/postgres-cluster"

/**
 * Спільні помічники DB-тестів designer. Усе, що вони створюють на спільному стеку, називається через
 * `simetra/test/support` і несе тег прогону: прибиральник знайде це за тегом.
 */

/** Двигун за замовчуванням: адаптер без стану, одного екземпляра досить. */
const defaultEngine: SchemaEngine = createPgDeltaEngine()

/**
 * Statements of the desired state of `model` that create the signal outbox
 * (`docs/architecture/realtime.md` «Outbox і споживач»), in creation order. The
 * outbox is in every project and the first apply creates it; a test that builds
 * a target from raw SQL as an applied database adds it with these, as it adds
 * the version sequence.
 */
export function outboxSql(model: CompiledModel): string {
  const units = new Set(
    model.sqlUnits
      .filter((u) => u.generator === "signalOutbox")
      .map((u) => u.identity)
  )
  const table = `${SIGNAL_OUTBOX.schema}.${SIGNAL_OUTBOX.name}`
  return renderDesiredState(model)
    .statements.filter((s) =>
      s.kind === "unit" ? units.has(s.object) : s.object === table
    )
    .map((s) => s.sql)
    .join("\n")
}

/**
 * Statements of the desired state of `model` that create the numbering tables
 * of the platform (the counter and the registry with its unique index; see
 * `docs/architecture/numbering.md` «Лічильник і реєстр номерів»), in creation
 * order. They are in every project, so a target built from raw SQL as an
 * applied database adds them with these.
 */
export function numberingSql(model: CompiledModel): string {
  const objects = new Set([
    "simetra.number_counters",
    "simetra.numbers",
    "simetra.numbers_unique",
  ])
  return renderDesiredState(model)
    .statements.filter((s) => objects.has(s.object))
    .map((s) => s.sql)
    .join("\n")
}

/**
 * SQL of the project-level platform layer of `model`: the `platformLayer`
 * units without an owner object, which the compiler puts into every project.
 * The filter is structural on purpose: it takes every such unit the project
 * has (the emptiness function `simetra.rich_text_is_empty(jsonb)` and, when
 * the project has them, the subject functions), not one named function. Every
 * statement is idempotent (`CREATE OR REPLACE`, `GRANT`, `REVOKE`).
 */
export function projectPlatformSql(model: CompiledModel): string {
  const units = new Set(
    model.sqlUnits
      .filter(
        (u) => u.generator === "platformLayer" && u.ownerObjectId === undefined
      )
      .map((u) => u.identity)
  )
  return renderDesiredState(model)
    .statements.filter((s) => s.kind === "unit" && units.has(s.object))
    .map((s) => s.sql)
    .join("\n")
}

/** One query (or several statements) on a connection of its own. */
export async function query<R extends pg.QueryResultRow>(
  url: string,
  sql: string,
  params?: unknown[]
): Promise<R[]> {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    return (await client.query<R>(sql, params)).rows
  } finally {
    await client.end()
  }
}

/**
 * One statement as the stack superuser (`superuserClient`: the prelude, and
 * a role left on the client fails the test), in database `database` when
 * given. Every name in `sql` is qualified: the prelude's `search_path` is
 * `pg_catalog, pg_temp`.
 */
async function asStack<R extends pg.QueryResultRow>(
  sql: string,
  params?: unknown[],
  database?: string
): Promise<R[]> {
  const client = await superuserClient(database)
  try {
    return (await client.query<R>(sql, params)).rows
  } finally {
    await client.end()
  }
}

/** The database name of `url`. */
const databaseOf = (url: string): string =>
  decodeURIComponent(new URL(url).pathname.slice(1))

/** The same database as `url`, with the stack superuser's credentials. */
export function asSuperuser(url: string): string {
  const su = new URL(testSuperuserUrl())
  su.pathname = new URL(url).pathname
  return su.toString()
}

/**
 * Runs `fn` against a target loaded with `desiredSql` next to the stack; the
 * engine drops the target afterwards. Throws when the target did not load.
 */
export async function inTarget<T>(
  desiredSql: string,
  scope: EngineScope,
  fn: (url: string) => Promise<T>,
  engine: SchemaEngine = defaultEngine
): Promise<T> {
  const outcome = await engine.withDesiredShadow(
    { target: { url: testDatabaseUrl() } },
    desiredSql,
    scope,
    (target) => fn(target.url)
  )
  if (outcome.status !== "loaded")
    throw new Error(
      `target did not load: ${outcome.diagnostics.map((d) => d.message).join("; ")}`
    )
  return outcome.value
}

/**
 * Runs `fn` on a run-tagged copy database, `CREATE DATABASE … OWNER <owner of
 * the profile> <clause>` (for example `template <name>`), created and dropped
 * by the superuser. `fn` gets the copy's URL for the default test role and its
 * name.
 */
export async function withCopy<T>(
  clause: string,
  fn: (url: string, name: string) => Promise<T>
): Promise<T> {
  const name = testDatabaseName("copy")
  // Створення — до `try`: якщо воно впаде, `finally` не видалятиме бази,
  // якої цей виклик не створив
  await asStack(
    `create database "${name}" owner ${quoteIdent(PROVIDER_OWNER_ROLES)} ${clause}`
  )
  try {
    const url = new URL(testDatabaseUrl())
    url.pathname = `/${name}`
    return await fn(url.toString(), name)
  } finally {
    // Прибирання й на шляху падіння: інакше копію зловить сторож стеку
    await dropTestDatabase({ query: (text) => asStack(text) }, name)
  }
}

/**
 * Runs `fn` on a bare target: a run-tagged database from the shadow template
 * of the profile (`withCopy`), the way a real target starts — without the seed
 * of assumed schemas that the engine puts only into its shadows (the stub of
 * `better_auth."user"`). A target that needs the identity (`withTargetIdentity`,
 * `signUp`, `seedRuntimeActor`) starts here, not from `inTarget`.
 */
export async function withTemplateTarget<T>(
  fn: (url: string, name: string) => Promise<T>
): Promise<T> {
  return withCopy(`template ${quoteIdent(PROVIDER_SHADOW_TEMPLATES)}`, fn)
}

/**
 * The plan of `model` against the target `url` as the owner login (the way a
 * real target is changed): the outcome of `buildPlan`, for a test that wants
 * the refusal or the artifact.
 */
export function planOn(
  url: string,
  model: CompiledModel,
  promotions: readonly PromotionInput[] = []
) {
  return buildPlan(
    defaultEngine,
    {
      reader: createApplyDatabase({ readOnly: true }),
      scratch: createApplyDatabase({ readOnly: false }),
    },
    model,
    { target: { url: ownerLoginOf(url) } },
    promotions
  )
}

/**
 * Plans and applies `model` on the target `url`; throws when the plan was not
 * made. The result is the apply outcome (`committed` on success).
 */
export async function applyOn(url: string, model: CompiledModel) {
  const outcome = await planOn(url, model)
  if (outcome.status !== "planned")
    throw new Error(
      `${outcome.status}: ${outcome.diagnostics
        .filter((d) => d.severity === "error")
        .map((d) => `${d.code} ${d.message}`)
        .join("; ")}`
    )
  return applyPlanned(url, model, outcome.artifact)
}

/**
 * Applies a plan `planOn` made for `model`: a test that changes the target
 * between the plan and the apply uses the two halves of `applyOn`.
 */
export function applyPlanned(
  url: string,
  model: CompiledModel,
  artifact: Extract<
    Awaited<ReturnType<typeof planOn>>,
    { status: "planned" }
  >["artifact"],
  // Готує базу, а не судить гейт: зайвий пункт дозволу тут не видно. Точність
  // правила тримають тести з дослівним `allow`
  allow: readonly string[] = artifact.requiredPermissions
) {
  return executePlan(
    createApplyDatabase({ readOnly: false }),
    { url: ownerLoginOf(url) },
    artifact,
    {
      mode: "apply",
      planHash: artifact.planHash,
      allow,
      snapshot: canonicalSnapshot(model),
      runtimeCatalog: buildRuntimeCatalog(model),
    }
  )
}

/**
 * Runs `fn` against a target that holds `model` and can take an identity
 * (`signUp`, `seedRuntimeActor`): a bare target gets the Better Auth identity,
 * then the plan and the apply of `model` as the owner login. `model` must be
 * compiled for the profile of the run (`profileLayer`).
 */
export async function withModelTarget<T>(
  model: CompiledModel,
  fn: (url: string) => Promise<T>
): Promise<T> {
  return withTemplateTarget(async (url) => {
    await withTargetIdentity(url)
    const applied = await applyOn(url, model)
    if (applied.status !== "committed")
      throw new Error(`the model did not apply: ${applied.status}`)
    return fn(url)
  })
}

/**
 * Runs `fn` on an empty target that can take an identity before anything is
 * applied to it — for a test that deploys the model itself (`plan` and
 * `apply` tools): a bare target with the Better Auth identity.
 */
export async function withIdentityTarget<T>(
  fn: (url: string) => Promise<T>
): Promise<T> {
  return withTemplateTarget(async (url) => {
    await withTargetIdentity(url)
    return fn(url)
  })
}

/**
 * The URL of the database of `url` for the owner login of the profile
 * (`testOwnerLoginUrl()`): the migrator whose `session_user` is the owner of
 * the rights functions, as the rights guard requires.
 */
export const ownerLoginOf = (url: string): string =>
  withDatabaseName(testOwnerLoginUrl(), databaseOf(url))

/** Drops the given roles, if they exist, as the stack superuser. */
export async function dropRoles(...names: string[]): Promise<void> {
  for (const name of names)
    await asStack(`drop role if exists "${name.replaceAll('"', '""')}"`)
}

/**
 * Waits until backend `pid` is gone from `pg_stat_activity`, observed from
 * another session; throws when it is still there after the wait.
 */
export async function waitForBackendExit(
  observer: pg.Client,
  pid: number
): Promise<void> {
  for (let waited = 0; waited < 10_000; waited += 25) {
    const { rows } = await observer.query(
      "SELECT 1 FROM pg_stat_activity WHERE pid = $1",
      [pid]
    )
    if (rows.length === 0) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`backend ${pid} did not exit`)
}

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`

/**
 * Закриває пул і чекає, доки закриються його з'єднання. `pool.end()` вертається
 * раніше: клієнта з пулу вже прибрано, слухача помилок із нього знято, а сокет ще
 * живий. Завершення сесій ролі чи `DROP DATABASE … WITH (FORCE)` одразу слідом
 * слало б йому `57P01`, якого ніхто не ловить. Подію `remove` пул дає на кожного
 * клієнта, коли той справді закрився.
 */
export async function endPool(pool: pg.Pool): Promise<void> {
  let open = pool.totalCount
  const closed = new Promise<void>((resolve) => {
    if (open === 0) resolve()
    pool.on("remove", () => {
      if (--open === 0) resolve()
    })
  })
  await pool.end()
  await closed
}

/**
 * Runs `fn` with a run-tagged login role that has a password and the given
 * memberships `WITH INHERIT FALSE, SET TRUE` — the shape of the runtime login
 * role (`simetra_runtime`): it reaches a role only by `SET LOCAL ROLE`. `fn`
 * gets the URL of the database `url` as that role (`CONNECT` on it is granted:
 * a stack database may not give it to `PUBLIC`). The role and its backends
 * are removed on every path; `label` is the readable part of the name, and a
 * random tail makes every call's role name unique.
 * `attributes` gives the role a fact the runtime login must not have
 * (`BYPASSRLS`), for tests of the data-tool guards; `inherit` grants the
 * memberships `WITH INHERIT TRUE, SET TRUE` instead, for tests of the login
 * gate.
 * The user request role in `memberOf` brings every request role of the
 * profile (`LOGIN_ROLE_REQUEST_PURPOSES`), as the runtime login role has them.
 */
export async function withRuntimeLogin<T>(
  url: string,
  memberOf: readonly string[],
  fn: (loginUrl: string) => Promise<T>,
  label = "runtime",
  attributes: {
    bypassRls?: boolean
    inherit?: boolean
    /** Роль входу без членства в ролі сховища файлів: рантайм на ній не стартує (І20). */
    withoutFiles?: boolean
  } = {}
): Promise<T> {
  // Ім'я нове на кожен виклик, а не одне на мітку й прогін
  const name = testRoleName(`${label}_${randomBytes(4).toString("hex")}`)
  const password = randomBytes(12).toString("hex")
  const bypass = attributes.bypassRls === true ? " bypassrls" : ""
  // Створення — до `try`: невдале створення не видаляє чужої ролі з тим ім'ям
  await asStack(
    `create role ${quoted(name)} login noinherit${bypass} password '${password}'`
  )
  const database = quoted(databaseOf(url))
  // Рантайм перевіряє членство в кожній ролі запиту профілю на створенні:
  // перелік у кожному виклику розійшовся б із профілем. Без ролі
  // користувача — як є: так будується вхід запасного шляху читання.
  const requestRoles = LOGIN_ROLE_REQUEST_PURPOSES.map(
    (purpose) => PROVIDER_API_ROLES[purpose]
  )
  // Роль входу рантайму — завжди і в ролі сховища файлів: рантайм доводить це
  // членство на створенні (`inspect`), тож вхід, що має роль команд, має й її.
  const platformRoles = memberOf.includes(PLATFORM_ROLES.command)
    ? [PLATFORM_ROLES.files]
    : []
  const withFiles =
    attributes.withoutFiles === true
      ? memberOf
      : [...new Set([...memberOf, ...platformRoles])]
  const roles = withFiles.includes(PROVIDER_API_ROLES.user)
    ? [...new Set([...withFiles, ...requestRoles])]
    : withFiles
  try {
    await asStack(`grant connect on database ${database} to ${quoted(name)}`)
    for (const role of roles)
      await asStack(
        `grant ${quoted(role)} to ${quoted(name)} with inherit ${attributes.inherit === true}, set true`
      )
    return await fn(loginUrl(url, name, password))
  } finally {
    // З'єднання ролі, не закрите тестом, живе й після нього: без завершення
    // бекендів тінь не видалилася б, а роль лишила б сесії сторожу
    await asStack(
      "select pg_terminate_backend(pid) from pg_stat_activity where usename = $1",
      [name]
    )
    // Грант на базу тримав би роль від `DROP ROLE`; бази вже може не бути —
    // тоді й гранту немає
    await asStack(
      `revoke connect on database ${database} from ${quoted(name)}`
    ).catch(() => undefined)
    await dropRoles(name)
  }
}

/**
 * Runs `fn` with a run-tagged `NOLOGIN` role (its name as the argument) that
 * has `BYPASSRLS` when asked and is a member of `memberOf` (a plain `GRANT`);
 * the role, and with it its memberships, is dropped on every path. `label` is
 * the readable part of the name.
 */
export async function withGroupRole<T>(
  label: string,
  options: { bypassRls?: boolean; memberOf?: readonly string[] },
  fn: (name: string) => Promise<T>
): Promise<T> {
  const name = testRoleName(`${label}_${randomBytes(4).toString("hex")}`)
  const bypass = options.bypassRls === true ? " bypassrls" : ""
  // Створення — до `try`: невдале створення не видаляє чужої ролі з тим ім'ям
  await asStack(`create role ${quoted(name)} nologin${bypass}`)
  try {
    for (const role of options.memberOf ?? [])
      await asStack(`grant ${quoted(role)} to ${quoted(name)}`)
    return await fn(name)
  } finally {
    await dropRoles(name)
  }
}

/**
 * Records `catalog` as the applied runtime catalog in `simetra.marker`, and its
 * `snapshotHash` as the applied snapshot hash (every `NOT NULL` column of
 * `renderApplyState`, placeholders elsewhere): the runtime judges the catalog,
 * rights maintenance compares the hash. Replaces both on conflict, so a test
 * can switch the applied model.
 */
export async function seedMarker(
  client: pg.Client,
  catalog: RuntimeCatalog
): Promise<void> {
  await client.query(
    `INSERT INTO simetra.marker (format, snapshot_hash, snapshot, scope, catalog, engine_name, engine_version, fingerprint, fingerprint_version, platform_version, plan_hash, runtime_catalog)
     VALUES (1, $1, '{}', '{}', '{}', 'engine', '1', '{}', 1, '0', 'plan', $2::jsonb)
     ON CONFLICT (singleton) DO UPDATE SET snapshot_hash = EXCLUDED.snapshot_hash, runtime_catalog = EXCLUDED.runtime_catalog`,
    [catalog.snapshotHash, JSON.stringify(catalog)]
  )
}

/**
 * Ознака бази розробника (`simetra.environment = development`) на базі `url`
 * — налаштуванням рівня бази від суперкористувача, як його ставить оператор.
 * Окремого прибирання немає: налаштування зникає разом із тінню.
 */
export async function markDevelopmentDatabase(url: string): Promise<void> {
  await asStack(
    `alter database ${quoted(databaseOf(url))} set simetra.environment = 'development'`
  )
}

/**
 * Ідентичність Better Auth тегованої цілі `url`:
 * ціль дістає той самий стан, що й база тестів після `db:pg:start`, —
 * `CONNECT` і схему `better_auth` ролі входу сервісу, справжню міграцію від
 * неї та гранти власнику тим самим SQL, що й `roles` (`identityGrantSql`):
 * сам `roles` цієї копії не підготує, бо ролі входу стека мають `CONNECT` до
 * інших баз (`roles.shared-cluster`). Кличеться до
 * першого плану чи застосування, що посилається на ідентичність: таблиця,
 * яку pg-delta створила б заглушкою від ролі рушія, — помилка налаштування
 * тесту, і хелпер її не перевласнює.
 */
export async function withTargetIdentity(url: string): Promise<void> {
  const auth = authLoginRole()
  const database = databaseOf(url)
  const { schema, name } = PROVIDER_IDENTITY_SOURCES.table
  const client = await superuserClient(database)
  try {
    const { rows } = await client.query<{
      schema: string | null
      table: string | null
    }>(
      `SELECT (SELECT pg_catalog.pg_get_userbyid(nspowner) FROM pg_catalog.pg_namespace WHERE nspname = $1) AS schema,
              (SELECT pg_catalog.pg_get_userbyid(c.relowner) FROM pg_catalog.pg_class c
                 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = $1 AND c.relname = $2) AS table`,
      [schema, name]
    )
    const facts = rows[0]!
    if (facts.table !== null && facts.table !== auth)
      throw new Error(
        `${quoteIdent(schema)}.${quoteIdent(name)} of ${database} is owned by ${facts.table}, not ${auth}`
      )
    if (facts.schema !== null && facts.schema !== auth)
      throw new Error(
        `schema ${schema} of ${database} is owned by ${facts.schema}, not ${auth}`
      )
    await client.query(
      `GRANT CONNECT ON DATABASE ${quoted(database)} TO ${quoteIdent(auth)}`
    )
    await client.query(
      `CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schema)} AUTHORIZATION ${quoteIdent(auth)}`
    )
  } finally {
    await client.end()
  }
  await migrateBetterAuth(
    loginUrl(
      url,
      auth,
      devSecret("SIMETRA_AUTH_DEV_PASSWORD", LOGIN_SECRETS_FILE)
    )
  )
  const grants = identityGrantSql(PROVIDER_OWNER_ROLES, {
    schema,
    name,
  })
  const admin = await superuserClient(database)
  try {
    await admin.query(grants.usage)
    await admin.query(grants.table)
  } finally {
    await admin.end()
  }
}

/** Актор рантайму: організація, користувач, від якого діє сесія, і його учасник. */
export interface RuntimeActor {
  org: string
  user: string
  member: string
}

/** Новий користувач, учасник наявних тенантів. */
export interface SeededMember {
  user: string
  /** Рядок членства в кожному тенанті, у порядку `orgs`. */
  members: string[]
}

/**
 * Кроки засіву учасника — без транзакції: {@link seedRuntimeActor} робить їх в
 * одній зі створенням організації.
 */
async function insertMember(
  owner: pg.Client,
  orgs: readonly string[],
  archetypes: readonly string[]
): Promise<SeededMember> {
  const user = await signUp(owner)
  const members: string[] = []
  for (const org of orgs) {
    const member = randomUUID()
    await owner.query(
      "INSERT INTO public.org_member (id, org_id, user_id) VALUES ($1, $2, $3)",
      [member, org, user]
    )
    members.push(member)
    for (const archetype of archetypes)
      await owner.query(
        "INSERT INTO public.org_role_assignments (id, org_id, subject, archetype) VALUES ($1, $2, $3, $4)",
        [randomUUID(), org, member, archetype]
      )
  }
  return { user, members }
}

/**
 * Користувач (реєстрацією: провізія дає ідентичність, з якої
 * `current_user_id()` читає `sub`) — учасник наявних тенантів `orgs` з ролями
 * `archetypes` у кожному. Призначення — довідник прав, тож засів під режимом
 * обслуговування.
 */
export async function seedMember(
  owner: pg.Client,
  orgs: readonly string[],
  archetypes: readonly string[]
): Promise<SeededMember> {
  let seeded: SeededMember = { user: "", members: [] }
  await seedUnderMaintenance(owner, async () => {
    seeded = await insertMember(owner, orgs, archetypes)
  })
  return seeded
}

/** Нова організація та її учасник ({@link seedMember}), типово `GaugeWriter`. */
export async function seedRuntimeActor(
  owner: pg.Client,
  archetypes: readonly string[] = [GAUGE_WRITER_ID]
): Promise<RuntimeActor> {
  const org = randomUUID()
  let user = ""
  let member = ""
  await seedUnderMaintenance(owner, async () => {
    await owner.query("INSERT INTO public.organization (id) VALUES ($1)", [org])
    const seeded = await insertMember(owner, [org], archetypes)
    user = seeded.user
    member = seeded.members[0]!
  })
  return { org, user, member }
}

/** Транзакція засіву власником: закомічена, бо її читають інші сесії. */
export async function committed(
  owner: pg.Client,
  steps: () => Promise<void>
): Promise<void> {
  await owner.query("BEGIN")
  try {
    await steps()
    await owner.query("COMMIT")
  } catch (error) {
    await owner.query("ROLLBACK").catch(() => undefined)
    throw error
  }
}

/**
 * Закомічений засів власником під режимом обслуговування прав: рядки
 * довідників прав інакше відхилив би запобіжник `rights-context`. Відкладені
 * запобіжники судяться ще в режимі — `SET CONSTRAINTS ALL IMMEDIATE` до
 * вимкнення, а не на `COMMIT` уже без нього. Увесь засів — від входу
 * власника (`asSessionLogin`): гард режиму вимагає `session_user =
 * current_user`, а на адресі тестів `postgres` сесія — суперкористувач.
 */
export function seedUnderMaintenance(
  owner: pg.Client,
  steps: () => Promise<void>
): Promise<void> {
  return committed(owner, () =>
    asSessionLogin(owner, PROVIDER_OWNER_ROLES, async () => {
      await setLocalSetting(owner, RIGHTS_MAINTENANCE_SETTING, "on")
      await steps()
      await owner.query("SET CONSTRAINTS ALL IMMEDIATE")
      await setLocalSetting(owner, RIGHTS_MAINTENANCE_SETTING, "off")
    })
  )
}

/** Оператор, який рантайм надіслав порту; `failed` — відповідь бази помилкою. */
export interface RecordedStatement {
  text: string
  params: readonly (string | null)[]
  failed?: { code?: string; detail?: string }
}

/**
 * Порт команд, що записує кожен оператор і помилку, якою на нього відповіла
 * база: так тест бачить, хто відмовив — T3 до надсилання чи база на
 * конкретному операторі (`COMMIT`).
 */
export function recordingDatabase(inner: CommandDatabase): {
  database: CommandDatabase
  statements: RecordedStatement[]
} {
  const statements: RecordedStatement[] = []
  return {
    statements,
    database: {
      async connect() {
        const client = await inner.connect()
        return {
          async query(text, params) {
            const entry: RecordedStatement = { text, params: params ?? [] }
            statements.push(entry)
            try {
              return await client.query(text, params)
            } catch (error) {
              const { code, detail } = error as {
                code?: string
                detail?: string
              }
              entry.failed = { code, detail }
              throw error
            }
          },
          release: (destroy) => client.release(destroy),
        }
      },
    },
  }
}

/**
 * Порт команд, що кличе `hook` перед кожним оператором клієнта; `index` —
 * номер оператора на цьому з'єднанні від нуля. Так тест вклинює чужий коміт
 * рівно між двома операторами однієї транзакції рантайму.
 */
export function beforeStatement(
  inner: CommandDatabase,
  hook: (index: number, text: string) => Promise<void>
): CommandDatabase {
  return {
    async connect() {
      const client = await inner.connect()
      let index = 0
      return {
        async query(text, params) {
          await hook(index++, text)
          return client.query(text, params)
        },
        release: (destroy) => client.release(destroy),
      }
    },
  }
}

/**
 * Ресурс колбек-помічника (`inTarget`, `withRuntimeLogin`), утриманий між
 * `beforeAll` і `afterAll`: `open` чекає, доки `scope` віддасть значення, а
 * `close` відпускає колбек і чекає його прибирання. Ресурс, що впав до
 * значення, завершує `open` помилкою.
 */
export function heldResource<T>(
  scope: (use: (value: T) => Promise<void>) => Promise<unknown>
): { open: () => Promise<T>; close: () => Promise<void> } {
  let release: (() => void) | undefined
  let held: Promise<unknown> | undefined
  return {
    open: async () => {
      const released = new Promise<void>((resolve) => (release = resolve))
      let loaded: ((value: T) => void) | undefined
      const ready = new Promise<T>((resolve) => (loaded = resolve))
      held = scope(async (value) => {
        loaded?.(value)
        await released
      })
      return Promise.race([
        ready,
        held.then(() => {
          throw new Error("the resource closed before the scenario")
        }),
      ])
    },
    close: async () => {
      release?.()
      await held
    },
  }
}

/**
 * Claims запиту рантайму від користувача `user`: claim аноніма профілю —
 * явно `false`, бо сесію без нього рантайм відмовляє.
 */
export function sessionOf(user: string): SessionClaims {
  const claim = PROVIDER_IDENTITY_SOURCES.anonymousClaim
  return {
    ...claimsFor("user", user),
    sub: user,
    [claim]: false,
  }
}

/** Відмова команди як `CommandError`; успіх — помилка тесту. */
export async function commandRefusal(
  work: Promise<unknown>
): Promise<CommandError> {
  try {
    await work
  } catch (error) {
    if (error instanceof CommandFailure) return error.error
    throw error
  }
  throw new Error("the command succeeded")
}
