import { describe, expect, it } from "vitest"
import { compile } from "simetra/compiler"
import { PLATFORM_ROLES, type PhysicalTable } from "simetra/model"
import {
  snapshotForeign,
  snapshotOwned,
  snapshotPresent,
} from "../rights/actor-snapshot"
import { hasEmptySearchPath, routineLanguage } from "../sql/closed-forms"
import { bodyShape, loadShapeParsers } from "./fixtures/sql-shape"
import {
  ORG_KIND_ID,
  compileRights,
  compiledPolicyDomain,
  snapshotSourcesDomain,
} from "./fixtures/rights"
import { attribute, catalog, metaFiles, project, uuid } from "./helpers"

const MEMBER_FILE = "catalogs/OrgMember/OrgMember.meta.json"
const ORG_FILE = "catalogs/Organization/Organization.meta.json"
const USERS_FILE = "catalogs/Users/Users.meta.json"

function membershipProject(setFunction: unknown = "membership") {
  return project({
    defaultSchema: "app",
    scopeKinds: [
      {
        id: uuid(80),
        name: "org",
        physicalName: "org_id",
        root: { object: { kind: "Catalog", name: "Organization" } },
        setFunction,
      },
    ],
  })
}

function userAttribute(overrides: Record<string, unknown> = {}) {
  return attribute("user", {
    physicalName: "user_id",
    type: "Ref",
    ref: { kind: "Catalog", name: "Users" },
    ...overrides,
  })
}

function member(name = "OrgMember", overrides: Record<string, unknown> = {}) {
  return catalog(name, {
    id: uuid(81),
    scope: "org",
    membership: { user: "user" },
    attributes: [userAttribute()],
    ...overrides,
  })
}

function files(overrides: Record<string, unknown> = {}) {
  return {
    "project.meta.json": membershipProject(),
    [ORG_FILE]: catalog("Organization", { scope: "org" }),
    [USERS_FILE]: catalog("Users", {
      id: uuid(70),
      role: "users",
      scope: "none",
    }),
    [MEMBER_FILE]: member(),
    ...overrides,
  }
}

async function compileOk(entries: Record<string, unknown>) {
  const result = await compile(metaFiles(entries))
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}

function tableOf(physical: { tables: PhysicalTable[] }, name: string) {
  const table = physical.tables.find(
    (t) => t.schema === "app" && t.name === name
  )
  expect(table, name).toBeDefined()
  return table!
}

const MY_MEMBER = "function:app.org_member_my_member(uuid)"
/**
 * Некорельований виклик читача закріплення (Р-F1-4): літерал, а не стала
 * компілятора, — мутація сталої не має пройти тест.
 */
const PIN = "(SELECT simetra.current_pin())"
const MEMBER_SCOPES = "function:app.org_member_member_scopes()"

