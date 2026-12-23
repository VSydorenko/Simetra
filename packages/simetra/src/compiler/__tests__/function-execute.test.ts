import { beforeAll, describe, expect, it } from "vitest"
import { applyChanges, compile, fixFiles } from "simetra/compiler"
import { PLATFORM_ROLES } from "simetra/model"
import type { QualifiedName } from "../contracts"
import {
  buildFunctionExecuteUnits,
  generatedGrantConflicts,
  type FunctionExecuteSources,
} from "../function-execute"
import { loadSqlParser, type SqlParser } from "../sql/parse"
import { readSqlUnits } from "../sql/units"
import {
  DOCS_GRANT,
  POLICY_DEBT,
  POLICY_FUNCTION,
  READ_POLICY,
  policyFiles,
} from "./fixtures/policy-function"
import {
  DIMENSION_SQL,
  compiledPolicyDomain,
  dimensionFunction,
} from "./fixtures/rights"
import {
  expectClean,
  acceptDebt,
  attribute,
  catalog,
  metaFiles,
  project,
  uuid,
} from "./helpers"

let parse: SqlParser
beforeAll(async () => {
  parse = await loadSqlParser()
})

const GRANTS_FILE = "sql/public/g.sql"

/** Вид скоупу `org` з оголошеною функцією множини `public.my_orgs()`. */
function scopeEntries(extra: Record<string, unknown> = {}) {
  return {
    "project.meta.json": project({
      scopeKinds: [
        {
          id: uuid(9001),
          name: "org",
          physicalName: "org_id",
          root: { object: { kind: "Catalog", name: "Organization" } },
          setFunction: { name: "my_orgs" },
        },
      ],
    }),
    "catalogs/Organization/Organization.meta.json": catalog("Organization", {
      scope: "org",
    }),
    "catalogs/Item/Item.meta.json": catalog("Item", { scope: "none" }),
    ...extra,
  }
}

/** Проєкт, де функцію множини генерує членство: `public.org_member_scopes()`. */
function membershipEntries(extra: Record<string, unknown> = {}) {
  return {
    "project.meta.json": project({
      scopeKinds: [
        {
          id: uuid(9101),
          name: "org",
          physicalName: "org_id",
          root: { object: { kind: "Catalog", name: "Organization" } },
          setFunction: "membership",
        },
      ],
    }),
    "catalogs/Organization/Organization.meta.json": catalog("Organization", {
      scope: "org",
    }),
    "catalogs/Users/Users.meta.json": catalog("Users", {
      id: uuid(9102),
      role: "users",
      scope: "none",
    }),
    "catalogs/OrgMember/OrgMember.meta.json": catalog("OrgMember", {
      physicalName: "org",
      scope: "org",
      membership: { user: "user" },
      attributes: [
        attribute("user", {
          physicalName: "user_id",
          type: "Ref",
          ref: { kind: "Catalog", name: "Users" },
        }),
      ],
    }),
    ...extra,
  }
}

const HANDLER_SQL =
  "CREATE FUNCTION public.stamp() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ BEGIN RETURN NEW; END $$;"

function subscription(n: number, name: string) {
  return {
    id: uuid(n),
    kind: "EventSubscription",
    name,
    physicalName: name.toLowerCase(),
    sources: [{ kind: "Catalog", name: "Item" }],
    event: "beforeWrite",
    handler: { name: "stamp" },
  }
}

async function compiled(files: Map<string, string>) {
  const result = await compile(files)
  expectClean(result, { allow: ["rights.scope-kind-unread"] })
  return result.model!
}

/** Компіляція з дослівними грантами у `GRANTS_FILE`; борг прийнято. */
/**
 * Діагностики компіляції без попередження виду скоупу: фікстури скоуплені й
 * без ролей, а перевірки тут — лише про гранти (як `allow` в `expectClean`).
 */
async function grantDiagnostics(entries: Record<string, unknown>, sql: string) {
  const files = await acceptDebt(metaFiles({ ...entries, [GRANTS_FILE]: sql }))
  return (await compile(files)).diagnostics.filter(
    (d) => d.code !== "rights.scope-kind-unread"
  )
}

/** Джерела генератора: лише форми платформи, без одиниць `CREATE`. */
const sources = (
  setFunctions: QualifiedName[],
  handlers: QualifiedName[]
): FunctionExecuteSources => ({
  forms: [
    ...setFunctions.map((fn) => ({
      function: fn,
      form: "setFunction" as const,
    })),
    ...handlers.map((fn) => ({
      function: fn,
      form: "subscriptionHandler" as const,
    })),
  ],
  declared: [],
  units: [],
  moduleOwners: new Set(),
})

