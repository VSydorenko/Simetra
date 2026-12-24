import type pg from "pg"
import {
  PROVIDER_API_ROLES,
  PROVIDER_IDENTITY_SOURCES,
  PROVIDER_OWNER_ROLES,
  quoteIdent,
} from "simetra/model"
import {
  claimSubject,
  readCatalog,
  type CatalogShape,
  type CatalogTable,
} from "../../../../../simetra/test/support"

/**
 * Незалежний оракул round-trip (спека П2 §9): форма `pg_catalog`, яку
 * читає тестовий читач `packages/simetra/test/db/catalog.ts`, плюс класи, яких він не бачить (тригери, політики,
 * ACL, `OWNED BY`, `REPLICA IDENTITY`, типові привілеї). Читач не користується
 * ні двигуном, ні моделлю каталогу: однакова втрата з обох боків extract-у
 * лишилась би видимою тут — властивість мусить бути в цілі й у тіні.
 */
export interface OracleShape {
  catalog: CatalogShape
  triggers: { table: string; name: string; definition: string }[]
  policies: {
    table: string
    name: string
    command: string
    permissive: boolean
    roles: string[]
    using: string | null
    check: string | null
  }[]
  /**
   * Діючий ACL відношень і функцій і ACL колонок (`c:`; у колонки немає
   * `acldefault`, тож рядок є лише за явного гранту), відсортований: порядок елементів — не
   * форма. `NULL` у каталозі за визначенням Postgres означає `acldefault`,
   * тож оракул порівнює саме його — інакше таблиця, створена до ADP, і та
   * сама таблиця з явним ACL власника різнилися б без різниці в правах.
   */
  acls: { object: string; acl: string[] }[]
  /** `OWNED BY` послідовностей (`pg_depend.deptype = 'a'`). */
  ownedBy: { sequence: string; column: string }[]
  /** `relreplident`, лише відмінне від типового `d`. */
  replicaIdentity: { table: string; identity: string }[]
  defaultAcls: { role: string; schema: string; type: string; acl: string[] }[]
  functions: { name: string; definition: string }[]
  /** В'юхи й матеріалізовані в'юхи: `relkind` і текст `pg_get_viewdef`. */
  views: { name: string; kind: string; definition: string }[]
  /** Розширення й схема, у якій вони стоять (`pg_extension.extnamespace`). */
  extensions: { name: string; schema: string }[]
}

const byCodePoint = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0

const sorted = (values: readonly string[] | null): string[] =>
  [...(values ?? [])].sort(byCodePoint)

/** Рядки за ключем, за кодовими точками: однакова база — однакова форма. */
function ordered<T>(rows: T[], key: (row: T) => string): T[] {
  return [...rows].sort((a, b) => byCodePoint(key(a), key(b)))
}