describe("membership", () => {
  it("membership derives a NULLS DISTINCT unique key and two generated functions", async () => {
    const model = await compileOk(files())
    expect(tableOf(model.physical, "org_member").uniques).toContainEqual(
      expect.objectContaining({
        columns: ["org_id", "user_id"],
        nullsNotDistinct: false,
      })
    )
    const ids = model.sqlUnits.map((u) => u.identity)
    expect(ids).toEqual(expect.arrayContaining([MY_MEMBER, MEMBER_SCOPES]))
    const unit = (identity: string) =>
      model.sqlUnits.find((u) => u.identity === identity)!
    for (const identity of [MY_MEMBER, MEMBER_SCOPES]) {
      const { sql, file, ownerObjectId, schema } = unit(identity)
      expect(file).toBeUndefined()
      expect(ownerObjectId).toBe(uuid(81))
      expect(schema).toBe("app")
      expect(sql).toContain("LANGUAGE sql STABLE SECURITY DEFINER")
      expect(sql).toContain("SET search_path = ''")
      expect(sql).toContain("(SELECT simetra.current_user_id())")
    }
  })

  it("generated membership functions have the exact expected text", async () => {
    const model = await compileOk(files())
    const sqlOf = (identity: string) =>
      model.sqlUnits.find((u) => u.identity === identity)!.sql
    // Точний текст, а не фрагменти: фільтр за скоупом, колонка результату й
    // фільтр користувача — те, що підміна на «WHERE true» чи не ту колонку
    // зламала б мовчки.
    expect(sqlOf(MY_MEMBER)).toBe(
      [
        "CREATE OR REPLACE FUNCTION app.org_member_my_member(p_scope uuid)",
        "RETURNS uuid",
        "LANGUAGE sql STABLE SECURITY DEFINER",
        "SET search_path = ''",
        "AS $simetra$",
        "SELECT m.id",
        "FROM app.org_member m",
        "WHERE m.org_id = org_member_my_member.p_scope",
        "  AND m.user_id IS NOT NULL",
        "  AND m.user_id = (SELECT simetra.current_user_id())",
        `  AND (${PIN} IS NULL OR m.org_id = ${PIN})`,
        "$simetra$;",
      ].join("\n")
    )
    expect(sqlOf(MEMBER_SCOPES)).toBe(
      [
        "CREATE OR REPLACE FUNCTION app.org_member_member_scopes()",
        "RETURNS SETOF uuid",
        "LANGUAGE sql STABLE SECURITY DEFINER",
        "SET search_path = ''",
        "AS $simetra$",
        "SELECT m.org_id",
        "FROM app.org_member m",
        "WHERE m.user_id IS NOT NULL",
        "  AND m.user_id = (SELECT simetra.current_user_id())",
        `  AND (${PIN} IS NULL OR m.org_id = ${PIN})`,
        "$simetra$;",
      ].join("\n")
    )
  })

  it("generated membership functions revoke PUBLIC and anon and grant authenticated, service_role and the command role", async () => {
    const model = await compileOk(files())
    // Гранти самого членства: платформний шар «Користувачів» має власні.
    const grants = model.sqlUnits
      .filter((u) => u.class === "grant" && u.generator === "membership")
      .map((u) => u.sql)
    // `PUBLIC` — дефолт Postgres, `anon` — типові привілеї схеми
    // провайдера: `REVOKE … FROM PUBLIC` їх не знімає. Сервісна роль виконує
    // функції й отримує порожній результат замість помилки доступу.
    // Обгортка `rights_scope_set` — теж цього генератора в кожному проєкті з
    // видами скоупу (спека прав §5.2), тож її гранти тут же.
    expect(grants.sort()).toEqual([
      "GRANT EXECUTE ON FUNCTION app.org_member_member_scopes() TO authenticated;",
      "GRANT EXECUTE ON FUNCTION app.org_member_member_scopes() TO service_role;",
      `GRANT EXECUTE ON FUNCTION app.org_member_member_scopes() TO ${PLATFORM_ROLES.command};`,
      "GRANT EXECUTE ON FUNCTION app.org_member_my_member(uuid) TO authenticated;",
      "GRANT EXECUTE ON FUNCTION app.org_member_my_member(uuid) TO service_role;",
      `GRANT EXECUTE ON FUNCTION app.org_member_my_member(uuid) TO ${PLATFORM_ROLES.command};`,
      "GRANT EXECUTE ON FUNCTION simetra.rights_scope_set(uuid) TO authenticated;",
      "GRANT EXECUTE ON FUNCTION simetra.rights_scope_set(uuid) TO service_role;",
      `GRANT EXECUTE ON FUNCTION simetra.rights_scope_set(uuid) TO ${PLATFORM_ROLES.command};`,
      "REVOKE EXECUTE ON FUNCTION app.org_member_member_scopes() FROM PUBLIC;",
      "REVOKE EXECUTE ON FUNCTION app.org_member_member_scopes() FROM anon;",
      "REVOKE EXECUTE ON FUNCTION app.org_member_my_member(uuid) FROM PUBLIC;",
      "REVOKE EXECUTE ON FUNCTION app.org_member_my_member(uuid) FROM anon;",
      "REVOKE EXECUTE ON FUNCTION simetra.rights_scope_set(uuid) FROM PUBLIC;",
      "REVOKE EXECUTE ON FUNCTION simetra.rights_scope_set(uuid) FROM anon;",
    ])
    // REVOKE раніше за GRANT, функція — раніше за обидва, таблиця — раніше за функцію.
    const order = model.creationOrder.map((n) =>
      n.type === "unit" ? n.identity : `${n.type}:${n.schema}.${n.name}`
    )
    const at = (prefix: string) =>
      order.findIndex((label) => label.startsWith(prefix))
    expect(at("table:app.org_member")).toBeLessThan(at(MY_MEMBER))
    const grantOf = (prefix: string) =>
      model.sqlUnits.find((u) => u.sql.startsWith(prefix))!.identity
    const revoke = grantOf(
      "REVOKE EXECUTE ON FUNCTION app.org_member_my_member"
    )
    const grant = grantOf("GRANT EXECUTE ON FUNCTION app.org_member_my_member")
    expect(at(MY_MEMBER)).toBeLessThan(at(revoke))
    expect(at(revoke)).toBeLessThan(at(grant))
  })

  it("grants EXECUTE of membership functions to the command role", async () => {
    // Функції прав і команди читають членство від ролі команд (спека прав
    // §5.1): без гранту виклик дав би помилку доступу, а не множину.
    const model = await compileOk(files())
    const grants = model.sqlUnits
      .filter((u) => u.class === "grant" && u.generator === "membership")
      .map((u) => u.sql)
    for (const fn of [
      "app.org_member_member_scopes()",
      "app.org_member_my_member(uuid)",
    ]) {
      expect(grants).toContain(
        `GRANT EXECUTE ON FUNCTION ${fn} TO ${PLATFORM_ROLES.command};`
      )
      expect(grants).not.toContain(
        `REVOKE EXECUTE ON FUNCTION ${fn} FROM ${PLATFORM_ROLES.command};`
      )
    }
  })

  it("scope kind with setFunction membership uses the generated set function", async () => {
    const model = await compileOk(files())
    expect(model.scopeKinds[0]!.setFunction).toEqual({
      schema: "app",
      name: "org_member_member_scopes",
    })
    expect(model.contracts.membership).toEqual([
      {
        objectId: uuid(81),
        scopeKindId: uuid(80),
        table: { schema: "app", name: "org_member" },
        keyColumn: "id",
        scopeColumn: "org_id",
        userColumn: "user_id",
        myMemberFunction: { schema: "app", name: "org_member_my_member" },
        setFunction: { schema: "app", name: "org_member_member_scopes" },
      },
    ])
  })

  it("a scope kind with its own set function gets only the member lookup", async () => {
    const model = await compileOk(
      files({ "project.meta.json": membershipProject({ name: "org_ids" }) })
    )
    const ids = model.sqlUnits.map((u) => u.identity)
    expect(ids).toContain(MY_MEMBER)
    expect(ids).not.toContain(MEMBER_SCOPES)
    expect(model.scopeKinds[0]!.setFunction).toEqual({
      schema: "app",
      name: "org_ids",
    })
    expect(model.contracts.membership[0]!.setFunction).toBeUndefined()
  })

  it("the membership user is in the reference index", async () => {
    const model = await compileOk(files())
    const [membershipUser] = model.references.filter(
      (r) => r.role === "catalog.membershipUser"
    )
    expect(membershipUser).toMatchObject({
      from: { file: MEMBER_FILE, pointer: "/membership/user" },
      to: { kind: "Element" },
    })
  })

  it("a unique user attribute does not duplicate the membership key", async () => {
    // `unique: true` реквізиту вже дає ключ (скоуп, користувач): другий такий
    // самий ключ був би зайвим індексом.
    const model = await compileOk(
      files({
        [MEMBER_FILE]: member("OrgMember", {
          attributes: [userAttribute({ unique: true })],
        }),
      })
    )
    const keys = tableOf(model.physical, "org_member").uniques.filter(
      (u) => u.columns.join() === "org_id,user_id"
    )
    expect(keys).toHaveLength(1)
  })

  it("setFunction membership looks for a membership catalog of its own scope kind only", async () => {
    // Членство чужого виду не може задовольнити вид, що його не має: перевірка
    // `scope === kind.name` відрізняє «є членство десь» від «є членство виду».
    const result = await compile(
      metaFiles(
        files({
          "project.meta.json": project({
            defaultSchema: "app",
            scopeKinds: [
              {
                id: uuid(80),
                name: "org",
                physicalName: "org_id",
                root: { object: { kind: "Catalog", name: "Organization" } },
                setFunction: "membership",
              },
              {
                id: uuid(83),
                name: "team",
                physicalName: "team_id",
                root: { object: { kind: "Catalog", name: "Team" } },
                setFunction: { name: "team_ids" },
              },
            ],
          }),
          "catalogs/Team/Team.meta.json": catalog("Team", { scope: "team" }),
          [MEMBER_FILE]: member("OrgMember", { scope: "team" }),
        })
      )
    )
    const found = result.diagnostics.filter(
      (d) => d.code === "scope.membership-missing"
    )
    expect(found.map((d) => `${d.file} ${d.pointer}`)).toEqual([
      "project.meta.json /scopeKinds/0/setFunction",
    ])
  })

  it("membership.user resolves to the named attribute, not the first one", async () => {
    const model = await compileOk(
      files({
        [MEMBER_FILE]: member("OrgMember", {
          attributes: [
            attribute("note", { id: uuid(90), type: "Text" }),
            userAttribute({ id: uuid(91) }),
          ],
        }),
      })
    )
    const [membershipUser] = model.references.filter(
      (r) => r.role === "catalog.membershipUser"
    )
    expect(membershipUser!.to).toEqual({ kind: "Element", id: uuid(91) })
  })

  it("a verbatim function named like a generated one is an error", async () => {
    const result = await compile(
      metaFiles(
        files({
          "sql/app/clash.sql":
            "CREATE FUNCTION app.org_member_my_member() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid $$;",
        })
      )
    )
    expect(result.diagnostics.map((d) => d.code)).toContain(
      "physical.function-duplicate"
    )
  })

  it.each<[string, Record<string, unknown>, string, string]>([
    [
      "unscoped",
      { [MEMBER_FILE]: member("OrgMember", { scope: "none" }) },
      "membership.not-scoped",
      `${MEMBER_FILE} /membership`,
    ],
    [
      "membership on the scope root",
      {
        [ORG_FILE]: catalog("Organization", {
          scope: "org",
          membership: { user: "user" },
          attributes: [userAttribute()],
        }),
      },
      "membership.not-scoped",
      `${ORG_FILE} /membership`,
    ],
    [
      "user attribute is an array",
      {
        [MEMBER_FILE]: member("OrgMember", {
          attributes: [userAttribute({ array: true })],
        }),
      },
      "membership.user-not-users-ref",
      `${MEMBER_FILE} /membership/user`,
    ],
    [
      "user attribute is missing",
      {
        [MEMBER_FILE]: member("OrgMember", { membership: { user: "nobody" } }),
      },
      "membership.user-not-users-ref",
      `${MEMBER_FILE} /membership/user`,
    ],
    [
      "user attribute is polymorphic",
      {
        [MEMBER_FILE]: member("OrgMember", {
          attributes: [
            userAttribute({
              ref: undefined,
              allowedTypes: [
                { kind: "Catalog", name: "Users" },
                { kind: "Catalog", name: "Organization" },
              ],
            }),
          ],
        }),
      },
      "membership.user-not-users-ref",
      `${MEMBER_FILE} /membership/user`,
    ],
    [
      "user attribute references another catalog",
      {
        [MEMBER_FILE]: member("OrgMember", {
          attributes: [
            userAttribute({ ref: { kind: "Catalog", name: "Organization" } }),
          ],
        }),
      },
      "membership.user-not-users-ref",
      `${MEMBER_FILE} /membership/user`,
    ],
    [
      "two membership catalogs of one scope kind",
      {
        "catalogs/OrgSeat/OrgSeat.meta.json": member("OrgSeat", {
          id: uuid(82),
        }),
      },
      "membership.duplicate",
      "catalogs/OrgSeat/OrgSeat.meta.json /membership",
    ],
    [
      "setFunction membership without a catalog",
      { [MEMBER_FILE]: undefined },
      "scope.membership-missing",
      "project.meta.json /scopeKinds/0/setFunction",
    ],
    [
      "no users catalog",
      {
        [USERS_FILE]: undefined,
        [MEMBER_FILE]: member("OrgMember", {
          attributes: [
            userAttribute({ ref: { kind: "Catalog", name: "Organization" } }),
          ],
        }),
      },
      "users.catalog-missing",
      `${MEMBER_FILE} /membership`,
    ],
  ])("%s is an error", async (_title, overrides, code, at) => {
    const entries = Object.fromEntries(
      Object.entries(files(overrides)).filter(([, v]) => v !== undefined)
    )
    const result = await compile(metaFiles(entries))
    const found = result.diagnostics.filter((d) => d.code === code)
    expect(found.map((d) => `${d.file} ${d.pointer}`)).toEqual([at])
    expect(found[0]!.severity).toBe("error")
  })
})

