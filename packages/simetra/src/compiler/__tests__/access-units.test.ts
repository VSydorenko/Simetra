import { beforeAll, describe, expect, it } from "vitest"
import { compile, type CompiledModel } from "simetra/compiler"
import {
  PLATFORM_ROLES,
  isObjectTable,
  makeObjectName,
  objectTable,
  type Dml,
} from "simetra/model"
import {
  accessPolicyNames,
  buildAccessUnits,
  readBoundaries,
  tableGrants,
  tenantBoundary,
  type AccessPolicyContracts,
} from "../access-units"
import { sha256Hex } from "../canonical"
import {
  tableRights,
  mainTableOf,
  type AccessContract,
  type TableRightsContract,
} from "../contracts"
import { commandWriteColumns } from "../rights/command-columns"
import { RIGHTS_FUNCTIONS } from "../rights/functions"
import {
  COMMAND_ACTION,
  renderCondition,
  rightsPredicates,
  type RightsCondition,
  type RightsPredicate,
} from "../rights/predicates"
import {
  opensEveryRow,
  publicReadConditions,
  renderConditions,
} from "../rights/public-read"
import { sha256HexSync } from "../sha256"
import { loadSqlParser } from "../sql/parse"
import type { SqlUnit } from "../sql/units"
import {
  adoptedSourcesDomain,
  ATTACHMENTS_TABLE,
  BULLETIN_FILE,
  BULLETIN_TABLE,
  CHECKLIST_TABLE,
  COMMENT_FILE,
  COMMENT_TABLE,
  GLOBAL_ASSIGNMENTS_FILE,
  GLOBAL_GRANT_FILE,
  GLOBAL_ROLES_FILE,
  GRANT_FILE,
  HOURS_TABLES,
  LANGUAGES_TABLE,
  ORG_KIND_ID,
  PROJECT_CATALOG_FILE,
  PROJECT_FILE,
  RATE_TABLE,
  REGION_DIMENSION_ID,
  REGION_NOTES_TABLE,
  SET_FILE,
  TASK_FILE,
  USERS_FILE,
  adoptedMembership,
  globalConstant,
  globalGrantTable,
  globalGrantsSource,
  grant,
  grantTable,
  grantsSource,
  languagesLayer,
  membersSource,
  objects,
  periodicRegister,
  policyDomain,
  rightsFiles,
  rootCreationDomain,
  singleTenantRights,
  without,
  withRoles,
  singletonRegisters,
  SUBJECT_PRICE_TABLE,
  writableRegister,
  writeRoles,
  compileRights,
  snapshotSourcesDomain,
} from "./fixtures/rights"
import {
  NOTE_TABLE as REPORT_NOTE_TABLE,
  TURNOVER_TABLE,
  postingK3Layer,
} from "./fixtures/posting-k3"
import { readReferenceDomain } from "./fixtures/reference-domain"
import {
  acceptDebt,
  expectClean,
  STOCK_FILE,
  SALE_FILE,
  attribute,
  catalog,
  customTable,
  document,
  languagesCatalog,
  metaFiles,
  organization,
  project,
  salesDocument,
  scopedProject,
  uuid,
} from "./helpers"

async function compiled(entries: Record<string, unknown>) {
  const result = await compile(metaFiles(entries))
  expectClean(result, { allow: ["rights.scope-kind-unread"] })
  return result.model!
}

function scoped(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    "project.meta.json": scopedProject(),
    "catalogs/Organization/Organization.meta.json": organization(),
    ...extra,
  }
}

/** ТЧ `lines`; фізичне ім'я таблиці рядків ТЧ задає файл, тож воно явне. */
function lines(physicalName: string) {
  return {
    id: "00000000-0000-4000-8000-000000000a01",
    name: "lines",
    physicalName,
    attributes: [attribute("note", { type: "String", length: 20 })],
  }
}

function accessOf(model: CompiledModel, table: string) {
  return model.contracts.access.filter((a) => a.table.name === table)
}

describe("accessContracts", () => {
  it("scoped catalog and its tabular section carry the scope column", async () => {
    const model = await compiled(
      scoped({
        "catalogs/Counterparty/Counterparty.meta.json": catalog(
          "Counterparty",
          { scope: "org", tabularSections: [lines("counterparty_lines")] }
        ),
      })
    )
    const id = model.objects.find((o) => o.name === "Counterparty")!.id
    const records = model.contracts.access.filter((a) => a.objectId === id)
    expect(records.map((r) => r.table.name)).toEqual([
      "counterparty",
      "counterparty_lines",
    ])
    const org = model.scopeKinds.find((k) => k.name === "org")!
    expect(org.setFunction).toEqual(model.scopeKinds[0]!.setFunction)
    for (const record of records) {
      expect(record.scope).toEqual({
        scopeKindId: org.id,
        carrier: "org_id",
        setFunction: model.scopeKinds[0]!.setFunction,
        // Дослівна функція множини виду — межа завжди через обгортку
        // `simetra.rights_scope_set` (Р-F1-3), і без знімка актора.
        verbatim: true,
      })
      expect(record.publicRead).toEqual([])
    }
  })

  it("scope root keys its own rows by id and its section rows by parent_id", async () => {
    const model = await compiled({
      "project.meta.json": scopedProject(),
      "catalogs/Organization/Organization.meta.json": organization({
        tabularSections: [lines("organization_lines")],
      }),
    })
    expect(accessOf(model, "organization")[0]!.scope?.carrier).toBe("id")
    expect(accessOf(model, "organization_lines")[0]!.scope?.carrier).toBe(
      "parent_id"
    )
  })

  it("scoped accumulation register derived tables carry their own scope column", async () => {
    const scope = { scope: "org" }
    const entries = salesDocument()
    Object.assign(entries[SALE_FILE] as object, scope)
    Object.assign(entries[STOCK_FILE] as object, scope)
    entries["catalogs/Item/Item.meta.json"] = catalog("Item", scope)
    const model = await compiled(scoped(entries))
    const stockId = model.objects.find((o) => o.name === "Stock")!.id
    const parts = model.physical.tables
      .filter(isObjectTable)
      .filter((t) => t.origin.objectId === stockId)
      .map((t) => t.origin.part ?? "main")
      .sort()
    expect(parts).toEqual(["main", "totals", "turnoversMonth"])
    const records = model.contracts.access.filter((a) => a.objectId === stockId)
    expect(records).toHaveLength(3)
    for (const record of records) expect(record.scope?.carrier).toBe("org_id")
  })

  it("unscoped catalog without publicRead has no scope and no public read", async () => {
    const model = await compiled({
      "project.meta.json": project(),
      "catalogs/Region/Region.meta.json": catalog("Region"),
    })
    const objectId = model.objects.find((o) => o.name === "Region")!.id
    expect(model.contracts.access).toEqual([
      {
        objectId,
        table: { schema: "public", name: "region" },
        publicRead: [],
        root: false,
        users: false,
        rights: { objectId },
        command: {
          insert: ["id", "code", "description"],
          update: ["code", "description", "deletion_mark"],
          delete: false,
        },
      },
    ])
  })

  it("anon public read opens both request roles, authenticated only the user", async () => {
    const model = await compiled(
      scoped({
        "catalogs/Region/Region.meta.json": catalog("Region", {
          scope: "none",
          publicRead: "anon",
        }),
        "catalogs/Counterparty/Counterparty.meta.json": catalog(
          "Counterparty",
          { scope: "org", publicRead: "authenticated" }
        ),
      })
    )
    expect(accessOf(model, "region")[0]!.publicRead).toEqual([
      "anonymous",
      "user",
    ])
    expect(accessOf(model, "counterparty")[0]!.publicRead).toEqual(["user"])
  })

  it("adopted tables and kinds without RLS have no access record", async () => {
    const model = await compiled({
      "project.meta.json": project(),
      "catalogs/Contract/Contract.meta.json": catalog("Contract", {
        attributes: [attribute("number", { type: "String", length: 20 })],
      }),
      "custom-tables/Legacy/Legacy.meta.json": customTable("Legacy", {
        rowLevelSecurity: "enabled",
      }),
      "event-subscriptions/Stamp/Stamp.meta.json": {
        id: "00000000-0000-4000-8000-000000000a02",
        kind: "EventSubscription",
        name: "Stamp",
        physicalName: "stamp",
        sources: [{ kind: "Catalog", name: "Contract" }],
        event: "beforeWrite",
        handler: { schema: "public", name: "stamp" },
      },
      "sql/public/stamp.sql":
        "CREATE FUNCTION public.stamp() RETURNS trigger LANGUAGE plpgsql VOLATILE SET search_path = '' AS $$ BEGIN RETURN NEW; END $$;",
    })
    const legacy = model.physical.tables.find((t) => t.name === "legacy")!
    expect(legacy.rowLevelSecurity).toBe("enabled")
    expect(model.contracts.access.map((a) => a.table.name)).toEqual([
      "contract",
    ])
  })

  it("records are ordered by schema, then table name", async () => {
    const model = await compiled(
      scoped({
        "catalogs/Zeta/Zeta.meta.json": catalog("Zeta", { scope: "org" }),
        "catalogs/Alpha/Alpha.meta.json": catalog("Alpha", {
          scope: "org",
          schema: "app",
        }),
        "documents/Invoice/Invoice.meta.json": document("Invoice", {
          scope: "org",
        }),
      })
    )
    const tables = model.contracts.access.map(
      (a) => `${a.table.schema}.${a.table.name}`
    )
    expect(tables).toEqual(
      [...tables].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    )
    expect(tables[0]).toBe("app.alpha")
  })
})

const ITEM = { schema: "public", name: "item" }

function contract(overrides: Partial<AccessContract> = {}): AccessContract {
  return {
    objectId: "00000000-0000-4000-8000-000000000b01",
    table: ITEM,
    publicRead: [],
    root: false,
    users: false,
    ...overrides,
  }
}

const ORG_SCOPE = {
  scopeKindId: "00000000-0000-4000-8000-000000000b02",
  carrier: "org_id",
  setFunction: { schema: "public", name: "org_member_scopes" },
  verbatim: false,
}

/** Без ролей і «Користувачів»: генератор будує лише гранти й межі. */
const NO_RIGHTS: AccessPolicyContracts = {
  rights: [],
  accessDimensions: [],
  roles: [],
  membership: [],
  membershipSources: [],
}

async function units(
  access: AccessContract[],
  contracts: AccessPolicyContracts = NO_RIGHTS
) {
  return buildAccessUnits(
    access,
    contracts,
    { tables: [], enumTypes: [] },
    "app",
    await loadSqlParser()
  )
}

const policySql = (units: readonly SqlUnit[]) =>
  units.filter((u) => u.class === "policy").map((u) => u.sql)