export async function readOracle(
  client: pg.Client,
  schemas: string[]
): Promise<OracleShape> {
  const catalog = await readCatalog(client, schemas)
  const triggers = await client.query<OracleShape["triggers"][number]>(
    `SELECT n.nspname || '.' || c.relname AS table, t.tgname AS name,
            pg_get_triggerdef(t.oid) AS definition
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE NOT t.tgisinternal AND n.nspname = ANY($1)
`,
    [schemas]
  )
  const policies = await client.query<OracleShape["policies"][number]>(
    `SELECT n.nspname || '.' || c.relname AS table, p.polname AS name,
            p.polcmd::text AS command, p.polpermissive AS permissive,
            ARRAY(SELECT CASE WHEN r = 0 THEN 'public' ELSE r::regrole::text END
                    FROM unnest(p.polroles) r ORDER BY 1) AS roles,
            pg_get_expr(p.polqual, p.polrelid) AS using,
            pg_get_expr(p.polwithcheck, p.polrelid) AS check
       FROM pg_policy p
       JOIN pg_class c ON c.oid = p.polrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY($1)
`,
    [schemas]
  )
  const acls = await client.query<{ object: string; acl: string[] | null }>(
    `SELECT c.relkind::text || ':' || n.nspname || '.' || c.relname AS object,
            COALESCE(c.relacl, acldefault(
              (CASE c.relkind WHEN 'S' THEN 's' ELSE 'r' END)::"char", c.relowner
            ))::text[] AS acl
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY($1) AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
     UNION ALL
     SELECT 'f:' || n.nspname || '.' || p.proname || '('
              || pg_get_function_identity_arguments(p.oid) || ')',
            COALESCE(p.proacl, acldefault('f'::"char", p.proowner))::text[]
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = ANY($1)
        AND NOT EXISTS (SELECT 1 FROM pg_depend d
                         WHERE d.classid = 'pg_proc'::regclass
                           AND d.objid = p.oid AND d.deptype = 'e')
     UNION ALL
     SELECT 'T:' || n.nspname || '.' || t.typname,
            COALESCE(t.typacl, acldefault('T'::"char", t.typowner))::text[]
       FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = ANY($1)
        AND (t.typtype IN ('e', 'd', 'r')
             OR (t.typtype = 'c' AND EXISTS (
                   SELECT 1 FROM pg_class tc
                    WHERE tc.oid = t.typrelid AND tc.relkind = 'c')))
        AND NOT EXISTS (SELECT 1 FROM pg_depend d
                         WHERE d.classid = 'pg_type'::regclass
                           AND d.objid = t.oid AND d.deptype = 'e')
     UNION ALL
     SELECT 'n:' || n.nspname,
            COALESCE(n.nspacl, acldefault('n'::"char", n.nspowner))::text[]
       FROM pg_namespace n
      WHERE n.nspname = ANY($1)
     UNION ALL
     SELECT 'c:' || n.nspname || '.' || c.relname || '.' || a.attname,
            a.attacl::text[]
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY($1) AND a.attnum > 0 AND NOT a.attisdropped
        AND a.attacl IS NOT NULL
`,
    [schemas]
  )
  const ownedBy = await client.query<OracleShape["ownedBy"][number]>(
    `SELECT sn.nspname || '.' || s.relname AS sequence,
            tn.nspname || '.' || t.relname || '.' || a.attname AS column
       FROM pg_depend d
       JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S'
       JOIN pg_namespace sn ON sn.oid = s.relnamespace
       JOIN pg_class t ON t.oid = d.refobjid
       JOIN pg_namespace tn ON tn.oid = t.relnamespace
       JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid
      WHERE d.classid = 'pg_class'::regclass AND d.deptype = 'a'
        AND sn.nspname = ANY($1)
`,
    [schemas]
  )
  const replicaIdentity = await client.query<
    OracleShape["replicaIdentity"][number]
  >(
    `SELECT n.nspname || '.' || c.relname AS table,
            c.relreplident::text AS identity
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY($1) AND c.relkind IN ('r', 'p')
        AND c.relreplident <> 'd'
`,
    [schemas]
  )
  const defaultAcls = await client.query<{
    role: string
    schema: string
    type: string
    acl: string[] | null
  }>(
    `SELECT a.defaclrole::regrole::text AS role, n.nspname AS schema,
            a.defaclobjtype::text AS type, a.defaclacl::text[] AS acl
       FROM pg_default_acl a JOIN pg_namespace n ON n.oid = a.defaclnamespace
      WHERE n.nspname = ANY($1)
`,
    [schemas]
  )
  const functions = await client.query<OracleShape["functions"][number]>(
    `SELECT n.nspname || '.' || p.proname || '('
              || pg_get_function_identity_arguments(p.oid) || ')' AS name,
            pg_get_functiondef(p.oid) AS definition
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = ANY($1) AND p.prokind IN ('f', 'p')
        AND NOT EXISTS (SELECT 1 FROM pg_depend d
                         WHERE d.classid = 'pg_proc'::regclass
                           AND d.objid = p.oid AND d.deptype = 'e')
`,
    [schemas]
  )
  const views = await client.query<OracleShape["views"][number]>(
    `SELECT n.nspname || '.' || c.relname AS name, c.relkind::text AS kind,
            pg_get_viewdef(c.oid) AS definition
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY($1) AND c.relkind IN ('v', 'm')
`,
    [schemas]
  )
  const extensions = await client.query<OracleShape["extensions"][number]>(
    `SELECT e.extname AS name, n.nspname AS schema
       FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace`
  )
  return {
    catalog,
    triggers: ordered(triggers.rows, (t) => `${t.table} ${t.name}`),
    policies: ordered(
      policies.rows.map((p) => ({ ...p, roles: sorted(p.roles) })),
      (p) => `${p.table} ${p.name}`
    ),
    acls: ordered(
      acls.rows.map((r) => ({ object: r.object, acl: sorted(r.acl) })),
      (r) => r.object
    ),
    ownedBy: ordered(ownedBy.rows, (r) => r.sequence),
    replicaIdentity: ordered(replicaIdentity.rows, (r) => r.table),
    defaultAcls: ordered(
      defaultAcls.rows.map((r) => ({ ...r, acl: sorted(r.acl) })),
      (r) => `${r.role} ${r.schema} ${r.type}`
    ),
    functions: ordered(functions.rows, (f) => f.name),
    views: ordered(views.rows, (v) => v.name),
    extensions: ordered(extensions.rows, (e) => e.name),
  }
}

