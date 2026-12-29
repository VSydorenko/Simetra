import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { COMMAND_CORE_ERRORS, type SessionClaims } from "simetra/model"
import {
  ORGANIZATION_FILE,
  ROLE_FILE,
  adminRoles,
  catalog,
  compileRights,
  grant,
  objects,
  policyDomain,
  refAttribute,
  role,
  type Layer,
} from "../../src/compiler/__tests__/fixtures/rights"
import { POLICY_SHELL } from "../../src/compiler/__tests__/fixtures/policy-function"
import { acceptDebt, uuid } from "../../src/compiler/__tests__/helpers"
import { signUp } from "./auth"
import { writeAs } from "./register-write.support"
import { claimsFor, commandAs, queryAs, type Refusal } from "./connection"
import {
  assignmentRow,
  deploy,
  describeTransaction,
  insert,
  type Seed,
} from "./rights-seed"

/**
 * Скоуп одиничного посилання (`docs/architecture/scope.md` «Посилання»): де
 * його тримає складений FK, ядро команди додає лише видимість, а на прийняту
 * таблицю без `UNIQUE (скоуп, ключ)` FK плоский, і скоуп звіряє саме ядро.
 * Учасник двох тенантів бачить обидва рядки, тож видимість його не спиняє: це
 * вирішує Postgres під RLS, а не текст умови.
 */

const MEMO_WRITER_ID = uuid(9760)
const column = (id: number, name: string, physicalName: string) => ({
  id: uuid(id),
  name,
  physicalName,
  type: "UUID",
  notNull: true,
})

/** Прийнята таблиця виду `org`; `keyed` — з `UNIQUE (скоуп, ключ)`. */
const adopted = (
  id: number,
  name: string,
  physicalName: string,
  keyed: boolean
) => ({
  id: uuid(id),
  kind: "CustomTable",
  name,
  physicalName,
  kindLabel: physicalName,
  scope: "org",
  scopeColumn: "orgId",
  rowLevelSecurity: "enabled",
  columns: [column(id + 1, "id", "id"), column(id + 2, "orgId", "org_id")],
  primaryKey: { name: `${physicalName}_pkey`, columns: ["id"] },
  ...(keyed ? { uniques: [{ columns: ["orgId", "id"] }] } : {}),
  foreignKeys: [
    {
      name: `${physicalName}_org_fk`,
      columns: ["orgId"],
      references: {
        object: { kind: "Catalog", name: "Organization" },
        key: "ref",
      },
    },
  ],
})

const LEDGER = { kind: "CustomTable", name: "Ledger" }

const BINDER = adopted(9710, "Binder", "binder", true)
/** Прийнята таблиця, рядок якої відкриває функція політики: лише власнику. */
const DOSSIER = {
  ...adopted(9740, "Dossier", "dossier", true),
  columns: [
    column(9741, "id", "id"),
    column(9742, "orgId", "org_id"),
    column(9743, "ownerId", "owner_id"),
  ],
}

/** Прийнята таблиця без RLS у власній схемі: `USAGE` теж виводить платформа. */
const VAULT = {
  id: uuid(9750),
  kind: "CustomTable",
  name: "Vault",
  physicalName: "vault",
  schema: "legacy",
  scope: "none",
  kindLabel: "vault",
  rowLevelSecurity: "off",
  columns: [
    column(9751, "id", "id"),
    { id: uuid(9752), name: "secret", physicalName: "secret", type: "Text" },
  ],
  primaryKey: { name: "vault_pkey", columns: ["id"] },
}

const layer = (): Layer => ({
  "custom-tables/Vault/Vault.meta.json": VAULT,
  "custom-tables/Ledger/Ledger.meta.json": adopted(
    9700,
    "Ledger",
    "ledger",
    false
  ),
  "custom-tables/Binder/Binder.meta.json": BINDER,
  "custom-tables/Dossier/Dossier.meta.json": DOSSIER,
  [ORGANIZATION_FILE]: {
    attributes: [refAttribute(9730, "ledger", "ledger_id", LEDGER)],
  },
  "catalogs/Memo/Memo.meta.json": catalog(uuid(9720), "Memo", "memo", {
    attributes: [
      refAttribute(9721, "ledger", "ledger_id", LEDGER),
      {
        ...refAttribute(9722, "foreign", "foreign_ledger_id", LEDGER),
        crossScope: true,
      },
      refAttribute(9723, "binder", "binder_id", {
        kind: "CustomTable",
        name: "Binder",
      }),
      refAttribute(9724, "user", "user_id", { kind: "Catalog", name: "Users" }),
      refAttribute(9727, "dossier", "dossier_id", {
        kind: "CustomTable",
        name: "Dossier",
      }),
      refAttribute(9728, "vault", "vault_id", {
        kind: "CustomTable",
        name: "Vault",
      }),
    ],
    tabularSections: [
      {
        id: uuid(9725),
        name: "lines",
        physicalName: "memo_lines",
        attributes: [refAttribute(9726, "ledger", "ledger_id", LEDGER)],
      },
    ],
  }),
  // FK довідника на `Binder` складений, тож ядро об'єкта скоупу не читає, а ядро
  // запису регістра читає завжди
  "information-registers/BinderNote/BinderNote.meta.json": {
    id: uuid(9770),
    kind: "InformationRegister",
    name: "BinderNote",
    physicalName: "binder_note",
    kindLabel: "binder_note",
    scope: "org",
    dimensions: [
      refAttribute(9771, "binder", "binder_id", {
        kind: "CustomTable",
        name: "Binder",
      }),
    ],
  },
  [ROLE_FILE("MemoWriter")]: role(
    MEMO_WRITER_ID,
    "MemoWriter",
    { scopeKind: "org" },
    {
      grants: [
        grant(
          objects(["Catalog", "Memo"], ["Catalog", "Organization"]),
          ["read", "update"],
          "any"
        ),
        grant(objects(["Catalog", "Memo"]), ["create"], "any"),
        grant(
          objects(["InformationRegister", "BinderNote"]),
          ["read", "append", "write"],
          "any"
        ),
      ],
    }
  ),
})