describe("buildFunctionExecuteUnits", () => {
  it("a declared set function revokes PUBLIC and simetra_anon and grants simetra_user and the command role", () => {
    const units = buildFunctionExecuteUnits(
      sources([{ schema: "public", name: "my_orgs" }], []),
      "app",
      parse
    )
    expect(units.map((u) => u.sql).sort()).toEqual(
      [
        "REVOKE EXECUTE ON FUNCTION public.my_orgs() FROM PUBLIC;",
        "REVOKE EXECUTE ON FUNCTION public.my_orgs() FROM simetra_anon;",
        "GRANT EXECUTE ON FUNCTION public.my_orgs() TO simetra_user;",
        `GRANT EXECUTE ON FUNCTION public.my_orgs() TO ${PLATFORM_ROLES.command};`,
      ].sort()
    )
    for (const unit of units) {
      expect(unit.generator).toBe("functionExecute")
      expect(unit.class).toBe("grant")
      expect(unit.file).toBeUndefined()
      expect(unit.module).toBe("app")
    }
  })

  it("a declared set function is executable by the command role", () => {
    const sql = buildFunctionExecuteUnits(
      sources([{ schema: "public", name: "my_orgs" }], []),
      "app",
      parse
    ).map((u) => u.sql)
    expect(sql).toContain(
      `GRANT EXECUTE ON FUNCTION public.my_orgs() TO ${PLATFORM_ROLES.command};`
    )
    expect(sql).not.toContain(
      `REVOKE EXECUTE ON FUNCTION public.my_orgs() FROM ${PLATFORM_ROLES.command};`
    )
  })

  it("compile generates the set function grants of a scope kind", async () => {
    const model = await compiled(metaFiles(scopeEntries()))
    expect(
      model.sqlUnits
        .filter((u) => u.generator === "functionExecute")
        .map((u) => u.sql)
        .sort()
    ).toEqual(
      buildFunctionExecuteUnits(
        sources([{ schema: "public", name: "my_orgs" }], []),
        "TestApp",
        parse
      )
        .map((u) => u.sql)
        .sort()
    )
  })

  it("setFunction membership gets no functionExecute unit and no duplicate identity", async () => {
    const model = await compiled(metaFiles(membershipEntries()))
    expect(
      model.sqlUnits.filter((u) => u.generator === "functionExecute")
    ).toEqual([])
    const identities = model.sqlUnits.map((u) => u.identity)
    expect(new Set(identities).size).toBe(identities.length)
  })

  it("a subscription handler is revoked from PUBLIC and every API role", () => {
    const units = buildFunctionExecuteUnits(
      sources([], [{ schema: "public", name: "stamp" }]),
      "app",
      parse
    )
    expect(units.map((u) => u.sql).sort()).toEqual(
      [
        "REVOKE EXECUTE ON FUNCTION public.stamp() FROM PUBLIC;",
        "REVOKE EXECUTE ON FUNCTION public.stamp() FROM simetra_anon;",
        "REVOKE EXECUTE ON FUNCTION public.stamp() FROM simetra_user;",
      ].sort()
    )
  })

  it("two subscriptions with one handler give one group of grants", async () => {
    const model = await compiled(
      metaFiles({
        "project.meta.json": project(),
        "catalogs/Item/Item.meta.json": catalog("Item", {
          attributes: [attribute("note", { type: "String", length: 20 })],
        }),
        "event-subscriptions/StampA/StampA.meta.json": subscription(
          9201,
          "StampA"
        ),
        "event-subscriptions/StampB/StampB.meta.json": subscription(
          9202,
          "StampB"
        ),
        "sql/public/stamp.sql": HANDLER_SQL,
      })
    )
    const units = model.sqlUnits.filter(
      (u) => u.generator === "functionExecute"
    )
    expect(units).toHaveLength(3)
    expect(units.every((u) => u.sql.startsWith("REVOKE"))).toBe(true)
  })
})

