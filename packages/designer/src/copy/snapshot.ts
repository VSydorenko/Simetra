// Знімок цілі в тимчасовий сервер (спека промоції §8.4). Форма — уся база без
// схем провайдера, дані — лише названі таблиці. Ціль лише читається.
//
// Каталог, форма й дані мусять бачити один стан, а це кілька з'єднань: усі
// беруть знімок однієї транзакції, яку тримає designer.
import pg from "pg"
import { SECRET_HASH_TABLES, type DiagnosticParams } from "simetra/compiler"
import {
  PINNED_SESSION_SETTINGS,
  PLATFORM_SCHEMA,
  PROVIDER_IDENTITY_SOURCES,
  PROVIDER_SCHEMAS,
  quoteIdent,
} from "simetra/model"
import {
  ApplyConnectionLost,
  ApplyDbError,
  differingServerFacts,
  ENGINE_SESSION_TIMEOUTS,
  ensurePostgresCluster,
  postgresClusterSet,
  readServerFacts,
  type ApplyDatabase,
  type ApplyTransaction,
  type EngineScope,
  type ServerFacts,
} from "simetra/schema"
import {
  CopyServerRefused,
  startCopyServer,
  type CopyServer,
  type LockLimits,
} from "./server"
import { targetAddress, type TargetAddress } from "./target-address"

/** Довше ціль мовчить, лише коли з'єднання мертве чи замок не віддають. */
const STALL_MS = 60_000
/** Частіше за межу простою звичайного балансувальника. */
const KEEPALIVE_MS = 30_000

/** Пам'ять контейнера: на диск ні пароль, ні текст застосунку не йде. */
const FILES = "/dev/shm/snapshot"
const SERVICE = `PGSERVICEFILE=${FILES}/service`
/** `ensurePostgresCluster` готує ще й базу, а копія створюється за фактами цілі. */
const BOOTSTRAP_DATABASE = "simetra_copy_bootstrap"

const IDENTITY = PROVIDER_IDENTITY_SOURCES.table
const IDENTITY_KEY = PROVIDER_IDENTITY_SOURCES.keyColumn
const IDENTITY_TABLE = `${quoteIdent(IDENTITY.schema)}.${quoteIdent(IDENTITY.name)}`

/** Налаштування, від яких залежить результат, і в яких не буває секретів. */
const COPIED_SETTINGS = [
  "search_path",
  "role",
  ...PINNED_SESSION_SETTINGS.map((s) => s.name.toLowerCase()),
]

/**
 * `psql`, а не прямий `pg_restore`: лише він називає SQLSTATE. Вивід запитів
 * не потрібен, а весь текст помилок читає тільки {@link failure}.
 */
const PSQL = `${SERVICE} psql -d service=copy -X -q -v ON_ERROR_STOP=1 -v VERBOSITY=verbose >/dev/null`

/** A setting of the target that the copy does not have. */
export interface OmittedSetting {
  /** The role the setting belongs to; `null` — every session of the database. */
  readonly role: string | null
  readonly name: string
}

/** A temporary copy of the target made by {@link copyTarget}. */
export interface TargetCopy {
  /** The copy under the role of the plan. */
  readonly url: string
  /** Names only: a value may be a key of an external service. */
  readonly omittedSettings: readonly OmittedSetting[]
  /** Removes the copy with its server; safe to repeat. */
  close(): Promise<void>
}

/**
 * Copies the target into a temporary server on this machine: the form of the
 * whole database, rows of the plan boundary, of the platform schema and of the
 * tables they reference, and keys instead of people. Only reads the target.
 * Throws {@link CopyServerRefused}; nothing of the copy is left then. `signal`
 * stops the work until the copy is ready.
 */
