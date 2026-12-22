import { randomUUID } from "node:crypto"
import pg from "pg"
import { promoteInput } from "simetra/compiler"
import { PROVIDER_API_ROLES } from "simetra/model"
import { expect, it } from "vitest"
import {
  acceptDebt,
  asRole,
  claimsFor,
  customTable,
  metaFiles,
  project,
  queryAs,
  SCOPE_FUNCTIONS_FILE,
  signUp,
  uuid,
} from "../../../simetra/test/support"
import { POLICY_SHELL } from "../../../simetra/src/compiler/__tests__/fixtures/policy-function"
import {
  adoptedMembershipTable,
  catalog,
  GRANT_FILE,
  grantsSource,
  grantTable,
  membersSource,
  MEMBERSHIP_FILE,
  ORG_SCOPE_KIND,
  ORGANIZATION_FILE,
  role,
  ROLE_FILE,
  USERS_FILE,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import { withPin } from "../../../simetra/test/db/scope-pin.support"
import { readMetadataDir } from "../io/metadata-dir"
import {
  apply,
  call,
  errors,
  options,
  planned,
  projectOf,
  templateOf,
  usePromotionCleanup,
  writeFiles,
} from "./promotion-commit.support"
import { ownerLoginOf, withCopy, withIdentityTarget } from "./support/db"

/**
 * Повна промоція контейнера прав під скоупом, рядки якого й рядки залежної
 * таблиці відкривають функції політик (спека декларацій функцій §5.8,
 * «Промоція»): дослівні політики контейнера зникають, його рядки дають права
 * виду, а залежна таблиця лишається прийнятою. Рівень бази — бо гарантія про
 * рядки: ті самі дані, ті самі актори, до й після `promote` → `plan` →
 * `apply`. Членство й ролі дають прийняті джерела, `f_edit` — функція «об'єкт
 * × дія».
 */
usePromotionCleanup()

const USER = PROVIDER_API_ROLES.user
const column = (
  id: number,
  name: string,
  physicalName: string,
  rest: Record<string, unknown> = {}
) => ({
  id: uuid(id),
  name,
  physicalName,
  type: "UUID",
  notNull: true,
  ...rest,
})

/** Контейнер `docs` до промоції. */
const DOCS = customTable("Docs", {
  id: uuid(8030),
  physicalName: "docs",
  rowLevelSecurity: "enabled",
  scope: "org",
  scopeColumn: "orgId",
  columns: [
    column(8031, "id", "id"),
    column(8032, "title", "title", { type: "Text" }),
    column(8033, "orgId", "org_id"),
  ],
  primaryKey: { name: "docs_pkey", columns: ["id"] },
  foreignKeys: [
    {
      name: "docs_org_fk",
      columns: ["orgId"],
      references: {
        object: { kind: "Catalog", name: "Organization" },
        key: "ref",
      },
    },
  ],
})

const docReference = (name: string) => ({
  name,
  columns: ["docId"],
  references: {
    object: { kind: "CustomTable", name: "Docs" },
    columns: ["id"],
  },
})

/** Залежна таблиця: рядок належить документу. */
const ITEMS = customTable("Items", {
  id: uuid(8040),
  physicalName: "items",
  rowLevelSecurity: "enabled",
  scope: "none",
  columns: [column(8041, "id", "id"), column(8042, "docId", "doc_id")],
  primaryKey: { name: "items_pkey", columns: ["id"] },
  foreignKeys: [docReference("items_doc_fk")],
})

const policyFunction = (name: string, body: string) =>
  `CREATE FUNCTION ${name}() RETURNS SETOF uuid LANGUAGE sql ${POLICY_SHELL} AS $$ ${body} $$;\n`
const ACTOR = "m.user_id = (SELECT simetra.current_user_id()) AND m.is_active"
const HELD = `SELECT d.id FROM public.docs d JOIN public.role_grant g ON g.doc_id = d.id JOIN public.membership m ON m.id = g.member_id WHERE ${ACTOR}`

const before = () =>
  acceptDebt(
    metaFiles({
      "project.meta.json": project({
        scopeKinds: [
          {
            ...ORG_SCOPE_KIND,
            setFunction: { schema: "public", name: "org_ids" },
          },
        ],
        membershipSources: [membersSource()],
      }),
      [USERS_FILE]: catalog(uuid(6003), "Users", "users", {
        role: "users",
        scope: "none",
      }),
      [ORGANIZATION_FILE]: catalog(uuid(6002), "Organization", "organization", {
        numbering: false,
      }),
      [MEMBERSHIP_FILE]: adoptedMembershipTable(),
      [GRANT_FILE]: grantTable({
        columns: [
          column(6111, "id", "id"),
          column(6112, "memberId", "member_id", { notNull: false }),
          column(6113, "roleKey", "role_key", { type: "Text", notNull: false }),
          column(6114, "docId", "doc_id"),
        ],
        foreignKeys: [docReference("role_grant_doc_fk")],
      }),
      "custom-tables/Docs/Docs.meta.json": DOCS,
      "custom-tables/Docs/Docs.sql":
        `CREATE POLICY docs_read ON public.docs FOR SELECT TO ${USER} USING (id IN (SELECT sets.f_read()));\n` +
        `GRANT SELECT ON TABLE public.docs TO ${USER};\n`,
      "custom-tables/Items/Items.meta.json": ITEMS,
      [SCOPE_FUNCTIONS_FILE]: policyFunction(
        "public.org_ids",
        `SELECT m.org_id FROM public.membership m WHERE ${ACTOR}`
      ),
      "sql/sets/functions.sql":
        policyFunction("sets.f_read", HELD) +
        policyFunction(
          "sets.f_edit",
          `${HELD} AND g.role_key = 'editor' AND d.id IN (SELECT sets.f_read())`
        ),
      "sql/public/items.sql":
        `CREATE POLICY items_read ON public.items FOR SELECT TO ${USER} USING (doc_id IN (SELECT sets.f_read()));\n` +
        `CREATE POLICY items_ins ON public.items FOR INSERT TO ${USER} WITH CHECK (doc_id IN (SELECT sets.f_edit()));\n` +
        `GRANT SELECT, INSERT ON TABLE public.items TO ${USER};\n`,
    })
  )

const PROMOTION = promoteInput.parse({
  target: { name: "Docs" },
  into: {
    kind: "Catalog",
    name: "Doc",
    data: { numbering: false, rightsContainer: true },
  },
  columns: {
    id: { to: "standard", name: "ref" },
    title: { to: "standard", name: "description" },
    orgId: { to: "scope" },
  },
  conversions: {
    "policy:public.docs.docs_read": "removed",
    [`grant:grant:table:public.docs:${USER}:select`]: "removed",
  },
})

/** Що автор додає після `promote`: джерело призначень і ролі контейнера. */
function withContainerRoles(files: ReadonlyMap<string, string>) {
  const container = { container: { kind: "Catalog", name: "Doc" } }
  const containerRole = (id: number, name: string, key: string) =>
    [
      ROLE_FILE(name),
      JSON.stringify(
        role(uuid(id), name, container, {
          sourceKeys: [{ source: "grants", key }],
          grants: [],
        })
      ),
    ] as const
  return new Map([
    [
      "project.meta.json",
      JSON.stringify({
        ...(JSON.parse(files.get("project.meta.json")!) as object),
        assignmentSources: [
          grantsSource({
            assignedOn: container,
            columns: {
              member: "memberId",
              role: "roleKey",
              container: "docId",
            },
          }),
        ],
      }),
    ],
    containerRole(8060, "Viewer", "viewer"),
    containerRole(8061, "Editor", "editor"),
  ])
}

const DOC_KEYS = [
  "view",
  "edit",
  "unknown",
  "nokey",
  "foreign",
  "none",
  "other",
] as const

type Ids = Record<string, string>

/**
 * Документи `org1`, а `foreign` і `other` — `org2`. `member` (org1) тримає
 * призначення ролей `view` (viewer), `edit` (editor), `unknown` (ключ, якого не
 * оголошує жодна роль), `nokey` (без ключа) і `foreign` — контейнер чужого
 * тенанта; `none` — без призначення. `inactive` — з вимкненим членством.
 */
async function seed(client: pg.Client): Promise<Ids> {
  const ids: Ids = {}
  for (const key of ["org1", "org2", "m1", "mInactive", "m2", ...DOC_KEYS])
    ids[key] = randomUUID()
  for (const user of ["member", "inactive", "outsider"])
    ids[user] = await signUp(client)
  for (const org of ["org1", "org2"])
    await client.query("INSERT INTO public.organization (id) VALUES ($1)", [
      ids[org],
    ])
  for (const [id, org, user, active] of [
    ["m1", "org1", "member", true],
    ["mInactive", "org1", "inactive", false],
    ["m2", "org2", "outsider", true],
  ] as const)
    await client.query(
      "INSERT INTO public.membership (id, org_id, user_id, is_active) VALUES ($1, $2, $3, $4)",
      [ids[id], ids[org], ids[user], active]
    )
  for (const doc of DOC_KEYS) {
    const org = doc === "foreign" || doc === "other" ? "org2" : "org1"
    await client.query(
      "INSERT INTO public.docs (id, title, org_id) VALUES ($1, $2, $3)",
      [ids[doc], doc, ids[org]]
    )
    await client.query(
      "INSERT INTO public.items (id, doc_id) VALUES ($1, $2)",
      [randomUUID(), ids[doc]]
    )
  }
  for (const [member, key, doc] of [
    ["m1", "viewer", "view"],
    ["m1", "editor", "edit"],
    ["m1", "ghost", "unknown"],
    ["m1", null, "nokey"],
    ["m1", "viewer", "foreign"],
    ["mInactive", "editor", "edit"],
    ["m2", "editor", "other"],
  ] as const)
    await client.query(
      "INSERT INTO public.role_grant (id, member_id, role_key, doc_id) VALUES ($1, $2, $3, $4)",
      [randomUUID(), ids[member], key, ids[doc]]
    )
  return ids
}

/** Одна сесія власника в транзакції з кінцем `end`. */
async function session<T>(
  url: string,
  end: "COMMIT" | "ROLLBACK",
  fn: (client: pg.Client) => Promise<T>
): Promise<T> {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    await client.query("BEGIN")
    const result = await fn(client)
    await client.query(end)
    return result
  } finally {
    await client.end()
  }
}