describe("sql.generated-grant", () => {
  it("a verbatim grant on a declared set function is an error", async () => {
    const diagnostics = await grantDiagnostics(
      scopeEntries(),
      "GRANT EXECUTE ON FUNCTION public.my_orgs() TO simetra_anon;"
    )
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0]).toMatchObject({
      code: "sql.generated-grant",
      severity: "error",
      file: GRANTS_FILE,
      params: {
        identity: "grant:grant:function:public.my_orgs():simetra_anon:execute",
        line: 1,
        object: "public.my_orgs()",
      },
    })
  })

  it("a grant on another overload of the same name is not", async () => {
    const diagnostics = await grantDiagnostics(
      scopeEntries(),
      "GRANT EXECUTE ON FUNCTION public.my_orgs(text) TO simetra_anon;"
    )
    expect(diagnostics.filter((d) => d.code === "sql.generated-grant")).toEqual(
      []
    )
  })

  it("a verbatim grant on a kind table is an error, to any role", async () => {
    const diagnostics = await grantDiagnostics(
      scopeEntries(),
      "GRANT SELECT ON TABLE public.item TO some_group;"
    )
    expect(diagnostics.map((d) => [d.code, d.params?.object])).toEqual([
      ["sql.generated-grant", "public.item"],
    ])
  })

  it("a verbatim column grant on a kind table is an error", async () => {
    // Колонкові гранти таблиці виду теж належать платформі
    // (`docs/architecture/application-sql.md` «Привілеї й типові привілеї»):
    // інакше дослівний `UPDATE (x)` розширив би колонки зміни ролі команд.
    const diagnostics = await grantDiagnostics(
      scopeEntries(),
      `GRANT UPDATE (description) ON TABLE public.item TO ${PLATFORM_ROLES.command};`
    )
    expect(diagnostics.map((d) => [d.code, d.params?.object])).toEqual([
      ["sql.generated-grant", "public.item"],
    ])
  })

  it("a verbatim copy of a generated membership grant is generated-grant, not unit-duplicate", async () => {
    const diagnostics = await grantDiagnostics(
      membershipEntries(),
      "REVOKE EXECUTE ON FUNCTION public.org_member_scopes() FROM PUBLIC;"
    )
    expect(diagnostics.map((d) => [d.code, d.params?.object])).toEqual([
      ["sql.generated-grant", "public.org_member_scopes()"],
    ])
  })

  it("a grant on the set function without an argument list is an error", async () => {
    // Postgres резолвить `ON FUNCTION f` у єдину функцію з цим ім'ям.
    const diagnostics = await grantDiagnostics(
      scopeEntries(),
      "GRANT EXECUTE ON FUNCTION public.my_orgs TO simetra_anon;"
    )
    expect(diagnostics.map((d) => [d.code, d.params?.object])).toEqual([
      ["sql.generated-grant", "public.my_orgs"],
    ])
  })

  it("a grant without an argument list on another name is fine", async () => {
    const diagnostics = await grantDiagnostics(
      scopeEntries(),
      "GRANT EXECUTE ON FUNCTION public.my_orgs_x TO simetra_anon;"
    )
    expectClean({ diagnostics }, { allow: ["rights.scope-kind-unread"] })
  })

  it("a statement on a platform and another function names only the platform one", async () => {
    const diagnostics = await grantDiagnostics(
      scopeEntries(),
      "GRANT EXECUTE ON FUNCTION public.my_orgs(), public.other() TO simetra_anon;"
    )
    expect(diagnostics.map((d) => [d.code, d.params?.object])).toEqual([
      ["sql.generated-grant", "public.my_orgs()"],
    ])
  })

  it("a verbatim grant on another function is fine", async () => {
    const diagnostics = await grantDiagnostics(
      scopeEntries(),
      "GRANT EXECUTE ON FUNCTION public.other() TO simetra_anon;"
    )
    expectClean({ diagnostics }, { allow: ["rights.scope-kind-unread"] })
  })
})

/** Функція в закритій оболонці; `definer` — `SECURITY DEFINER`. */
const closedFn = (name: string, args = "", definer = false) =>
  `CREATE FUNCTION ${name}(${args}) RETURNS int LANGUAGE sql STABLE${definer ? " SECURITY DEFINER" : ""} SET search_path = '' AS $$ SELECT 1 $$;\n`

let nextDeclarationId = 9400
const functionsFile = (
  ...entries: {
    function: { schema?: string; name: string }
    callers: string[]
  }[]
) =>
  JSON.stringify({
    functions: entries.map((entry) => ({
      id: uuid(++nextDeclarationId),
      ...entry,
    })),
  })

const ITEM_FILE = "catalogs/Item/Item.meta.json"
const ITEM_MODULE = "catalogs/Item/Item.sql"

/** Компіляція `entries` з прийнятим боргом; результат цілий. */
async function compiledOn(entries: Record<string, unknown>) {
  const files = await acceptDebt(
    metaFiles({
      "project.meta.json": project(),
      [ITEM_FILE]: catalog("Item", { scope: "none" }),
      ...entries,
    })
  )
  const result = await compile(files)
  return result
}

async function executeSql(entries: Record<string, unknown>) {
  const result = await compiledOn(entries)
  expectClean(result)
  return result
    .model!.sqlUnits.filter((u) => u.generator === "functionExecute")
    .map((u) => u.sql)
    .sort()
}