function table(shape: OracleShape, qualified: string): CatalogTable {
  const found = shape.catalog.tables.find(
    (t) => `${t.schema}.${t.name}` === qualified
  )
  if (found === undefined) throw new Error(`no table ${qualified}`)
  return found
}

/** Умова межі агента у формі, яку друкує каталог. */
const AGENT_BOUNDARY =
  "( SELECT (NOT COALESCE(((NULLIF(current_setting('request.jwt.claims'::text, true), ''::text))::jsonb ? 'act'::text), false)))"

/**
 * Фікстура класу: SQL цілі, керовані схеми й проєкція властивості класу з
 * оракула. Тест вимагає `expected` і в цілі, і в тіні після round-trip:
 * фікстура, що властивості не створила, чи втрата з обох боків — червоні.
 */
export interface ClassFixture {
  name: string
  schemas: string[]
  sql: string
  property: (shape: OracleShape) => unknown
  expected: unknown
  /**
   * Відмови компілятора на повернутій теці (класу ремонту, ключ
   * `{ code, schema, name }`): тоді тіні немає, і властивість звіряється лише
   * в цілі.
   */
  refused?: { code: string; schema: string; name?: string }[]
  /** Що платформа законно додає прийнятій таблиці першим планом. */
  gained?: Gain
}

/**
 * Одиниці платформи, яких чужа база не мала: перший план після прийому створює
 * рівно їх. Тексти — літерали: спільний із генератором рядок не помітив би його
 * помилки.
 */
export interface Gain {
  actions: string[]
  identities: string[]
  policies: OracleShape["policies"]
}

/**
 * Фікстури класів: ролі API, власник (він же грантор і
 * роль типових привілеїв) і таблиця ідентичності — з даних T0.
 */