/** Політики таблиці скомпільованої моделі: ім'я → SQL. */
function policiesOf(model: CompiledModel, table: string): Map<string, string> {
  return new Map(
    model.sqlUnits
      .filter(
        (u) =>
          u.generator === "access" &&
          u.class === "policy" &&
          (u.tree as { CreatePolicyStmt: { table: { relname: string } } })
            .CreatePolicyStmt.table.relname === table
      )
      .map((u) => [u.name, u.sql])
  )
}

const ORG_BOUNDARY = "org_id = ANY (ARRAY(SELECT public.org_member_scopes()))"
const BOUNDED = "TO simetra_command, simetra_user"

/** Колонки умови публікації шапки (`AccessContract.published`, Р-D1-2). */
const PUBLISHED = { column: "published", mark: "deletion_mark" }
/**
 * Колонки ТЧ — свідомо інші імена, ніж у шапки: рендер, що взяв би колонку
 * шапки замість своєї таблиці, тут червоний.
 */
const SECTION_PUBLISHED = {
  column: "head_published",
  mark: "head_deletion_mark",
}
const PUBLISHED_ROW = "published AND NOT deletion_mark"
const VALID_USER = "(SELECT simetra.current_user_id()) IS NOT NULL"
const ROW_LITERALS: RightsCondition[] = [
  { kind: "rowLiteral", field: "published", value: true },
  { kind: "rowLiteral", field: "deletionMark", value: false },
]

describe("adopted tables: the boundary of an agent session", () => {
  // Літерал, а не `ACT_CLAIM_SQL`: зміна умови мусить бути видима
  const CONDITION =
    "((SELECT NOT coalesce(nullif(current_setting('request.jwt.claims'::text, true), ''::text)::jsonb ? 'act'::text, false)))"
  const boundary = (table: string, name = `${table}_act_closed`) =>
    `CREATE POLICY ${name} ON public.${table} AS RESTRICTIVE FOR ALL TO simetra_anon, simetra_command, simetra_user USING ${CONDITION} WITH CHECK ${CONDITION};`
  const policiesOf = (model: CompiledModel) =>
    model.sqlUnits.filter((u) => u.class === "policy" && u.schema === "public")
  const table = (name: string, rowLevelSecurity: string, rest = {}) => ({
    [`custom-tables/${name}/${name}.meta.json`]: customTable(name, {
      rowLevelSecurity,
      ...rest,
    }),
  })

  it.each([
    ["off", []],
    ["enabled", [boundary("legacy")]],
    ["forced", [boundary("legacy")]],
  ])("row-level security %s", async (mode, expected) => {
    // Проєкт без видів скоупу й без грантів: межа від них не залежить
    const model = await compiled({
      "project.meta.json": project(),
      ...table("Legacy", mode),
    })
    expect(policiesOf(model).map((u) => u.sql)).toEqual(expected)
  })

  it("belongs to the adopted table, and a kind table has none", async () => {
    const model = await compiled(
      scoped({
        "catalogs/Region/Region.meta.json": catalog("Region", { scope: "org" }),
        ...table("Legacy", "enabled", { scope: "none" }),
      })
    )
    const agent = policiesOf(model).filter((u) =>
      u.sql.includes("? 'act'::text")
    )
    expect(agent.map((u) => u.sql)).toEqual([boundary("legacy")])
    expect(agent[0]!.ownerObjectId).toBe(
      model.objects.find((o) => o.name === "Legacy")!.id
    )
  })

  it.each([
    ["the text of the boundary", boundary("legacy")],
    [
      "another text",
      "CREATE POLICY legacy_act_closed ON public.legacy FOR SELECT TO simetra_user USING (true);",
    ],
  ])("the author's policy of the same name is refused: %s", async (_, sql) => {
    const { diagnostics } = await compile(
      await acceptDebt(
        metaFiles({
          "project.meta.json": project(),
          ...table("Legacy", "enabled"),
          "sql/public/access.sql": sql,
        })
      )
    )
    expect(
      diagnostics.map((d) => [d.code, d.file, d.params?.identity])
    ).toEqual([
      [
        "sql.unit-duplicate",
        "sql/public/access.sql",
        "policy:public.legacy.legacy_act_closed",
      ],
    ])
  })

  it("a long table name is cut, not the label", async () => {
    const name = "l".repeat(63)
    const model = await compiled({
      "project.meta.json": project(),
      ...table("Legacy", "enabled", { physicalName: name }),
    })
    expect(policiesOf(model).map((u) => u.sql)).toEqual([
      boundary(name, `${"l".repeat(52)}_act_closed`),
    ])
  })
})

describe("an adopted table without row-level security that a session reaches", () => {
  const CODE = "customTable.rls-off-reachable"
  const FILE = "custom-tables/Legacy/Legacy.meta.json"
  const files = (sql: string, table: object = {}) =>
    acceptDebt(
      metaFiles({
        "project.meta.json": project(),
        [FILE]: customTable("Legacy", table as Record<string, unknown>),
        "sql/public/access.sql": sql,
      })
    )
  const found = async (sql: string, table: object = {}) =>
    (await compile(await files(sql, table))).diagnostics
  const ON = "ON TABLE public.legacy"
  const ADP = "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT"

  it.each([
    ["a grant to the user", `GRANT SELECT ${ON} TO simetra_user;`],
    ["a grant to the guest", `GRANT SELECT ${ON} TO simetra_anon;`],
    ["a grant to the commands", `GRANT SELECT ${ON} TO simetra_command;`],
    ["a grant to PUBLIC", `GRANT SELECT ${ON} TO PUBLIC;`],
    ["a grant to write only", `GRANT DELETE ${ON} TO simetra_user;`],
    ["a grant on a column", `GRANT SELECT (id) ${ON} TO simetra_user;`],
    ["default privileges", `${ADP} SELECT ON TABLES TO simetra_user;`],
    ["default privileges of PUBLIC", `${ADP} ALL ON TABLES TO PUBLIC;`],
    [
      "default privileges revoked only in part",
      `${ADP} SELECT, INSERT ON TABLES TO simetra_user;\nREVOKE SELECT ${ON} FROM simetra_user;`,
    ],
    [
      "default privileges revoked from another role",
      `${ADP} SELECT ON TABLES TO simetra_user;\nREVOKE ALL ${ON} FROM simetra_anon;`,
    ],
    [
      "default privileges that lose only the grant option",
      `${ADP} SELECT ON TABLES TO simetra_user;\nREVOKE GRANT OPTION FOR SELECT ${ON} FROM simetra_user;`,
    ],
    [
      "default privileges revoked only on a column",
      `${ADP} SELECT ON TABLES TO simetra_user;\nREVOKE SELECT (id) ${ON} FROM simetra_user;`,
    ],
  ])("is refused: %s", async (_, sql) => {
    const own = (await found(sql)).filter((d) => d.code === CODE)
    expect(own).toMatchObject([
      {
        code: CODE,
        severity: "error",
        file: FILE,
        pointer: "/rowLevelSecurity",
      },
    ])
  })

  it.each([
    ["no privileges", "GRANT USAGE ON SCHEMA public TO simetra_user;"],
    ["an external role only", `GRANT SELECT ${ON} TO app_writer;`],
    [
      "default privileges revoked by name",
      `${ADP} SELECT, INSERT ON TABLES TO simetra_user;\nREVOKE SELECT, INSERT ${ON} FROM simetra_user;`,
    ],
    [
      "default privileges of another schema",
      "ALTER DEFAULT PRIVILEGES IN SCHEMA other GRANT SELECT ON TABLES TO simetra_user;",
    ],
    [
      "default privileges on sequences",
      `${ADP} SELECT ON SEQUENCES TO simetra_user;`,
    ],
  ])("is accepted: %s", async (_, sql) => {
    expect((await found(sql)).map((d) => d.code)).not.toContain(CODE)
  })

  const fix = (to: string) =>
    `BEGIN; ALTER TABLE public.legacy ENABLE ROW LEVEL SECURITY; CREATE POLICY legacy_access ON public.legacy AS PERMISSIVE FOR ALL TO ${to} USING (true) WITH CHECK (true); COMMIT;`

  it("the transaction of the message names everyone with access", async () => {
    const [refused] = await found(
      `GRANT SELECT, INSERT ${ON} TO simetra_user, app_writer;\n`
    )
    expect(refused!.hint).toContain(` ${fix("app_writer, simetra_user")} `)
    // Відкликання зовнішньої ролі не чіпає: агент через неї не ходить
    expect(refused!.hint).toContain(
      " REVOKE ALL ON TABLE public.legacy FROM simetra_user; "
    )
  })

  it("PUBLIC stays a keyword in the transaction of the message", async () => {
    const [refused] = await found(`GRANT SELECT ${ON} TO PUBLIC, simetra_user;`)
    expect(refused!.params).toMatchObject({
      fix: fix("PUBLIC"),
      revoke: "REVOKE ALL ON TABLE public.legacy FROM PUBLIC, simetra_user;",
    })
  })
})

describe("publicReadConditions (Р-D1-3)", () => {
  it("gives the same logical row literals for a header and its section; only the render differs", () => {
    const header = contract({
      publicRead: ["anonymous", "user"],
      published: PUBLISHED,
    })
    const section = contract({
      table: { schema: "public", name: "item_lines" },
      publicRead: ["anonymous", "user"],
      published: SECTION_PUBLISHED,
    })
    expect(publicReadConditions(header, true)).toEqual(ROW_LITERALS)
    expect(publicReadConditions(section, true)).toEqual(
      publicReadConditions(header, true)
    )
    expect(
      renderConditions(publicReadConditions(header, true), header.published)
    ).toBe(PUBLISHED_ROW)
    expect(
      renderConditions(
        publicReadConditions(section, true),
        section.published,
        "r"
      )
    ).toBe("r.head_published AND NOT r.head_deletion_mark")
  })

  it("authenticated with a session user adds validUser; the string form keeps its condition", () => {
    const user = (published?: typeof PUBLISHED) =>
      contract({ publicRead: ["user"], ...(published ? { published } : {}) })
    expect(publicReadConditions(user(PUBLISHED), true)).toEqual([
      ...ROW_LITERALS,
      { kind: "validUser" },
    ])
    // Без функції користувача дійсність судити нічим, як і в рядковій формі.
    expect(publicReadConditions(user(PUBLISHED), false)).toEqual(ROW_LITERALS)
    expect(publicReadConditions(user(), true)).toEqual([{ kind: "validUser" }])
    expect(
      publicReadConditions(
        contract({ publicRead: ["anonymous", "user"] }),
        true
      )
    ).toEqual([])
    expect(renderConditions([], undefined)).toBe("true")
    expect(renderConditions([{ kind: "validUser" }], undefined)).toBe(
      VALID_USER
    )
  })

  it("never opens a closed table and never renders a row literal without columns", () => {
    // Порожній масив — `true`: таблиця без `publicRead` відкрилась би кожному.
    expect(() =>
      publicReadConditions(contract({ published: PUBLISHED }), true)
    ).toThrow(/internal/)
    expect(() => renderConditions(ROW_LITERALS, undefined)).toThrow(/internal/)
  })

  it.each<[string, AccessContract, boolean]>([
    ["the string form", contract({ publicRead: ["user"] }), true],
    [
      "the conditional form",
      contract({ publicRead: ["user"], published: PUBLISHED }),
      false,
    ],
    ["no publicRead", contract(), false],
  ])("opensEveryRow: %s", (_, access, expected) => {
    expect(opensEveryRow(access)).toBe(expected)
  })
})