describe("EXECUTE of declared, dimension and module functions", () => {
  it.each([
    {
      callers: ["user"],
      expected: [
        "REVOKE EXECUTE ON FUNCTION public.f() FROM PUBLIC;",
        "REVOKE EXECUTE ON FUNCTION public.f() FROM simetra_anon;",
        "GRANT EXECUTE ON FUNCTION public.f() TO simetra_user;",
      ],
    },
    {
      callers: ["anonymous", "command"],
      expected: [
        "REVOKE EXECUTE ON FUNCTION public.f() FROM PUBLIC;",
        "REVOKE EXECUTE ON FUNCTION public.f() FROM simetra_user;",
        "GRANT EXECUTE ON FUNCTION public.f() TO simetra_anon;",
        `GRANT EXECUTE ON FUNCTION public.f() TO ${PLATFORM_ROLES.command};`,
      ],
    },
    {
      callers: [],
      expected: [
        "REVOKE EXECUTE ON FUNCTION public.f() FROM PUBLIC;",
        "REVOKE EXECUTE ON FUNCTION public.f() FROM simetra_anon;",
        "REVOKE EXECUTE ON FUNCTION public.f() FROM simetra_user;",
      ],
    },
  ])(
    "a declared function with callers $callers",
    async ({ callers, expected }) => {
      expect(
        await executeSql({
          "sql/public/fns.sql": closedFn("public.f"),
          "sql/public/fns.functions.json": functionsFile({
            function: { name: "f" },
            callers,
          }),
        })
      ).toEqual(expected.sort())
    }
  )

  it("a declared definer function without callers is revoked from PUBLIC and every API role", async () => {
    const sql = await executeSql({
      "sql/public/fns.sql": closedFn("public.svc", "", true),
      "sql/public/fns.functions.json": functionsFile({
        function: { name: "svc" },
        callers: [],
      }),
    })
    expect(sql).toEqual(
      [
        "REVOKE EXECUTE ON FUNCTION public.svc() FROM PUBLIC;",
        "REVOKE EXECUTE ON FUNCTION public.svc() FROM simetra_anon;",
        "REVOKE EXECUTE ON FUNCTION public.svc() FROM simetra_user;",
      ].sort()
    )
  })

  it("a declared function signature carries its argument types", async () => {
    expect(
      await executeSql({
        "sql/public/fns.sql": closedFn("public.f", "p_id uuid, p_names text[]"),
        "sql/public/fns.functions.json": functionsFile({
          function: { name: "f" },
          callers: ["user"],
        }),
      })
    ).toContain(
      "GRANT EXECUTE ON FUNCTION public.f(uuid, text[]) TO simetra_user;"
    )
  })

  it("a declared function outside public gives USAGE on its schema to the callers", async () => {
    const result = await compiledOn({
      "sql/app/fns.sql": closedFn("app.f"),
      "sql/app/fns.functions.json": functionsFile({
        function: { schema: "app", name: "f" },
        callers: ["user", "command"],
      }),
    })
    expectClean(result)
    expect(
      result
        .model!.sqlUnits.filter((u) => u.generator === "schemaUsage")
        .map((u) => u.sql)
        .sort()
    ).toEqual(
      [
        "GRANT USAGE ON SCHEMA app TO simetra_user;",
        `GRANT USAGE ON SCHEMA app TO ${PLATFORM_ROLES.command};`,
      ].sort()
    )
  })

  it("an undeclared module function with a parameter is revoked from PUBLIC and every API role", async () => {
    expect(
      await executeSql({
        [ITEM_MODULE]: closedFn("public.item_total", "p_id uuid"),
      })
    ).toEqual(
      [
        "REVOKE EXECUTE ON FUNCTION public.item_total(uuid) FROM PUBLIC;",
        "REVOKE EXECUTE ON FUNCTION public.item_total(uuid) FROM simetra_anon;",
        "REVOKE EXECUTE ON FUNCTION public.item_total(uuid) FROM simetra_user;",
      ].sort()
    )
  })

  it("a declared module function gets its callers' grants", async () => {
    expect(
      await executeSql({
        [ITEM_MODULE]: closedFn("public.item_total", "p_id uuid"),
        "catalogs/Item/Item.functions.json": functionsFile({
          function: { name: "item_total" },
          callers: ["user"],
        }),
      })
    ).toEqual(
      [
        "REVOKE EXECUTE ON FUNCTION public.item_total(uuid) FROM PUBLIC;",
        "REVOKE EXECUTE ON FUNCTION public.item_total(uuid) FROM simetra_anon;",
        "GRANT EXECUTE ON FUNCTION public.item_total(uuid) TO simetra_user;",
      ].sort()
    )
  })

  it("a dimension value function is revoked from PUBLIC and every API role", async () => {
    const result = await compiledPolicyDomain(
      { "sql/public/region.sql": DIMENSION_SQL },
      [dimensionFunction()]
    )
    expect(
      result
        .model!.sqlUnits.filter(
          (u) => u.generator === "functionExecute" && u.sql.includes("region_")
        )
        .map((u) => u.sql)
        .sort()
    ).toEqual(
      [
        "REVOKE EXECUTE ON FUNCTION public.region_ids() FROM PUBLIC;",
        "REVOKE EXECUTE ON FUNCTION public.region_ids() FROM simetra_anon;",
        "REVOKE EXECUTE ON FUNCTION public.region_ids() FROM simetra_user;",
      ].sort()
    )
  })
})

