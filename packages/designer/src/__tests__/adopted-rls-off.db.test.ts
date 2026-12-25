import { randomUUID } from "node:crypto"
import pg from "pg"
import { describe, expect, it } from "vitest"
import { compile, promoteInput } from "simetra/compiler"
import {
  PLATFORM_ROLES,
  SESSION_CLAIMS_SETTING,
  type SessionClaims,
} from "simetra/model"
import {
  setLocalSetting,
  testRoleFor,
} from "../../../simetra/test/db/connection"
import { readMetadataDir } from "../io/metadata-dir"
import type { ApplyData } from "../tools/apply-tools"
import { toolByName } from "../tools/catalog"
import { invoke } from "../tools/invoke"
import { establish } from "../schema-engine/__tests__/build-plan.support"
import {
  apply,
  call,
  EMPTY,
  errors,
  mapping,
  member,
  options,
  planned,
  projectWith,
  ROWS,
  scope,
  SEED,
  templateOf,
  usePromotionCleanup,
} from "./promotion-commit.support"
import { inTarget, query, sessionOf, withCopy } from "./support/db"
import { uuid } from "../../../simetra/test/support"

/**
 * Прийнята таблиця без RLS, яку дістає сесія (`customTable.rls-off-reachable`,
 * `docs/architecture/rights.md` «Act-as і закріплення»): обидва виходи з
 * тексту повідомлення на живій базі й промоція бази, застосованої раніше.
 * DB-рівень: які рядки бачить роль, вирішує Postgres.
 */

usePromotionCleanup()

const CODE = "customTable.rls-off-reachable"
const USER = testRoleFor("user")
const COMMAND = PLATFORM_ROLES.command

const human = sessionOf(randomUUID())
const agent: SessionClaims = { ...human, act: { sub: "rls-agent" } }

/** Скільки рядків дає оператор ролі з claims; нічого не лишає. */
async function rowsAs(
  url: string,
  role: string,
  claims: SessionClaims,
  sql: string,
  before: string[] = []
): Promise<number | null> {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    await client.query("BEGIN")
    for (const statement of before) await client.query(statement)
    await setLocalSetting(
      client,
      SESSION_CLAIMS_SETTING,
      JSON.stringify(claims)
    )
    await client.query(
      role === COMMAND
        ? `SET LOCAL ROLE ${PLATFORM_ROLES.command}`
        : `SET LOCAL ROLE ${testRoleFor("user")}`
    )
    return (await client.query(sql)).rowCount
  } finally {
    await client.end()
  }
}

