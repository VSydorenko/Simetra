import { isDeepStrictEqual } from "node:util"
import { beforeAll, describe, expect, it } from "vitest"
import { compile, type CompiledModel } from "simetra/compiler"
import {
  PLATFORM_ROLES,
  PLATFORM_SCHEMA,
  PROVIDER_IDENTITY_SOURCES,
  RICH_TEXT_PROFILE,
  RICH_TEXT_WHITESPACE,
  SESSION_CLAIMS_SETTING,
  SIGNAL_OUTBOX,
  type IdentitySource,
} from "simetra/model"
import { CURRENT_PIN as CURRENT_PIN_CALL } from "../platform/names"
import { buildPlatformUnits, platformSchemaGrants } from "../platform/units"
import { hasEmptySearchPath, routineLanguage } from "../sql/closed-forms"
import { loadSqlParser } from "../sql/parse"
import type { SqlUnit } from "../sql/units"
import { kitchenSink } from "./fixtures/kitchen-sink"
import {
  adoptedSourcesDomain,
  compileRights,
  withoutUsers,
  withRoles,
} from "./fixtures/rights"
import { bodyShape, loadShapeParsers, nodes, tree } from "./fixtures/sql-shape"
import {
  acceptDebt,
  attribute,
  catalog,
  customTable,
  document,
  metaFiles,
  project,
  uuid,
  withoutMechanics,
} from "./helpers"

/**
 * Платформний шар схеми `simetra` (спека користувачів §3–§5, спека П2 §8.3):
 * похідна таблиця `identities` довідника «Користувачі» й згенеровані одиниці
 * шару. Вимикач — довідник із роллю «користувачі».
 */

const USERS_ID = uuid(70)
const USERS_FILE = "catalogs/Users/Users.meta.json"

async function compileOk(
  entries: Record<string, unknown>
): Promise<CompiledModel> {
  const result = await compile(
    metaFiles({
      "project.meta.json": project({ defaultSchema: "app" }),
      ...entries,
    })
  )
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}

function withUsers(entries: Record<string, unknown> = {}) {
  return compileOk({
    [USERS_FILE]: catalog("Users", {
      id: USERS_ID,
      role: "users",
      scope: "none",
    }),
    ...entries,
  })
}

// Тригер механіки таблиці «Користувачі» має того самого власника, але
// належить механіці рядка (mechanics-units.test.ts), а не шару.
const platformUnits = (model: CompiledModel) =>
  withoutMechanics(model.sqlUnits).filter((u) => u.ownerObjectId === USERS_ID)

function unit(model: CompiledModel, identity: string) {
  const found = model.sqlUnits.find((u) => u.identity === identity)
  expect(found, identity).toBeDefined()
  return found!
}

const CURRENT_USER = "function:simetra.current_user_id()"
/** Очікувана функція поточного користувача з тілом після `BEGIN`. */
const currentUser = (body: string) =>
  `CREATE FUNCTION simetra.current_user_id() RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_claims jsonb := nullif(current_setting('${SESSION_CLAIMS_SETTING}', true), '')::jsonb;
  v_subject text := v_claims ->> 'sub';
BEGIN${body}
END
$$;`
const PROVISION = "function:simetra.provision_user(text,text,uuid,text)"
const ON_CREATED = "function:simetra.on_auth_user_created()"
const ON_REMOVED = "function:simetra.on_auth_user_removed()"
const FUNCTIONS = [CURRENT_USER, PROVISION, ON_CREATED, ON_REMOVED]
const RICH_TEXT_IS_EMPTY = "function:simetra.rich_text_is_empty(jsonb)"

/**
 * Одиниці функції порожності `RichText` на `supabase` (Р-B7-8): вона є в
 * кожному проєкті, з «Користувачами» й без них.
 */
const RICH_TEXT_UNITS = [
  RICH_TEXT_IS_EMPTY,
  "grant:grant:function:simetra.rich_text_is_empty(jsonb):anon:execute",
  "grant:grant:function:simetra.rich_text_is_empty(jsonb):authenticated:execute",
  "grant:grant:function:simetra.rich_text_is_empty(jsonb):service_role:execute",
  `grant:grant:function:simetra.rich_text_is_empty(jsonb):${PLATFORM_ROLES.command}:execute`,
  "grant:revoke:function:simetra.rich_text_is_empty(jsonb):public:execute",
].sort()

const identities = (units: readonly SqlUnit[]) =>
  units.map((u) => u.identity).sort()

const CURRENT_PIN = "function:simetra.current_pin()"

/**
 * Одиниці читача закріплення на `supabase` (Р-F1-2): він є лише в проєкті з
 * видами скоупу — з «Користувачами» й без них.
 */
const PIN_UNITS = [
  CURRENT_PIN,
  "grant:grant:function:simetra.current_pin():anon:execute",
  "grant:grant:function:simetra.current_pin():authenticated:execute",
  "grant:grant:function:simetra.current_pin():service_role:execute",
  `grant:grant:function:simetra.current_pin():${PLATFORM_ROLES.command}:execute`,
  "grant:revoke:function:simetra.current_pin():public:execute",
].sort()