/** Що бачить і може кожен актор; документи — ключами `DOC_KEYS`. */
async function access(url: string, ids: Ids, container: string) {
  return session(url, "ROLLBACK", async (client) => {
    const nameOf = (id: string) => DOC_KEYS.find((k) => ids[k] === id) ?? id
    const judge = async (
      purpose: "user" | "anonymous",
      claims: Record<string, unknown>
    ) => {
      const keys = async (sql: string) => {
        const r = await queryAs<{ id: string }>(client, purpose, claims, sql)
        return "code" in r
          ? r.code
          : r.rows
              .map((row) => nameOf(row.id))
              .sort()
              .join(" ")
      }
      /** Число змінених рядків чи код відмови; зміну відкочено. */
      const write = async (sql: string) => {
        await client.query("SAVEPOINT write")
        try {
          await asRole(client, purpose, claims)
          return (await client.query(sql)).rowCount
        } catch (error) {
          if (!(error instanceof pg.DatabaseError)) throw error
          return error.code
        } finally {
          await client.query("ROLLBACK TO SAVEPOINT write")
        }
      }
      const insertable: string[] = []
      for (const doc of DOC_KEYS) {
        await client.query("SAVEPOINT item")
        try {
          await asRole(client, purpose, claims)
          await client.query(
            "INSERT INTO public.items (id, doc_id) VALUES ($1, $2)",
            [randomUUID(), ids[doc]]
          )
          insertable.push(doc)
        } catch (error) {
          if (!(error instanceof pg.DatabaseError) || error.code !== "42501")
            throw error
        } finally {
          await client.query("ROLLBACK TO SAVEPOINT item")
        }
      }
      return {
        container: await keys(`SELECT id FROM ${container}`),
        items: await keys("SELECT doc_id AS id FROM public.items"),
        insertable: insertable.join(" "),
        // Без `WHERE`: право читання рядків відмови не підмінить
        containerWrites: [
          await write(
            `INSERT INTO ${container} (id, org_id) VALUES (gen_random_uuid(), '${ids.org1}')`
          ),
          await write(`UPDATE ${container} SET org_id = '${ids.org1}'`),
          await write(`DELETE FROM ${container}`),
        ],
        itemWrites: [
          await write(`UPDATE public.items SET doc_id = '${ids.edit}'`),
          await write("DELETE FROM public.items"),
        ],
        direct: [
          await keys("SELECT id FROM sets.f_read() AS id"),
          await keys("SELECT id FROM sets.f_edit() AS id"),
        ],
      }
    }
    const user = (key: string) => claimsFor("user", ids[key])
    return {
      member: await judge("user", user("member")),
      pinned: await judge("user", withPin(user("member"), ids.org2)),
      inactive: await judge("user", user("inactive")),
      outsider: await judge("user", user("outsider")),
      anonymous: await judge("anonymous", claimsFor("anonymous")),
    }
  })
}