export async function copyTarget(o: {
  target: string
  scope: EngineScope
  reader: ApplyDatabase
  writer: ApplyDatabase
  labels?: Readonly<Record<string, string>>
  signal?: AbortSignal
}): Promise<TargetCopy> {
  const { reader, signal } = o
  const target = { url: o.target }
  const address = await targetAddress(o.target, FILES)
  const lockLimits = await reader.transaction(target, "rollback", readLimits)
  const server = await startCopyServer({
    lockLimits,
    labels: o.labels,
    signal,
  })
  try {
    return await reader.transaction(target, "rollback", async (tx) => {
      // Порт відкриває `READ COMMITTED`, а до першого запиту це ще змінне
      await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
      for (const timeout of ENGINE_SESSION_TIMEOUTS)
        await tx.query(`SET LOCAL ${timeout} = 0`)
      // Каталог пише повні назви лише для схем поза шляхом пошуку
      await tx.query("SET LOCAL search_path = pg_catalog, pg_temp")
      const facts = await readTarget(tx, o.scope)
      // Доки йдуть рядки, ця транзакція мовчить, а її знімок ще потрібен
      const beat = setInterval(
        () => void tx.query("SELECT 1").catch(() => undefined),
        KEEPALIVE_MS
      )
      try {
        return await restore(
          { server, address, writer: o.writer, signal },
          facts
        )
      } finally {
        clearInterval(beat)
      }
    })
  } catch (error) {
    await server.close()
    throw error
  }
}

async function readLimits(tx: ApplyTransaction): Promise<LockLimits> {
  const [limits] = await tx.query<LockLimits>(
    `SELECT pg_catalog.current_setting('max_locks_per_transaction')::int AS max_locks_per_transaction,
            pg_catalog.current_setting('max_connections')::int AS max_connections,
            pg_catalog.current_setting('max_prepared_transactions')::int AS max_prepared_transactions`
  )
  return limits!
}

/** Отримувач гранту в тексті SQL; `a` — рядок `aclexplode`. */
const GRANTEE = `CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)) END
  || CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END`