describe("membership functions with an actor snapshot", () => {
  // Зі знімком актора (довідники прав є) функції членства читають мої
  // скоупи знімка — лише рядки довідника членства свого виду (спека прав §7);
  // форма — диспетчер plpgsql, як у решти функцій фактів (§5.1).
  it("dispatches the membership functions between the snapshot and the live branch", async () => {
    await loadShapeParsers()
    const result = await compiledPolicyDomain({})
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const model = result.model!
    expect(model.contracts.rightsCatalogs).not.toEqual([])
    const unit = (identity: string) =>
      model.sqlUnits.find((u) => u.identity === identity)!
    const mine = `FROM simetra.rights_tx_scopes s WHERE s.xid = txid_current_if_assigned() AND s.catalog AND s.scope_kind_id = '${ORG_KIND_ID}'::uuid`
    const current = "(SELECT simetra.current_user_id())"
    const owned = `IF (${snapshotOwned("scopes")}) THEN`
    const live = `ELSIF (NOT ${snapshotPresent("scopes")} AND NOT ${snapshotForeign()}) THEN`
    const dispatcher = (returns: string, lines: string[]) =>
      bodyShape(
        [
          `CREATE FUNCTION f() RETURNS ${returns} LANGUAGE plpgsql AS $x$`,
          "BEGIN",
          ...lines,
          "END;",
          "$x$;",
        ].join("\n")
      )
    const sets = unit("function:public.org_member_member_scopes()")
    const member = unit("function:public.org_member_my_member(uuid)")
    for (const fn of [sets, member]) {
      expect(routineLanguage(fn.tree as never), fn.identity).toBe("plpgsql")
      expect(hasEmptySearchPath(fn.tree as never), fn.identity).toBe(true)
      expect(fn.sql, fn.identity).toMatch(
        /LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''/
      )
    }
    expect(bodyShape(sets.sql)).toEqual(
      dispatcher("SETOF uuid", [
        owned,
        `RETURN QUERY SELECT s.scope ${mine};`,
        live,
        `RETURN QUERY SELECT m.org_id FROM public.org_member m WHERE m.user_id IS NOT NULL AND m.user_id = ${current} AND (${PIN} IS NULL OR m.org_id = ${PIN});`,
        "END IF;",
      ])
    )
    // Функція одного значення: гілки — скалярні підзапити, порожньо — NULL.
    expect(bodyShape(member.sql)).toEqual(
      dispatcher("uuid", [
        owned,
        `RETURN (SELECT s.member ${mine} AND s.scope = org_member_my_member.p_scope);`,
        live,
        `RETURN (SELECT m.id FROM public.org_member m WHERE m.org_id = org_member_my_member.p_scope AND m.user_id IS NOT NULL AND m.user_id = ${current} AND (${PIN} IS NULL OR m.org_id = ${PIN}));`,
        "END IF;",
        "RETURN NULL;",
      ])
    )
  })
})