describe("readBoundaries", () => {
  it.each<[string, AccessContract, boolean, string[]]>([
    [
      "a scoped table without publicRead",
      contract({ scope: ORG_SCOPE }),
      true,
      ["tenant"],
    ],
    [
      "a scoped table with publicRead",
      contract({ scope: ORG_SCOPE, publicRead: ["user"] }),
      true,
      [],
    ],
    [
      "a scoped table with conditional publicRead",
      contract({
        scope: ORG_SCOPE,
        publicRead: ["user"],
        published: PUBLISHED,
      }),
      true,
      ["tenant"],
    ],
    ["an unscoped table", contract(), true, []],
    ["Users with visible users", contract({ users: true }), true, ["users"]],
    ["Users without visible users", contract({ users: true }), false, []],
    ["only own extents", contract({ ownOnly: true }), true, ["own"]],
  ])("%s", (_, access, visibleUsers, expected) => {
    expect(readBoundaries(access, visibleUsers)).toEqual(expected)
  })
})

describe("buildAccessUnits", () => {
  it("user readers: revoke from PUBLIC and every API role, select to simetra_user and the command role", () => {
    expect(tableGrants(ITEM, ["user", "command"]).sort()).toEqual(
      [
        "REVOKE ALL ON TABLE public.item FROM PUBLIC;",
        "REVOKE ALL ON TABLE public.item FROM simetra_anon;",
        "REVOKE ALL ON TABLE public.item FROM simetra_user;",
        "GRANT SELECT ON TABLE public.item TO simetra_user;",
        "GRANT SELECT ON TABLE public.item TO simetra_command;",
      ].sort()
    )
  })

  it("anonymous readers keep the revoke from simetra_anon before the grant", () => {
    // Типові привілеї бази могли дати `simetra_anon` більше, зокрема TRUNCATE:
    // грант SELECT сам по собі решти не відкликав би.
    const grants = tableGrants(ITEM, ["user", "anonymous", "command"])
    expect(grants).toContain(
      "REVOKE ALL ON TABLE public.item FROM simetra_anon;"
    )
    expect(grants).toContain(
      "GRANT SELECT ON TABLE public.item TO simetra_anon;"
    )
    expect(grants).toContain(
      "GRANT SELECT ON TABLE public.item TO simetra_user;"
    )
    expect(grants.filter((g) => g.startsWith("GRANT"))).toHaveLength(3)
  })

  it("a column list replaces the table read of every reader but the command role", () => {
    const command = { insert: ["title"], update: ["title"], delete: true }
    const readers = ["user", "anonymous", "command"] as const
    const wide = tableGrants(ITEM, readers, command, ["id"])
    const narrow = tableGrants(ITEM, readers, command, ["id"], ["id", "Title"])
    // Ключ заміни — місце в переліку, тож міняються лише два рядки
    expect(narrow).toHaveLength(wide.length)
    expect(narrow.filter((sql, i) => sql !== wide[i])).toEqual([
      'GRANT SELECT (id, "Title") ON TABLE public.item TO simetra_user;',
      'GRANT SELECT (id, "Title") ON TABLE public.item TO simetra_anon;',
    ])
    expect(narrow).toContain(
      "GRANT SELECT ON TABLE public.item TO simetra_command;"
    )
    expect(narrow).toContain(
      "GRANT SELECT (id) ON TABLE public.item TO simetra_anon;"
    )
  })

  it("scoped table gets restrictive scope policies for every command", async () => {
    // межа тенанта — `RESTRICTIVE` (`docs/architecture/rights.md`
    // «Політики читання»), тож жодна `PERMISSIVE`-політика прав її не розширює;
    // `simetra_anon` її не отримує.
    expect(policySql(await units([contract({ scope: ORG_SCOPE })]))).toEqual([
      `CREATE POLICY item_scope_delete ON public.item AS RESTRICTIVE FOR DELETE ${BOUNDED} USING (${ORG_BOUNDARY});`,
      `CREATE POLICY item_scope_insert ON public.item AS RESTRICTIVE FOR INSERT ${BOUNDED} WITH CHECK (${ORG_BOUNDARY});`,
      `CREATE POLICY item_scope_read ON public.item AS RESTRICTIVE FOR SELECT ${BOUNDED} USING (${ORG_BOUNDARY});`,
      `CREATE POLICY item_scope_update ON public.item AS RESTRICTIVE FOR UPDATE ${BOUNDED} USING (${ORG_BOUNDARY}) WITH CHECK (${ORG_BOUNDARY});`,
    ])
  })

  it("the scope root has no scope insert policy", async () => {
    // Скоуп нового кореня — його власний `id`: межу нового тенанта дасть
    // право створення кореня (П4), а не множина моїх скоупів
    // (`docs/architecture/rights.md` «Політики запису й ядро команди»).
    const model = await compiled({
      "project.meta.json": scopedProject(),
      "catalogs/Organization/Organization.meta.json": organization({
        tabularSections: [lines("organization_lines")],
      }),
    })
    expect([...policiesOf(model, "organization").keys()].sort()).toEqual([
      "organization_scope_delete",
      "organization_scope_read",
      "organization_scope_update",
    ])
    expect([...policiesOf(model, "organization_lines").keys()].sort()).toEqual([
      "organization_lines_scope_delete",
      "organization_lines_scope_insert",
      "organization_lines_scope_read",
      "organization_lines_scope_update",
    ])
  })

  it("public read for anonymous and user opens all rows to both roles", async () => {
    const result = await units([
      contract({ publicRead: ["anonymous", "user"] }),
    ])
    expect(policySql(result)).toEqual([
      "CREATE POLICY item_public_read ON public.item AS PERMISSIVE FOR SELECT TO simetra_anon, simetra_command, simetra_user USING (true);",
    ])
    expect(result.map((u) => u.sql)).toContain(
      "GRANT SELECT ON TABLE public.item TO simetra_anon;"
    )
  })

  it("public read for the user without a session user layer opens all rows", async () => {
    // Без «Користувачів» і джерела членства `current_user_id()` немає, і
    // дійсність користувача судити нічим (#318).
    expect(
      policySql(await units([contract({ publicRead: ["user"] })]))
    ).toEqual([
      "CREATE POLICY item_public_read ON public.item AS PERMISSIVE FOR SELECT TO simetra_command, simetra_user USING (true);",
    ])
  })

  it("public read for the user with only a membership source checks the session user", async () => {
    // Друга гілка `hasSessionUser`: без «Користувачів» `current_user_id()` дає
    // прийняте джерело членства (`sub` і є id користувача), тож умова та сама.
    const source = (await compile(adoptedSourcesDomain())).model!.contracts
      .membershipSources[0]!
    expect(
      policySql(
        await units([contract({ publicRead: ["user"] })], {
          ...NO_RIGHTS,
          membershipSources: [source],
        })
      )
    ).toEqual([
      "CREATE POLICY item_public_read ON public.item AS PERMISSIVE FOR SELECT TO simetra_command, simetra_user USING ((SELECT simetra.current_user_id()) IS NOT NULL);",
    ])
  })

  it("unscoped table without public read has grants only", async () => {
    const result = await units([contract()])
    expect(result.filter((u) => u.class === "policy")).toEqual([])
    expect(result.every((u) => u.class === "grant")).toBe(true)
    expect(result.map((u) => u.sql).sort()).toEqual(
      tableGrants(ITEM, ["user", "command"]).sort()
    )
  })

  it("units are generated, owned by the object and never grant on a schema", async () => {
    const result = await units([
      contract({ scope: ORG_SCOPE, publicRead: ["anonymous", "user"] }),
    ])
    for (const unit of result) {
      expect(unit.generator).toBe("access")
      expect(unit.ownerObjectId).toBe(contract().objectId)
      expect(unit.module).toBe("app")
      expect(unit.file).toBeUndefined()
      const grant = (unit.tree as { GrantStmt?: { objtype?: string } })
        .GrantStmt
      expect(grant?.objtype ?? "OBJECT_TABLE").toBe("OBJECT_TABLE")
    }
  })

  it("quotes names that need it", async () => {
    const table = { schema: "App", name: "select" }
    const result = await units([
      contract({
        table,
        scope: { ...ORG_SCOPE, carrier: "Org" },
      }),
    ])
    expect(result.map((u) => u.sql)).toContain(
      'GRANT SELECT ON TABLE "App"."select" TO simetra_user;'
    )
    const read = result.find((u) => u.name === "select_scope_read")!.sql
    expect(read).toContain('ON "App"."select" AS RESTRICTIVE')
    expect(read).toContain('USING ("Org" = ANY')
  })

  it("policy names stay within 63 bytes and never collide", async () => {
    // довгі контейнер, вимір і колонка носія разом — мітка понад 40 байтів стає
    // префіксом із хешем, тож імена однієї таблиці не збігаються навіть тоді,
    // коли від імені таблиці нічого не лишилось.
    const table = { schema: "public", name: "t".repeat(60) }
    const names = accessPolicyNames(table)
    const container = "c".repeat(60)
    const column = "k".repeat(63)
    const dimension = "d".repeat(63)
    const labels = [
      "any",
      "own",
      `own_${column}`,
      `own_${"k".repeat(62)}x`,
      dimension,
      `in_${container}_any`,
      `in_${container}_own`,
      `in_${container}_own_${column}`,
      `in_${container}_own_${"k".repeat(62)}x`,
      `in_${container}_${dimension}`,
    ]
    const dmls: Dml[] = ["insert", "update", "delete"]
    const all = [
      names.scopeRead,
      names.scopeInsert,
      names.scopeUpdate,
      names.scopeDelete,
      names.publicRead,
      names.commandInsert,
      names.commandUpdate,
      names.commandDelete,
      ...labels.map((label) => names.rights(label)),
      // мітка запису — `<dml>_<родина>_<мітка>` з тією самою межею.
      ...dmls.flatMap((dml) =>
        (["root", "rest"] as const).flatMap((family) =>
          labels.map((label) => names.write(dml, family, label))
        )
      ),
    ]
    for (const name of all) {
      expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(63)
    }
    expect(new Set(all).size).toBe(all.length)
    // Довга мітка — її перші 31 байт, `_` і 8 hex-знаків sha256 повної мітки.
    const long = `read_in_${container}_any`
    const hashed = `${long.slice(0, 31)}_${(await sha256Hex(long)).slice(0, 8)}`
    expect(hashed).toHaveLength(40)
    expect(names.rights(`in_${container}_any`)).toBe(
      `${"t".repeat(22)}_${hashed}`
    )
    const longWrite = `update_root_in_${container}_own`
    expect(names.write("update", "root", `in_${container}_own`)).toBe(
      `${"t".repeat(22)}_${longWrite.slice(0, 31)}_${(await sha256Hex(longWrite)).slice(0, 8)}`
    )
    expect(names.write("insert", "rest", "any")).toBe(
      makeObjectName(table.name, undefined, "insert_rest_any")
    )
    expect(names.commandUpdate).toBe(
      makeObjectName(table.name, undefined, "command_update")
    )
    // Коротка мітка лишається як є.
    expect(names.rights("in_project_any")).toBe(
      makeObjectName(table.name, undefined, "read_in_project_any")
    )
    const result = await units([
      contract({ table, scope: ORG_SCOPE, publicRead: ["user"] }),
    ])
    expect(
      result
        .filter((u) => u.class === "policy")
        .map((u) => u.name)
        .sort()
    ).toEqual(
      [
        names.publicRead,
        names.scopeInsert,
        names.scopeUpdate,
        names.scopeDelete,
      ].sort()
    )
  })

  it("the synchronous sha256 matches Web Crypto", async () => {
    for (const text of [
      "",
      "abc",
      "a".repeat(55),
      "a".repeat(56),
      "a".repeat(64),
      "a".repeat(200),
      "read_in_контейнер_own",
    ]) {
      expect(sha256HexSync(text)).toBe(await sha256Hex(text))
    }
  })
})