/** Усе, що знімок бере з каталогу цілі, одним станом. */
async function readTarget(tx: ApplyTransaction, scope: EngineScope) {
  const [session] = await tx.query<{
    snapshot: string
    database: string
    owner: string
    role: string
  }>(
    `SELECT pg_export_snapshot() AS snapshot, d.datname AS database,
            pg_get_userbyid(d.datdba) AS owner, current_user::text AS role
       FROM pg_database d WHERE d.datname = current_database()`
  )
  const statements = async (sql: string, params: unknown[] = []) =>
    (await tx.query<{ sql: string }>(sql, params)).map((r) => r.sql)

  const schemas = [...scope.schemas, PLATFORM_SCHEMA]
  const extensions = await tx.query<{
    name: string
    version: string
    schema: string
    schemaOid: string
  }>(
    `SELECT e.extname AS name, e.extversion AS version, n.nspname AS schema, n.oid::text AS "schemaOid"
       FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
      WHERE e.extname <> 'plpgsql' ORDER BY e.oid`
  )
  // Перелік, а не виняток: таблиця, про яку ми не знаємо, лишається порожньою
  const data = await tx.query<{ oid: string; schema: string; name: string }>(
    `WITH boundary AS (
       SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ANY($1::text[])
     )
     SELECT c.oid::text AS oid, n.nspname AS schema, c.relname AS name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE (c.oid IN (SELECT oid FROM boundary)
             OR c.oid IN (SELECT confrelid FROM pg_constraint
                           WHERE contype = 'f' AND conrelid IN (SELECT oid FROM boundary)))
        AND c.relkind IN ('r', 'p', 'S')
        AND NOT n.nspname = ANY($2::text[])
        AND NOT n.nspname || '.' || c.relname = ANY($3::text[])
      ORDER BY c.oid`,
    [
      schemas,
      [...PROVIDER_SCHEMAS],
      SECRET_HASH_TABLES.map((t) => `${t.schema}.${t.name}`),
    ]
  )
  const identity = `to_regclass(${pg.escapeLiteral(IDENTITY_TABLE)})`

  return {
    ...session!,
    server: await readServerFacts(tx),
    data,
    extensions,
    settings: await readSettings(tx),
    roles: await tx.query<{ name: string; attributes: string }>(
      `SELECT rolname AS name, concat_ws(' ',
                CASE WHEN rolsuper THEN 'SUPERUSER' ELSE 'NOSUPERUSER' END,
                CASE WHEN rolinherit THEN 'INHERIT' ELSE 'NOINHERIT' END,
                CASE WHEN rolcreaterole THEN 'CREATEROLE' ELSE 'NOCREATEROLE' END,
                CASE WHEN rolcreatedb THEN 'CREATEDB' ELSE 'NOCREATEDB' END,
                CASE WHEN rolcanlogin THEN 'LOGIN' ELSE 'NOLOGIN' END,
                CASE WHEN rolreplication THEN 'REPLICATION' ELSE 'NOREPLICATION' END,
                CASE WHEN rolbypassrls THEN 'BYPASSRLS' ELSE 'NOBYPASSRLS' END) AS attributes
         FROM pg_roles WHERE NOT starts_with(rolname, 'pg_') ORDER BY rolname`
    ),
    memberships: await statements(
      `SELECT format('GRANT %I TO %I WITH ADMIN %s, INHERIT %s, SET %s',
                pg_get_userbyid(roleid), pg_get_userbyid(member),
                admin_option::text, inherit_option::text, set_option::text) AS sql
         FROM pg_auth_members
        WHERE NOT starts_with(pg_get_userbyid(member), 'pg_') ORDER BY oid`
    ),
    schemas: await statements(
      `SELECT format('CREATE SCHEMA %I AUTHORIZATION %I', nspname, pg_get_userbyid(nspowner)) AS sql
         FROM pg_namespace
        WHERE nspname <> 'information_schema' AND nspname = ANY($1::text[])
           OR oid IN (SELECT extnamespace FROM pg_extension)
              AND nspname NOT IN ('pg_catalog', 'public')`,
      [[...PROVIDER_SCHEMAS]]
    ),
    // Права на схеми провайдера й на саму базу: їх `pg_dump` сюди не несе
    rights: await statements(
      `SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', datname) AS sql
         FROM pg_database WHERE datname = current_database() AND datacl IS NOT NULL
       UNION ALL
       SELECT format('GRANT %s ON DATABASE %I TO ', a.privilege_type, datname) || ${GRANTEE}
         FROM pg_database, aclexplode(datacl) a WHERE datname = current_database()
       UNION ALL
       SELECT format('GRANT %s ON SCHEMA %I TO ', a.privilege_type, nspname) || ${GRANTEE}
         FROM pg_namespace, aclexplode(nspacl) a
        WHERE nspname <> 'information_schema' AND nspname = ANY($1::text[])`,
      [[...PROVIDER_SCHEMAS]]
    ),
    // Таблиця людей: колонки й ключ, без жодного іншого правила
    identity: await statements(
      `SELECT format('CREATE TABLE ${IDENTITY_TABLE} (%s, PRIMARY KEY (%I))',
                string_agg(format('%I %s', attname, format_type(atttypid, atttypmod)), ', ' ORDER BY attnum), $1::text) AS sql
         FROM pg_attribute
        WHERE attrelid = ${identity} AND attnum > 0 AND NOT attisdropped
       HAVING count(*) > 0
       UNION ALL
       SELECT format(t, pg_get_userbyid(relowner)) FROM pg_class,
              unnest(ARRAY['ALTER TABLE ${IDENTITY_TABLE} OWNER TO %I',
                           'REVOKE ALL ON ${IDENTITY_TABLE} FROM %I']) t
        WHERE oid = ${identity}`,
      [IDENTITY_KEY]
    ),
    identityRights: await statements(
      `SELECT format('GRANT %s ON ${IDENTITY_TABLE} TO ', a.privilege_type) || ${GRANTEE} AS sql
         FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
        WHERE c.oid = ${identity} AND a.privilege_type IN ('REFERENCES', 'TRIGGER')
       UNION ALL
       SELECT format('GRANT SELECT (%I) ON ${IDENTITY_TABLE} TO ', $1::text) || ${GRANTEE}
         FROM pg_class c
         JOIN pg_attribute k ON k.attrelid = c.oid AND k.attname = $1,
              aclexplode(coalesce(c.relacl, acldefault('r', c.relowner)) || coalesce(k.attacl, '{}')) a
        WHERE c.oid = ${identity} AND a.privilege_type = 'SELECT'
       UNION ALL
       -- Перевірка зовнішнього ключа йде від власника й бере FOR KEY SHARE,
       -- а він вимагає UPDATE хоч на одну колонку
       SELECT format('GRANT UPDATE (%I) ON ${IDENTITY_TABLE} TO %I', $1::text, pg_get_userbyid(relowner))
         FROM pg_class WHERE oid = ${identity}`,
      [IDENTITY_KEY]
    ),
    // Ключі беруться з уже скопійованих рядків: цілі не читаємо, і зайвої
    // людини тут бути не може
    people: await statements(
      `SELECT format('INSERT INTO ${IDENTITY_TABLE} (%I) SELECT DISTINCT %I FROM %I.%I WHERE %2$I IS NOT NULL ON CONFLICT DO NOTHING',
                $1::text, a.attname, n.nspname, c.relname) AS sql
         FROM pg_constraint f
         JOIN pg_class c ON c.oid = f.conrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = f.conrelid AND a.attnum = f.conkey[1]
         JOIN pg_attribute k ON k.attrelid = f.confrelid AND k.attnum = f.confkey[1]
        WHERE f.contype = 'f' AND f.confrelid = ${identity} AND k.attname = $1
          AND cardinality(f.conkey) = 1 AND NOT n.nspname = ANY($2::text[])
        ORDER BY f.oid`,
      [IDENTITY_KEY, [...PROVIDER_SCHEMAS]]
    ),
    triggers: [
      // Решту функцій тригерів дає форма. Права — разом із тілом: функція, яку
      // може викликати кожен, змінила б план на копії
      ...(await statements(
        `SELECT unnest(ARRAY[pg_get_functiondef(p.oid),
                  format('ALTER FUNCTION %s OWNER TO %I', p.oid::regprocedure, pg_get_userbyid(p.proowner)),
                  format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', p.oid::regprocedure)]
                || ARRAY(SELECT format('GRANT EXECUTE ON FUNCTION %s TO ', p.oid::regprocedure) || ${GRANTEE}
                           FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a)) AS sql
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = ANY($1::text[])
            AND p.oid IN (SELECT tgfoid FROM pg_trigger WHERE tgrelid = ${identity} AND NOT tgisinternal)`,
        [[...PROVIDER_SCHEMAS]]
      )),
      ...(await statements(
        `SELECT unnest(ARRAY[pg_get_triggerdef(oid)] ||
                CASE tgenabled WHEN 'O' THEN '{}' ELSE ARRAY[format('ALTER TABLE ${IDENTITY_TABLE} %s TRIGGER %I',
                  CASE tgenabled WHEN 'D' THEN 'DISABLE' WHEN 'R' THEN 'ENABLE REPLICA' ELSE 'ENABLE ALWAYS' END, tgname)] END) AS sql
           FROM pg_trigger WHERE tgrelid = ${identity} AND NOT tgisinternal ORDER BY tgname`
      )),
    ],
    // Скопійована таблиця посилається далі, ніж ідуть дані: ключ лишається,
    // але рядки, яких тут немає, він не перевіряє
    unverified: await tx.query<{ oid: string; sql: string }>(
      `SELECT f.oid::text AS oid, format('ALTER TABLE ONLY %I.%I ADD CONSTRAINT %I %s NOT VALID',
                n.nspname, c.relname, f.conname, pg_get_constraintdef(f.oid)) AS sql
         FROM pg_constraint f JOIN pg_class c ON c.oid = f.conrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE f.contype = 'f' AND f.convalidated AND f.conrelid = ANY($1::text[]::oid[])
          AND NOT f.confrelid = ANY($1::text[]::oid[])
          AND f.confrelid IS DISTINCT FROM ${identity}
        ORDER BY f.oid`,
      [data.map((t) => t.oid)]
    ),
    names: new Set(
      (
        await tx.query<{ name: string }>(
          `SELECT name FROM (
             SELECT relname AS name, relnamespace AS schema FROM pg_class
             UNION SELECT conname, connamespace FROM pg_constraint
             UNION SELECT proname, pronamespace FROM pg_proc
             UNION SELECT typname, typnamespace FROM pg_type
           ) o WHERE schema NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)`
        )
      ).map((r) => r.name)
    ),
  }
}