describe("sql.generated-grant on declared, dimension and module functions", () => {
  /** Коди й цілі `sql.generated-grant` компіляції з дослівним `GRANTS_FILE`. */
  async function generatedGrants(
    entries: Record<string, unknown>,
    sql: string
  ) {
    const result = await compiledOn({ ...entries, [GRANTS_FILE]: sql })
    return result.diagnostics.map((d) => [d.code, d.params?.object])
  }

  const closed = {
    "sql/public/fns.sql": closedFn("public.svc", "", true),
    "sql/public/fns.functions.json": functionsFile({
      function: { name: "svc" },
      callers: [],
    }),
  }

  it.each(["simetra_anon", PLATFORM_ROLES.command])(
    "a verbatim grant to %s on a declared definer function without callers",
    async (role) => {
      expect(
        await generatedGrants(
          closed,
          `GRANT EXECUTE ON FUNCTION public.svc() TO ${role};`
        )
      ).toEqual([["sql.generated-grant", "public.svc()"]])
    }
  )

  it("a verbatim revoke on a declared function", async () => {
    expect(
      await generatedGrants(
        closed,
        "REVOKE EXECUTE ON FUNCTION public.svc() FROM simetra_user;"
      )
    ).toEqual([["sql.generated-grant", "public.svc()"]])
  })

  it("a verbatim grant on a module function with a parameter", async () => {
    expect(
      await generatedGrants(
        { [ITEM_MODULE]: closedFn("public.item_total", "p_id uuid") },
        "GRANT EXECUTE ON FUNCTION public.item_total(uuid) TO simetra_user;"
      )
    ).toEqual([["sql.generated-grant", "public.item_total(uuid)"]])
  })

  it("a verbatim grant on a dimension value function", async () => {
    const result = await compiledPolicyDomain(
      {
        "sql/public/region.sql": DIMENSION_SQL,
        [GRANTS_FILE]:
          "GRANT EXECUTE ON FUNCTION public.region_ids() TO simetra_user;",
      },
      [dimensionFunction()]
    )
    expect(
      result.diagnostics
        .filter((d) => d.code === "sql.generated-grant")
        .map((d) => d.params?.object)
    ).toEqual(["public.region_ids()"])
  })
})

// ADR-0160: права на об'єкт платформи зовнішній ролі виводить генератор.
describe("EXECUTE of an external role in TO of a policy", () => {
  const BRIDGE = "app_bridge"
  const grantsTo = async (sql: string, debt: readonly string[]) => {
    const { diagnostics, model } = await compile(policyFiles(sql, debt))
    expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
    return model!.sqlUnits
      .filter((u) => u.file === undefined && u.sql.includes(BRIDGE))
      .map((u) => u.sql)
      .sort()
  }

  it("a policy function: EXECUTE, and nothing in the platform schema", async () => {
    expect(
      await grantsTo(
        POLICY_FUNCTION() +
          READ_POLICY(`simetra_user, ${BRIDGE}`) +
          DOCS_GRANT() +
          DOCS_GRANT(BRIDGE),
        POLICY_DEBT()
      )
    ).toEqual([`GRANT EXECUTE ON FUNCTION sets.f() TO ${BRIDGE};`])
  })

  it("a policy that calls simetra.current_user_id() itself: USAGE and EXECUTE on it alone", async () => {
    expect(
      await grantsTo(
        `CREATE POLICY own ON public.docs FOR SELECT TO ${BRIDGE} USING (team_id = (SELECT simetra.current_user_id()));\n` +
          DOCS_GRANT(BRIDGE),
        ["policy:public.docs.own"]
      )
    ).toEqual([
      `GRANT EXECUTE ON FUNCTION simetra.current_user_id() TO ${BRIDGE};`,
      `GRANT USAGE ON SCHEMA simetra TO ${BRIDGE};`,
    ])
  })

  it("a verbatim grant on the policy function stays sql.generated-grant", async () => {
    const { diagnostics } = await compile(
      policyFiles(
        POLICY_FUNCTION() +
          READ_POLICY() +
          DOCS_GRANT() +
          `GRANT EXECUTE ON FUNCTION sets.f() TO ${BRIDGE};\n`,
        POLICY_DEBT()
      )
    )
    expect(diagnostics.map((d) => d.code)).toContain("sql.generated-grant")
  })
})

describe("a verbatim grant to an external role on a declared function", () => {
  const check = {
    action: "read",
    object: { kind: "Catalog", name: "Item" },
    row: "p_id",
  }
  /** Чи суперечить грант зовнішній ролі правам генератора. */
  const conflicts = async (callers: string[], checked: boolean) => {
    const units = [
      ...readSqlUnits(
        [
          {
            file: GRANTS_FILE,
            text: "GRANT EXECUTE ON FUNCTION public.svc(uuid) TO app_bridge;",
            schema: "public",
          },
        ],
        parse,
        []
      ).units,
    ]
    const [fn] = readSqlUnits(
      [
        {
          file: "sql/public/fns.sql",
          text: closedFn("public.svc", "p_id uuid", true),
          schema: "public",
        },
      ],
      parse,
      []
    ).units
    const declared = [
      {
        declaration: {
          function: { name: "svc" },
          callers,
          ...(checked ? { check } : {}),
        },
        file: "sql/public/fns.functions.json",
        pointer: "/functions/0",
        unit: fn!,
        key: { schema: "public", name: "svc" },
      },
    ] as unknown as FunctionExecuteSources["declared"]
    const generated = buildFunctionExecuteUnits(
      { forms: [], declared, units: [fn!], moduleOwners: new Set() },
      "m",
      parse
    )
    return generatedGrantConflicts(
      [...units.map((u) => ({ ...u, module: "m" })), ...generated] as never,
      declared,
      parse
    ).diagnostics.map((d) => d.code)
  }

  it.each([
    { callers: ["user"], checked: true, expected: [] },
    { callers: ["user", "command"], checked: true, expected: [] },
    { callers: ["user"], checked: false, expected: ["sql.generated-grant"] },
    { callers: ["command"], checked: true, expected: ["sql.generated-grant"] },
    {
      callers: ["anonymous"],
      checked: false,
      expected: ["sql.generated-grant"],
    },
  ])(
    "callers $callers, check $checked: $expected",
    async ({ callers, checked, expected }) => {
      expect(await conflicts(callers, checked)).toEqual(expected)
    }
  )
})

