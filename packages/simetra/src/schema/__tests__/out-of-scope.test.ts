import { describe, expect, it } from "vitest"
import { compile } from "simetra/compiler"
import { verbatimUnits } from "../../compiler/compile"
import type { DatabaseProvider } from "simetra/model"
import { engineScope } from "simetra/schema"
import {
  acceptDebt,
  catalog,
  customTable,
  metaFiles,
  project,
} from "../../compiler/__tests__/helpers"

/**
 * Межа керування й діагностика межі читають одну структуровану ціль одиниці
 * (платформна спека §6.9): об'єкт моделі, який фільтр двигуна виключає з обох
 * боків звірки, — гучна помилка, а не тихе «порожньо».
 */

async function scopeOf(sql: string, files: Record<string, unknown> = {}) {
  // Предмет — межа керування за цілями одиниць, а не ратчет: увесь борг
  // фікстури прийнято.
  const result = await compile(
    await acceptDebt(
      metaFiles({
        "project.meta.json": project({ defaultSchema: "app" }),
        "custom-tables/Note/Note.meta.json": customTable("Note"),
        "sql/app/units.sql": sql,
        ...files,
      })
    )
  )
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return engineScope(result.model!)
}

async function outOfScope(
  sql: string,
  files: Record<string, unknown> = {}
): Promise<string[]> {
  const { diagnostics } = await scopeOf(sql, files)
  for (const d of diagnostics) {
    expect(d.code).toBe("engine.out-of-scope")
    expect(d.severity).toBe("error")
  }
  return diagnostics.map((d) => d.message)
}

const OUTSIDE =
  "lies outside the boundary the schema engine compares, so a comparison would never see it"

describe("the boundary follows the provider of the project", () => {
  const postgres = {
    "project.meta.json": project({
      defaultSchema: "app",
      database: { provider: "postgres" },
    }),
  }

  it("auth and storage are ordinary schemas under postgres", async () => {
    const { scope, diagnostics } = await scopeOf(
      "GRANT SELECT ON auth.t TO simetra_user;\n",
      postgres
    )
    expect(diagnostics).toEqual([])
    expect(scope.schemas).toEqual(["app", "auth", "simetra"])
    expect(scope.provider).toBe("postgres")
  })

  it.each(["better_auth", "agent_oauth"])(
    "%s is a provider schema under postgres",
    async (schema) => {
      const messages = await outOfScope(
        `GRANT SELECT ON ${schema}.t TO simetra_user;\n`,
        postgres
      )
      expect(messages).toHaveLength(1)
      expect(messages[0]).toContain(schema)
    }
  )
})

// Поверхню політик має лише пресет Supabase: у `postgres` політик на таблицях
// провайдера немає, тож кейси політики на поверхні лишаються на ньому.
const SUPABASE = {
  "project.meta.json": project({
    defaultSchema: "app",
    database: { provider: "supabase" },
  }),
}

describe("the boundary takes the target of a unit", () => {
  it("grant target schema joins the scope", async () => {
    // Без цілі гранту `reports` не потрапляла в межу, і фільтр двигуна мовчки
    // виключав грант з обох боків звірки
    const { scope, diagnostics } = await scopeOf(
      "GRANT SELECT ON reports.t TO simetra_user;\n"
    )
    expect(diagnostics).toEqual([])
    expect(scope.schemas).toEqual(["app", "reports", "simetra"])
  })

  it("policy on storage.objects is in scope", async () => {
    const { scope, diagnostics } = await scopeOf(
      "CREATE POLICY app_read ON storage.objects FOR SELECT TO authenticated USING (true);\n",
      SUPABASE
    )
    expect(diagnostics).toEqual([])
    expect(scope.schemas).toEqual(["app", "simetra"])
  })

  it("comment on a policy on storage.objects gives no diagnostic", async () => {
    // Правило двигуна `supabase.user-policy-surface-comment`: коментар на
    // політиці застосунку на таблиці поверхні — у межі
    expect(
      await outOfScope(
        [
          "CREATE POLICY app_read ON storage.objects FOR SELECT TO authenticated USING (true);",
          "COMMENT ON POLICY app_read ON storage.objects IS 'Read own files';",
          "",
        ].join("\n"),
        SUPABASE
      )
    ).toEqual([])
  })

  it("ADP IN SCHEMA app gives no diagnostic", async () => {
    expect(
      await outOfScope(
        "ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT SELECT ON TABLES TO simetra_anon;\n"
      )
    ).toEqual([])
  })
})