export function classFixtures(): ClassFixture[] {
  const anon = PROVIDER_API_ROLES.anonymous
  const user = PROVIDER_API_ROLES.user
  const owner = PROVIDER_OWNER_ROLES
  const identity = PROVIDER_IDENTITY_SOURCES
  // `sub` сесії й форма, яку для нього віддає `pg_get_expr`, — спільний
  // помічник фікстур (форма `current_user_id()` платформи)
  const subject = claimSubject()
  return [
    {
      name: "expression and partial indexes",
      schemas: ["app"],
      sql: `
      CREATE SCHEMA app;
      CREATE TABLE app.account (id uuid PRIMARY KEY, email text, closed_at timestamptz);
      CREATE INDEX account_email_lower_idx ON app.account (lower(email));
      CREATE INDEX account_open_idx ON app.account (email) WHERE closed_at IS NULL;
    `,
      property: (shape) =>
        table(shape, "app.account")
          .indexes.filter((i) => i.constraint === undefined)
          .map((i) => ({ name: i.name, keys: i.keys, where: i.where })),
      expected: [
        {
          name: "account_email_lower_idx",
          keys: [{ expression: "lower(email)" }],
          where: undefined,
        },
        {
          name: "account_open_idx",
          keys: [{ column: "email" }],
          where: "(closed_at IS NULL)",
        },
      ],
    },
    {
      name: "unique nulls not distinct",
      schemas: ["app"],
      sql: `
      CREATE SCHEMA app;
      CREATE TABLE app.code (
        id uuid PRIMARY KEY,
        value text,
        CONSTRAINT code_value_key UNIQUE NULLS NOT DISTINCT (value)
      );
      CREATE UNIQUE INDEX code_lower_idx ON app.code (lower(value)) NULLS NOT DISTINCT;
    `,
      property: (shape) =>
        table(shape, "app.code").indexes.map((i) => ({
          name: i.name,
          nullsNotDistinct: i.nullsNotDistinct,
        })),
      expected: [
        { name: "code_lower_idx", nullsNotDistinct: true },
        { name: "code_pkey", nullsNotDistinct: false },
        { name: "code_value_key", nullsNotDistinct: true },
      ],
    },
    {
      // Інваріант реєстратора (`docs/architecture/posting.md` «Інваріант реєстратора»): збережена генерована
      // колонка з `CASE`, відкладений складений FK на `(id, posted)` шапки,
      // частковий індекс за нею й `CHECK` булевої колонки — у тому вигляді,
      // який компілятор пише в знімок (`stages/model.ts`, `addRecorderInvariant`).
      name: "recorder invariant: generated column, deferred composite foreign key, partial index",
      schemas: ["app"],
      sql: `
      CREATE SCHEMA app;
      CREATE TABLE app.sale (
        id uuid PRIMARY KEY,
        posted boolean NOT NULL DEFAULT false,
        CONSTRAINT sale_id_posted_key UNIQUE (id, posted)
      );
      CREATE TABLE app.stock (
        recorder_type text COLLATE "C" NOT NULL,
        recorder_id uuid NOT NULL,
        recorder_posted boolean NOT NULL DEFAULT true,
        rec_sale uuid GENERATED ALWAYS AS (
          CASE WHEN recorder_type = 'sale' THEN recorder_id END
        ) STORED,
        line_number integer NOT NULL,
        CONSTRAINT stock_recorder_posted_check CHECK (recorder_posted),
        CONSTRAINT stock_rec_sale_recorder_posted_fkey
          FOREIGN KEY (rec_sale, recorder_posted) REFERENCES app.sale (id, posted)
          ON UPDATE NO ACTION ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED
      );
      CREATE INDEX stock_rec_sale_idx ON app.stock (rec_sale) WHERE rec_sale IS NOT NULL;
    `,
      property: (shape) => {
        const stock = table(shape, "app.stock")
        return {
          // Оракул друкує вираз із відступами (pretty); форма — та сама
          generated: stock.columns
            .find((c) => c.name === "rec_sale")
            ?.generated?.expression.replace(/\s+/g, " ")
            .trim(),
          check: stock.constraints.find(
            (c) => c.name === "stock_recorder_posted_check"
          )?.definition,
          foreignKey: stock.constraints
            .filter((c) => c.type === "foreignKey")
            .map((c) => ({
              columns: c.columns,
              deferrable: c.deferrable,
              initiallyDeferred: c.initiallyDeferred,
              references: c.references,
            })),
          index: stock.indexes
            .filter((i) => i.constraint === undefined)
            .map((i) => ({ name: i.name, keys: i.keys, where: i.where })),
        }
      },
      expected: {
        generated:
          "CASE WHEN (recorder_type = 'sale'::text) THEN recorder_id ELSE NULL::uuid END",
        check: "CHECK (recorder_posted)",
        foreignKey: [
          {
            columns: ["rec_sale", "recorder_posted"],
            deferrable: true,
            initiallyDeferred: true,
            references: {
              schema: "app",
              table: "sale",
              columns: ["id", "posted"],
              onDelete: "noAction",
              onUpdate: "noAction",
            },
          },
        ],
        index: [
          {
            name: "stock_rec_sale_idx",
            keys: [{ column: "rec_sale" }],
            where: "(rec_sale IS NOT NULL)",
          },
        ],
      },
    },
    {
      name: "table without a primary key",
      schemas: ["app"],
      sql: `
      CREATE SCHEMA app;
      CREATE TABLE app.event_log (at timestamptz NOT NULL DEFAULT now(), message text);
    `,
      property: (shape) => {
        const t = table(shape, "app.event_log")
        return {
          columns: t.columns.map((c) => c.name),
          constraints: t.constraints,
          indexes: t.indexes,
        }
      },
      expected: { columns: ["at", "message"], constraints: [], indexes: [] },
    },
    {
      name: "identity always",
      schemas: ["app"],
      sql: `
      CREATE SCHEMA app;
      CREATE TABLE app.ticket (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        title text NOT NULL
      );
    `,
      property: (shape) => table(shape, "app.ticket").columns[0]?.identity,
      expected: { generation: "always", sequence: "ticket_id_seq" },
    },
    {
      name: "foreign key to auth.users",
      schemas: ["app"],
      sql: `
      CREATE SCHEMA app;
      CREATE TABLE app.profile (
        id uuid PRIMARY KEY,
        user_id uuid NOT NULL,
        CONSTRAINT profile_user_fk FOREIGN KEY (user_id)
          REFERENCES ${quoteIdent(identity.table.schema)}.${quoteIdent(identity.table.name)} (${identity.keyColumn}) ON DELETE CASCADE
      );
    `,
      property: (shape) =>
        table(shape, "app.profile").constraints.find(
          (c) => c.name === "profile_user_fk"
        )?.references,
      expected: {
        schema: identity.table.schema,
        table: identity.table.name,
        columns: [identity.keyColumn],
        onDelete: "cascade",
        onUpdate: "noAction",
      },
    },
    {
      name: "enum type and its column",
      schemas: ["app"],
      sql: `
      CREATE SCHEMA app;
      CREATE TYPE app.order_status AS ENUM ('draft', 'posted', 'void');
      CREATE TABLE app.purchase (
        id uuid PRIMARY KEY,
        status app.order_status NOT NULL DEFAULT 'draft'
      );
    `,
      property: (shape) => ({
        enumTypes: shape.catalog.enumTypes.map((e) => [e.name, e.values]),
        column: table(shape, "app.purchase").columns[1],
      }),
      expected: {
        enumTypes: [["order_status", ["draft", "posted", "void"]]],
        column: {
          name: "status",
          type: "<schema>.order_status",
          notNull: true,
          default: "'draft'::<schema>.order_status",
        },
      },
    },
    {
      name: "trigger with its function",
      schemas: ["app"],
      sql: `
      CREATE SCHEMA app;
      CREATE TABLE app.note (id uuid PRIMARY KEY, body text, updated_at timestamptz);
      CREATE FUNCTION app.note_touch() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END $$;
      CREATE TRIGGER note_touch BEFORE UPDATE ON app.note
        FOR EACH ROW EXECUTE FUNCTION app.note_touch();
    `,
      property: (shape) => ({
        triggers: shape.triggers,
        functions: shape.functions.map((f) => f.name),
      }),
      expected: {
        triggers: [
          {
            table: "app.note",
            name: "note_touch",
            definition:
              "CREATE TRIGGER note_touch BEFORE UPDATE ON app.note FOR EACH ROW EXECUTE FUNCTION app.note_touch()",
          },
        ],
        functions: ["app.note_touch()"],
      },
    },
    {
      name: "row level security policy",
      schemas: ["app"],
      sql: `
      CREATE SCHEMA app;
      CREATE TABLE app.diary (id uuid PRIMARY KEY, owner_id uuid NOT NULL);
      ALTER TABLE app.diary ENABLE ROW LEVEL SECURITY;
      CREATE POLICY diary_own ON app.diary FOR SELECT TO ${user}
        USING (owner_id = ${subject.sql});
    `,
      property: (shape) => ({
        rls: table(shape, "app.diary").rowLevelSecurity,
        policies: shape.policies,
      }),
      expected: {
        rls: "enabled",
        policies: [
          {
            table: "app.diary",
            name: "diary_own",
            command: "r",
            permissive: true,
            roles: [user],
            using: `(owner_id = ${subject.deparsed})`,
            check: null,
          },
        ],
      },
      // Межа агента (`docs/architecture/rights.md` «Act-as і закріплення»)
      gained: {
        actions: [
          `CREATE POLICY "diary_agent" ON "app"."diary" AS RESTRICTIVE FOR ALL TO "simetra_anon", "simetra_command", "simetra_user" USING (${AGENT_BOUNDARY})`,
        ],
        identities: ["policy:app.diary.diary_agent"],
        policies: [
          {
            table: "app.diary",
            name: "diary_agent",
            command: "*",
            permissive: false,
            roles: ["simetra_anon", "simetra_command", "simetra_user"],
            using: AGENT_BOUNDARY,
            check: null,
          },
        ],
      },
    },
    {
      name: "grant on a table",
      schemas: ["app"],
      sql: `
      CREATE SCHEMA app;
      CREATE TABLE app.price (id uuid PRIMARY KEY, amount numeric);
      GRANT SELECT ON app.price TO ${anon};
      GRANT SELECT, UPDATE (amount) ON app.price TO ${user};
    `,
      property: (shape) => ({
        table: shape.acls
          .find((a) => a.object === "r:app.price")
          ?.acl.filter((item) => item.startsWith(`${anon}=`)),
        // Грант на колонку живе в `pg_attribute.attacl`, а не в ACL таблиці
        column: shape.acls.find((a) => a.object === "c:app.price.amount")?.acl,
      }),
      expected: {
        table: [`${anon}=r/${owner}`],
        column: [`${user}=w/${owner}`],
      },
    },
    {
      name: "column grant after a table revoke",
      schemas: ["app"],
      sql: `
      CREATE SCHEMA app;
      ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT ALL ON TABLES TO ${anon};
      CREATE TABLE app.ledger (id uuid PRIMARY KEY, amount numeric);
      REVOKE ALL ON app.ledger FROM ${anon};
      GRANT SELECT (amount) ON app.ledger TO ${anon};
    `,
      property: (shape) =>
        shape.acls.find((a) => a.object === "c:app.ledger.amount")?.acl,
      expected: [`${anon}=r/${owner}`],
    },
    {
      name: "comments",
      schemas: ["app"],
      sql: `
      CREATE SCHEMA app;
      CREATE TABLE app.memo (id uuid PRIMARY KEY, body text);
      COMMENT ON TABLE app.memo IS 'Memo of a user';
      COMMENT ON COLUMN app.memo.body IS 'Free text';
    `,
      property: (shape) => {
        const t = table(shape, "app.memo")
        return [t.comment, t.columns.map((c) => c.comment)]
      },
      expected: ["Memo of a user", [undefined, "Free text"]],
    },
    {
      name: "sequence owned by a column",
      schemas: ["app"],
      sql: `
      CREATE SCHEMA app;
      CREATE TABLE app.invoice (id uuid PRIMARY KEY, number bigint);
      CREATE SEQUENCE app.invoice_number_seq OWNED BY app.invoice.number;
      ALTER TABLE app.invoice ALTER COLUMN number SET DEFAULT nextval('app.invoice_number_seq');
    `,
      property: (shape) => ({
        ownedBy: shape.ownedBy,
        default: table(shape, "app.invoice").columns[1]?.default,
      }),
      expected: {
        ownedBy: [
          {
            sequence: "app.invoice_number_seq",
            column: "app.invoice.number",
          },
        ],
        default: "nextval('<schema>.invoice_number_seq'::regclass)",
      },
    },
    {
      name: "replica identity full",
      schemas: ["app"],
      sql: `
      CREATE SCHEMA app;
      CREATE TABLE app.feed (id uuid PRIMARY KEY, body text);
      ALTER TABLE app.feed REPLICA IDENTITY FULL;
    `,
      property: (shape) => shape.replicaIdentity,
      expected: [{ table: "app.feed", identity: "f" }],
    },
    {
      // Розширення contrib (не з бази пресета) у схемі провайдера: без
      // `SCHEMA` зворотна генерація повернула б його голим, а це
      // `sql.debt-extension-schema` (#980, Р-980-2)
      name: "extension in the provider schema",
      schemas: ["app"],
      sql: `
      CREATE SCHEMA app;
      CREATE TABLE app.item (id uuid PRIMARY KEY);
      CREATE SCHEMA IF NOT EXISTS extensions;
      CREATE EXTENSION pg_trgm WITH SCHEMA extensions;
    `,
      property: (shape) => shape.extensions.filter((e) => e.name === "pg_trgm"),
      expected: [{ name: "pg_trgm", schema: "extensions" }],
    },
    {
      // Рендер вставляє ці тексти дослівно, тож компілятор приймає лише рівно
      // один вираз чи одну назву типу (`customTable.sql-form`). Що так пише сам
      // Postgres (`pg_get_expr`, `format_type`), доводить лише база
      name: "expression and type texts as Postgres prints them",
      schemas: ["app"],
      sql: `
      CREATE SCHEMA app;
      CREATE SCHEMA IF NOT EXISTS extensions;
      CREATE EXTENSION citext WITH SCHEMA extensions;
      CREATE EXTENSION ltree WITH SCHEMA extensions;
      CREATE TABLE app.sample (
        id uuid PRIMARY KEY,
        email extensions.citext,
        paths extensions.ltree[],
        span interval day to second(3),
        flags bit varying(8),
        prices numeric(12,2)[],
        at timestamp(3) without time zone DEFAULT (now() AT TIME ZONE 'utc'),
        label text DEFAULT ('a' COLLATE "C"),
        filled boolean DEFAULT (now() IS NOT NULL AND true),
        size integer GENERATED ALWAYS AS (CASE WHEN label IS NULL THEN 0 ELSE length(label) END) STORED,
        CONSTRAINT sample_label_check CHECK (label IS NULL OR label <> '1, 2) -- note')
      );
      CREATE INDEX sample_label_idx ON app.sample ((label || 'x'), (label COLLATE "C"))
        WHERE label IS NOT NULL AND NOT filled;
    `,
      property: (shape) => {
        const t = table(shape, "app.sample")
        return {
          types: t.columns.map((c) => c.type),
          defaults: t.columns.flatMap((c) => c.default ?? []),
        }
      },
      expected: {
        types: [
          "uuid",
          "extensions.citext",
          "extensions.ltree[]",
          "interval day to second(3)",
          "bit varying(8)",
          "numeric(12,2)[]",
          "timestamp(3) without time zone",
          "text",
          "boolean",
          "integer",
        ],
        defaults: [
          "(now() AT TIME ZONE 'utc'::text)",
          "('a'::text COLLATE \"C\")",
          "((now() IS NOT NULL) AND true)",
        ],
      },
    },
    {
      // Розширення в схемі застосунку друкується з `SCHEMA app` і лишається
      // гучним боргом: функція розширення перевантажила б функції моделі
      name: "extension in an application schema stays a loud debt",
      schemas: ["app"],
      sql: `
      CREATE SCHEMA app;
      CREATE EXTENSION pg_trgm WITH SCHEMA app;
    `,
      property: (shape) => shape.extensions.filter((e) => e.name === "pg_trgm"),
      expected: [{ name: "pg_trgm", schema: "app" }],
      refused: [{ code: "sql.debt-extension-schema", schema: "app" }],
    },
    {
      name: "default privileges",
      schemas: ["app"],
      sql: `
      CREATE SCHEMA app;
      CREATE TABLE app.item (id uuid PRIMARY KEY);
      ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT SELECT ON TABLES TO ${anon};
    `,
      property: (shape) =>
        shape.defaultAcls.map((a) => ({
          role: a.role,
          type: a.type,
          anon: a.acl.filter((item) => item.startsWith(`${anon}=`)),
        })),
      expected: [{ role: owner, type: "r", anon: [`${anon}=r/${owner}`] }],
    },
    {
      name: "view with a grant",
      schemas: ["app"],
      sql: `
      CREATE SCHEMA app;
      CREATE TABLE app.goods (id uuid PRIMARY KEY, title text, archived boolean NOT NULL DEFAULT false);
      CREATE VIEW app.active_goods AS SELECT id, title FROM app.goods WHERE NOT archived;
      GRANT SELECT ON app.active_goods TO ${anon};
    `,
      property: (shape) => ({
        views: shape.views,
        anon: shape.acls
          .find((a) => a.object === "v:app.active_goods")
          ?.acl.filter((item) => item.startsWith(`${anon}=`)),
      }),
      expected: {
        views: [
          {
            name: "app.active_goods",
            kind: "v",
            definition:
              " SELECT id,\n    title\n   FROM app.goods\n  WHERE (NOT archived);",
          },
        ],
        anon: [`${anon}=r/${owner}`],
      },
    },
    {
      name: "materialized view with a grant",
      schemas: ["app"],
      sql: `
      CREATE SCHEMA app;
      CREATE TABLE app.sale (id uuid PRIMARY KEY, day date NOT NULL, amount numeric NOT NULL);
      CREATE MATERIALIZED VIEW app.daily_sales AS
        SELECT day, sum(amount) AS total FROM app.sale GROUP BY day;
      GRANT SELECT ON app.daily_sales TO ${user};
    `,
      property: (shape) => ({
        views: shape.views,
        authenticated: shape.acls
          .find((a) => a.object === "m:app.daily_sales")
          ?.acl.filter((item) => item.startsWith(`${user}=`)),
      }),
      expected: {
        views: [
          {
            name: "app.daily_sales",
            kind: "m",
            definition:
              " SELECT day,\n    sum(amount) AS total\n   FROM app.sale\n  GROUP BY day;",
          },
        ],
        authenticated: [`${user}=r/${owner}`],
      },
    },
    {
      name: "two tables with one name in different schemas",
      schemas: ["app", "reports"],
      sql: `
      CREATE SCHEMA app;
      CREATE SCHEMA reports;
      CREATE TABLE app.orders (id uuid PRIMARY KEY, total numeric);
      CREATE TABLE reports.orders (id uuid PRIMARY KEY, day date NOT NULL);
    `,
      property: (shape) =>
        shape.catalog.tables.map((t) => [
          t.schema,
          t.name,
          t.columns.map((c) => c.name),
        ]),
      expected: [
        ["app", "orders", ["id", "total"]],
        ["reports", "orders", ["id", "day"]],
      ],
    },
    {
      name: "PUBLIC execute revoked by a global ADP beside a schema ADP",
      schemas: ["app"],
      sql: `
      CREATE SCHEMA app;
      ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
      ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} IN SCHEMA app GRANT EXECUTE ON FUNCTIONS TO ${anon};
      CREATE FUNCTION app.secret() RETURNS int LANGUAGE sql AS $$ select 1 $$;
    `,
      property: (shape) =>
        shape.acls
          .find((a) => a.object === "f:app.secret()")
          ?.acl.filter((item) => item.startsWith("=")),
      expected: [],
      // `GRANT EXECUTE ON FUNCTIONS` у ADP схеми застосунку дав би `EXECUTE`
      // майбутнім функціям повз виведені гранти (спека декларацій функцій §5.1):
      // прийом відмовляє рівно йому, а глобальне `REVOKE` не судиться
      refused: [
        {
          code: "sql.default-privileges-execute",
          schema: "app",
          name: `defaultPrivileges:${owner}:app:function:grant:${anon}:execute`,
        },
      ],
    },
    {
      name: "PUBLIC usage revoked on a type and a domain beside a schema ADP",
      schemas: ["app"],
      sql: `
      CREATE SCHEMA app;
      ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT USAGE ON TYPES TO ${anon};
      CREATE TYPE app.mood AS ENUM ('ok', 'bad');
      CREATE DOMAIN app.positive AS int CHECK (VALUE > 0);
      REVOKE USAGE ON TYPE app.mood FROM PUBLIC;
      REVOKE USAGE ON DOMAIN app.positive FROM PUBLIC;
    `,
      property: (shape) =>
        shape.acls
          .filter(
            (a) => a.object === "T:app.mood" || a.object === "T:app.positive"
          )
          .map((a) => a.acl.filter((item) => item.startsWith("="))),
      expected: [[], []],
    },
    {
      name: "mixed ACL pair on a table beside a schema ADP",
      schemas: ["app"],
      sql: `
      CREATE SCHEMA app;
      ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT SELECT, INSERT ON TABLES TO ${anon};
      CREATE TABLE app.memo (id uuid PRIMARY KEY);
      REVOKE INSERT ON app.memo FROM ${anon};
      GRANT UPDATE ON app.memo TO ${anon};
    `,
      property: (shape) =>
        shape.acls
          .find((a) => a.object === "r:app.memo")
          ?.acl.filter((item) => item.startsWith(`${anon}=`)),
      expected: [`${anon}=rw/${owner}`],
    },
  ]
}