describe("platform layer", () => {
  it("no users catalog — no platform layer", async () => {
    const model = await compileOk({
      "catalogs/Currency/Currency.meta.json": catalog("Currency"),
    })
    // Таблиці схеми платформи без «Користувачів» — outbox сигналів
    // (`docs/architecture/realtime.md` «Outbox і споживач») і службові таблиці
    // нумерації (`docs/architecture/numbering.md` «Лічильник і реєстр
    // номерів»), що є в кожному проєкті.
    expect(
      model.physical.tables
        .filter((t) => t.schema === PLATFORM_SCHEMA)
        .map((t) => t.name)
    ).toEqual(["number_counters", "numbers", SIGNAL_OUTBOX.name])
    // Механіка рядка лежить у `simetra` і без «Користувачів» — це не шар.
    // Шукаємо кваліфіковане ім'я: роль команд `simetra_command` — не схема.
    // Функцію порожності `RichText`, що є в кожному проєкті, звіряє
    // describe «rich_text_is_empty» нижче.
    expect(
      withoutMechanics(model.sqlUnits).filter(
        (u) =>
          u.schema === PLATFORM_SCHEMA || u.sql.includes(`${PLATFORM_SCHEMA}.`)
      )
    ).toEqual([])
  })

  it("identities is a derived table of the users catalog", async () => {
    const model = await withUsers()
    const t = model.physical.tables.find(
      (t) => t.schema === PLATFORM_SCHEMA && t.name === "identities"
    )!
    expect(t).toBeDefined()
    expect(t.origin).toEqual({ objectId: USERS_ID, part: "identities" })
    expect(t.columns.map((c) => [c.name, c.type, c.notNull])).toEqual([
      ["provider", "text", true],
      ["subject", "text", true],
      ["user_id", "uuid", true],
    ])
    expect(t.primaryKey!.columns).toEqual(["provider", "subject"])
    expect(t.uniques.map((u) => u.columns)).toContainEqual([
      "user_id",
      "provider",
    ])
    expect(t.foreignKeys).toEqual([
      expect.objectContaining({
        columns: ["user_id"],
        references: { schema: "app", table: "users", columns: ["id"] },
        deferrable: "initiallyDeferred",
      }),
    ])
  })

  it("schema grants: REVOKE ALL FROM PUBLIC, USAGE for API roles and the command role only", async () => {
    const model = await withUsers()
    const schemaGrants = platformUnits(model)
      .filter((u) => u.class === "grant" && u.sql.includes("ON SCHEMA"))
      .map((u) => u.sql)
      .sort()
    expect(schemaGrants).toEqual([
      "GRANT USAGE ON SCHEMA simetra TO anon;",
      "GRANT USAGE ON SCHEMA simetra TO authenticated;",
      "GRANT USAGE ON SCHEMA simetra TO service_role;",
      `GRANT USAGE ON SCHEMA simetra TO ${PLATFORM_ROLES.command};`,
      "REVOKE ALL ON SCHEMA simetra FROM PUBLIC;",
    ])
  })

  it("every platform function is SECURITY DEFINER, empty search_path, no PUBLIC execute", async () => {
    const model = await withUsers()
    const functions = platformUnits(model).filter((u) => u.class === "function")
    expect(functions.map((u) => u.identity).sort()).toEqual(
      [...FUNCTIONS].sort()
    )
    for (const fn of functions) {
      expect(fn.schema).toBe(PLATFORM_SCHEMA)
      expect(fn.file).toBeUndefined()
      expect(fn.sql).toContain("SECURITY DEFINER")
      expect(fn.sql).toContain("SET search_path = ''")
      const signature = fn.identity.slice("function:".length)
      expect(
        platformUnits(model).some(
          (u) =>
            u.class === "grant" &&
            u.sql ===
              `REVOKE EXECUTE ON FUNCTION ${signature.replace(/\(.*\)$/, "")}(${fnArgs(fn.sql)}) FROM PUBLIC;`
        ),
        fn.identity
      ).toBe(true)
    }
    // Тригерні функції й провізію кличе лише тригер чи платформа: жодна роль
    // API їх не виконує.
    const executable = platformUnits(model)
      .filter((u) => u.class === "grant" && u.sql.startsWith("GRANT EXECUTE"))
      .map((u) => u.sql)
      .sort()
    expect(executable).toEqual([
      "GRANT EXECUTE ON FUNCTION simetra.current_user_id() TO anon;",
      "GRANT EXECUTE ON FUNCTION simetra.current_user_id() TO authenticated;",
      "GRANT EXECUTE ON FUNCTION simetra.current_user_id() TO service_role;",
      `GRANT EXECUTE ON FUNCTION simetra.current_user_id() TO ${PLATFORM_ROLES.command};`,
    ])
    // Типові привілеї провайдера теж відкликано: провізію не виконує жодна
    // роль API, функцію сесії — кожна роль API (сервісна отримує `NULL`).
    const revokedFrom = (identity: string) =>
      platformUnits(model)
        .filter(
          (u) =>
            u.class === "grant" &&
            u.sql.startsWith("REVOKE EXECUTE") &&
            u.sql.includes(
              identity.slice("function:simetra.".length, identity.indexOf("("))
            )
        )
        .map((u) => u.sql.slice(u.sql.lastIndexOf(" FROM ") + 6, -1))
        .sort()
    expect(revokedFrom(PROVISION)).toEqual([
      "PUBLIC",
      "anon",
      "authenticated",
      "service_role",
    ])
    expect(revokedFrom(CURRENT_USER)).toEqual(["PUBLIC"])
  })

  it("the command role executes current_user_id and uses the simetra schema", async () => {
    // Функції прав від ролі команд кличуть `current_user_id` (спека прав §5.1).
    const model = await withUsers()
    const grants = platformUnits(model)
      .filter((u) => u.class === "grant")
      .map((u) => u.sql)
    const command = PLATFORM_ROLES.command
    expect(grants).toContain(
      `GRANT EXECUTE ON FUNCTION simetra.current_user_id() TO ${command};`
    )
    expect(grants).not.toContain(
      `REVOKE EXECUTE ON FUNCTION simetra.current_user_id() FROM ${command};`
    )
    expect(platformSchemaGrants("supabase")).toContain(
      `GRANT USAGE ON SCHEMA simetra TO ${command};`
    )
  })

  it("generated SQL never manages the command role itself", async () => {
    // Роль кластерна (платформна спека §6.9): її створює `simetra roles`, а
    // згенерований SQL не створює, не змінює й не видає її. Таблиці їй
    // відкриває лише генератор доступу (спека П4 §6.2) і лише DML-привілеями.
    const parse = await loadSqlParser()
    const models = [
      await compile(kitchenSink()),
      await compileRights(withRoles()),
    ]
    for (const result of models) {
      expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual(
        []
      )
      for (const unit of result.model!.sqlUnits) {
        const parsed = parse(unit.sql)
        expect(parsed.ok, unit.identity).toBe(true)
        if (!parsed.ok) continue
        for (const { stmt } of parsed.statements) {
          expect(
            "CreateRoleStmt" in stmt ||
              "AlterRoleStmt" in stmt ||
              "GrantRoleStmt" in stmt,
            unit.identity
          ).toBe(false)
          if (!("GrantStmt" in stmt)) continue
          if (stmt.GrantStmt.objtype !== "OBJECT_TABLE") continue
          const grantees = (stmt.GrantStmt.grantees ?? []).map((g) =>
            "RoleSpec" in g ? g.RoleSpec.rolename : undefined
          )
          if (!grantees.includes(PLATFORM_ROLES.command)) continue
          // Названий виняток — `INSERT (method, payload)` на outbox сигналів
          // (реалтайм «Outbox і споживач»); решта — контракт доступу.
          expect(unit.generator, unit.identity).toBe(
            unit.name === `${SIGNAL_OUTBOX.schema}.${SIGNAL_OUTBOX.name}`
              ? "signalOutbox"
              : "access"
          )
          const privileges = (stmt.GrantStmt.privileges ?? []).map((p) =>
            "AccessPriv" in p ? p.AccessPriv.priv_name : undefined
          )
          expect(privileges.length, unit.identity).toBe(1)
          expect(
            ["select", "insert", "update", "delete"],
            unit.identity
          ).toContain(privileges[0])
        }
      }
    }
  })

  // Без `principals` службових гілок немає (спека ключів §5.4):
  // claims зі службовим ключем — `NULL` охороною до людської гілки, а
  // таблиці ключів функція не читає.
  it("current_user_id reads sub of the claims and skips invalid users", async () => {
    await loadShapeParsers()
    const model = await withUsers()
    const fn = unit(model, CURRENT_USER)
    expect(fn.sql).toContain("LANGUAGE plpgsql STABLE SECURITY DEFINER")
    expect(fn.sql).not.toContain("principal_keys")
    expect(bodyShape(fn.sql)).toEqual(
      bodyShape(
        currentUser(`
  IF v_claims ? 'principal_key' OR v_claims ? 'system' THEN
    RETURN NULL;
  END IF;
  RETURN (
    SELECT i.user_id
    FROM simetra.identities i
    JOIN app.users u ON u.id = i.user_id
    WHERE i.provider = 'supabase'
      AND i.subject = v_subject
      AND NOT u.invalid
      AND u.user_kind IN ('human', 'agent')
  );`)
      )
    )
  })

  // Службові гілки (спека ключів §5.4): гілку обирає
  // наявність ключа (`?`); кожна гілка сама відмовляє `act`, `pin` і
  // анонімності провайдера, форма значення — до `decode`, а ключ — лише
  // живий постійний принципала-машини з тим самим `sub`.
  it("current_user_id with principals has the machine and the system branches", async () => {
    await loadShapeParsers()
    const result = await compileRights(
      withRoles({
        "project.meta.json": {
          database: { provider: "postgres" },
          principals: { keyExpiresInDays: 90, entryKeyExpiresInHours: 24 },
        },
      })
    )
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const fn = unit(result.model!, CURRENT_USER)
    expect(bodyShape(fn.sql)).toEqual(
      bodyShape(
        currentUser(`
  IF v_claims ? 'principal_key' AND v_claims ? 'system' THEN
    RETURN NULL;
  END IF;
  IF v_claims ? 'principal_key' THEN
    IF v_claims ? 'act' OR v_claims ? 'pin' OR v_claims ->> 'is_anonymous' = 'true'
      OR jsonb_typeof(v_claims -> 'principal_key') IS DISTINCT FROM 'string'
      OR NOT ((v_claims ->> 'principal_key') ~ '^[0-9a-f]{64}$') THEN
      RETURN NULL;
    END IF;
    RETURN (
      SELECT k.user_id
      FROM simetra.principal_keys k
      JOIN public.users u ON u.id = k.user_id
      WHERE k.secret_hash = decode(v_claims ->> 'principal_key', 'hex')
        AND k.kind = 'permanent'
        AND k.revoked_at IS NULL
        AND k.expires_at > now()
        AND k.user_id::text = v_subject
        AND u.user_kind = 'machine'
        AND NOT u.invalid
    );
  END IF;
  IF v_claims ? 'system' THEN
    IF v_claims ? 'act' OR v_claims ? 'pin' OR v_claims ->> 'is_anonymous' = 'true'
      OR v_claims -> 'system' IS DISTINCT FROM 'true'::jsonb
      OR NOT coalesce(v_subject ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$', false) THEN
      RETURN NULL;
    END IF;
    RETURN (
      SELECT u.id
      FROM public.users u
      WHERE u.id = v_subject::uuid
        AND u.user_kind = 'system'
        AND NOT u.invalid
    );
  END IF;
  RETURN (
    SELECT i.user_id
    FROM simetra.identities i
    JOIN public.users u ON u.id = i.user_id
    WHERE i.provider = 'better-auth'
      AND i.subject = v_subject
      AND NOT u.invalid
      AND u.user_kind IN ('human', 'agent')
  );`)
      )
    )
    // Таблиця ключів — ребро порядку створення функції.
    expect(fn.requires).toContainEqual({
      type: "table",
      schema: PLATFORM_SCHEMA,
      name: "principal_keys",
    })
  })

  it("kind_labels lists every labelled object in C collation", async () => {
    const model = await withUsers({
      "documents/Sale/Sale.meta.json": document("Sale", {
        id: uuid(71),
        kindLabel: "sale",
      }),
      // Регістр має мітку виду (спека промоції §9.11): в'юха бере її з того самого
      // факту реєстру, а не з переліку видів 1С.
      "information-registers/Price/Price.meta.json": {
        id: uuid(72),
        kind: "InformationRegister",
        name: "Price",
        physicalName: "price",
        kindLabel: "price",
        writeMode: "Independent",
        periodicity: "NonPeriodic",
        dimensions: [attribute("item", { id: uuid(73), type: "Text" })],
      },
    })
    const view = unit(model, "view:simetra.kind_labels")
    expect(view.sql).toContain(
      "CREATE OR REPLACE VIEW simetra.kind_labels (label, kind, object_id, name, schema, table_name)"
    )
    expect(view.sql).toContain('COLLATE "C"')
    expect(view.sql).toContain(
      `('sale', 'Document', '${uuid(71)}'::uuid, 'Sale', 'app', 'sale')`
    )
    expect(view.sql).toContain(
      `('users', 'Catalog', '${USERS_ID}'::uuid, 'Users', 'app', 'users')`
    )
    expect(view.sql).toContain(
      `('price', 'InformationRegister', '${uuid(72)}'::uuid, 'Price', 'app', 'price')`
    )
    // Грантів ролям застосунку на в'юху немає.
    expect(
      model.sqlUnits.filter(
        (u) => u.class === "grant" && u.sql.includes("kind_labels")
      )
    ).toEqual([])
  })

  it("kind_labels without labelled objects is typed and empty", async () => {
    // Прийнята таблиця без uuid-ключа мітки не має; «Користувачі» — має, тож
    // порожній перелік перевіряє генератор напряму.
    const parse = await loadSqlParser()
    const model = await withUsers()
    const units = buildPlatformUnits(
      {
        objects: model.objects.filter((o) => o.kind !== "Catalog"),
        physical: model.physical,
        contracts: model.contracts,
        project: model.project,
      },
      parse,
      PROVIDER_IDENTITY_SOURCES.supabase
    )
    const view = units.find((u) => u.identity === "view:simetra.kind_labels")!
    expect(view.sql).toContain('NULL::text COLLATE "C"')
    expect(view.sql).toContain("WHERE false")
  })

  it("provision truncates the display name to descriptionLength and never yields NULL", async () => {
    // Довжина, відмінна від типової: інакше вшита в генератор константа
    // пройшла б тест.
    const model = await compileOk({
      [USERS_FILE]: catalog("Users", {
        id: USERS_ID,
        role: "users",
        scope: "none",
        descriptionLength: 60,
      }),
    })
    const provision = unit(model, PROVISION).sql
    expect(provision).toContain("ON CONFLICT DO NOTHING")
    expect(provision).toContain("left(p_display_name, 60)")
    expect(provision).toContain("ON CONFLICT (id) DO NOTHING")
    // Недійсний користувач: власний SQLSTATE платформи, перевірка після вставки
    // «Користувачів» (інакше наявна ідентичність її б проходила).
    expect(provision).toContain("ERRCODE = 'SF002'")
    expect(provision).toContain("u.id = p_user_id AND u.invalid")
    expect(provision.indexOf("ERRCODE = 'SF002'")).toBeGreaterThan(
      provision.indexOf("ON CONFLICT (id) DO NOTHING")
    )
    expect(provision.indexOf("RETURN v_user_id")).toBeLessThan(
      provision.indexOf("ERRCODE = 'SF002'")
    )
    const created = unit(model, ON_CREATED).sql
    expect(created).toContain("NEW.is_anonymous IS TRUE")
    expect(created).toContain(
      "nullif(btrim(NEW.raw_user_meta_data ->> 'full_name'), '')"
    )
    expect(created).toContain(
      "nullif(btrim(NEW.raw_user_meta_data ->> 'name'), '')"
    )
    expect(created).toContain("nullif(btrim(NEW.email::text), '')")
    expect(created).toContain("'user ' || left(NEW.id::text, 8)")
    const removed = unit(model, ON_REMOVED).sql
    expect(removed).toContain("DELETE FROM simetra.identities")
    expect(removed).toContain("SET invalid = true")
  })

  it("triggers on the account table: signup, anonymous conversion, delete and soft delete", async () => {
    const model = await withUsers()
    const triggers = platformUnits(model)
      .filter((u) => u.class === "trigger")
      .map((u) => u.sql)
      .sort()
    expect(triggers).toEqual([
      "CREATE TRIGGER simetra_invalidate_user AFTER DELETE ON auth.users FOR EACH ROW EXECUTE FUNCTION simetra.on_auth_user_removed();",
      "CREATE TRIGGER simetra_invalidate_user_soft_delete AFTER UPDATE OF deleted_at ON auth.users FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL) EXECUTE FUNCTION simetra.on_auth_user_removed();",
      "CREATE TRIGGER simetra_provision_converted_user AFTER UPDATE OF is_anonymous ON auth.users FOR EACH ROW WHEN (OLD.is_anonymous IS TRUE AND NEW.is_anonymous IS NOT TRUE) EXECUTE FUNCTION simetra.on_auth_user_created();",
      "CREATE TRIGGER simetra_provision_user AFTER INSERT ON auth.users FOR EACH ROW EXECUTE FUNCTION simetra.on_auth_user_created();",
    ])
  })

  it("the provision SQL is generated from PROVIDER_IDENTITY_SOURCES, not hard-coded", async () => {
    const parse = await loadSqlParser()
    const model = await withUsers()
    const source: IdentitySource = {
      table: { schema: "idp", name: "accounts" },
      keyColumn: "account_id",
      nameSources: [{ column: "nickname" }],
      providerKey: "other-idp",
      subjectIsUserId: true,
      anonymousClaim: null,
    }
    const units = buildPlatformUnits(
      {
        objects: model.objects,
        physical: model.physical,
        contracts: model.contracts,
        project: model.project,
      },
      parse,
      source
    )
    const text = units.map((u) => u.sql).join("\n")
    const sqlOf = (identity: string) =>
      units.find((u) => u.identity === identity)!.sql
    expect(text).toContain("ON idp.accounts")
    // Ключ облікового запису — subject, id користувача й нейтральне ім'я: усі
    // три місця беруть підставлену колонку.
    expect(sqlOf(ON_CREATED).match(/NEW\.account_id\b/g)).toHaveLength(3)
    expect(sqlOf(ON_REMOVED)).toContain("OLD.account_id::text")
    expect(text).toContain("nullif(btrim(NEW.nickname::text), '')")
    expect(text).toContain("'other-idp'")
    for (const supabase of [
      "auth.users",
      "raw_user_meta_data",
      "email",
      "is_anonymous",
      "deleted_at",
      "'supabase'",
    ]) {
      expect(text, supabase).not.toContain(supabase)
    }
    // Без ознак анонімності й м'якого видалення — немає ні перевірки, ні тригера.
    expect(
      withoutMechanics(units).filter((u) => u.class === "trigger")
    ).toHaveLength(2)
  })

  it("anonymous conversion trigger comes from the anonymity column of the source", async () => {
    // Конвертація анонімного входу — UPDATE того самого рядка, а не INSERT:
    // без цього тригера постійний користувач лишився б без провізії.
    const parse = await loadSqlParser()
    const model = await withUsers()
    const units = buildPlatformUnits(
      {
        objects: model.objects,
        physical: model.physical,
        contracts: model.contracts,
        project: model.project,
      },
      parse,
      {
        table: { schema: "idp", name: "accounts" },
        keyColumn: "account_id",
        nameSources: [{ column: "nickname" }],
        anonymousColumn: "guest",
        providerKey: "other-idp",
        subjectIsUserId: true,
        anonymousClaim: null,
      }
    )
    expect(
      units
        .filter((u) => u.class === "trigger" && u.sql.includes("AFTER UPDATE"))
        .map((u) => u.sql)
    ).toEqual([
      "CREATE TRIGGER simetra_provision_converted_user AFTER UPDATE OF guest ON idp.accounts FOR EACH ROW WHEN (OLD.guest IS TRUE AND NEW.guest IS NOT TRUE) EXECUTE FUNCTION simetra.on_auth_user_created();",
    ])
  })

  it("the users catalog explains the layer", async () => {
    const { explainObject } = await import("simetra/compiler")
    const model = await withUsers()
    const e = explainObject(model, { kind: "Catalog", name: "Users" })!
    expect(e.tables.map((t) => t.part)).toEqual(["main", "identities"])
    expect(e.generatedUnits.map((u) => u.identity)).toEqual(
      expect.arrayContaining([
        CURRENT_USER,
        "view:simetra.kind_labels",
        "trigger:auth.users.simetra_provision_user",
      ])
    )
  })

  it("a verbatim trigger with the identity of a platform trigger is a duplicate", async () => {
    const result = await compile(
      await acceptDebt(
        metaFiles({
          "project.meta.json": project({ defaultSchema: "app" }),
          [USERS_FILE]: catalog("Users", {
            id: USERS_ID,
            role: "users",
            scope: "none",
          }),
          "custom-tables/Note/Note.meta.json": customTable("Note"),
          "sql/app/units.sql":
            "CREATE FUNCTION app.f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;\n" +
            "CREATE TRIGGER simetra_provision_user AFTER INSERT ON auth.users FOR EACH ROW EXECUTE FUNCTION app.f();\n",
        })
      )
    )
    const duplicate = result.diagnostics.find(
      (d) => d.code === "sql.unit-duplicate"
    )
    expect(duplicate?.params).toMatchObject({
      identity: "trigger:auth.users.simetra_provision_user",
      first: "the platform layer of Users",
    })
  })
})