describe("engine.out-of-scope", () => {
  it("grant on a provider table is out of scope", async () => {
    expect(
      await outOfScope('GRANT SELECT ON better_auth."user" TO simetra_user;\n')
    ).toEqual([
      `grant:grant:table:better_auth."user":simetra_user:select ${OUTSIDE}: schema better_auth belongs to the provider`,
    ])
  })

  it("comment on the identity table is out of scope", async () => {
    expect(
      await outOfScope(`COMMENT ON TABLE better_auth."user" IS 'Users';\n`)
    ).toEqual([
      `comment:table:better_auth."user" ${OUTSIDE}: schema better_auth belongs to the provider`,
    ])
  })

  it("comment on a column of a provider table is out of scope", async () => {
    expect(
      await outOfScope(`COMMENT ON COLUMN better_auth."user".name IS 'Name';\n`)
    ).toEqual([
      `comment:column:better_auth."user".name ${OUTSIDE}: schema better_auth belongs to the provider`,
    ])
  })

  it("policy on better_auth.session is out of scope", async () => {
    expect(
      await outOfScope(
        "CREATE POLICY app_read ON better_auth.session FOR SELECT USING (true);\n"
      )
    ).toEqual([
      `policy:better_auth.session.app_read ${OUTSIDE}: the provider lets the application own policies only on its surface tables, and better_auth.session is not one of them`,
    ])
  })

  it("a function in the provider schema extensions", async () => {
    expect(
      await outOfScope(
        "CREATE FUNCTION extensions.app_hash(text) RETURNS text LANGUAGE sql AS $$ SELECT $1 $$;\n"
      )
    ).toEqual([
      `function:extensions.app_hash(text) ${OUTSIDE}: schema extensions belongs to the provider`,
    ])
  })

  it("a table in better_auth", async () => {
    expect(
      await outOfScope("", {
        "custom-tables/Profile/Profile.meta.json": customTable("Profile", {
          schema: "better_auth",
        }),
      })
    ).toEqual([
      `table:better_auth.profile ${OUTSIDE}: schema better_auth belongs to the provider`,
    ])
  })

  it("global default privileges", async () => {
    const [message, ...rest] = await outOfScope(
      "ALTER DEFAULT PRIVILEGES REVOKE SELECT ON TABLES FROM simetra_anon;\n"
    )
    expect(rest).toEqual([])
    expect(message).toMatch(/^defaultPrivileges:/)
    expect(message).toContain(
      "default privileges without IN SCHEMA belong to no managed schema"
    )
  })

  it("a provider extension", async () => {
    expect(
      await outOfScope(
        "CREATE EXTENSION IF NOT EXISTS plpgsql_check SCHEMA extensions;\n"
      )
    ).toEqual([
      `extension:plpgsql_check ${OUTSIDE}: the provider installs this extension itself`,
    ])
  })
})

describe("the platform layer joins the boundary by its own schemas", () => {
  async function scopeWith(files: Record<string, unknown>) {
    const result = await compile(
      metaFiles({
        "project.meta.json": project({ defaultSchema: "app" }),
        ...files,
      })
    )
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    return engineScope(result.model!)
  }

  it("a model with users has simetra in scope and no out-of-scope object", async () => {
    // Межа бачить `simetra` зі схем таблиці й одиниць шару, а тригери на
    // `better_auth."user"` лежать на поверхні пресету — окремої логіки шару немає.
    const { scope, diagnostics } = await scopeWith({
      "catalogs/Users/Users.meta.json": catalog("Users", {
        role: "users",
        scope: "none",
      }),
    })
    expect(diagnostics).toEqual([])
    expect(scope.schemas).toEqual(["app", "simetra"])
  })

  it("a model with only a CustomTable and no users still has simetra in scope", async () => {
    // Послідовність версій рядків видається завжди, тож `simetra` у межі
    // навіть без таблиць механіки.
    const { scope } = await scopeWith({
      "custom-tables/Codes/Codes.meta.json": customTable("Codes"),
    })
    expect(scope.schemas).toEqual(["app", "simetra"])
  })

  it("the row mechanics brings simetra into scope without users", async () => {
    const { scope } = await scopeWith({
      "catalogs/Currency/Currency.meta.json": catalog("Currency"),
    })
    expect(scope.schemas).toEqual(["app", "simetra"])
  })
})

// Розширення оголошує модель: його функції — члени, яких читач бази тримає в межі
const EXT =
  "CREATE EXTENSION IF NOT EXISTS fuzzystrmatch WITH SCHEMA extensions;\n"