describe("EXECUTE of functions with quoted identifier parts", () => {
  // Підпис гранту — ключ ідентичності, де кожна частина імені за `quoteIdent`
  // (спека П2 §3): межа лапкованого ідентифікатора, регістр і `.`, `,`, `"` у ньому
  // доходять до `REVOKE`/`GRANT` як є, тож грант влучає рівно в цю функцію.
  /** Гранти задекларованої `fn` з файлу `file`. */
  const declaredGrants = (
    sql: string,
    fn: { schema?: string; name: string },
    file = "sql/public/fns.sql"
  ) =>
    executeSql({
      [file]: sql,
      [file.replace(".sql", ".functions.json")]: functionsFile({
        function: fn,
        callers: ["user"],
      }),
    })
  const grantsOn = (signature: string) =>
    [
      `REVOKE EXECUTE ON FUNCTION ${signature} FROM PUBLIC;`,
      `REVOKE EXECUTE ON FUNCTION ${signature} FROM simetra_anon;`,
      `GRANT EXECUTE ON FUNCTION ${signature} TO simetra_user;`,
    ].sort()

  it.each([
    {
      part: "a name in upper case",
      sql: closedFn('public."F"'),
      fn: { name: "F" },
      signature: 'public."F"()',
    },
    {
      part: "a name with a dot",
      sql: closedFn('public."a.b"'),
      fn: { name: "a.b" },
      signature: 'public."a.b"()',
    },
    {
      part: "a schema in upper case",
      sql: closedFn('"Sch".f'),
      fn: { schema: "Sch", name: "f" },
      signature: '"Sch".f()',
      file: "sql/Sch/fns.sql",
    },
    {
      part: "an argument type with a dot",
      sql: closedFn("public.f", 'a app."Code.Type"'),
      fn: { name: "f" },
      signature: 'public.f(app."Code.Type")',
    },
    {
      part: "an argument type with a comma",
      sql: closedFn("public.f", 'a "a,b"'),
      fn: { name: "f" },
      signature: 'public.f("a,b")',
    },
    {
      part: "an argument array type with a double quote",
      sql: closedFn("public.f", 'a int, b public."x""y"[]'),
      fn: { name: "f" },
      signature: 'public.f(int4, public."x""y"[])',
    },
    {
      part: "a model domain with a comma",
      sql:
        'CREATE DOMAIN public."x,y" AS int;\n' +
        closedFn("public.f", 'a "x,y"'),
      fn: { name: "f" },
      signature: 'public.f(public."x,y")',
    },
  ])(
    "a declared function with $part grants on its quoted signature",
    async ({ sql, fn, signature, file }) => {
      expect(await declaredGrants(sql, fn, file)).toEqual(grantsOn(signature))
    }
  )

  it("an undeclared module function with such an argument type is revoked too", async () => {
    expect(
      await executeSql({
        [ITEM_MODULE]: closedFn("public.g", 'a app."Code.Type"'),
      })
    ).toEqual(
      [
        'REVOKE EXECUTE ON FUNCTION public.g(app."Code.Type") FROM PUBLIC;',
        'REVOKE EXECUTE ON FUNCTION public.g(app."Code.Type") FROM simetra_anon;',
        'REVOKE EXECUTE ON FUNCTION public.g(app."Code.Type") FROM simetra_user;',
      ].sort()
    )
  })

  it("buildFunctionExecuteUnits grants every function, quoted parts included", () => {
    const { units } = readSqlUnits(
      [
        {
          file: "sql/public/fns.sql",
          text:
            closedFn("public.f", 'a app."Code.Type"') + closedFn("public.g"),
          schema: "public",
        },
      ],
      parse,
      []
    )
    const declared = units.map((unit, i) => ({
      declaration: {
        id: uuid(9490 + i),
        function: { name: unit.name },
        callers: ["user" as const],
      },
      file: "sql/public/fns.functions.json",
      pointer: `/functions/${i}`,
      unit,
      key: { schema: unit.schema, name: unit.name },
    }))
    const sql = buildFunctionExecuteUnits(
      { forms: [], declared, units, moduleOwners: new Set() },
      "app",
      parse
    ).map((u) => u.sql)
    expect(sql.sort()).toEqual(
      [
        ...grantsOn('public.f(app."Code.Type")'),
        ...grantsOn("public.g()"),
      ].sort()
    )
  })

  it('type modifiers, arrays and the quoted catalog type "char" grant as before', async () => {
    expect(
      await executeSql({
        "sql/public/fns.sql": closedFn(
          "public.f",
          'a numeric(3,1)[], b "char", c varchar(3)'
        ),
        "sql/public/fns.functions.json": functionsFile({
          function: { name: "f" },
          callers: ["user"],
        }),
      })
    ).toEqual(
      [
        'REVOKE EXECUTE ON FUNCTION public.f("numeric"[], "char", "varchar") FROM PUBLIC;',
        'REVOKE EXECUTE ON FUNCTION public.f("numeric"[], "char", "varchar") FROM simetra_anon;',
        'GRANT EXECUTE ON FUNCTION public.f("numeric"[], "char", "varchar") TO simetra_user;',
      ].sort()
    )
  })
})