/** Налаштування бази й ролей; значення — лише дозволених. */
const readSettings = (tx: ApplyTransaction) =>
  tx.query<{
    role: string | null
    name: string
    value: string | null
    here: boolean
  }>(
    `SELECT r.rolname AS role, split_part(c, '=', 1) AS name, s.setdatabase <> 0 AS here,
            CASE WHEN lower(split_part(c, '=', 1)) = ANY($1::text[])
                 THEN substr(c, strpos(c, '=') + 1) END AS value
       FROM pg_db_role_setting s LEFT JOIN pg_roles r ON r.oid = s.setrole, unnest(s.setconfig) c
      WHERE s.setdatabase IN (0, (SELECT oid FROM pg_database WHERE datname = current_database()))
      ORDER BY role NULLS FIRST, name`,
    [COPIED_SETTINGS]
  )

async function restore(
  o: {
    server: CopyServer
    address: TargetAddress
    writer: ApplyDatabase
    signal?: AbortSignal
  },
  target: Awaited<ReturnType<typeof readTarget>>
): Promise<TargetCopy> {
  const { server, writer, signal } = o
  const { database, names } = target
  const on = (name: string) => {
    const url = new URL(server.adminUrl)
    url.pathname = `/${encodeURIComponent(name)}`
    return url.toString()
  }
  const copy = { url: on(database) }

  /** Крок самого designer на копії, від суперкористувача. */
  const write = async <T>(
    step: string,
    fn: (tx: ApplyTransaction) => Promise<T>,
    db = copy
  ): Promise<T> => {
    signal?.throwIfAborted()
    return writer
      .transaction(db, "commit", fn)
      .catch((error: unknown) => Promise.reject(ownFailure(step, error, names)))
  }
  const all = (step: string, statements: readonly string[]) =>
    write(step, async (tx) => {
      // Тіло функції може читати те, чого на копії немає
      await tx.query("SET LOCAL check_function_bodies = off")
      for (const sql of statements) await tx.query(sql)
    })

  /** Крок клієнтів Postgres у контейнері. */
  const run = async (
    step: string,
    script: string,
    { input, stalled }: { input?: string; stalled?: () => boolean } = {}
  ): Promise<string> => {
    const result = await server.exec(
      ["bash", "-o", "pipefail", "-c", `umask 077; ${script}`],
      { input, signal }
    )
    if (result.code !== 0)
      throw failure(step, result.stderr, names, stalled?.() === true)
    return result.stdout
  }
  const put = (name: string, content: string) =>
    run("files", `mkdir -p ${FILES}; cat >${FILES}/${name}`, { input: content })
  /** Крок, що читає ціль: власний прохід і межа мовчання. */
  const dump = async (step: string, script: string) => {
    const passage = await server.openPassage(o.address.net, {
      idleMs: STALL_MS,
    })
    try {
      const { password } = new URL(server.adminUrl)
      await put(
        "service",
        service("target", {
          ...o.address.service,
          port: String(passage.port),
        }) +
          service("copy", {
            host: "127.0.0.1",
            user: "postgres",
            password: decodeURIComponent(password),
            dbname: database,
            sslmode: "disable",
          })
      )
      await run(step, script, { stalled: passage.stalled })
    } finally {
      passage.close()
    }
  }

  await cluster(writer, on, target.server, names)
  await write(
    "roles",
    async (tx) => {
      const [own] = await tx.query<{ name: string; present: string[] }>(
        `SELECT session_user::text AS name, array_agg(rolname::text) AS present FROM pg_catalog.pg_roles`
      )
      for (const role of target.roles) {
        if (role.name === own!.name) continue
        const verb = own!.present.includes(role.name) ? "ALTER" : "CREATE"
        await tx.query(
          `${verb} ROLE ${quoteIdent(role.name)} ${role.attributes}`
        )
      }
      for (const sql of target.memberships) await tx.query(sql)
    },
    { url: on("postgres") }
  )
  const { encoding, collate, ctype, locale } = target.server
  await writer
    .statement(
      { url: on("postgres") },
      `CREATE DATABASE ${quoteIdent(database)} TEMPLATE template0 OWNER ${quoteIdent(target.owner)}
         ENCODING ${pg.escapeLiteral(encoding)} LC_COLLATE ${pg.escapeLiteral(collate)} LC_CTYPE ${pg.escapeLiteral(ctype)}
         LOCALE_PROVIDER icu ICU_LOCALE ${pg.escapeLiteral(locale ?? "")}`
    )
    .catch((error: unknown) =>
      Promise.reject(ownFailure("database", error, names))
    )
  await write("extensions", async (tx) => {
    // До першого рядка: на іншому сервері знімок нічого не доводив би
    const facts = differingServerFacts(target.server, await readServerFacts(tx))
    if (facts.length > 0)
      throw new CopyServerRefused("apply.copy-target-unsupported", {
        facts: facts.join(", "),
      })
    for (const sql of target.schemas) await tx.query(sql)
    for (const { name, version, schema } of target.extensions) {
      const [found] = await tx.query(
        "SELECT FROM pg_catalog.pg_available_extension_versions WHERE name = $1 AND version = $2",
        [name, version]
      )
      if (found === undefined)
        throw new CopyServerRefused("apply.copy-target-unsupported", {
          extension: name,
          version,
        })
      await tx.query(
        `CREATE EXTENSION ${quoteIdent(name)} SCHEMA ${quoteIdent(schema)} VERSION ${pg.escapeLiteral(version)}`
      )
    }
  })
  await all("rights and the table of people", [
    ...target.rights,
    ...target.identity,
    ...target.identityRights,
  ])

  for (const [name, content] of Object.entries(o.address.files))
    await put(name, content)
  const from = `${SERVICE} pg_dump -d service=target --snapshot=${pg.escapeLiteral(target.snapshot)}`
  // Форма — файлом: її зміст треба відсіяти, а відновити двома частинами, між
  // якими стають дані. Рядків у ній немає, тож пам'яті досить
  await dump(
    "read the form",
    `${from} --schema-only -Fc -Z0 --no-tablespaces --no-subscriptions --no-large-objects \\
       ${PROVIDER_SCHEMAS.map((s) => `-N ${s}`).join(" ")} >${FILES}/form`
  )
  const contents = await run("form", `pg_restore -l ${FILES}/form`)
  const skipped = new Set([
    ...target.unverified.map((f) => `2606 ${f.oid}`),
    ...target.extensions.map((e) => `2615 ${e.schemaOid}`),
  ])
  await put(
    "contents",
    contents
      .split("\n")
      .filter((line) => {
        const [, object, type] = /^\d+; (\d+ \d+) (.*)$/.exec(line) ?? []
        // `USER MAPPING` несе пароль чужого сервера, а свого ключа `pg_dump`
        // для нього не має
        return !skipped.has(object ?? "") && !type?.startsWith("USER MAPPING ")
      })
      .join("\n")
  )
  const form = (section: string) =>
    run(
      `restore the form, ${section}`,
      `pg_restore -f - --no-tablespaces --section=${section} -L ${FILES}/contents ${FILES}/form | ${PSQL}`
    )

  await form("pre-data")
  // Порожній перелік означав би для `pg_dump` усю базу
  if (target.data.length > 0) {
    await put(
      "tables",
      target.data
        .map(
          (t) => `include table ${quoteIdent(t.schema)}.${quoteIdent(t.name)}\n`
        )
        .join("")
    )
    await dump(
      "copy the rows",
      `${from} --data-only --strict-names --filter=${FILES}/tables | ${PSQL}`
    )
  }
  // Люди — до ключів, що на них посилаються, і до тригерів, що діяли б на них
  await all("keys of people", target.people)
  await all("triggers of the table of people", target.triggers)
  await form("post-data")
  await all(
    "foreign keys",
    target.unverified.map((f) => f.sql)
  )
  await run("files", `rm -rf ${FILES}`)
  await write("statistics", (tx) => tx.query("ANALYZE"))
  // Останніми: `role` бази забрав би права в кроків вище
  await write("settings", (tx) => copySettings(tx, database, target.settings))

  const url = new URL(copy.url)
  url.searchParams.set(
    "options",
    `-c role=${target.role.replace(/[\\\s]/g, "\\$&")}`
  )
  return {
    url: url.toString(),
    omittedSettings: target.settings
      .filter((s) => s.value === null)
      .map(({ role, name }) => ({ role, name })),
    close: server.close,
  }
}