// Гранту ролі команд тут немає: його виводить генератор із `Ref`
const POLICIES = ["ledger", "binder"]
  .map(
    (table) =>
      `CREATE POLICY ${table}_read ON public.${table} FOR SELECT USING (org_id IN (SELECT t.v FROM public.org_member_member_scopes() AS t(v)));\n` +
      `GRANT SELECT ON TABLE public.${table} TO simetra_user;\n`
  )
  .join("")

/** Політика ролі команд над функцією політики (спека декларацій функцій §5.8). */
const DOSSIER_POLICY =
  `CREATE FUNCTION sets.dossiers() RETURNS SETOF uuid LANGUAGE sql ${POLICY_SHELL} AS $$ SELECT d.id FROM public.dossier d WHERE d.owner_id = (SELECT simetra.current_user_id()) $$;\n` +
  `CREATE POLICY dossier_read ON public.dossier FOR SELECT TO simetra_command, simetra_user USING (id IN (SELECT sets.dossiers()));\n` +
  `GRANT SELECT ON TABLE public.dossier TO simetra_user;\n`

const INVALID = (detail: string): Refusal => ({
  code: COMMAND_CORE_ERRORS.invalid.errcode,
  message: COMMAND_CORE_ERRORS.invalid.message,
  detail,
})