describe("conditional publicRead policies (Р-D1-4)", () => {
  it("public_read takes the builder, scope_read lets a published row past the tenant boundary, the write boundaries stay", async () => {
    expect(
      policySql(
        await units([
          contract({
            scope: ORG_SCOPE,
            publicRead: ["anonymous", "user"],
            published: PUBLISHED,
          }),
        ])
      )
    ).toEqual([
      `CREATE POLICY item_public_read ON public.item AS PERMISSIVE FOR SELECT TO simetra_anon, simetra_command, simetra_user USING (${PUBLISHED_ROW});`,
      `CREATE POLICY item_scope_delete ON public.item AS RESTRICTIVE FOR DELETE ${BOUNDED} USING (${ORG_BOUNDARY});`,
      `CREATE POLICY item_scope_insert ON public.item AS RESTRICTIVE FOR INSERT ${BOUNDED} WITH CHECK (${ORG_BOUNDARY});`,
      `CREATE POLICY item_scope_read ON public.item AS RESTRICTIVE FOR SELECT ${BOUNDED} USING ((${PUBLISHED_ROW}) OR (${ORG_BOUNDARY}));`,
      `CREATE POLICY item_scope_update ON public.item AS RESTRICTIVE FOR UPDATE ${BOUNDED} USING (${ORG_BOUNDARY}) WITH CHECK (${ORG_BOUNDARY});`,
    ])
  })

  it("the left disjunct of scope_read is the render of the builder's row literals, nothing narrower (Р-D1-16)", async () => {
    // Для користувача, чий `<t>_read_*` істинний на чужому тенанті, лівий
    // диз'юнкт — єдине, що відрізняє опублікований рядок від чернетки; DB-
    // свідка немає (складений зовнішній ключ тримає контейнер у тенанті
    // рядка), тож межу тримає цей тест.
    const published = contract({
      scope: ORG_SCOPE,
      publicRead: ["user"],
      published: PUBLISHED,
    })
    const left = renderConditions(
      publicReadConditions(published, true).filter(
        (c) => c.kind === "rowLiteral"
      ),
      published.published
    )
    expect(left).toContain("deletion_mark")
    expect(policySql(await units([published]))).toContain(
      `CREATE POLICY item_scope_read ON public.item AS RESTRICTIVE FOR SELECT ${BOUNDED} USING ((${left}) OR (${ORG_BOUNDARY}));`
    )
  })

  it("authenticated: the session user condition is in public_read only, the left disjunct is the row literals", async () => {
    const source = (await compile(adoptedSourcesDomain())).model!.contracts
      .membershipSources[0]!
    const sql = policySql(
      await units(
        [
          contract({
            scope: ORG_SCOPE,
            publicRead: ["user"],
            published: PUBLISHED,
          }),
        ],
        { ...NO_RIGHTS, membershipSources: [source] }
      )
    )
    expect(sql).toContain(
      `CREATE POLICY item_public_read ON public.item AS PERMISSIVE FOR SELECT TO simetra_command, simetra_user USING (${PUBLISHED_ROW} AND ${VALID_USER});`
    )
    expect(sql).toContain(
      `CREATE POLICY item_scope_read ON public.item AS RESTRICTIVE FOR SELECT ${BOUNDED} USING ((${PUBLISHED_ROW}) OR (${ORG_BOUNDARY}));`
    )
  })

  it("the rights read policies come back, and a section renders its own columns", async () => {
    // Р-D1-4: `<t>_read_*` повертаються незмінними — чернетку читають за
    // правами; ТЧ — той самий будівник над своїми колонками-копіями.
    const domain = (await compile(policyDomain())).model!
    const conditional = domain.contracts.access.map((a) =>
      a.table.name === "task"
        ? { ...a, publicRead: ["user" as const], published: PUBLISHED }
        : a.table.name === CHECKLIST_TABLE
          ? {
              ...a,
              publicRead: ["user" as const],
              published: SECTION_PUBLISHED,
            }
          : a
    )
    const rebuilt = buildAccessUnits(
      conditional,
      domain.contracts,
      domain.physical,
      domain.project.name,
      await loadSqlParser()
    )
    const policiesIn = (units: readonly SqlUnit[], table: string) =>
      policiesOf({ ...domain, sqlUnits: [...units] }, table)
    for (const [table, published] of [
      ["task", PUBLISHED_ROW],
      [CHECKLIST_TABLE, "head_published AND NOT head_deletion_mark"],
    ] as const) {
      const before = policiesOf(domain, table)
      const after = policiesIn(rebuilt, table)
      const reads = (policies: Map<string, string>) =>
        [...policies].filter(([name]) => name.startsWith(`${table}_read_`))
      expect(reads(before).length).toBeGreaterThan(0)
      expect(reads(after)).toEqual(reads(before))
      const access = conditional.find((a) => a.table.name === table)!
      const boundary = tenantBoundary(access.scope!)
      expect(after.get(`${table}_scope_read`)).toBe(
        before
          .get(`${table}_scope_read`)!
          .replace(
            `USING (${boundary})`,
            `USING ((${published}) OR (${boundary}))`
          )
      )
      expect(after.get(`${table}_public_read`)).toContain(
        `USING (${published} AND ${VALID_USER});`
      )
      // Межі запису й політики запису — ті самі.
      for (const [name, sql] of before) {
        if (name.startsWith(`${table}_read_`) || name === `${table}_scope_read`)
          continue
        expect(after.get(name), name).toBe(sql)
      }
    }
  })
})