/**
 * Без «Користувачів» поточного користувача дає `sub` (спека
 * користувачів §7): лише з прийнятим джерелом членства на провайдері, де
 * `sub` — id користувача (С8).
 */
describe("platform layer without users", () => {
  const UUID_PATTERN =
    "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
  let model: CompiledModel
  beforeAll(async () => {
    await loadShapeParsers()
    const result = await compileRights(adoptedSourcesDomain(withoutUsers()))
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    model = result.model!
  })

  const layer = (m: CompiledModel) =>
    m.sqlUnits.filter((u) => u.generator === "platformLayer")

  const subjectFunction = (): SqlUnit => {
    const functions = layer(model).filter((u) => u.class === "function")
    // Фікстура має вид скоупу `org`, тож шар несе й читач закріплення (Р-F1-2).
    expect(functions.map((u) => u.identity).sort()).toEqual([
      CURRENT_PIN,
      CURRENT_USER,
      RICH_TEXT_IS_EMPTY,
    ])
    return functions.find((u) => u.identity === CURRENT_USER)!
  }

  /** Оператори гілки `IF` з умовою `condition`; без такого `IF` — помилка. */
  function branch(condition: string) {
    const shape = bodyShape(subjectFunction().sql)
    const at = shape.findIndex(
      (s) =>
        s.type === "if" &&
        isDeepStrictEqual(s.expressions[0]?.tree, tree(`SELECT ${condition}`))
    )
    expect(at, condition).toBeGreaterThanOrEqual(0)
    const rest = shape.slice(at + 1)
    const end = rest.findIndex((s) => s.depth <= shape[at]!.depth)
    return { at, statements: end === -1 ? rest : rest.slice(0, end) }
  }

  it("without users the session user is the subject as uuid", () => {
    expect(model.contracts.users).toBeUndefined()
    const fn = subjectFunction()
    // Функція спільна для проєкту, як функції прав: власника-об'єкта немає.
    expect(fn.ownerObjectId).toBeUndefined()
    expect(routineLanguage(fn.tree as never)).toBe("plpgsql")
    expect(hasEmptySearchPath(fn.tree as never)).toBe(true)
    const options = nodes(fn.tree, "DefElem") as {
      defname: string
      arg?: { String?: { sval?: string }; Boolean?: { boolval?: boolean } }
    }[]
    const option = (name: string) => options.find((o) => o.defname === name)
    expect(option("volatility")?.arg?.String?.sval).toBe("stable")
    expect(option("security")?.arg?.Boolean?.boolval).toBe(true)
    // `sub` з claims сесії; до uuid приводиться лише рядок формату uuid.
    const shape = bodyShape(fn.sql)
    expect(
      shape.some((s) =>
        s.expressions.some((e) =>
          isDeepStrictEqual(
            e.tree,
            tree(
              `SELECT nullif(current_setting('${SESSION_CLAIMS_SETTING}', true), '')::jsonb`
            )
          )
        )
      )
    ).toBe(true)
    const guarded = branch(`v_subject ~ '${UUID_PATTERN}'`)
    expect(
      guarded.statements.map((s) => [s.type, s.expressions[0]?.tree])
    ).toEqual([["return", tree("SELECT v_subject::uuid")]])
    const casts = nodes(
      shape.map((s) => s.expressions.map((e) => e.tree)),
      "TypeCast"
    ).filter((c) => JSON.stringify(c).includes('"sval":"uuid"'))
    expect(casts).toHaveLength(1)
    expect(
      shape.at(-1 - shape.filter((s) => s.type === "declare").length)
    ).toMatchObject({ type: "return", depth: 1, returns: { null: true } })
    // `EXECUTE` — ті самі ролі сесії, що з «Користувачами»; гранти схеми
    // дає стан застосування, шар їх не повторює (state.test.ts).
    const grants = layer(model)
      .filter((u) => u.class === "grant")
      .map((u) => u.sql)
      .sort()
    expect(grants).toEqual([
      "GRANT EXECUTE ON FUNCTION simetra.current_pin() TO anon;",
      "GRANT EXECUTE ON FUNCTION simetra.current_pin() TO authenticated;",
      "GRANT EXECUTE ON FUNCTION simetra.current_pin() TO service_role;",
      `GRANT EXECUTE ON FUNCTION simetra.current_pin() TO ${PLATFORM_ROLES.command};`,
      "GRANT EXECUTE ON FUNCTION simetra.current_user_id() TO anon;",
      "GRANT EXECUTE ON FUNCTION simetra.current_user_id() TO authenticated;",
      "GRANT EXECUTE ON FUNCTION simetra.current_user_id() TO service_role;",
      `GRANT EXECUTE ON FUNCTION simetra.current_user_id() TO ${PLATFORM_ROLES.command};`,
      "GRANT EXECUTE ON FUNCTION simetra.rich_text_is_empty(jsonb) TO anon;",
      "GRANT EXECUTE ON FUNCTION simetra.rich_text_is_empty(jsonb) TO authenticated;",
      "GRANT EXECUTE ON FUNCTION simetra.rich_text_is_empty(jsonb) TO service_role;",
      `GRANT EXECUTE ON FUNCTION simetra.rich_text_is_empty(jsonb) TO ${PLATFORM_ROLES.command};`,
      "REVOKE EXECUTE ON FUNCTION simetra.current_pin() FROM PUBLIC;",
      "REVOKE EXECUTE ON FUNCTION simetra.current_user_id() FROM PUBLIC;",
      "REVOKE EXECUTE ON FUNCTION simetra.rich_text_is_empty(jsonb) FROM PUBLIC;",
    ])
  })

  it("an anonymous session is not a user", () => {
    // Анонімного входу провізія не створює (`anonymousColumn`), тож без
    // «Користувачів» його відкидає сама функція — інакше він мав би права
    // `everyUser`. Перевірка — до приведення `sub`.
    const anonymous = branch("v_claims ->> 'is_anonymous' = 'true'")
    expect(anonymous.statements).toMatchObject([
      { type: "return", returns: { null: true } },
    ])
    expect(anonymous.at).toBeLessThan(
      branch(`v_subject ~ '${UUID_PATTERN}'`).at
    )
  })

  // Службових гілок без «Користувачів» немає (спека ключів §5.4):
  // claims зі службовим ключем — `NULL` першою перевіркою, до приведення
  // `sub`, інакше `sub` пройшов би як є.
  it("refuses service claims before the subject", () => {
    const guard = branch("v_claims ? 'principal_key' OR v_claims ? 'system'")
    expect(guard.statements).toMatchObject([
      { type: "return", returns: { null: true } },
    ])
    expect(guard.at).toBeLessThan(
      branch("v_claims ->> 'is_anonymous' = 'true'").at
    )
    expect(subjectFunction().sql).not.toContain("principal_keys")
  })

  it("a provider without anonymous sessions has no anonymous check", async () => {
    const parse = await loadSqlParser()
    const units = buildPlatformUnits(
      {
        objects: model.objects,
        physical: model.physical,
        contracts: model.contracts,
        project: model.project,
      },
      parse,
      { ...PROVIDER_IDENTITY_SOURCES.supabase, anonymousClaim: null }
    )
    const fn = units.find((u) => u.identity === CURRENT_USER)!
    // Лишаються охорона службових ключів і перевірка форми `sub`.
    expect(bodyShape(fn.sql).filter((s) => s.type === "if")).toHaveLength(2)
    expect(fn.sql).not.toContain("is_anonymous")
  })

  it("without users and without a membership source there is no session user", async () => {
    const parse = await loadSqlParser()
    const units = buildPlatformUnits(
      {
        objects: model.objects,
        physical: model.physical,
        contracts: { ...model.contracts, membershipSources: [] },
        project: model.project,
      },
      parse,
      PROVIDER_IDENTITY_SOURCES.supabase
    )
    // Лишаються outbox сигналів, функція порожності `RichText` і читач
    // закріплення виду скоупу `org` (Р-F1-2) — вони не залежать від сесії.
    expect(identities(withoutMechanics(units))).toEqual(PIN_UNITS)
    // Проєкт без «Користувачів» і без джерела членства: ні функції сесії, ні
    // прав.
    const plain = await compileOk({
      "catalogs/Currency/Currency.meta.json": catalog("Currency"),
    })
    expect(
      identities(
        plain.sqlUnits.filter(
          (u) => u.generator === "platformLayer" || u.generator === "rights"
        )
      )
    ).toEqual(RICH_TEXT_UNITS)
  })
})