describe("scope pin in the tenant boundary (Р-F1-3, Р-F1-4)", () => {
  const VERBATIM_SET = "function:simetra.rights_scope_set(uuid)"
  const verbatimFiles = () =>
    files({ "project.meta.json": membershipProject({ name: "org_ids" }) })

  // Без знімка актора й без жодної `Role` функцій прав немає, тож закриту
  // обгортку дослівного виду дає генератор членства: межа тенанта кличе її,
  // а не функцію проєкту, і закріплення доходить до межі.
  it("wraps a verbatim set function in a closed pinned function without an actor snapshot", async () => {
    const model = await compileOk(verbatimFiles())
    expect(model.contracts.roles).toEqual([])
    const wrapper = model.sqlUnits.filter((u) =>
      u.sql.includes("FUNCTION simetra.rights_scope_set(")
    )
    expect(
      wrapper.map((u) => [u.identity, u.generator, u.ownerObjectId])
    ).toEqual(
      [
        [VERBATIM_SET, "membership", undefined],
        ...[
          "GRANT EXECUTE ON FUNCTION simetra.rights_scope_set(uuid) TO authenticated;",
          "GRANT EXECUTE ON FUNCTION simetra.rights_scope_set(uuid) TO service_role;",
          `GRANT EXECUTE ON FUNCTION simetra.rights_scope_set(uuid) TO ${PLATFORM_ROLES.command};`,
          "REVOKE EXECUTE ON FUNCTION simetra.rights_scope_set(uuid) FROM PUBLIC;",
          "REVOKE EXECUTE ON FUNCTION simetra.rights_scope_set(uuid) FROM anon;",
        ].map((sql) => [
          model.sqlUnits.find((u) => u.sql === sql)?.identity,
          "membership",
          undefined,
        ]),
      ].sort()
    )
    expect(wrapper.find((u) => u.identity === VERBATIM_SET)!.sql).toBe(
      [
        "CREATE OR REPLACE FUNCTION simetra.rights_scope_set(p_scope_kind uuid)",
        "RETURNS SETOF uuid",
        "LANGUAGE sql STABLE SECURITY DEFINER",
        "SET search_path = ''",
        "AS $simetra$",
        "SELECT f.value",
        "FROM app.org_ids() AS f(value)",
        `WHERE rights_scope_set.p_scope_kind = '${uuid(80)}'::uuid`,
        `  AND (${PIN} IS NULL OR f.value = ${PIN})`,
        "$simetra$;",
      ].join("\n")
    )
    const set = `simetra.rights_scope_set('${uuid(80)}'::uuid)`
    const organization = model.contracts.access.find(
      (a) => a.table.name === "organization"
    )!
    expect(organization.scope).toMatchObject({
      scopeKindId: uuid(80),
      verbatim: true,
    })
    expect(
      model.sqlUnits.find((u) => u.identity.includes("organization_scope_read"))
        ?.sql
    ).toBe(
      `CREATE POLICY organization_scope_read ON app.organization AS RESTRICTIVE FOR SELECT TO authenticated, ${PLATFORM_ROLES.command} USING (id = ANY (ARRAY(SELECT ${set})));`
    )
    // Функцію проєкту кличе лише обгортка: інакше закріплення обійшли б.
    expect(
      model.sqlUnits
        .filter(
          (u) =>
            u.file === undefined &&
            u.class !== "grant" &&
            u.sql.includes("app.org_ids()")
        )
        .map((u) => u.identity)
    ).toEqual([VERBATIM_SET])
    const order = model.creationOrder.map((n) =>
      n.type === "unit" ? n.identity : ""
    )
    const at = (identity: string) => order.indexOf(identity)
    expect(at("function:app.org_ids()")).toBeGreaterThan(-1)
    expect(at("function:app.org_ids()")).toBeLessThan(at(VERBATIM_SET))
    expect(at("function:simetra.current_pin()")).toBeLessThan(at(VERBATIM_SET))
  })

  // SQL застосунку кличе обгортку з будь-яким id виду (Р-F1-10), тож у
  // проєкті з видами скоупу вона є завжди: без дослівного виду — порожня
  // множина (спека прав §5.2), а не помилка застосування.
  it("has a closed wrapper with an empty set when every scope kind takes its set from membership", async () => {
    const model = await compileOk(files())
    expect(model.contracts.roles).toEqual([])
    const wrapper = model.sqlUnits.filter((u) =>
      u.sql.includes("simetra.rights_scope_set")
    )
    const bySql = (a: unknown[], b: unknown[]) =>
      String(a[0]) < String(b[0]) ? -1 : 1
    expect(
      wrapper.map((u) => [u.sql, u.generator, u.ownerObjectId]).sort(bySql)
    ).toEqual(
      [
        [
          [
            "CREATE OR REPLACE FUNCTION simetra.rights_scope_set(p_scope_kind uuid)",
            "RETURNS SETOF uuid",
            "LANGUAGE sql STABLE SECURITY DEFINER",
            "SET search_path = ''",
            "AS $simetra$",
            "SELECT NULL::uuid WHERE false",
            "$simetra$;",
          ].join("\n"),
          "membership",
          undefined,
        ],
        ...[
          "GRANT EXECUTE ON FUNCTION simetra.rights_scope_set(uuid) TO authenticated;",
          "GRANT EXECUTE ON FUNCTION simetra.rights_scope_set(uuid) TO service_role;",
          `GRANT EXECUTE ON FUNCTION simetra.rights_scope_set(uuid) TO ${PLATFORM_ROLES.command};`,
          "REVOKE EXECUTE ON FUNCTION simetra.rights_scope_set(uuid) FROM PUBLIC;",
          "REVOKE EXECUTE ON FUNCTION simetra.rights_scope_set(uuid) FROM anon;",
        ].map((sql) => [sql, "membership", undefined]),
      ].sort(bySql)
    )
    expect(wrapper.map((u) => u.identity)).toContain(VERBATIM_SET)
  })

  // Без видів скоупу id виду немає, тож і обгортки немає: виклик у такому
  // проєкті падає на застосуванні.
  it("has no wrapper in a project without scope kinds", async () => {
    const model = await compileOk({
      "project.meta.json": project({ defaultSchema: "app" }),
      [USERS_FILE]: catalog("Users", {
        id: uuid(70),
        role: "users",
        scope: "none",
      }),
    })
    expect(
      model.sqlUnits.filter((u) => u.sql.includes("simetra.rights_scope_set"))
    ).toEqual([])
  })

  // Зі знімком актора обгортку дає генератор прав (диспетчер): одне ім'я —
  // один генератор. Закріплення — у живому тілі, з якого знімок і пишеться.
  it("leaves the wrapper to the rights generator under an actor snapshot and pins its live body", async () => {
    const result = await compileRights(snapshotSourcesDomain())
    expect(
      result.diagnostics.filter(
        (d) =>
          d.severity === "error" && d.code !== "rights.adopted-source-writes"
      )
    ).toEqual([])
    const model = result.model!
    expect(model.contracts.rightsCatalogs).not.toEqual([])
    const functions = model.sqlUnits.filter((u) => u.identity === VERBATIM_SET)
    expect(functions.map((u) => u.generator)).toEqual(["rights"])
    const live = model.sqlUnits.find(
      (u) => u.identity === "function:simetra.rights_scope_set_live(uuid)"
    )!
    expect(live.sql).toBe(
      [
        "CREATE OR REPLACE FUNCTION simetra.rights_scope_set_live(p_scope_kind uuid) RETURNS SETOF uuid LANGUAGE sql STABLE SET search_path = '' AS $simetra$",
        "SELECT f.value",
        "FROM public.org_ids() AS f(value)",
        `WHERE rights_scope_set_live.p_scope_kind = '${ORG_KIND_ID}'::uuid`,
        `  AND (${PIN} IS NULL OR f.value = ${PIN})`,
        "$simetra$;",
      ].join("\n")
    )
    // Функції аналізу іншого суб'єкта закріплення не беруть (Р-F1-5).
    expect(
      model.sqlUnits
        .filter((u) => /^function:simetra\.rights_\w+_of\(/.test(u.identity))
        .filter((u) => u.sql.includes("current_pin"))
        .map((u) => u.identity)
    ).toEqual([])
  })
})