describe("rights read and users visibility policies", () => {
  let domain: CompiledModel
  beforeAll(async () => {
    const result = await compile(policyDomain())
    expectClean(result)
    domain = result.model!
  })

  it("scoped tables of the policy domain keep their restrictive boundary", () => {
    for (const table of [
      "task",
      CHECKLIST_TABLE,
      COMMENT_TABLE,
      ATTACHMENTS_TABLE,
      ...Object.values(HOURS_TABLES),
    ]) {
      const policies = policiesOf(domain, table)
      expect(policies.get(`${table}_scope_read`)).toContain(
        "AS RESTRICTIVE FOR SELECT"
      )
      expect(policies.has(`${table}_scope_insert`)).toBe(true)
      expect(policies.has(`${table}_read`)).toBe(false)
    }
  })

  it("users are bounded by the visible users set in a project with membership", async () => {
    const visible = "ANY (ARRAY(SELECT simetra.rights_visible_users()))"
    expect(policiesOf(domain, "users").get("users_scope_read")).toBe(
      `CREATE POLICY users_scope_read ON public.users AS RESTRICTIVE FOR SELECT ${BOUNDED} USING (id = ${visible});`
    )
    expect(
      policiesOf(domain, "users_devices").get("users_devices_scope_read")
    ).toBe(
      `CREATE POLICY users_devices_scope_read ON public.users_devices AS RESTRICTIVE FOR SELECT ${BOUNDED} USING (parent_id = ${visible});`
    )
    // Без членства (однотенантний проєкт) і без ролей — ні межі, ні функції.
    for (const files of [singleTenantRights(), rightsFiles()]) {
      const result = await compile(files)
      expectClean(result, { allow: ["rights.scope-kind-unread"] })
      const model = result.model!
      expect(policiesOf(model, "users").has("users_scope_read")).toBe(false)
      expect(
        model.sqlUnits.some(
          (u) => u.name === RIGHTS_FUNCTIONS.visibleUsers.name
        )
      ).toBe(false)
    }
  })

  it("rights read policies come from the predicate builder", () => {
    // Кожна політика прав — рівно предикат будівника умов (`rightsPredicates`)
    // (`docs/architecture/rights.md` «Суть»): власних форм умов тут немає.
    const expected = new Map<string, string>()
    for (const access of domain.contracts.access) {
      if (access.rights === undefined || access.publicRead.length > 0) continue
      const contract = tableRights(domain.contracts.rights).find(
        (c) => c.objectId === access.rights!.objectId
      )!
      const table = objectTable(
        domain.physical.tables.find(
          (t) =>
            t.schema === access.table.schema && t.name === access.table.name
        )!
      )
      for (const predicate of rightsPredicates(
        contract,
        "read",
        table,
        mainTableOf(domain.physical, contract.objectId)!,
        "select"
      )) {
        const using = predicate.conditions
          .map((c) => renderCondition(c))
          .join(" AND ")
        expected.set(
          `${table.name}:${using}`,
          `ON ${table.schema}.${table.name} AS PERMISSIVE FOR SELECT ${BOUNDED} USING (${using});`
        )
      }
    }
    const actual = domain.sqlUnits.filter(
      (u) =>
        u.generator === "access" &&
        u.class === "policy" &&
        /_read_/.test(u.name)
    )
    expect(actual).toHaveLength(expected.size)
    for (const unit of actual) {
      const table = (
        unit.tree as { CreatePolicyStmt: { table: { relname: string } } }
      ).CreatePolicyStmt.table.relname
      const using = unit.sql.slice(unit.sql.indexOf("USING (") + 7, -2)
      expect(unit.sql).toBe(
        `CREATE POLICY ${unit.name} ${expected.get(`${table}:${using}`)!}`
      )
    }
    // Предмет тесту — читання: політики запису перевіряють тести запису.
    expect(
      [...policiesOf(domain, "task").keys()]
        .filter((name) => /_(read|scope)_/.test(name))
        .sort()
    ).toEqual([
      "task_read_any",
      "task_read_in_project_any",
      "task_read_in_project_own",
      "task_read_in_project_region",
      "task_read_own",
      "task_read_region",
      "task_scope_delete",
      "task_scope_insert",
      "task_scope_read",
      "task_scope_update",
    ])
  })

  it("several ownership carriers are told apart by the carrier column", async () => {
    // без суфікса колонки носія обидві власні політики мали б одне ім'я — дубль
    // ідентичності без діагностики.
    const result = await compile(
      policyDomain({ [TASK_FILE]: { ownership: ["assignee", "createdBy"] } })
    )
    expectClean(result)
    const model = result.model!
    expect(
      [...policiesOf(model, "task").keys()]
        .filter((name) => name.includes("_read_"))
        .sort()
    ).toEqual([
      "task_read_any",
      "task_read_in_project_any",
      "task_read_in_project_own_assignee_id",
      "task_read_in_project_own_created_by_id",
      "task_read_in_project_region",
      "task_read_own_assignee_id",
      "task_read_own_created_by_id",
      "task_read_region",
    ])
    const identities = model.sqlUnits.map((u) => u.identity)
    expect(new Set(identities).size).toBe(identities.length)
  })

  const members = `ANY (ARRAY(SELECT simetra.rights_my_members('${ORG_KIND_ID}'::uuid)))`
  const own = (label: string) =>
    `org_id = ANY (ARRAY(SELECT simetra.rights_own('read', '${label}')))`
  const anyOf = (label: string) =>
    `org_id = ANY (ARRAY(SELECT simetra.rights_any('read', '${label}')))`
  const region = `'${REGION_DIMENSION_ID}'::uuid`

  it.each<[string, string, string]>([
    // ТЧ — копії носіїв власника й власна колонка скоупу
    // (`docs/architecture/rights.md` «Копії носіїв»).
    [
      `${CHECKLIST_TABLE}_read_own`,
      CHECKLIST_TABLE,
      `assignee_id = ${members} AND ${own("task")}`,
    ],
    [
      `${CHECKLIST_TABLE}_read_region`,
      CHECKLIST_TABLE,
      `region_id = ANY (ARRAY(SELECT simetra.rights_dimension_values(${region}))) AND org_id = ANY (ARRAY(SELECT simetra.rights_dim('read', 'task', ${region})))`,
    ],
    [
      `${CHECKLIST_TABLE}_read_in_project_any`,
      CHECKLIST_TABLE,
      "project_id = ANY (ARRAY(SELECT simetra.rights_container('read', 'task', 'any', NULL)))",
    ],
    // Носій шляху — його копія в основній таблиці й у ТЧ.
    [
      `${COMMENT_TABLE}_read_own`,
      COMMENT_TABLE,
      `task_id_assignee_id = ${members} AND ${own("task_comment")}`,
    ],
    [
      `${ATTACHMENTS_TABLE}_read_own`,
      ATTACHMENTS_TABLE,
      `task_id_assignee_id = ${members} AND ${own("task_comment")}`,
    ],
    // Носій-ключ копії не має: рядок ТЧ «Користувачів» — за `parent_id`.
    [
      "users_devices_read_own",
      "users_devices",
      "parent_id = (SELECT simetra.current_user_id()) AND (SELECT simetra.has_right('read', 'users', 'own', NULL))",
    ],
    // Похідна таблиця регістра — власна колонка скоупу й колонка виміру.
    [
      `${HOURS_TABLES.totals}_read_any`,
      HOURS_TABLES.totals,
      anyOf(HOURS_TABLES.movements),
    ],
    [
      `${HOURS_TABLES.totals}_read_region`,
      HOURS_TABLES.totals,
      `region_id = ANY (ARRAY(SELECT simetra.rights_dimension_values(${region}))) AND org_id = ANY (ARRAY(SELECT simetra.rights_dim('read', '${HOURS_TABLES.movements}', ${region})))`,
    ],
  ])("%s", (name, table, using) => {
    expect(policiesOf(domain, table).get(name)).toBe(
      `CREATE POLICY ${name} ON public.${table} AS PERMISSIVE FOR SELECT ${BOUNDED} USING (${using});`
    )
  })

  // Спека прав контейнера §1: неявне читання — лише основна таблиця
  // контейнера, скоупленого чи ні; ТЧ контейнера й не-контейнери його не мають.
  it("only the main table of a rights container reads as container", async () => {
    const held = (label: string) =>
      `id = ANY (ARRAY(SELECT (simetra.rights_container_held('${label}')).container))`
    const result = await compile(
      policyDomain({
        [PROJECT_CATALOG_FILE]: {
          tabularSections: [
            {
              id: uuid(6981),
              name: "milestones",
              physicalName: "project_milestones",
              attributes: [
                {
                  id: uuid(6982),
                  name: "title",
                  physicalName: "title",
                  type: "String",
                  length: 200,
                },
              ],
            },
          ],
        },
      })
    )
    expectClean(result)
    const asContainer = (model: CompiledModel) =>
      model.sqlUnits
        .filter((u) => u.class === "policy" && u.name.endsWith("as_container"))
        .map((u) => u.sql)
    expect(asContainer(result.model!)).toEqual([
      `CREATE POLICY project_read_as_container ON public.project AS PERMISSIVE FOR SELECT ${BOUNDED} USING (${held("project")});`,
    ])
    // Контроль: ТЧ контейнера є й має політики читання прав.
    expect(
      [...policiesOf(result.model!, "project_milestones").keys()].some((n) =>
        n.includes("_read_")
      )
    ).toBe(true)
    const single = await compile(singleTenantRights())
    expectClean(single, { allow: ["rights.scope-kind-unread"] })
    expect(asContainer(single.model!)).toEqual([
      `CREATE POLICY project_read_as_container ON public.project AS PERMISSIVE FOR SELECT ${BOUNDED} USING (${held("project")});`,
    ])
  })

  it("a register has neither own nor container read policies", () => {
    for (const table of Object.values(HOURS_TABLES)) {
      expect(
        [...policiesOf(domain, table).keys()]
          .filter((name) => name.includes("_read_"))
          .sort()
      ).toEqual([`${table}_read_any`, `${table}_read_region`])
    }
  })

  it("public read keeps write scope policies and has no rights read", async () => {
    // `publicRead` свідомо відкриває всі рядки на читання
    // (`docs/architecture/rights.md` «Політики читання»), а межа запису від
    // форми прав не залежить.
    const result = await compile(
      policyDomain({ [TASK_FILE]: { publicRead: "authenticated" } })
    )
    expectClean(result)
    for (const table of ["task", CHECKLIST_TABLE]) {
      // Предмет тесту — читання й межі: політики запису перевіряють тести запису.
      expect(
        [...policiesOf(result.model!, table).keys()]
          .filter((name) => /_(read|scope)_|_public_read$/.test(name))
          .sort()
      ).toEqual([
        `${table}_public_read`,
        `${table}_scope_delete`,
        `${table}_scope_insert`,
        `${table}_scope_update`,
      ])
    }
  })

  it("no rights read policies without roles", async () => {
    const result = await compile(rightsFiles())
    expectClean(result, { allow: ["rights.scope-kind-unread"] })
    const names = result
      .model!.sqlUnits.filter(
        (u) => u.generator === "access" && u.class === "policy"
      )
      .map((u) => u.name)
    expect(names.length).toBeGreaterThan(0)
    for (const name of names) {
      expect(name).toMatch(/_scope_(read|insert|update|delete)$/)
    }
  })

  it("rights read policies follow the rights functions without users", async () => {
    // ролі й прийняте джерело членства без «Користувачів» —
    // поточного користувача дає `sub` (спека користувачів §7), тож функції прав є, а з ними
    // й політики, що їх кличуть; межа тенанта лишається. Без функцій прав
    // політик немає — це тримає таблиця предикатів (rights-functions).
    // Довідники прав `org` лишаються: рівень скоупу з ролями джерелом не
    // покрито (`docs/architecture/rights.md` «Джерела членства й призначень»).
    const result = await compile(
      withRoles(
        adoptedMembership(),
        {
          [PROJECT_FILE]: {
            membershipSources: [membersSource()],
            assignmentSources: [
              grantsSource(),
              globalGrantsSource({
                table: { kind: "CustomTable", name: "GlobalGrant" },
              }),
            ],
          },
          [GRANT_FILE]: grantTable(),
          [GLOBAL_GRANT_FILE]: globalGrantTable(),
          [TASK_FILE]: { trackAuthor: false },
          [SET_FILE("TaskReaders")]: {
            grants: [grant(objects(["Document", "Task"]), ["read"], "any")],
          },
        },
        without(USERS_FILE, GLOBAL_ROLES_FILE, GLOBAL_ASSIGNMENTS_FILE)
      )
    )
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const model = result.model!
    expect(model.contracts.roles).not.toEqual([])
    const names = model.sqlUnits
      .filter((u) => u.generator === "access" && u.class === "policy")
      .map((u) => u.name)
    expect(names).toContain("task_scope_read")
    expect(names).toContain("task_read_any")
  })

  it("policy identities of the policy domain are unique", () => {
    const identities = domain.sqlUnits
      .filter((u) => u.class === "policy")
      .map((u) => u.identity)
    expect(new Set(identities).size).toBe(identities.length)
  })
})