/** Типи аргументів із тексту `CREATE FUNCTION`: лише типи, без імен. */
function fnArgs(sql: string): string {
  const inside = sql.slice(sql.indexOf("(") + 1, sql.indexOf(")"))
  return inside
    .split(",")
    .map((a) => a.trim())
    .filter((a) => a !== "")
    .map((a) => a.split(/\s+/).at(-1))
    .join(", ")
}

/**
 * Функція порожності `RichText` (Р-B7-7, Р-B7-8): одиниця проєкту шару
 * платформи без власника-об'єкта, з `EXECUTE` кожній ролі сесії. Відповідь
 * на спільних випадках перевіряє DB-тест; тут — форма тексту.
 */
describe("platform layer: rich_text_is_empty", () => {
  beforeAll(loadShapeParsers)

  const plain = () =>
    compileOk({ "catalogs/Currency/Currency.meta.json": catalog("Currency") })

  it("is a project unit of the layer with and without users", async () => {
    for (const model of [await plain(), await withUsers()]) {
      const units = model.sqlUnits.filter((u) =>
        RICH_TEXT_UNITS.includes(u.identity)
      )
      expect(identities(units)).toEqual(RICH_TEXT_UNITS)
      expect(unit(model, RICH_TEXT_IS_EMPTY).schema).toBe(PLATFORM_SCHEMA)
      for (const u of units) {
        expect(u).toMatchObject({
          generator: "platformLayer",
          module: model.project.name,
        })
        expect(u.ownerObjectId).toBeUndefined()
        expect(u.file).toBeUndefined()
      }
    }
  })

  it("EXECUTE goes to every session role of the provider and to nobody else", async () => {
    const grants = (model: CompiledModel) =>
      model.sqlUnits
        .filter(
          (u) =>
            u.class === "grant" && u.sql.includes("simetra.rich_text_is_empty")
        )
        .map((u) => u.sql)
        .sort()
    expect(grants(await plain())).toEqual([
      "GRANT EXECUTE ON FUNCTION simetra.rich_text_is_empty(jsonb) TO anon;",
      "GRANT EXECUTE ON FUNCTION simetra.rich_text_is_empty(jsonb) TO authenticated;",
      "GRANT EXECUTE ON FUNCTION simetra.rich_text_is_empty(jsonb) TO service_role;",
      `GRANT EXECUTE ON FUNCTION simetra.rich_text_is_empty(jsonb) TO ${PLATFORM_ROLES.command};`,
      "REVOKE EXECUTE ON FUNCTION simetra.rich_text_is_empty(jsonb) FROM PUBLIC;",
    ])
    const postgres = await compile(
      metaFiles({
        "project.meta.json": project({
          defaultSchema: "app",
          database: { provider: "postgres" },
        }),
        "catalogs/Currency/Currency.meta.json": catalog("Currency"),
      })
    )
    expect(postgres.diagnostics.filter((d) => d.severity === "error")).toEqual(
      []
    )
    // Сервісної ролі профіль `postgres` не має: її гранту немає.
    expect(grants(postgres.model!)).toEqual([
      "GRANT EXECUTE ON FUNCTION simetra.rich_text_is_empty(jsonb) TO simetra_anon;",
      `GRANT EXECUTE ON FUNCTION simetra.rich_text_is_empty(jsonb) TO ${PLATFORM_ROLES.command};`,
      "GRANT EXECUTE ON FUNCTION simetra.rich_text_is_empty(jsonb) TO simetra_user;",
      "REVOKE EXECUTE ON FUNCTION simetra.rich_text_is_empty(jsonb) FROM PUBLIC;",
    ])
  })

  type Option = {
    defname: string
    arg?: unknown
  }
  const options = async () => {
    const fn = unit(await plain(), RICH_TEXT_IS_EMPTY)
    const create = (fn.tree as { CreateFunctionStmt: { options: unknown[] } })
      .CreateFunctionStmt
    return {
      fn,
      list: create.options.map((o) => (o as { DefElem: Option }).DefElem),
    }
  }
  /** jsonpath тіла: рядок `A_Const` під приведенням до `pg_catalog.jsonpath`. */
  const jsonpathOf = async () => {
    const { list } = await options()
    const as = list.find((o) => o.defname === "as")!.arg as {
      List: { items: { String: { sval: string } }[] }
    }
    const body = tree(as.List.items[0]!.String.sval)
    const calls = nodes(body, "FuncCall") as { funcname: unknown }[]
    expect(calls.map((c) => c.funcname)).toEqual([
      [
        { String: { sval: "pg_catalog" } },
        { String: { sval: "jsonb_path_exists" } },
      ],
    ])
    const casts = nodes(body, "TypeCast") as {
      arg: { A_Const: { sval: { sval: string } } }
      typeName: { names: unknown }
    }[]
    expect(casts.map((c) => c.typeName.names)).toEqual([
      [{ String: { sval: "pg_catalog" } }, { String: { sval: "jsonpath" } }],
    ])
    // Відповідь — заперечення існування непорожнього вузла.
    expect(nodes(body, "BoolExpr")).toMatchObject([{ boolop: "NOT_EXPR" }])
    return casts[0]!.arg.A_Const.sval.sval
  }

  it("is sql IMMUTABLE STRICT PARALLEL SAFE with an empty search_path", async () => {
    const { fn, list } = await options()
    expect(routineLanguage(fn.tree as never)).toBe("sql")
    expect(hasEmptySearchPath(fn.tree as never)).toBe(true)
    const byName = Object.fromEntries(list.map((o) => [o.defname, o.arg]))
    expect(byName).toMatchObject({
      volatility: { String: { sval: "immutable" } },
      strict: { Boolean: { boolval: true } },
      parallel: { String: { sval: "safe" } },
    })
    expect(byName).not.toHaveProperty("security")
    expect(fnArgs(fn.sql)).toBe("jsonb")
    expect(fn.sql).toContain("RETURNS boolean")
  })

  it("strict jsonpath over a whitespace class decoded from RICH_TEXT_WHITESPACE", async () => {
    const path = await jsonpathOf()
    // Літерал класу — рядок jsonpath; JSON-розбір знімає його escape, тож
    // порівнюються символи, які побачить регулярний вираз.
    const literal = /like_regex ("(?:[^"\\]|\\.)*")/.exec(path)?.[1]
    expect(literal, path).toBeDefined()
    // Без невидимих символів у SQL: кожен символ класу — escape `\uXXXX`.
    expect(literal).toMatch(/^"\[\^(\\u[0-9A-F]{4})+\]"$/)
    const regex = JSON.parse(literal!) as string
    expect(regex.startsWith("[^") && regex.endsWith("]")).toBe(true)
    expect([...regex.slice(2, -1)].map((char) => char.codePointAt(0))).toEqual(
      RICH_TEXT_WHITESPACE
    )
    // Режим `strict`: `lax` розгорнув би `type: ["text"]`. Вкладень у
    // профілі немає, тож фільтр — лише текстовий вузол.
    expect(RICH_TEXT_PROFILE.attachments).toEqual([])
    expect(path.replace(literal!, "<class>")).toBe(
      'strict $.** ? ((@.type == "text" && @.text like_regex <class>))'
    )
  })
})

