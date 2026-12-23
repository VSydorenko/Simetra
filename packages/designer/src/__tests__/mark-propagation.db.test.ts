import { randomUUID } from "node:crypto"
import pg from "pg"
import { describe, expect, it } from "vitest"
import { buildRuntimeCatalog, compile } from "simetra/compiler"
import { PLATFORM_ROLES } from "simetra/model"
import { createCommandRuntime, fromPgPool } from "simetra/server"
import {
  MARK_ALL_ROLE_ID,
  MARK_OWN_DEALS_ROLE_ID,
  markPropagationLayer,
  policyDomain,
  profileLayer,
} from "../../../simetra/test/support"
import { REQUEST_ROLE, refusal } from "./command-runtime.support"
import {
  committed,
  seedMarker,
  seedMember,
  seedRuntimeActor,
  sessionOf,
  withModelTarget,
  withRuntimeLogin,
} from "./support/db"

/**
 * Поширення позначки через `run` (спека поширення позначки §5.4): форма
 * відповіді справжньої функції переліку, `NULL` у версії ядра цілі й права
 * над рядками — рішення Postgres, порт-фейк їх не доводить.
 */

const PARTY = { kind: "Catalog" as const, name: "Party" }

describe("mark propagation through run", () => {
  it("marks a group, unmarks it, and refuses on a target without the right", async () => {
    const { model, diagnostics } = await compile(
      policyDomain(markPropagationLayer(), profileLayer())
    )
    expect(diagnostics).toEqual([])
    const catalog = buildRuntimeCatalog(model!)
    await withModelTarget(model!, async (url) => {
      const owner = new pg.Client({ connectionString: url })
      await owner.connect()
      try {
        await seedMarker(owner, catalog)
        const all = await seedRuntimeActor(owner, [MARK_ALL_ROLE_ID])
        const own = await seedMember(owner, [all.org], [MARK_OWN_DEALS_ROLE_ID])
        const [group, child, deal, line] = Array.from({ length: 4 }, () =>
          randomUUID()
        ) as [string, string, string, string]
        await committed(owner, async () => {
          await owner.query(
            "INSERT INTO public.party (id, org_id, parent_id) VALUES ($1, $3, NULL), ($2, $3, $1)",
            [group, child, all.org]
          )
          await owner.query(
            "INSERT INTO public.deal (id, org_id, owner_type, owner_id, assignee_id) VALUES ($1, $2, 'party', $3, $4)",
            [deal, all.org, child, all.member]
          )
          await owner.query(
            "INSERT INTO public.aline (id, org_id, owner_id) VALUES ($1, $2, $3)",
            [line, all.org, deal]
          )
        })
        /** Позначка й версія кожного рядка в базі — повз рантайм. */
        const stored = async () =>
          (
            await owner.query<{ id: string; mark: boolean; version: number }>(
              `SELECT id, deletion_mark AS mark, version::int AS version FROM (
                 SELECT id, deletion_mark, version, 1 AS n FROM public.party WHERE parent_id IS NULL
                 UNION ALL SELECT id, deletion_mark, version, 2 FROM public.party WHERE parent_id IS NOT NULL
                 UNION ALL SELECT id, deletion_mark, version, 3 FROM public.deal
                 UNION ALL SELECT id, deletion_mark, version, 4 FROM public.aline
               ) r ORDER BY n`
            )
          ).rows
        const rows = [group, child, deal, line]

        await withRuntimeLogin(
          url,
          [PLATFORM_ROLES.command, REQUEST_ROLE],
          async (login) => {
            const pool = new pg.Pool({ connectionString: login })
            try {
              const runtime = await createCommandRuntime({
                database: fromPgPool(pool),
                catalog,
              })
              const mark = async (user: string, value: boolean) =>
                runtime.run(sessionOf(user), {
                  action: "markDeletion",
                  object: PARTY,
                  id: group,
                  expectedVersion: (await stored())[0]!.version,
                  mark: value,
                })

              for (const value of [true, false]) {
                const before = (await stored())[0]!.version
                const result = await mark(all.user, value)
                const after = await stored()
                expect(after.map(({ id, mark }) => [id, mark])).toEqual(
                  rows.map((id) => [id, value])
                )
                expect(result.operations).toEqual([
                  {
                    row: expect.objectContaining({ ref: group }),
                    previousVersion: before,
                    writtenVersion: after[0]!.version,
                  },
                ])
                // Порядок проєкту: власник раніше за підлеглий довідник.
                expect(
                  result.changes.map(({ object, id, version }) => [
                    object.name,
                    id,
                    version,
                  ])
                ).toEqual(
                  ["Party", "Party", "Deal", "Line"].map((name, i) => [
                    name,
                    rows[i],
                    after[i]!.version,
                  ])
                )
              }

              // Стан: на саму групу право є, угода — чужого виконавця.
              const before = await stored()
              expect(await refusal(mark(own.user, true))).toStrictEqual({
                code: "command.forbidden",
                reason: "subordinate",
                fate: "not_applied",
              })
              expect(await stored()).toEqual(before)
              await committed(owner, async () => {
                await owner.query(
                  "UPDATE public.deal SET assignee_id = $1 WHERE id = $2",
                  [own.members[0], deal]
                )
              })
              expect((await mark(own.user, true)).changes).toHaveLength(4)
            } finally {
              await pool.end()
            }
          }
        )
      } finally {
        await owner.end()
      }
    })
  }, 120_000)
})