describe("rights write policies", () => {
  let domain: CompiledModel
  beforeAll(async () => {
    const result = await compile(policyDomain(writeRoles(), writableRegister()))
    expectClean(result)
    domain = result.model!
  })

  const DMLS: Dml[] = ["insert", "update", "delete"]
  const COMMAND = "TO simetra_command"
  const context = "(SELECT simetra.command_action()) IS NOT NULL"
  const rootOf = (label: string) => `(SELECT simetra.command_root('${label}'))`
  const WRITE = /_(insert|update|delete)_(root|rest)_/

  /**
   * Мітка політики за обсягом предиката: домен має один носій кожної форми,
   * крім власності кореня з двома власниками — там мітку розрізняє носій.
   */
  function labelOf(
    predicate: RightsPredicate,
    contract: TableRightsContract
  ): string {
    const inner = (extent: RightsPredicate["extent"]): string => {
      if (extent === "own" && contract.ownership.length > 1) {
        return `own_${predicate.carrier!}`
      }
      if (extent === "any" || extent === "own" || extent === "as_container")
        return extent
      if ("dimensionId" in extent) return "region"
      return `in_project_${inner(extent.inner)}`
    }
    return inner(predicate.extent)
  }

  function clauses(dml: Dml, condition: string): string {
    if (dml === "insert") return `WITH CHECK (${condition})`
    if (dml === "delete") return `USING (${condition})`
    return `USING (${condition}) WITH CHECK (${condition})`
  }

  /**
   * Очікувані політики запису таблиці (`docs/architecture/rights.md`
   * «Політики запису й ядро команди»): кореневий рядок — предикати дії
   * контексту з умовою родини, решта — предикати природної дії за DML. Кожна
   * умова — з будівника умов (`rightsPredicates`).
   */
  function expectedWrites(
    model: CompiledModel,
    tableName: string,
    root: { key: string; label: string } | undefined,
    rest: Partial<Record<Dml, string>>
  ): Map<string, string> {
    const table = objectTable(
      model.physical.tables.find((t) => t.name === tableName)!
    )
    const contract = tableRights(model.contracts.rights).find(
      (c) => c.objectId === table.origin.objectId
    )!
    const main = mainTableOf(model.physical, contract.objectId)!
    const expected = new Map<string, string>()
    const add = (
      dml: Dml,
      family: "root" | "rest",
      action: string | typeof COMMAND_ACTION,
      prefix: string[]
    ) => {
      for (const predicate of rightsPredicates(
        contract,
        action,
        table,
        main,
        dml
      )) {
        const name = `${tableName}_${dml}_${family}_${labelOf(predicate, contract)}`
        const condition = [
          ...prefix,
          ...predicate.conditions.map((c) => renderCondition(c)),
        ].join(" AND ")
        expected.set(
          name,
          `CREATE POLICY ${name} ON ${table.schema}.${tableName} AS PERMISSIVE FOR ${dml.toUpperCase()} ${COMMAND} ${clauses(dml, condition)};`
        )
      }
    }
    for (const dml of DMLS) {
      if (root !== undefined) {
        add(dml, "root", COMMAND_ACTION, [
          `${root.key} = ${rootOf(root.label)}`,
        ])
      }
      const action = rest[dml]
      if (action !== undefined) {
        add(
          dml,
          "rest",
          action,
          root === undefined
            ? []
            : [`${root.key} IS DISTINCT FROM ${rootOf(root.label)}`]
        )
      }
    }
    return expected
  }

  const writesOf = (model: CompiledModel, table: string) =>
    new Map([...policiesOf(model, table)].filter(([name]) => WRITE.test(name)))

  /**
   * Повний набір імен політик таблиці зі скоупом: межа скоупу, читання за
   * предикатами `read`, охорона контексту й очікувані політики запису. Без
   * нього зайва політика з іменем поза шаблоном запису (скажімо, ще одна
   * `PERMISSIVE … WITH CHECK (true)`) пройшла б непоміченою.
   */
  function allPolicies(
    model: CompiledModel,
    tableName: string,
    writes: ReadonlyMap<string, string>
  ): string[] {
    const table = objectTable(
      model.physical.tables.find((t) => t.name === tableName)!
    )
    const contract = tableRights(model.contracts.rights).find(
      (c) => c.objectId === table.origin.objectId
    )!
    const main = mainTableOf(model.physical, contract.objectId)!
    const names = accessPolicyNames(table)
    return [
      names.scopeRead,
      names.scopeInsert,
      names.scopeUpdate,
      names.scopeDelete,
      ...rightsPredicates(contract, "read", table, main, "select").map((p) =>
        names.rights(labelOf(p, contract))
      ),
      names.commandInsert,
      names.commandUpdate,
      names.commandDelete,
      ...writes.keys(),
    ].sort()
  }
  const policyNames = (model: CompiledModel, table: string) =>
    [...policiesOf(model, table).keys()].sort()

  it("guards every write command with the context", () => {
    // `docs/architecture/rights.md` «Політики запису й ядро команди»: порожній
    // чи відсутній контекст — відмова й там, де кореневої родини немає
    // (регістр).
    for (const table of ["task", CHECKLIST_TABLE, REGION_NOTES_TABLE]) {
      const policies = policiesOf(domain, table)
      expect(policies.get(`${table}_command_insert`)).toBe(
        `CREATE POLICY ${table}_command_insert ON public.${table} AS RESTRICTIVE FOR INSERT ${COMMAND} WITH CHECK (${context});`
      )
      expect(policies.get(`${table}_command_update`)).toBe(
        `CREATE POLICY ${table}_command_update ON public.${table} AS RESTRICTIVE FOR UPDATE ${COMMAND} USING (${context}) WITH CHECK (${context});`
      )
      expect(policies.get(`${table}_command_delete`)).toBe(
        `CREATE POLICY ${table}_command_delete ON public.${table} AS RESTRICTIVE FOR DELETE ${COMMAND} USING (${context});`
      )
    }
  })

  it("binds the root row to the command action and the rest to the natural one", () => {
    const expected = expectedWrites(
      domain,
      "task",
      { key: "id", label: "task" },
      { insert: "create", update: "update", delete: "delete" }
    )
    // Шість обсягів домену на кожну з шести пар (DML, родина).
    expect(expected.size).toBe(36)
    expect(writesOf(domain, "task")).toEqual(expected)
    expect(policyNames(domain, "task")).toEqual(
      allPolicies(domain, "task", expected)
    )
  })

  // `docs/architecture/rights-administration.md` «Що дає `administerRights`»:
  // `administerRights` без `natural`, тож обидва системні довідники прав пишуть
  // лише кореневий рядок команди — родина «решта» дала б команді дописувати
  // чужі ролі й призначення поза її коренем
  it.each(["org_roles", "org_role_assignments"])(
    "rights catalog %s writes only the command root family",
    (table) => {
      const expected = expectedWrites(
        domain,
        table,
        { key: "id", label: table },
        {}
      )
      expect([...expected.keys()].sort()).toEqual([
        `${table}_delete_root_any`,
        `${table}_insert_root_any`,
        `${table}_update_root_any`,
      ])
      expect(writesOf(domain, table)).toEqual(expected)
      expect(policyNames(domain, table)).toEqual(
        allPolicies(domain, table, expected)
      )
    }
  )

  it("a tabular section binds to its owner", () => {
    // `docs/architecture/rights.md` «Політики запису й ядро команди»: ключ
    // родини — колонка власника з міткою власника; природна дія ТЧ на будь-який
    // DML — `update` власника.
    const expected = expectedWrites(
      domain,
      CHECKLIST_TABLE,
      { key: "parent_id", label: "task" },
      { insert: "update", update: "update", delete: "update" }
    )
    expect(writesOf(domain, CHECKLIST_TABLE)).toEqual(expected)
    expect(policyNames(domain, CHECKLIST_TABLE)).toEqual(
      allPolicies(domain, CHECKLIST_TABLE, expected)
    )
  })

  it("a register writes by its natural action without a root family", () => {
    const expected = expectedWrites(domain, REGION_NOTES_TABLE, undefined, {
      insert: "append",
      update: "write",
      delete: "write",
    })
    expect(expected.size).toBeGreaterThan(0)
    expect(writesOf(domain, REGION_NOTES_TABLE)).toEqual(expected)
    expect(policyNames(domain, REGION_NOTES_TABLE)).toEqual(
      allPolicies(domain, REGION_NOTES_TABLE, expected)
    )
    // Похідні таблиці регістра й регістр лише з `read` політик запису не мають.
    for (const table of Object.values(HOURS_TABLES)) {
      expect(
        [...policiesOf(domain, table).keys()].filter(
          (name) => WRITE.test(name) || name.includes("_command_")
        )
      ).toEqual([])
    }
  })

  it("public read opens rows to the command role too", async () => {
    // `docs/architecture/rights.md` «Політики читання»: роль команд діє від
    // імені користувача, якому рядки й так відкриті; без цього запис з `WHERE`
    // чи `RETURNING` не бачив би рядків.
    const policies = policiesOf(domain, BULLETIN_TABLE)
    expect(policies.get(`${BULLETIN_TABLE}_public_read`)).toBe(
      // `simetra_user` — лише дійсному користувачу (#318).
      `CREATE POLICY ${BULLETIN_TABLE}_public_read ON public.${BULLETIN_TABLE} AS PERMISSIVE FOR SELECT TO simetra_command, simetra_user USING ((SELECT simetra.current_user_id()) IS NOT NULL);`
    )
    for (const dml of DMLS) {
      expect(policies.has(`${BULLETIN_TABLE}_scope_${dml}`)).toBe(true)
      expect(policies.has(`${BULLETIN_TABLE}_command_${dml}`)).toBe(true)
    }
    expect(policies.has(`${BULLETIN_TABLE}_scope_read`)).toBe(false)
    expect(
      [...policies.keys()].filter((name) => name.includes("_read_"))
    ).toEqual([])
    expect(writesOf(domain, BULLETIN_TABLE)).toEqual(
      expectedWrites(
        domain,
        BULLETIN_TABLE,
        { key: "id", label: BULLETIN_TABLE },
        { insert: "create", update: "update", delete: "delete" }
      )
    )
    const anon = await compile(
      policyDomain(writeRoles(), { [BULLETIN_FILE]: { publicRead: "anon" } })
    )
    expectClean(anon)
    expect(
      policiesOf(anon.model!, BULLETIN_TABLE).get(
        `${BULLETIN_TABLE}_public_read`
      )
    ).toContain("TO simetra_anon, simetra_command, simetra_user USING (true)")
    // Читання від імені користувача від функцій прав не залежить.
    expect(
      policySql(await units([contract({ publicRead: ["user"] })]))
    ).toEqual([
      "CREATE POLICY item_public_read ON public.item AS PERMISSIVE FOR SELECT TO simetra_command, simetra_user USING (true);",
    ])
  })

  it("a constant has no root family", async () => {
    // `docs/architecture/rights.md` «Політики запису й ядро команди»: ключ
    // константи — `singleton` чи колонка скоупу, а не `ref`, тож умови родини
    // немає (`boolean = uuid` зламав би розгортання);
    // `docs/architecture/rights.md` «Словник дій і граф вимог»: природна
    // `update` константи покриває вставку й оновлення.
    const reference = await compile(readReferenceDomain())
    expectClean(reference, { allow: ["interface.not-shown-yet"] })
    const currency = policiesOf(reference.model!, "default_currency")
    expect([...currency.values()].join(" ")).not.toContain("command_root")
    expect(writesOf(reference.model!, "default_currency")).toEqual(
      expectedWrites(reference.model!, "default_currency", undefined, {
        insert: "update",
        update: "update",
      })
    )
    const result = await compile(policyDomain(globalConstant()))
    expectClean(result)
    const model = result.model!
    const writes = writesOf(model, RATE_TABLE)
    expect([...writes.keys()].sort()).toEqual([
      `${RATE_TABLE}_insert_rest_any`,
      `${RATE_TABLE}_update_rest_any`,
    ])
    expect(writes).toEqual(
      expectedWrites(model, RATE_TABLE, undefined, {
        insert: "update",
        update: "update",
      })
    )
  })

  it("no write policies without rights functions or write actions", async () => {
    const result = await compile(rightsFiles())
    expectClean(result, { allow: ["rights.scope-kind-unread"] })
    const names = result
      .model!.sqlUnits.filter(
        (u) => u.generator === "access" && u.class === "policy"
      )
      .map((u) => u.name)
    expect(names.length).toBeGreaterThan(0)
    expect(
      names.filter((name) => WRITE.test(name) || name.includes("_command_"))
    ).toEqual([])
    // Системні довідники прав відкривають адміністративний запис лише на корені.
    for (const contract of tableRights(domain.contracts.rights)) {
      if (contract.system === undefined) continue
      const writes = [...policiesOf(domain, contract.table.name).keys()].filter(
        (name) => WRITE.test(name)
      )
      expect(writes.length).toBeGreaterThan(0)
      expect(writes.every((name) => name.includes("_root_"))).toBe(true)
      expect(writes.some((name) => name.includes("_rest_"))).toBe(false)
    }
  })

  it("the scope root inserts only its own row by the boolean create right", async () => {
    // `docs/architecture/rights.md` «Політики запису й ядро команди»: новий id
    // не входить у множину моїх скоупів, тож колонкова форма й родина
    // «решти рядків» `INSERT` кореня не пропустили б нічого або пропустили б
    // зайве — лишається булева форма над `has_right('create', …)`, `own` — лише
    // автор.
    const result = await compile(rootCreationDomain())
    expectClean(result)
    const model = result.model!
    const root = rootOf("organization")
    const insert = (label: string, condition: string) =>
      `CREATE POLICY organization_insert_root_${label} ON public.organization AS PERMISSIVE FOR INSERT ${COMMAND} WITH CHECK (id = ${root} AND ${condition});`
    const writes = writesOf(model, "organization")
    const inserts = (map: ReadonlyMap<string, string>, keep: boolean) =>
      new Map([...map].filter(([name]) => name.includes("_insert_") === keep))
    expect(inserts(writes, true)).toEqual(
      new Map([
        [
          "organization_insert_root_any",
          insert(
            "any",
            "(SELECT simetra.has_right('create', 'organization', 'any', NULL))"
          ),
        ],
        [
          "organization_insert_root_own_created_by_id",
          insert(
            "own_created_by_id",
            "created_by_id = (SELECT simetra.current_user_id()) AND (SELECT simetra.has_right('create', 'organization', 'own', NULL))"
          ),
        ],
      ])
    )
    // `UPDATE`/`DELETE` кореня — колонкова форма обох родин, як були.
    const updates = expectedWrites(
      model,
      "organization",
      { key: "id", label: "organization" },
      { update: "update", delete: "delete" }
    )
    expect([...inserts(updates, false).values()].join(" ")).not.toContain(
      "has_right"
    )
    expect(inserts(writes, false)).toEqual(inserts(updates, false))
    const names = accessPolicyNames(
      model.physical.tables.find((t) => t.name === "organization")!
    )
    expect(policyNames(model, "organization")).toEqual(
      allPolicies(model, "organization", writes).filter(
        (name) => name !== names.scopeInsert
      )
    )
    // ТЧ кореня — некоренева таблиця: `INSERT` колонковий, межа тенанта є.
    const sites = expectedWrites(
      model,
      "organization_sites",
      { key: "parent_id", label: "organization" },
      { insert: "update", update: "update", delete: "update" }
    )
    expect(writesOf(model, "organization_sites")).toEqual(sites)
    expect(policyNames(model, "organization_sites")).toEqual(
      allPolicies(model, "organization_sites", sites)
    )
  })

  it("policy identities stay unique with write policies", () => {
    const identities = domain.sqlUnits
      .filter((u) => u.class === "policy")
      .map((u) => u.identity)
    expect(new Set(identities).size).toBe(identities.length)
  })
})

