import { randomUUID } from "node:crypto"
import pg from "pg"
import { expect, it } from "vitest"
import { buildRuntimeCatalog, compile, promoteInput } from "simetra/compiler"
import {
  PLATFORM_ROLES,
  PROVIDER_API_ROLES,
  type Operation,
  type SessionClaims,
} from "simetra/model"
import {
  createAgentCore,
  createCommandRuntime,
  fromPgPool,
} from "simetra/server"
import {
  ROLE_FILE,
  catalog,
  grant,
  objects,
  policyDomain,
  refAttribute,
  role,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import {
  acceptDebt,
  customTable,
  profileLayer,
  queryAs,
  uuid,
} from "../../../simetra/test/support"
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
import {
  committed,
  ownerLoginOf,
  query,
  seedMember,
  seedUnderMaintenance,
  sessionOf,
  withCopy,
  withIdentityTarget,
  withRuntimeLogin,
} from "./support/db"

/**
 * Промоція прийнятої таблиці з межею агента (`docs/architecture/rights.md`
 * «Act-as і закріплення»): до неї агент рядків не бачить, після неї політики
 * межі немає, і він читає й пише за правами виду. DB-рівень: предмет — рядки, які
 * дає той самий актор до й після `promote` → `plan` → `apply`.
 */
usePromotionCleanup()

const USER = PROVIDER_API_ROLES.user
const WRITER = uuid(9800)
const NOTE = { kind: "Catalog", name: "Note" } as const

const column = (
  id: number,
  name: string,
  physicalName: string,
  type: string
) => ({ id: uuid(id), name, physicalName, type, notNull: true })

const adopted = (table: string) =>
  customTable("Notes", {
    id: uuid(9810),
    physicalName: table,
    rowLevelSecurity: "enabled",
    scope: "org",
    scopeColumn: "orgId",
    columns: [
      column(9811, "id", "id", "UUID"),
      column(9812, "title", "title", "Text"),
      column(9813, "orgId", "org_id", "UUID"),
    ],
    primaryKey: { name: `${table}_pkey`, columns: ["id"] },
    foreignKeys: [
      {
        name: `${table}_org_fk`,
        columns: ["orgId"],
        references: {
          object: { kind: "Catalog", name: "Organization" },
          key: "ref",
        },
      },
    ],
  })

const writer = (grants: object[]) =>
  role(WRITER, "Writer", { scopeKind: "org" }, { grants })

const files = (table: string) => {
  const out = policyDomain(profileLayer(), {
    "custom-tables/Notes/Notes.meta.json": adopted(table),
    // Посилання дає ролі команд `SELECT` на ключ: промоція знімає його сама
    "catalogs/Memo/Memo.meta.json": catalog(uuid(9820), "Memo", "memo", {
      attributes: [
        refAttribute(9821, "note", "note_id", {
          kind: "CustomTable",
          name: "Notes",
        }),
      ],
    }),
    [ROLE_FILE("Writer")]: writer([]),
  })
  out.set(
    "custom-tables/Notes/Notes.sql",
    `CREATE POLICY notes_open ON public.${table} FOR SELECT TO ${USER} USING (true);\n` +
      `GRANT SELECT ON TABLE public.${table} TO ${USER};\n`
  )
  return acceptDebt(out)
}

const promotion = (table: string) =>
  promoteInput.parse({
    target: { name: "Notes" },
    into: { kind: "Catalog", name: "Note", data: { numbering: false } },
    columns: {
      id: { to: "standard", name: "ref" },
      title: { to: "standard", name: "description" },
      orgId: { to: "scope" },
    },
    conversions: {
      [`policy:public.${table}.notes_open`]: "removed",
      [`grant:grant:table:public.${table}:${USER}:select`]: "removed",
    },
  })

it.each([
  ["renamed", "notes"],
  ["under the same name", "note"],
])(
  "a promoted table %s loses the boundary, and the agent works by the rights of the kind",
  async (_, table) => {
    await withIdentityTarget(async (target) => {
      const url = ownerLoginOf(target)
      const boundaries = () =>
        query<{ tablename: string; policyname: string }>(
          target,
          "SELECT tablename, policyname FROM pg_policies WHERE policyname LIKE '%act_closed' AND tablename IN ('note', 'notes')"
        )
      const dir = await projectOf(await files(table))
      expect(errors(await apply(dir, url, await planned(dir, url)))).toEqual([])

      const owner = new pg.Client({ connectionString: target })
      await owner.connect()
      const org = randomUUID()
      const kept = randomUUID()
      let user: string
      const titles = async (session: SessionClaims, from: string) => {
        await owner.query("BEGIN")
        try {
          const result = await queryAs<{ id: string }>(
            owner,
            "user",
            session,
            `SELECT id FROM public.${from}`
          )
          if (!("rows" in result))
            throw new Error(`read refused: ${result.code}`)
          return result.rows.map((r) => r.id)
        } finally {
          await owner.query("ROLLBACK")
        }
      }
      try {
        await seedUnderMaintenance(owner, async () => {
          await owner.query(
            "INSERT INTO public.organization (id) VALUES ($1)",
            [org]
          )
        })
        user = (await seedMember(owner, [org], [WRITER])).user
        await committed(owner, async () => {
          await owner.query(
            `INSERT INTO public.${table} (id, title, org_id) VALUES ($1, 'kept', $2)`,
            [kept, org]
          )
        })
        const human = sessionOf(user)
        const agent: SessionClaims = { ...human, act: { sub: "note-agent" } }
        expect(await boundaries()).toEqual([
          { tablename: table, policyname: `${table}_act_closed` },
        ])
        expect(await titles(human, table)).toEqual([kept])
        expect(await titles(agent, table)).toEqual([])
      } finally {
        // `CREATE DATABASE … TEMPLATE` вимагає, щоб до цілі не було з'єднань
        await owner.end()
      }

      const promoted = await call(
        "promote",
        promotion(table),
        options(dir, url)
      )
      expect(errors(promoted), JSON.stringify(promoted.diagnostics)).toEqual([])
      await writeFiles(
        dir,
        new Map([
          [
            ROLE_FILE("Writer"),
            JSON.stringify(
              writer([
                grant(
                  objects(["Catalog", "Note"]),
                  ["read", "create", "update"],
                  "any"
                ),
              ])
            ),
          ],
        ])
      )
      const plan = await planned(dir, url)
      expect(plan.promotion?.tables).toEqual([
        { schema: "public", from: table, to: "note" },
      ])
      await withCopy(templateOf(url), async (copy) =>
        expect(
          errors(await apply(dir, ownerLoginOf(copy), plan, { rehearse: true }))
        ).toEqual([])
      )
      expect(errors(await apply(dir, url, plan))).toEqual([])
      expect(await boundaries()).toEqual([])

      const { model } = await compile(await readMetadataDir(dir))
      const agent: SessionClaims = {
        ...sessionOf(user),
        act: { sub: "note-agent" },
      }
      await withRuntimeLogin(
        target,
        [PLATFORM_ROLES.command, USER],
        async (login) => {
          const pool = new pg.Pool({ connectionString: login })
          try {
            const core = createAgentCore({
              runtime: await createCommandRuntime({
                database: fromPgPool(pool),
                catalog: buildRuntimeCatalog(model!),
              }),
            })
            const created = randomUUID()
            await core.execute(agent, [
              {
                action: "create",
                object: NOTE,
                id: created,
                values: { org, description: "written" },
              } as unknown as Operation,
            ])
            expect(
              (
                await query<{ id: string }>(
                  target,
                  "SELECT id FROM public.note"
                )
              )
                .map((r) => r.id)
                .sort()
            ).toEqual([kept, created].sort())
            const reader = new pg.Client({ connectionString: target })
            await reader.connect()
            try {
              await reader.query("BEGIN")
              const seen = await queryAs<{ id: string }>(
                reader,
                "user",
                agent,
                "SELECT id FROM public.note"
              )
              expect(
                "rows" in seen && seen.rows.map((r) => r.id).sort()
              ).toEqual([kept, created].sort())
              await reader.query("ROLLBACK")
            } finally {
              await reader.end()
            }
          } finally {
            await pool.end()
          }
        },
        "agent_promotion"
      )
    })
  },
  300_000
)