const HELD_DOCS = "edit foreign nokey unknown view"
const REFUSED = ["42501", "42501"]
/** Чого не може жоден актор: писати в контейнер, міняти `items`, кликати функції. */
const CLOSED = {
  containerWrites: ["42501", ...REFUSED],
  itemWrites: REFUSED,
  direct: REFUSED,
}
const NOTHING = { container: "", items: "", insertable: "", ...CLOSED }
const BEFORE = {
  member: {
    container: HELD_DOCS,
    items: HELD_DOCS,
    insertable: "edit",
    ...CLOSED,
  },
  // Закріплення дослівних політик не звужує (#1132), до й після промоції
  pinned: {
    container: HELD_DOCS,
    items: HELD_DOCS,
    insertable: "edit",
    ...CLOSED,
  },
  inactive: NOTHING,
  outsider: {
    container: "other",
    items: "other",
    insertable: "other",
    ...CLOSED,
  },
  anonymous: {
    container: "42501",
    items: "42501",
    insertable: "",
    ...CLOSED,
  },
}

it("a promoted container keeps the rows and the inserts of the dependent table and widens access for nobody", async () => {
  await withIdentityTarget(async (target) => {
    const url = ownerLoginOf(target)
    const dir = await projectOf(await before())
    expect(errors(await apply(dir, url, await planned(dir, url)))).toEqual([])
    const ids = await session(target, "COMMIT", seed)
    expect(await access(target, ids, "public.docs")).toEqual(BEFORE)

    const promoted = await call("promote", PROMOTION, options(dir, url))
    expect(errors(promoted), JSON.stringify(promoted.diagnostics)).toEqual([])
    await writeFiles(dir, withContainerRoles(await readMetadataDir(dir)))
    const plan = await planned(dir, url)
    expect(plan.promotion).not.toBeNull()
    // Промоція з даними вимагає репетиції на копії (`apply.rehearsal-required`)
    await withCopy(templateOf(url), async (copy) =>
      expect(
        errors(await apply(dir, ownerLoginOf(copy), plan, { rehearse: true }))
      ).toEqual([])
    )
    expect(errors(await apply(dir, url, plan))).toEqual([])

    // Контейнер — уже вид: рядок дають права за призначенням з відомим
    // ключем у своєму тенанті, тож видимих рядків менше. Решта — та сама
    expect(await access(target, ids, "public.doc")).toEqual({
      ...BEFORE,
      member: { ...BEFORE.member, container: "edit view" },
      pinned: { ...BEFORE.pinned, container: "" },
    })
  })
}, 300_000)