/**
 * Читач закріплення скоупу (Р-F1-2): одиниця проєкту шару платформи без
 * власника-об'єкта, лише в проєкті з видами скоупу — незалежно від
 * «Користувачів» і функції поточного користувача, бо обгортка дослівного виду
 * існує й без неї. Відповідь на claims перевіряє DB-тест `scope-pin`; тут —
 * де одиниці є і форма функції.
 */
describe("platform layer: current_pin", () => {
  beforeAll(loadShapeParsers)

  const rightsModel = async (files: ReadonlyMap<string, string>) => {
    const result = await compileRights(files)
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    return result.model!
  }
  const mentionsPin = (model: CompiledModel) =>
    model.sqlUnits.filter((u) => u.sql.includes("current_pin"))

  it("is a project unit of the layer with scope kinds, with and without users", async () => {
    const models = [
      await rightsModel(withRoles()),
      await rightsModel(adoptedSourcesDomain(withoutUsers())),
    ]
    expect(models.map((m) => m.contracts.users === undefined)).toEqual([
      false,
      true,
    ])
    for (const model of models) {
      expect(model.project.scopeKinds.length).toBeGreaterThan(0)
      // Одиниці самого читача; тіла множин і членства його кличуть (Р-F1-4).
      const units = model.sqlUnits.filter((u) =>
        u.identity.includes("simetra.current_pin()")
      )
      expect(identities(units)).toEqual(PIN_UNITS)
      expect(unit(model, CURRENT_PIN).schema).toBe(PLATFORM_SCHEMA)
      for (const u of units) {
        expect(u).toMatchObject({
          generator: "platformLayer",
          module: model.project.name,
        })
        expect(u.ownerObjectId).toBeUndefined()
        expect(u.file).toBeUndefined()
      }
    }
  })

  it("a project without scope kinds has no reader", async () => {
    // И-F1-10 (unit): ні з «Користувачами», ні без них жодна одиниця не
    // згадує читача — SQL такого проєкту той самий, що без F1.
    for (const model of [
      await compileOk({
        "catalogs/Currency/Currency.meta.json": catalog("Currency"),
      }),
      await withUsers(),
    ]) {
      expect(model.project.scopeKinds).toEqual([])
      expect(mentionsPin(model)).toEqual([])
    }
  })

  it("is plpgsql STABLE SECURITY DEFINER with an empty search_path and refuses last", async () => {
    const model = await rightsModel(withRoles())
    const fn = unit(model, CURRENT_PIN)
    expect(routineLanguage(fn.tree as never)).toBe("plpgsql")
    expect(hasEmptySearchPath(fn.tree as never)).toBe(true)
    const options = nodes(fn.tree, "DefElem") as {
      defname: string
      arg?: { String?: { sval?: string }; Boolean?: { boolval?: boolean } }
    }[]
    const option = (name: string) => options.find((o) => o.defname === name)
    expect(option("volatility")?.arg?.String?.sval).toBe("stable")
    expect(option("security")?.arg?.Boolean?.boolval).toBe(true)
    expect(fn.sql).toContain("RETURNS uuid")
    expect(fnArgs(fn.sql)).toBe("")
    // Fail-closed: останній оператор автора — відмова, тож умова з `NULL` у
    // будь-якій перевірці значення падає в неї, а не в «без закріплення».
    // Кінцевий `RETURN` без значення дописує парсер plpgsql за `RAISE`.
    const shape = bodyShape(fn.sql)
    expect(
      shape
        .filter((s) => s.type !== "declare")
        .map((s) => [s.type, s.depth, s.returns])
    ).toEqual([
      ["block", 0, undefined],
      ["if", 1, undefined],
      ["return", 2, { null: true }],
      ["if", 1, undefined],
      ["return", 2, undefined],
      ["raise", 1, undefined],
      ["return", 1, undefined],
    ])
    expect(fn.sql).toContain(
      "RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'session.pin';"
    )
  })

  it("the uncorrelated call for set and membership bodies", () => {
    expect(CURRENT_PIN_CALL).toBe("(SELECT simetra.current_pin())")
  })
})