describe("sql.generated-grant and a foreign function with the same unquoted text", () => {
  // Дослівний грант на чужу функцію, текст якої без лапок збігається з
  // підписом задекларованої, — не грант платформи: його не названо
  // `sql.generated-grant`, і `fix` його не вирізає (спека П2 §3).
  it.each([
    {
      part: "the case of the name",
      sql: closedFn('public."F"') + closedFn("public.f"),
      fn: { name: "F" },
      grant: "GRANT EXECUTE ON FUNCTION public.f() TO simetra_anon;",
    },
    {
      part: "the boundary of a dot",
      sql: closedFn('public."a.b"'),
      fn: { name: "a.b" },
      grant: 'GRANT EXECUTE ON FUNCTION "public.a".b() TO simetra_anon;',
    },
    {
      part: "the boundary of a comma in a type",
      // Обидва боки кваліфіковані (правило типу аргументу гранту): ключі
      // `public.f(public."x,public.y")` і `public.f(public.x,public.y)`
      // різняться лише межею лапок.
      sql: closedFn("public.f", 'a public."x,public.y"'),
      fn: { name: "f" },
      grant:
        "GRANT EXECUTE ON FUNCTION public.f(public.x, public.y) TO simetra_anon;",
    },
  ])(
    "a verbatim grant differing only by $part is not generated-grant and fix keeps it",
    async ({ sql, fn, grant }) => {
      const files = await acceptDebt(
        metaFiles({
          "project.meta.json": project(),
          [ITEM_FILE]: catalog("Item", { scope: "none" }),
          "sql/public/fns.sql": sql,
          "sql/public/fns.functions.json": functionsFile({
            function: fn,
            callers: ["user"],
          }),
          [GRANTS_FILE]: grant,
        })
      )
      expect(
        (await compile(files)).diagnostics.filter(
          (d) => d.code === "sql.generated-grant"
        )
      ).toEqual([])
      const fixed = await fixFiles(files, {
        schemaPath: (file, schemaFile) => `schemas-of/${file}/${schemaFile}`,
        newId: () => uuid(9599),
      })
      expect(applyChanges(files, fixed.changes).get(GRANTS_FILE)).toBe(grant)
    }
  )
})

describe("sql.function-argument-type-reference", () => {
  // `pg_proc` зберігає тип колонки на момент `CREATE`, а `GRANT` резолвить
  // `%type` заново: після зміни типу колонки грант влучив би в чуже
  // перевантаження. Тож функція з виведеним `EXECUTE` і аргументом `%type` —
  // помилка без гранту (fail-closed, #300).
  const found = (result: Awaited<ReturnType<typeof compiledOn>>) =>
    result.diagnostics
      .filter((d) => d.code === "sql.function-argument-type-reference")
      .map((d) => [d.severity, d.file, d.params?.function, d.params?.argument])
  const executeUnits = (result: Awaited<ReturnType<typeof compiledOn>>) =>
    (result.model?.sqlUnits ?? [])
      .filter((u) => u.generator === "functionExecute")
      .map((u) => u.sql)

  it("a declared function with a %type argument is an error without a grant", async () => {
    const result = await compiledOn({
      "sql/public/fns.sql":
        closedFn("public.f", 'a public."Item".code%type') +
        closedFn("public.g"),
      "sql/public/fns.functions.json": functionsFile(
        { function: { name: "f" }, callers: ["user"] },
        { function: { name: "g" }, callers: ["user"] }
      ),
    })
    expect(found(result)).toEqual([
      ["error", "sql/public/fns.sql", "public.f", 'public."Item".code%type'],
    ])
    expect(result.ok).toBe(false)
  })

  it("buildFunctionExecuteUnits gives no grant to a %type function and keeps the others", () => {
    const { units } = readSqlUnits(
      [
        {
          file: "sql/public/fns.sql",
          text:
            closedFn("public.f", "a public.item.code%type") +
            closedFn("public.g"),
          schema: "public",
        },
      ],
      parse,
      []
    )
    const declared = units.map((unit, i) => ({
      declaration: {
        id: uuid(9580 + i),
        function: { name: unit.name },
        callers: ["user" as const],
      },
      file: "sql/public/fns.functions.json",
      pointer: `/functions/${i}`,
      unit,
      key: { schema: unit.schema, name: unit.name },
    }))
    expect(
      buildFunctionExecuteUnits(
        { forms: [], declared, units, moduleOwners: new Set() },
        "app",
        parse
      )
        .map((u) => u.sql)
        .sort()
    ).toEqual(
      [
        "REVOKE EXECUTE ON FUNCTION public.g() FROM PUBLIC;",
        "REVOKE EXECUTE ON FUNCTION public.g() FROM simetra_anon;",
        "GRANT EXECUTE ON FUNCTION public.g() TO simetra_user;",
      ].sort()
    )
  })

  it("an undeclared module function with a %type argument is an error too", async () => {
    const result = await compiledOn({
      [ITEM_MODULE]: closedFn("public.g", "a public.item.code%type"),
    })
    expect(found(result)).toEqual([
      ["error", ITEM_MODULE, "public.g", "public.item.code%type"],
    ])
    expect(executeUnits(result)).toEqual([])
  })

  it("a function without a derived EXECUTE may take a %type argument", async () => {
    const result = await compiledOn({
      "sql/public/fns.sql": closedFn("public.f", "a public.item.code%type"),
    })
    expect(found(result)).toEqual([])
    expect(executeUnits(result)).toEqual([])
  })
})