describe("promotion of an adopted table without RLS", () => {
  const OTHER = "custom-tables/Other/Other.meta.json"
  const open = { ...member(), rowLevelSecurity: "off" }
  const other = {
    ...open,
    id: uuid(9601),
    name: "Other",
    physicalName: "others",
    kindLabel: "other",
    columns: [
      {
        id: uuid(9602),
        name: "id",
        physicalName: "id",
        type: "UUID",
        notNull: true,
      },
    ],
    primaryKey: { name: "others_pkey", columns: ["id"] },
  }
  const read = (table: string) =>
    `GRANT SELECT ON TABLE app.${table} TO ${USER};\n`
  const usage = `GRANT USAGE ON SCHEMA app TO ${USER};\n`
  const toCatalog = promoteInput.parse({
    ...mapping(),
    into: {
      kind: "Catalog",
      name: "Member",
      data: { numbering: false, publicRead: "authenticated" },
    },
    conversions: {
      [`grant:grant:table:app.members:${USER}:select`]: "platform",
    },
  })

  /**
   * База, яку застосовано до появи правила: marker стоїть, а теку компілятор
   * тепер відмовляє. Модель такої теки дає лише режим ремонту.
   */
  async function applied(url: string, files: Record<string, string>) {
    const dir = await projectWith({ member: open, files })
    const compiled = await compile(await readMetadataDir(dir), { repair: true })
    await establish(url, compiled.model!)
    await query(url, SEED)
    return {
      dir,
      errors: compiled.diagnostics
        .filter((d) => d.severity === "error")
        .map((d) => [d.code, d.params?.table]),
    }
  }

  it("the only such table: promote, plan and apply pass, and the agent reads by the rights of the kind", async () => {
    await inTarget(EMPTY, scope, async (url) => {
      const { dir, errors: before } = await applied(url, {
        "sql/app/grants.sql": usage + read("members"),
      })
      expect(before).toEqual([[CODE, "app.members"]])
      // До промоції межі немає: агент читає все
      const all = "SELECT 1 FROM app.members"
      expect(await rowsAs(url, USER, agent, all)).toBe(ROWS)

      const promoted = await call("promote", toCatalog, options(dir, url))
      expect(errors(promoted), JSON.stringify(promoted.diagnostics)).toEqual([])
      expect(promoted).toMatchObject({ ok: true, written: true })
      const data = await planned(dir, url)
      expect(data.promotion?.tables).toEqual([
        { schema: "app", from: "members", to: "member" },
      ])
      await withCopy(templateOf(url), async (copy) => {
        const rehearsed = await apply(dir, copy, data, { rehearse: true })
        expect(errors(rehearsed)).toEqual([])
      })
      const done = await apply(dir, url, data)
      expect(errors(done), JSON.stringify(done.diagnostics)).toEqual([])
      expect((done.data as ApplyData).status).toBe("committed")

      // Права виду: `publicRead: authenticated` дає читання, запису не дає
      const kind = "SELECT 1 FROM app.member"
      expect(await rowsAs(url, USER, human, kind)).toBe(ROWS)
      expect(await rowsAs(url, USER, agent, kind)).toBe(ROWS)
      await expect(
        rowsAs(url, USER, agent, "UPDATE app.member SET description = 'x'")
      ).rejects.toMatchObject({ code: "42501" })
    })
  })

  it("beside another such table: promote writes, and plan names only the other one", async () => {
    await inTarget(EMPTY, scope, async (url) => {
      const { dir, errors: before } = await applied(url, {
        [OTHER]: JSON.stringify(other),
        "sql/app/grants.sql": read("members") + read("others"),
      })
      expect(before).toEqual([
        [CODE, "app.members"],
        [CODE, "app.others"],
      ])
      const left = [
        [CODE, "app.others", expect.stringContaining("simetra promote")],
      ]
      const named = (r: Awaited<ReturnType<typeof call>>) =>
        r.diagnostics
          .filter((d) => d.severity === "error")
          .map((d) => [d.code, d.params?.table, d.hint])

      const promoted = await call("promote", toCatalog, options(dir, url))
      expect(named(promoted)).toEqual(left)
      expect(promoted).toMatchObject({ ok: false, written: true })
      expect(promoted.artifacts).toHaveLength(1)
      const files = await readMetadataDir(dir)
      expect(files.has("catalogs/Member/Member.meta.json")).toBe(true)
      expect(files.has(OTHER)).toBe(true)

      const plan = await call("plan", {}, options(dir, url))
      expect(named(plan)).toEqual(left)
      expect(plan).toMatchObject({ ok: false, written: false })
      expect(plan.diagnostics[0]!.hint).toContain(
        "ALTER TABLE app.others ENABLE ROW LEVEL SECURITY;"
      )
    })
  })
})