describe("simetra_command table grants", () => {
  const COMMAND = PLATFORM_ROLES.command
  /**
   * Оператори ролі команд на таблицю, відсортовані: повний перелік, тож
   * зайвий привілей (`TRUNCATE`, колонка поза переліком) теж червоніє.
   */
  const commandGrants = (model: CompiledModel, table: string) =>
    model.sqlUnits
      .filter(
        (u) =>
          u.generator === "access" &&
          u.class === "grant" &&
          u.name === `public.${table}` &&
          u.sql.endsWith(` TO ${COMMAND};`)
      )
      .map((u) => u.sql)
      .sort()

  const on = (table: string) => `ON TABLE public.${table} TO ${COMMAND};`
  const select = (table: string) => `GRANT SELECT ${on(table)}`
  const insert = (table: string, columns: string) =>
    `GRANT INSERT (${columns}) ${on(table)}`
  const update = (table: string, columns: string) =>
    `GRANT UPDATE (${columns}) ${on(table)}`
  const del = (table: string) => `GRANT DELETE ${on(table)}`

  /**
   * Домен політик з ієрархією й авторством на `TaskComment`: довідник зі
   * скоупом, переходом `deletion_mark`, `predefined_name`, копією носія,
   * ієрархічним `parent_id` і ТЧ; «Користувачі» з ТЧ; системні довідники
   * прав; документ `Task`.
   */
  let camel: CompiledModel
  /**
   * Проєкт у стилі `snake_case`: `origin.standard` несе `user_kind`,
   * `created_by`, `predefined_name`, тож літерал camelCase їх не відсік би.
   */
  let snake: CompiledModel
  beforeAll(async () => {
    const domain = await compile(
      policyDomain({
        [COMMENT_FILE]: { hierarchyType: "ItemsOnly", trackAuthor: true },
      })
    )
    expectClean(domain)
    camel = domain.model!
    const devices = {
      id: "00000000-0000-4000-8000-000000000c01",
      name: "devices",
      physicalName: "users_devices",
      attributes: [attribute("label", { type: "String", length: 20 })],
    }
    snake = await compiled({
      "project.meta.json": project({ naming: { attributeCase: "snake_case" } }),
      "catalogs/Users/Users.meta.json": catalog("Users", {
        role: "users",
        scope: "none",
        tabularSections: [devices],
      }),
      "catalogs/Item/Item.meta.json": catalog("Item", {
        scope: "none",
        trackAuthor: true,
      }),
    })
  })

  const cases: [string, () => CompiledModel, string, string[]][] = [
    [
      // Ієрархічний `parent_id` — зміст (перенесення між групами): власника
      // рядка ТЧ розпізнають за походженням, не за фізичним ім'ям.
      "catalog main table",
      () => camel,
      COMMENT_TABLE,
      [
        select(COMMENT_TABLE),
        insert(
          COMMENT_TABLE,
          "id, org_id, code, description, parent_id, task_id"
        ),
        update(
          COMMENT_TABLE,
          "code, description, deletion_mark, parent_id, task_id"
        ),
      ],
    ],
    [
      "catalog tabular section",
      () => camel,
      ATTACHMENTS_TABLE,
      [
        select(ATTACHMENTS_TABLE),
        insert(ATTACHMENTS_TABLE, "id, org_id, parent_id, line_number, label"),
        update(ATTACHMENTS_TABLE, "line_number, label"),
        del(ATTACHMENTS_TABLE),
      ],
    ],
    [
      "role assignments main table also deletes",
      () => camel,
      "org_role_assignments",
      [
        select("org_role_assignments"),
        insert(
          "org_role_assignments",
          "id, org_id, code, description, deletion_mark, subject, archetype, custom_role, container"
        ),
        update(
          "org_role_assignments",
          "code, description, deletion_mark, subject, archetype, custom_role, container"
        ),
        del("org_role_assignments"),
      ],
    ],
    [
      // Користувача створює провізія, а не команда; `invalid`, `userKind` —
      // платформні реквізити.
      "users main table: update only",
      () => camel,
      "users",
      [select("users"), update("users", "code, description, deletion_mark")],
    ],
    [
      "users tabular section as any catalog section",
      () => camel,
      "users_devices",
      [
        select("users_devices"),
        insert("users_devices", "id, parent_id, line_number, label"),
        update("users_devices", "line_number, label"),
        del("users_devices"),
      ],
    ],
    [
      // `posted_at`, `posted_by_id` — як `posted`: у гранті `UPDATE` (їх пише
      // ядро `post`), але не у вставці.
      // Колонка переходу `posted` лишається в гранті `UPDATE`: ядро `<doc>_post`
      // (оболонка проведення) — INVOKER під цією роллю; сторож переходів — тригер ефектів, а
      // ядро `save` ключ `posted` відхиляє само.
      "document main table",
      () => camel,
      "task",
      [
        select("task"),
        insert(
          "task",
          "id, org_id, number, date, assignee_id, project_id, region_id"
        ),
        update(
          "task",
          "number, date, posted, posted_at, posted_by_id, deletion_mark, assignee_id, project_id, region_id"
        ),
      ],
    ],
    [
      "document tabular section",
      () => camel,
      CHECKLIST_TABLE,
      [
        select(CHECKLIST_TABLE),
        insert(CHECKLIST_TABLE, "id, org_id, parent_id, line_number, note"),
        update(CHECKLIST_TABLE, "line_number, note"),
        del(CHECKLIST_TABLE),
      ],
    ],
    [
      "snake_case users main table",
      () => snake,
      "users",
      [select("users"), update("users", "code, description, deletion_mark")],
    ],
    [
      "snake_case catalog with authorship",
      () => snake,
      "item",
      [
        select("item"),
        insert("item", "id, code, description"),
        update("item", "code, description, deletion_mark"),
      ],
    ],
  ]

  it.each(cases)("%s", (_, model, table, expected) => {
    expect(commandGrants(model(), table)).toEqual([...expected].sort())
  })

  // §5.4 спеки запису регістра: вставка називає весь запис, зміна — лише
  // ресурси й реквізити. Незмінність скоупу, виміру й періоду тримає саме цей
  // грант: тригера ефектів регістр не має. `singleton` дає `DEFAULT`.
  describe("registers", () => {
    let registers: CompiledModel
    beforeAll(async () => {
      const result = await compile(
        policyDomain(periodicRegister(), singletonRegisters(), postingK3Layer())
      )
      expectClean(result, { allow: ["rights.scope-kind-unread"] })
      registers = result.model!
    })

    it.each([
      [
        "a periodic one with a plain and a polymorphic dimension",
        SUBJECT_PRICE_TABLE,
        [
          select(SUBJECT_PRICE_TABLE),
          insert(
            SUBJECT_PRICE_TABLE,
            "org_id, period, region_id, subject_type, subject_id, price, comment"
          ),
          update(SUBJECT_PRICE_TABLE, "price, comment"),
          del(SUBJECT_PRICE_TABLE),
        ],
      ],
      [
        "a scoped one without dimensions",
        "org_banner",
        [
          select("org_banner"),
          insert("org_banner", "org_id, text"),
          update("org_banner", "text"),
          del("org_banner"),
        ],
      ],
      [
        "a global one without dimensions",
        "global_banner",
        [
          select("global_banner"),
          insert("global_banner", "text"),
          update("global_banner", "text"),
          del("global_banner"),
        ],
      ],
      [
        "a recorder-subordinate one",
        REPORT_NOTE_TABLE,
        [select(REPORT_NOTE_TABLE)],
      ],
      ["an accumulation one", TURNOVER_TABLE, [select(TURNOVER_TABLE)]],
    ])("%s", (_, table, expected) => {
      expect(commandGrants(registers, table)).toEqual([...expected].sort())
    })
  })

  it("a generated column stays out of both insert and update", () => {
    // Метадані довідника генерованої колонки не дають (вона є лише в
    // документа, якого роль команд не пише), тож фільтр перевіряє фізична
    // таблиця довідника з доданою генерованою колонкою: значення дає база,
    // і грант на запис у неї був би відмовою Postgres на кожну команду.
    const item = objectTable(
      snake.physical.tables.find((t) => t.name === "item")!
    )
    const table = {
      ...item,
      columns: [
        ...item.columns,
        {
          name: "code_upper",
          type: "text",
          notNull: false,
          generated: { expression: "upper(code)" },
          origin: { elementId: "00000000-0000-4000-8000-000000000c02" },
        },
      ],
    }
    const { base, update } = commandWriteColumns(table, {
      attributeCase: "snake_case",
      main: true,
      users: false,
      fixed: undefined,
      recordSet: undefined,
    })
    expect(base.map((c) => c.name)).toEqual([
      "id",
      "code",
      "description",
      "deletion_mark",
    ])
    expect(update.map((c) => c.name)).toEqual([
      "code",
      "description",
      "deletion_mark",
    ])
  })

  it("never grants truncate, references, trigger or all, nor on the simetra schema", () => {
    for (const model of [camel, snake]) {
      const grants = model.sqlUnits.filter(
        (u) => u.class === "grant" && u.sql.includes(` TO ${COMMAND}`)
      )
      const tableGrants = grants.filter((u) => u.sql.includes(" ON TABLE "))
      expect(tableGrants.length).toBeGreaterThan(0)
      for (const unit of tableGrants) {
        expect(unit.sql).toMatch(
          /^GRANT (SELECT|INSERT \([^)]+\)|UPDATE \([^)]+\)|DELETE) ON TABLE /
        )
        // Єдиний названий виняток у схемі `simetra` — запис сигналу в outbox
        // (`docs/architecture/realtime.md` «Outbox і споживач»).
        if (unit.name.startsWith("simetra."))
          expect(unit.sql).toBe(
            `GRANT INSERT (method, payload) ON TABLE simetra.signal_outbox TO ${COMMAND};`
          )
      }
    }
  })
})