/**
 * Ролі профілю й запечатаний шаблон тіней. Саме до ролей цілі: чуже членство в
 * ролі платформи тут — відмова, а на цілі воно буває.
 */
async function cluster(
  writer: ApplyDatabase,
  on: (name: string) => string,
  facts: ServerFacts,
  names: ReadonlySet<string>
): Promise<void> {
  // Профіль має лише бази ICU: з іншою і шаблон тіней був би не той
  if (facts.localeProvider !== "i" || facts.locale === null)
    throw new CopyServerRefused("apply.copy-target-unsupported", {
      facts: "localeProvider",
    })
  const set = postgresClusterSet(BOOTSTRAP_DATABASE, facts.locale)
  const result = await ensurePostgresCluster(
    writer,
    {
      maintenance: { url: on("postgres") },
      target: { url: on(set.database) },
      template: { url: on(set.template) },
    },
    set
  ).catch((error: unknown) =>
    Promise.reject(ownFailure("platform roles", error, names))
  )
  if (!result.ok) {
    const [first] = result.error
    throw new CopyServerRefused(first!.code, first!.params)
  }
}

async function copySettings(
  tx: ApplyTransaction,
  database: string,
  settings: Awaited<ReturnType<typeof readSettings>>
): Promise<void> {
  const db = `DATABASE ${quoteIdent(database)}`
  for (const { role, name, value, here } of settings) {
    if (value === null) continue
    const owner =
      role === null ? db : `ROLE ${quoteIdent(role)}${here ? ` IN ${db}` : ""}`
    if (name === "role") {
      await tx.query(`ALTER ${owner} SET role TO ${pg.escapeLiteral(value)}`)
      continue
    }
    // Список (`search_path`) лежить уже в лапках: один літерал зробив би з
    // нього одну схему
    await tx.query("SELECT pg_catalog.set_config($1, $2, true)", [name, value])
    await tx.query(`ALTER ${owner} SET ${quoteIdent(name)} FROM CURRENT`)
  }
}