describe("a freshly adopted database with several such tables", () => {
  const introspect = (dir: string, url: string) =>
    invoke(toolByName("introspect")!, { schemas: ["app"] }, options(dir, url))
  // `tags` відкривають типові привілеї схеми, решту — явні гранти
  const TABLES = ["notes", "pages", "tags"]
  const table = (name: string) =>
    `CREATE TABLE app.${name} (id uuid PRIMARY KEY, body text NOT NULL);
     INSERT INTO app.${name} VALUES (gen_random_uuid(), 'a'), (gen_random_uuid(), 'b');`
  const ADOPTED = `CREATE SCHEMA app;
     GRANT USAGE ON SCHEMA app TO ${USER}, ${COMMAND};
     ${table("notes")} ${table("pages")}
     GRANT SELECT, INSERT, UPDATE, DELETE ON app.notes TO ${USER}, ${COMMAND};
     GRANT SELECT ON app.pages TO ${USER};
     ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT SELECT ON TABLES TO ${USER};
     ${table("tags")}`
  const DENIED = "42501"

  /** Відповідь кожної ролі на кожну дію над кожною таблицею: рядки чи код. */
  async function access(url: string, claims: SessionClaims) {
    const answers: Record<string, number | string | null> = {}
    for (const role of [USER, COMMAND])
      for (const name of TABLES)
        for (const sql of [
          `SELECT 1 FROM app.${name}`,
          `UPDATE app.${name} SET body = 'c'`,
          `INSERT INTO app.${name} VALUES (gen_random_uuid(), 'd')`,
          `DELETE FROM app.${name}`,
        ])
          answers[`${role}: ${sql}`] = await rowsAs(
            url,
            role,
            claims,
            sql
          ).catch((error: unknown) => {
            if (!(error instanceof pg.DatabaseError)) throw error
            return error.code ?? error.message
          })
    return answers
  }
  const reads = (answers: Awaited<ReturnType<typeof access>>) =>
    Object.entries(answers)
      .filter(([key]) => key.includes("SELECT"))
      .map(([, answer]) => answer)
  const granted = [2, 2, 2, 2, DENIED, DENIED]

  /** Прийом, виправлення кожної таблиці текстом `exit`, прийом і застосування. */
  async function repaired(url: string, exit: "fix" | "revoke") {
    const dir = await projectWith()
    const first = await introspect(dir, url)
    expect(first).toMatchObject({ ok: false, written: true })
    const refused = first.diagnostics.filter((d) => d.severity === "error")
    expect(refused.map((d) => [d.code, d.params?.table])).toEqual(
      TABLES.map((name) => [CODE, `app.${name}`])
    )
    for (const d of refused) {
      const sql = String(d.params![exit])
      expect(d.hint).toContain(` ${sql} `)
      await query(url, sql)
    }
    const again = await introspect(dir, url)
    expect(errors(again), JSON.stringify(again.diagnostics)).toEqual([])
    const done = await apply(dir, url, await planned(dir, url))
    expect(errors(done), JSON.stringify(done.diagnostics)).toEqual([])
    expect((done.data as ApplyData).status).toBe("committed")
    return dir
  }

  it("the transaction of the message keeps the access of people and closes the tables to the agent", async () => {
    await inTarget(ADOPTED, scope, async (url) => {
      const before = await access(url, human)
      expect(reads(before)).toEqual(granted)
      const dir = await repaired(url, "fix")
      expect(await access(url, human)).toEqual(before)
      expect(reads(await access(url, agent))).toEqual(
        granted.map((answer) => (answer === DENIED ? DENIED : 0))
      )

      // Після застосування таблиця переноситься у вид
      const conversions = Object.fromEntries(
        (
          await query<{ policyname: string }>(
            url,
            "SELECT policyname FROM pg_policies WHERE schemaname = 'app' AND tablename = 'pages' AND policyname <> 'pages_act_closed'"
          )
        ).map((p) => [`policy:app.pages.${p.policyname}`, "removed"])
      )
      expect(Object.keys(conversions)).toHaveLength(1)
      const promoted = await call(
        "promote",
        promoteInput.parse({
          target: { name: "Pages" },
          into: {
            kind: "Catalog",
            name: "Page",
            data: { numbering: false, publicRead: "authenticated" },
          },
          columns: {
            id: { to: "standard", name: "ref" },
            body: { to: "standard", name: "description" },
          },
          conversions,
        }),
        options(dir, url)
      )
      expect(errors(promoted), JSON.stringify(promoted.diagnostics)).toEqual([])
      const data = await planned(dir, url)
      expect(data.promotion?.tables).toEqual([
        { schema: "app", from: "pages", to: "page" },
      ])
      await withCopy(templateOf(url), async (copy) => {
        const rehearsed = await apply(dir, copy, data, { rehearse: true })
        expect(errors(rehearsed)).toEqual([])
      })
      expect(errors(await apply(dir, url, data))).toEqual([])
      expect(await rowsAs(url, USER, agent, "SELECT 1 FROM app.page")).toBe(2)
    })
  })

  it("the revoke of the message takes the access from people and the agent", async () => {
    await inTarget(ADOPTED, scope, async (url) => {
      expect(reads(await access(url, human))).toEqual(granted)
      await repaired(url, "revoke")
      for (const claims of [human, agent])
        expect(new Set(Object.values(await access(url, claims)))).toEqual(
          new Set([DENIED])
        )
    })
  })

  it("row-level security without a policy takes every row from people", async () => {
    await inTarget(ADOPTED, scope, async (url) => {
      expect(
        await rowsAs(url, USER, human, "SELECT 1 FROM app.notes", [
          "ALTER TABLE app.notes ENABLE ROW LEVEL SECURITY",
        ])
      ).toBe(0)
    })
  })
})