describe("EXECUTE of a policy function", () => {
  // Призначення — ролі `TO` політик-викликачів (спека декларацій функцій
  // §5.8); решта ролей API відкликається.
  const policyGrants = async (sql: string, debt: readonly string[]) => {
    const result = await compile(policyFiles(sql, debt))
    expect(result.diagnostics).toEqual([])
    return result
      .model!.sqlUnits.filter(
        (u) => u.generator === "functionExecute" && u.sql.includes("sets.f()")
      )
      .map((u) => u.sql)
      .sort()
  }

  it("grants only the role in TO of the caller policy", async () => {
    expect(
      await policyGrants(
        POLICY_FUNCTION() + READ_POLICY() + DOCS_GRANT(),
        POLICY_DEBT()
      )
    ).toEqual(
      [
        "REVOKE EXECUTE ON FUNCTION sets.f() FROM PUBLIC;",
        "REVOKE EXECUTE ON FUNCTION sets.f() FROM simetra_anon;",
        "GRANT EXECUTE ON FUNCTION sets.f() TO simetra_user;",
      ].sort()
    )
  })

  // Гейт `plan` судить ціль за цим переліком, а не за каталогом (§5.8)
  it("the model names the policy functions with every role that gets EXECUTE", async () => {
    const { model } = await compile(
      await acceptDebt(
        policyFiles(
          POLICY_FUNCTION({ name: "g" }) +
            POLICY_FUNCTION() +
            READ_POLICY("simetra_user, simetra_command, feed_writer") +
            READ_POLICY("feed_writer", { name: "docs_own", fn: "g" }) +
            DOCS_GRANT()
        )
      )
    )
    expect(model?.policyFunctions).toEqual([
      {
        schema: "sets",
        name: "f",
        roles: ["simetra_user", "simetra_command", "feed_writer"],
      },
      { schema: "sets", name: "g", roles: ["feed_writer"] },
    ])
  })

  it("grants every role in TO, without a grant on the table", async () => {
    expect(
      await policyGrants(
        POLICY_FUNCTION() +
          READ_POLICY("simetra_user, simetra_command") +
          DOCS_GRANT(),
        POLICY_DEBT()
      )
    ).toEqual(
      [
        "REVOKE EXECUTE ON FUNCTION sets.f() FROM PUBLIC;",
        "REVOKE EXECUTE ON FUNCTION sets.f() FROM simetra_anon;",
        "GRANT EXECUTE ON FUNCTION sets.f() TO simetra_user;",
        "GRANT EXECUTE ON FUNCTION sets.f() TO simetra_command;",
      ].sort()
    )
  })

  // Роль без сесії поряд із роллю запиту — відмова `policyRoles`, і гранту
  // немає жодній: інакше `EXECUTE` дістала б і вона.
  it("a role without a session in TO is policyRoles, and nobody gets a grant", async () => {
    const result = await compile(
      policyFiles(
        POLICY_FUNCTION() +
          READ_POLICY("simetra_user, simetra_anon") +
          DOCS_GRANT(),
        POLICY_DEBT()
      ),
      { repair: true }
    )
    expect(
      result.diagnostics.map((d) => [
        d.code,
        d.params?.schema,
        d.params?.name,
        d.params?.reason,
      ])
    ).toEqual([["sql.policy-helper-correlated", "sets", "f", "policyRoles"]])
    // Гранти шару платформи (функції порожності `RichText` і поточного
    // користувача, platform-layer.test.ts) — не предмет тесту.
    expect(
      result
        .model!.sqlUnits.filter(
          (u) =>
            /^GRANT EXECUTE\b/.test(u.sql) && u.generator !== "platformLayer"
        )
        .map((u) => u.sql)
    ).toEqual([])
  })

  it("a verbatim EXECUTE grant on a policy function is sql.generated-grant", async () => {
    const result = await compile(
      policyFiles(
        POLICY_FUNCTION() +
          READ_POLICY() +
          DOCS_GRANT() +
          "GRANT EXECUTE ON FUNCTION sets.f() TO simetra_user;\n",
        [
          ...POLICY_DEBT(),
          "grant:grant:function:sets.f():simetra_user:execute",
        ].sort()
      )
    )
    expect(result.diagnostics.map((d) => [d.code, d.params?.object])).toEqual([
      ["sql.generated-grant", "sets.f()"],
    ])
  })
})