const EXT_MODDATETIME =
  "CREATE EXTENSION IF NOT EXISTS moddatetime WITH SCHEMA extensions;\n"

describe("the engine boundary judges a trigger on the identity source on its own", () => {
  // Компілятор ці форми відмовляє (спека прав §6.1 І17, §5.3), тож одиниці подаються межі двигуна
  // без нього: `engine.out-of-scope` — власна межа, а не наслідок відмови.
  async function triggerOutOfScope(
    trigger: string,
    provider: DatabaseProvider = "postgres"
  ): Promise<string[]> {
    const files = (sql: string) =>
      metaFiles({
        "project.meta.json": project({
          defaultSchema: "app",
          database: { provider },
        }),
        "custom-tables/Note/Note.meta.json": customTable("Note"),
        "sql/app/units.sql": sql,
      })
    const base = await compile(await acceptDebt(files("")))
    expect(base.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const units = await verbatimUnits(files(trigger))
    const { diagnostics } = await engineScope({
      ...base.model!,
      sqlUnits: [
        ...base.model!.sqlUnits,
        ...units.map((u) => ({ ...u, module: "" })),
      ],
    })
    return diagnostics.map((d) => `${d.code} ${String(d.params.object)}`)
  }

  it.each([
    {
      name: "a function of the provider schema in EXECUTE FUNCTION",
      sql: 'CREATE TRIGGER probe AFTER UPDATE ON better_auth."user" FOR EACH ROW EXECUTE FUNCTION better_auth.probe_on_user();\n',
      expected: ['engine.out-of-scope trigger:better_auth."user".probe'],
    },
    {
      name: "a function of the provider schema in WHEN",
      sql: 'CREATE TRIGGER probe AFTER UPDATE ON better_auth."user" FOR EACH ROW WHEN (better_auth.probe_ok(new.email)) EXECUTE FUNCTION app.on_user();\n',
      expected: ['engine.out-of-scope trigger:better_auth."user".probe'],
    },
    {
      name: "a BEFORE trigger on a builtin function stays inside the boundary",
      sql: 'CREATE TRIGGER probe BEFORE UPDATE ON better_auth."user" FOR EACH ROW EXECUTE FUNCTION suppress_redundant_updates_trigger();\n',
      expected: [],
    },
    {
      name: "a function of a declared extension in EXECUTE FUNCTION is a member, inside the boundary",
      sql: `${EXT_MODDATETIME}CREATE TRIGGER probe BEFORE UPDATE ON better_auth."user" FOR EACH ROW EXECUTE FUNCTION extensions.moddatetime('updated_at');\n`,
      expected: [],
    },
    {
      name: "a function of ANOTHER declared extension in the same schema is outside",
      sql: `${EXT}CREATE TRIGGER probe BEFORE UPDATE ON better_auth."user" FOR EACH ROW EXECUTE FUNCTION extensions.moddatetime('updated_at');\n`,
      expected: ['engine.out-of-scope trigger:better_auth."user".probe'],
    },
  ])("$name", async ({ sql, expected }) => {
    expect(await triggerOutOfScope(sql)).toEqual(expected)
  })

  // `extensions` — власна схема лише провайдера Supabase: на `postgres` функція
  // `WHEN` у ній межі не порушує, тож членство в розширенні доводить лише він
  it.each([
    {
      name: "a function of a declared extension in WHEN is a member, inside the boundary",
      sql: `${EXT}CREATE TRIGGER probe AFTER UPDATE ON auth.users FOR EACH ROW WHEN (extensions.soundex(new.email) <> '') EXECUTE FUNCTION app.on_user();\n`,
      expected: [],
    },
    {
      name: "the same schema, a function that is no extension member, is outside",
      sql: `${EXT}CREATE TRIGGER probe AFTER UPDATE ON auth.users FOR EACH ROW WHEN (extensions.app_made(new.email)) EXECUTE FUNCTION app.on_user();\n`,
      expected: ["engine.out-of-scope trigger:auth.users.probe"],
    },
    {
      name: "a known extension function without a declared extension is outside",
      sql: "CREATE TRIGGER probe AFTER UPDATE ON auth.users FOR EACH ROW WHEN (extensions.soundex(new.email) <> '') EXECUTE FUNCTION app.on_user();\n",
      expected: ["engine.out-of-scope trigger:auth.users.probe"],
    },
  ])("supabase: $name", async ({ sql, expected }) => {
    expect(await triggerOutOfScope(sql, "supabase")).toEqual(expected)
  })
})