describe("scope of a single reference in the command core", () => {
  const tx = describeTransaction()
  const ids: Seed = {}
  const id = (key: string) => {
    const value = ids[key]
    if (value === undefined) throw new Error(`unknown seed key ${key}`)
    return value
  }

  beforeAll(async () => {
    const files = policyDomain(adminRoles(), layer())
    files.set("sql/public/adopted-read.sql", POLICIES + DOSSIER_POLICY)
    const result = await compileRights(await acceptDebt(files))
    // Попередження лишається: запис повз ядро плоский FK не спиняє
    expect(
      result.diagnostics.map((d) => [d.code, d.severity, d.pointer])
    ).toEqual(
      ["/attributes/0", "/tabularSections/0/attributes/0", "/attributes/0"].map(
        (pointer) => ["scope.custom-table-cross-tenant", "warning", pointer]
      )
    )
    const client = await tx.open()
    await deploy(client, result.model!)
    for (const org of ["A", "B"]) {
      ids[org] = randomUUID()
      await insert(client, "organization", { id: ids[org] })
      for (const table of ["ledger", "binder"]) {
        ids[`${table}@${org}`] = randomUUID()
        await insert(client, table, {
          id: ids[`${table}@${org}`],
          org_id: ids[org],
        })
      }
    }
    ids.vault = randomUUID()
    await client.query(
      "INSERT INTO legacy.vault (id, secret) VALUES ($1, 'secret')",
      [ids.vault]
    )
    // `both` — учасник A і B з правом запису в A; `single` — учасник лише A
    for (const [user, orgs] of [
      ["both", ["A", "B"]],
      ["single", ["A"]],
    ] as const) {
      ids[user] = await signUp(client)
      for (const org of orgs) {
        const member = randomUUID()
        await insert(client, "org_member", {
          id: member,
          org_id: ids[org],
          user_id: ids[user],
        })
        await insert(client, "org_role_assignments", {
          org_id: ids[org],
          ...assignmentRow(member, { archetype: MEMO_WRITER_ID }),
        })
      }
      ids[`dossier@${user}`] = randomUUID()
      await insert(client, "dossier", {
        id: ids[`dossier@${user}`],
        org_id: ids.A,
        owner_id: ids[user],
      })
    }
  }, 120_000)

  afterAll(() => tx.close())

  /** `saved` — ядро записало; інакше — точна відмова. */
  const create = async (
    user: string,
    values: Record<string, unknown>,
    claims: Partial<SessionClaims> = {}
  ): Promise<"saved" | Refusal> => {
    const root = randomUUID()
    const result = await commandAs(
      tx.client(),
      { ...claimsFor("user", id(user)), ...claims },
      { action: "create", object: "memo", root },
      "SELECT public.memo_save($1::jsonb, NULL::bigint, NULL::jsonb) AS r",
      { params: [JSON.stringify({ id: root, org_id: id("A"), ...values })] }
    )
    return "rows" in result ? "saved" : result
  }
  const line = (ledger: string) => ({
    tabular: { memo_lines: [{ id: randomUUID(), ledger_id: ledger }] },
  })

  it("a member of one tenant does not see the row of the other", async () => {
    const seen = async (user: string) => {
      const result = await queryAs<{ id: string }>(
        tx.client(),
        "user",
        claimsFor("user", id(user)),
        "SELECT id FROM public.ledger"
      )
      if (!("rows" in result)) throw new Error(result.code)
      return result.rows.map((r) => r.id).sort()
    }
    expect(await seen("single")).toEqual([id("ledger@A")])
    expect(await seen("both")).toEqual([id("ledger@A"), id("ledger@B")].sort())
  })

  it.each([
    ["header", () => ({ ledger_id: id("ledger@A") })],
    ["tabular row", () => line(id("ledger@A"))],
    ["crossScope", () => ({ foreign_ledger_id: id("ledger@B") })],
    ["composite foreign key", () => ({ binder_id: id("binder@A") })],
    ["unscoped target", () => ({ user_id: id("both") })],
  ])("saves an allowed reference: %s", async (_name, values) => {
    expect(await create("both", values())).toBe("saved")
  })

  it.each([
    ["header", () => ({ ledger_id: id("ledger@B") }), "ledger_id"],
    ["tabular row", () => line(id("ledger@B")), "tabular.memo_lines.ledger_id"],
  ])(
    "refuses a visible row of another tenant: %s",
    async (_name, values, detail) => {
      expect(await create("both", values())).toEqual(INVALID(detail))
    }
  )

  // Обидва рядки — в одному тенанті, тож вирішує лише функція політики, яку
  // роль команд виконує без права на її схему
  it("references a row that a policy function shows, and not one it hides", async () => {
    expect(await create("both", { dossier_id: id("dossier@both") })).toBe(
      "saved"
    )
    expect(await create("both", { dossier_id: id("dossier@single") })).toEqual(
      INVALID("dossier_id")
    )
  })

  it("references a table without RLS in its own schema, and the agent does not", async () => {
    expect(await create("both", { vault_id: id("vault") })).toBe("saved")
    expect(await create("both", { vault_id: randomUUID() })).toEqual(
      INVALID("vault_id")
    )
    expect(
      await create("both", { vault_id: id("vault") }, { act: { sub: "a" } })
    ).toEqual(INVALID("vault_id"))
  })

  it("a register record references a visible row of its own tenant", async () => {
    const write = async (user: string, binder: string) => {
      const result = await writeAs(tx.client(), id(user), {
        filter: { org_id: id("A") },
        records: [{ binder_id: id(binder) }],
        mode: "merge",
        table: "binder_note",
      })
      return "rows" in result ? "saved" : result
    }
    expect(await write("both", "binder@A")).toBe("saved")
    // `both` рядок B бачить, `single` — ні: відмова та сама
    for (const user of ["both", "single"])
      expect(await write(user, "binder@B")).toMatchObject({
        code: COMMAND_CORE_ERRORS.invalid.errcode,
        message: COMMAND_CORE_ERRORS.invalid.message,
      })
  })

  it("the command role reads only the columns the check names", async () => {
    const { rows } = await tx.client().query<{ c: string }>(
      `SELECT c.oid::regclass || '.' || a.attname AS c
       FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0
       WHERE c.oid IN ('ledger'::regclass, 'binder'::regclass, 'dossier'::regclass, 'legacy.vault'::regclass)
         AND has_column_privilege('simetra_command', c.oid, a.attnum, 'SELECT')
       ORDER BY 1`
    )
    // `dossier` тримає складений FK, тож скоуп ядро не читає; у `binder` його
    // читає ядро регістра
    expect(rows.map((r) => r.c)).toEqual([
      "binder.id",
      "binder.org_id",
      "dossier.id",
      "ledger.id",
      "ledger.org_id",
      "legacy.vault.id",
    ])
  })

  it("leaves the composite foreign key to refuse on its own", async () => {
    expect(await create("both", { binder_id: id("binder@B") })).toMatchObject({
      code: "23503",
    })
  })

  it("the scope root references only its own tenant", async () => {
    const update = async (ledger: string) => {
      const { rows } = await tx.client().query<{
        v: string
      }>("SELECT version::text AS v FROM public.organization WHERE id = $1", [id("A")])
      const result = await commandAs(
        tx.client(),
        claimsFor("user", id("both")),
        { action: "update", object: "organization", root: id("A") },
        "SELECT public.organization_save($1::jsonb, $2::bigint, NULL::jsonb) AS r",
        {
          params: [
            JSON.stringify({ id: id("A"), ledger_id: ledger }),
            rows[0]!.v,
          ],
        }
      )
      return "rows" in result ? "saved" : result
    }
    expect(await update(id("ledger@A"))).toBe("saved")
    expect(await update(id("ledger@B"))).toEqual(INVALID("ledger_id"))
  })
})
