// Усе, що знімок бере з каталогу цілі, і вже готовими операторами для копії:
// імена й права екранує та сама база, яка їх дала.
import pg from "pg"
import { SECRET_HASH_TABLES } from "simetra/compiler"
import {
  PINNED_SESSION_SETTINGS,
  PLATFORM_SCHEMA,
  PROVIDER_IDENTITY_SOURCES,
  PROVIDER_SCHEMAS,
  quoteIdent,
} from "simetra/model"
import {
  readServerFacts,
  type ApplyTransaction,
  type EngineScope,
} from "simetra/schema"
import type { LockLimits } from "./server"

const IDENTITY = PROVIDER_IDENTITY_SOURCES.table
const IDENTITY_KEY = PROVIDER_IDENTITY_SOURCES.keyColumn
const IDENTITY_TABLE = `${quoteIdent(IDENTITY.schema)}.${quoteIdent(IDENTITY.name)}`

/** Налаштування, від яких залежить результат, і в яких не буває секретів. */
const COPIED_SETTINGS = [
  "search_path",
  "role",
  ...PINNED_SESSION_SETTINGS.map((s) => s.name.toLowerCase()),
]

/** Settings that size the lock table of the copy server. */
export async function readLimits(tx: ApplyTransaction): Promise<LockLimits> {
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

/** Reads the catalog of the target; `tx` holds one state of it. */
export async function readTarget(tx: ApplyTransaction, scope: EngineScope) {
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
     , wanted AS (
       SELECT oid FROM boundary
       UNION SELECT confrelid FROM pg_constraint
              WHERE contype = 'f' AND conrelid IN (SELECT oid FROM boundary)
     )
     SELECT c.oid::text AS oid, n.nspname AS schema, c.relname AS name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.oid IN (SELECT oid FROM wanted
                      -- Рядки таблиці лежать у партиціях, хоч би в якій схемі
                      UNION SELECT t.relid FROM wanted w, pg_partition_tree(w.oid) t)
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
                bool_or(admin_option)::text, bool_or(inherit_option)::text, bool_or(set_option)::text) AS sql
         FROM pg_auth_members
        WHERE NOT starts_with(pg_get_userbyid(member), 'pg_')
        -- Кожен надавач має свій рядок, а діє їх сума; на копії надавач один
        GROUP BY roleid, member ORDER BY min(oid)`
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
      `SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC, %I', datname, pg_get_userbyid(datdba)) AS sql
         FROM pg_database WHERE datname = current_database() AND datacl IS NOT NULL
       UNION ALL
       SELECT format('REVOKE ALL ON SCHEMA %I FROM PUBLIC, %I', nspname, pg_get_userbyid(nspowner))
         FROM pg_namespace
        WHERE nspname <> 'information_schema' AND nspname = ANY($1::text[]) AND nspacl IS NOT NULL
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
          -- Правил RLS копія не має, тож читач побачив би більше, ніж на цілі
          AND (NOT c.relrowsecurity OR a.grantee = c.relowner)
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
    unverified: await tx.query<{
      oid: string
      key: string
      table: string
      sql: string | null
    }>(
      `SELECT f.oid::text AS oid, f.conname AS key, n.nspname || '.' || c.relname AS table,
              -- Для партиціонованої таблиці Postgres не має NOT VALID
              CASE c.relkind WHEN 'p' THEN NULL ELSE format('ALTER TABLE ONLY %I.%I ADD CONSTRAINT %I %s NOT VALID',
                n.nspname, c.relname, f.conname, pg_get_constraintdef(f.oid)) END AS sql
         FROM pg_constraint f JOIN pg_class c ON c.oid = f.conrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE f.contype = 'f' AND f.convalidated
          -- Похідні ключі партицій відновлює сам головний
          AND f.conparentid = 0
          AND (f.conrelid = ANY($1::text[]::oid[])
               OR EXISTS (SELECT FROM pg_partition_tree(f.conrelid) t WHERE t.relid = ANY($1::text[]::oid[])))
          AND NOT f.confrelid = ANY($1::text[]::oid[])
          AND f.confrelid IS DISTINCT FROM ${identity}
        ORDER BY f.oid`,
      [data.map((t) => t.oid)]
    ),
    views: await tx.query<{ name: string; sql: string }>(
      `SELECT n.nspname || '.' || c.relname AS name,
              format('REFRESH MATERIALIZED VIEW %I.%I', n.nspname, c.relname) AS sql
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind = 'm' AND c.relispopulated AND n.nspname = ANY($1::text[])
        ORDER BY c.oid`,
      [schemas]
    ),
    // Записи змісту `pg_restore -l`, текст яких несе значення `OPTIONS`
    foreign: await tx.query<{ entry: string; name: string }>(
      `SELECT '2328 ' || oid AS entry, fdwname::text AS name FROM pg_foreign_data_wrapper
       UNION ALL SELECT '1417 ' || oid, srvname FROM pg_foreign_server
       UNION ALL SELECT '1259 ' || c.oid, n.nspname || '.' || c.relname
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'f'`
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

/** What {@link readTarget} found. */
export type TargetCatalog = Awaited<ReturnType<typeof readTarget>>
