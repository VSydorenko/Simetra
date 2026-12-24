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
 * помилки на живій базі — промоція у вид і транзакція з тексту повідомлення.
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

describe("the transaction of the message", () => {
  const introspect = (dir: string, url: string) =>
    invoke(toolByName("introspect")!, { schemas: ["app"] }, options(dir, url))

  it("RLS alone takes every row from people; the transaction keeps their access and closes the table to the agent", async () => {
    await inTarget(
      `CREATE SCHEMA app;
       CREATE TABLE app.notes (id uuid PRIMARY KEY, body text NOT NULL);
       INSERT INTO app.notes VALUES (gen_random_uuid(), 'a'), (gen_random_uuid(), 'b');
       GRANT USAGE ON SCHEMA app TO ${USER}, ${COMMAND};
       GRANT SELECT, INSERT, UPDATE, DELETE ON app.notes TO ${USER}, ${COMMAND};`,
      scope,
      async (url) => {
        const OPERATORS = [
          "SELECT 1 FROM app.notes",
          "UPDATE app.notes SET body = 'c'",
          "INSERT INTO app.notes VALUES (gen_random_uuid(), 'd')",
          "DELETE FROM app.notes",
        ]
        const access = async (claims: SessionClaims, before?: string[]) => {
          const rows: (number | null)[] = []
          for (const role of [USER, COMMAND])
            for (const sql of OPERATORS)
              rows.push(await rowsAs(url, role, claims, sql, before))
          return rows
        }
        const everything = [2, 2, 1, 2, 2, 2, 1, 2]
        expect(await access(human)).toEqual(everything)

        const dir = await projectWith()
        const first = await introspect(dir, url)
        const [refused] = first.diagnostics.filter((d) => d.code === CODE)
        expect(errors(first)).toEqual([CODE])
        expect(first).toMatchObject({ ok: false, written: true })

        // Застереження тексту: увімкнена RLS без політики
        for (const role of [USER, COMMAND])
          expect(
            await rowsAs(url, role, human, OPERATORS[0]!, [
              "ALTER TABLE app.notes ENABLE ROW LEVEL SECURITY",
            ])
          ).toBe(0)

        const fix = String(refused!.params!.fix)
        expect(refused!.hint).toContain(` ${fix} `)
        await query(url, fix)
        expect(await access(human)).toEqual(everything)

        const again = await introspect(dir, url)
        expect(errors(again), JSON.stringify(again.diagnostics)).toEqual([])
        const done = await apply(dir, url, await planned(dir, url))
        expect(errors(done), JSON.stringify(done.diagnostics)).toEqual([])
        expect((done.data as ApplyData).status).toBe("committed")
        expect(await access(human)).toEqual(everything)
        for (const role of [USER, COMMAND])
          expect(await rowsAs(url, role, agent, OPERATORS[0]!)).toBe(0)
      }
    )
  })
})