const service = (
  name: string,
  settings: Readonly<Record<string, string>>
): string =>
  [
    `[${name}]`,
    ...Object.entries(settings).map(([k, v]) => `${k}=${v}`),
    "",
  ].join("\n")

/** Збій запиту самого designer; помилка програми летить як є. */
function ownFailure(
  step: string,
  error: unknown,
  names: ReadonlySet<string>
): unknown {
  if (error instanceof ApplyDbError)
    return refused(step, error.message, names, { sqlstate: error.sqlstate })
  return error instanceof ApplyConnectionLost ? refused(step, "", names) : error
}

/**
 * Turns the output of a failed tool into a refusal. The output holds values of
 * rows (`DETAIL`, `CONTEXT`, the message itself), so only two things leave
 * here: the SQLSTATE and a name that the catalog of the target has.
 */
export function failure(
  step: string,
  stderr: string,
  names: ReadonlySet<string>,
  stalled = false
): CopyServerRefused {
  return refused(step, stderr, names, {
    sqlstate: /^(?:psql:\S+ )?ERROR: {2}([0-9A-Z]{5}): /m.exec(stderr)?.[1],
    ...(stalled ? { seconds: STALL_MS / 1000 } : {}),
  })
}

function refused(
  step: string,
  text: string,
  names: ReadonlySet<string>,
  params: { sqlstate?: string; seconds?: number } = {}
): CopyServerRefused {
  const object = text
    .match(/[\p{L}_][\p{L}\p{N}_$]*/gu)
    ?.find((w) => names.has(w))
  const known: [string, string | number | undefined][] = Object.entries({
    step,
    object,
    ...params,
  })
  return new CopyServerRefused(
    "apply.copy-snapshot-failed",
    Object.fromEntries(
      known.filter(([, value]) => value !== undefined)
    ) as DiagnosticParams
  )
}