describe("tenant boundary with an actor snapshot", () => {
  // Дослівна функція множини виду може читати джерела прав, тож межа
  // тенанта RLS і ядра команди під знімком читає її вихід на початок
  // транзакції — через `rights_scope_set`; функція членства — напряму, бо
  // сама має гілку знімка.
  it("routes the tenant boundary of a verbatim set function through rights_scope_set", async () => {
    const result = await compileRights(snapshotSourcesDomain())
    expect(
      result.diagnostics.filter(
        (d) =>
          d.severity === "error" && d.code !== "rights.adopted-source-writes"
      )
    ).toEqual([])
    const model = result.model!
    const set = `simetra.rights_scope_set('${ORG_KIND_ID}'::uuid)`
    // Службовому актору межа бере зі множини лише скоупи його факту рівня
    // (спека М9 §5.2).
    const select = `SELECT s.scope FROM ${set} AS s(scope) WHERE simetra.rights_service_scope('${ORG_KIND_ID}'::uuid, s.scope)`
    const task = model.contracts.access.find((a) => a.table.name === "task")!
    expect(task.scope).toMatchObject({
      scopeKindId: ORG_KIND_ID,
      verbatim: true,
    })
    expect(policiesOf(model, "task").get("task_scope_read")).toBe(
      `CREATE POLICY task_scope_read ON public.task AS RESTRICTIVE FOR SELECT ${BOUNDED} USING (org_id = ANY (ARRAY(${select})));`
    )
    // Вид з функцією членства — як був.
    const team = model.contracts.access.filter(
      (a) => a.scope !== undefined && a.scope.scopeKindId !== ORG_KIND_ID
    )
    expect(team.length).toBeGreaterThan(0)
    for (const access of team) expect(access.scope!.verbatim).toBe(false)
    // Ядро команди кличе той самий будівник межі над `v_new`.
    const cores = model.sqlUnits.filter(
      (u) => u.generator === "catalogCommand" && u.class === "function"
    )
    const boundaries = cores.filter((u) =>
      u.sql.includes(`= ANY (ARRAY(${select}))`)
    )
    expect(boundaries.length).toBeGreaterThan(0)
    for (const unit of cores)
      expect(unit.sql, unit.identity).not.toContain("public.org_ids()")
    // `verbatim: false` і без умови службового актора — функція виду напряму.
    expect(
      tenantBoundary(
        { ...task.scope!, verbatim: false, service: undefined },
        "v_new"
      )
    ).toBe("v_new.org_id = ANY (ARRAY(SELECT public.org_ids()))")
    expect(tenantBoundary(task.scope!, "v_new")).toBe(
      `v_new.org_id = ANY (ARRAY(${select}))`
    )
  })
})

describe("languages role: command grants and published read (Р-B2-3, Р-B2-5)", () => {
  const COMMAND = PLATFORM_ROLES.command
  const T = `public.${LANGUAGES_TABLE}`
  /** Домен політик (camelCase) з функціями прав. */
  let camel: CompiledModel
  /** `snake_case`, без ролей — отже без функцій прав. */
  let snake: CompiledModel
  beforeAll(async () => {
    const domain = await compile(policyDomain(languagesLayer()))
    expectClean(domain)
    camel = domain.model!
    snake = await compiled({
      "project.meta.json": project({
        naming: { attributeCase: "snake_case" },
        primaryDataLanguage: "uk",
      }),
      "catalogs/Languages/Languages.meta.json": languagesCatalog({
        scope: "none",
      }),
    })
  })

  const grantsOf = (model: CompiledModel) =>
    model.sqlUnits
      .filter(
        (u) => u.generator === "access" && u.class === "grant" && u.name === T
      )
      .map((u) => u.sql)
      .sort()

  it.each<[string, () => CompiledModel]>([
    ["camelCase with rights functions", () => camel],
    ["snake_case without rights functions", () => snake],
  ])(
    "%s: command role writes only outside the role's fixed columns, the guest reads four columns",
    (_, model) => {
      const on = `ON TABLE ${T}`
      expect(grantsOf(model())).toEqual(
        [
          `REVOKE ALL ${on} FROM PUBLIC;`,
          `REVOKE ALL ${on} FROM simetra_anon;`,
          `REVOKE ALL ${on} FROM simetra_user;`,
          `GRANT SELECT ${on} TO simetra_user;`,
          `GRANT SELECT (id, state, code, description) ${on} TO simetra_anon;`,
          `GRANT SELECT ${on} TO ${COMMAND};`,
          // INSERT без `is_primary`, `state`, `deletion_mark`; UPDATE без
          // `is_primary`, `code`, `deletion_mark`; DELETE немає.
          `GRANT INSERT (id, code, description) ${on} TO ${COMMAND};`,
          `GRANT UPDATE (description, state) ${on} TO ${COMMAND};`,
        ].sort()
      )
    }
  )

  it("the access contract carries the physical published read facts of the main table", () => {
    for (const model of [camel, snake]) {
      expect(accessOf(model, LANGUAGES_TABLE)).toMatchObject([
        {
          publicRead: [],
          publishedRead: {
            stateColumn: "state",
            publishedState: "published",
            guestColumns: ["id", "state", "code", "description"],
          },
        },
      ])
      // Довідник без ролі факту не має: його вивід не змінюється.
      expect(
        model.contracts.access
          .filter((a) => a.publishedRead !== undefined)
          .map((a) => a.table.name)
      ).toEqual([LANGUAGES_TABLE])
    }
  })

  it("published rows are open to the guest, the user and the command role, with or without rights functions", () => {
    const published = (guest: string, user: string) =>
      `CREATE POLICY ${LANGUAGES_TABLE}_published_read ON ${T} AS PERMISSIVE FOR SELECT TO ${[guest, user, COMMAND].sort().join(", ")} USING (state = 'published');`
    expect(
      policiesOf(camel, LANGUAGES_TABLE).get(
        `${LANGUAGES_TABLE}_published_read`
      )
    ).toBe(published("simetra_anon", "simetra_user"))
    // Без функцій прав — лише читання опублікованих: решту рядків не відкриває ніщо.
    expect([...policiesOf(snake, LANGUAGES_TABLE)]).toEqual([
      [
        `${LANGUAGES_TABLE}_published_read`,
        published("simetra_anon", "simetra_user"),
      ],
    ])
  })

  it("rights read policies stay, there is no public read and no delete of the rest rows", () => {
    const policies = policiesOf(camel, LANGUAGES_TABLE)
    expect(policies.get(`${LANGUAGES_TABLE}_read_any`)).toBe(
      `CREATE POLICY ${LANGUAGES_TABLE}_read_any ON ${T} AS PERMISSIVE FOR SELECT ${BOUNDED} USING ((SELECT simetra.has_right('read', '${LANGUAGES_TABLE}', 'any', NULL)));`
    )
    // Повний перелік: ні `public_read`, ні «решти рядків» на DELETE — природних
    // дій `delete`/`markDeletion` роль не має. Коренева родина DELETE — за дією
    // контексту, як у кожного довідника; гранту DELETE немає (тест вище).
    expect([...policies.keys()].sort()).toEqual(
      [
        "command_delete",
        "command_insert",
        "command_update",
        "delete_root_any",
        "insert_rest_any",
        "insert_root_any",
        "published_read",
        "read_any",
        "update_rest_any",
        "update_root_any",
      ].map((label) => `${LANGUAGES_TABLE}_${label}`)
    )
  })
})
