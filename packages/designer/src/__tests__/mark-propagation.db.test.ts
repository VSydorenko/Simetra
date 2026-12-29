import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  SIGNAL_OUTBOX,
  quoteIdent,
  type ObjectModule,
  type Operation,
} from "simetra/model"
import { MARK_OWN_DEALS_ROLE_ID } from "../../../simetra/test/support"
import { refusal } from "./command-runtime.support"
import {
  ASSIGNMENTS,
  DEAL,
  LINE,
  NOTE,
  PARTY,
  heldMarkEnv,
  markOp,
  plant,
  withRuntime,
  type MarkEnv,
  type Planted,
} from "./mark-propagation.support"
import {
  committed,
  recordingDatabase,
  seedMember,
  seedUnderMaintenance,
  sessionOf,
  type RecordedStatement,
} from "./support/db"

/**
 * Поширення позначки через `run` (`docs/architecture/server-command.md` «Фази цілей
 * позначки»): форма відповіді справжньої функції переліку, `NULL` у версії ядра цілі, версії
 * рядків, відкат і сигнали — рішення Postgres, порт-фейк їх не доводить.
 */

type Modules = Record<string, ObjectModule<object>>

const target = heldMarkEnv()
let env: MarkEnv
beforeAll(async () => {
  env = await target.open()
}, 180_000)
afterAll(() => target.close(), 60_000)

const all = () => sessionOf(env.all.user)
const under = (owner: string, kind = "party") => ({
  owner_type: kind,
  owner_id: owner,
})
/** Група з підгрупою, угода підгрупи та її рядок. */
const chain = (deal: object = {}): Planted[] => [
  ["G", "party"],
  ["G1", "party", { parent_id: "$G" }],
  ["D", "deal", { ...under("$G1"), ...deal }],
  ["L", "aline", { owner_id: "$D" }],
]
/** «Призначення ролей» іншого учасника з підлеглим рядком `Note`. */
async function seedAssignment() {
  const { members } = await seedMember(env.owner, [env.all.org], [])
  const [assignment, note] = [randomUUID(), randomUUID()]
  await seedUnderMaintenance(env.owner, async () => {
    await env.owner.query(
      "INSERT INTO public.org_role_assignments (id, org_id, subject, archetype) VALUES ($1, $2, $3, $4)",
      [assignment, env.all.org, members[0], MARK_OWN_DEALS_ROLE_ID]
    )
    await env.owner.query(
      "INSERT INTO public.note (id, org_id, owner_id) VALUES ($1, $2, $3)",
      [note, env.all.org, assignment]
    )
  })
  const { rows } = await env.owner.query<{ version: number }>(
    "SELECT version::int AS version FROM public.org_role_assignments WHERE id = $1",
    [assignment]
  )
  return { assignment, note, version: rows[0]!.version }
}
/** Ядра позначки, які рантайм справді виконав, за таблицями. */
const cores = (statements: readonly RecordedStatement[]) =>
  statements.flatMap(
    ({ text }) => /"(\w+)_mark_deletion"/.exec(text)?.[1] ?? []
  )

/** Модулі всіх довідників дерева, що пишуть кожен виклик хука в `seen`. */
function watching(
  keyOf: (id: string) => string,
  seen: string[],
  afterWrite: (key: string) => void = () => undefined
): Modules {
  const watch: ObjectModule<object> = {
    beforeWrite({ ctx, draft }) {
      seen.push(`before ${keyOf(ctx.id)} ${ctx.mark}`)
      return draft
    },
    onWrite({ ctx }) {
      seen.push(`after ${keyOf(ctx.id)} ${ctx.mark}`)
      afterWrite(keyOf(ctx.id))
    },
  }
  return {
    "Catalog.Party": watch,
    "Catalog.Deal": watch,
    "Catalog.Line": watch,
  }
}

describe("mark propagation through run", () => {
  it("marks and unmarks three group levels, the rows of either owner kind and the hierarchy below them", async () => {
    const twin = randomUUID()
    const t = await plant(
      env,
      [
        ["G", "party"],
        ["G1", "party", { parent_id: "$G" }],
        ["G2", "party", { parent_id: "$G1" }],
        // Id постачальника збігається з id групи: власника називає пара.
        ["V", "vendor"],
        ["ofVendor", "deal", under("$V", "vendor")],
        ["D", "deal", under("$G2")],
        // Під позначку потрапляє лише за батьком: власник — постачальник.
        ["D1", "deal", { ...under("$V", "vendor"), parent_id: "$D" }],
        ["L", "aline", { owner_id: "$D1" }],
      ],
      { G1: twin, V: twin }
    )
    const tree = ["D", "D1", "G", "G1", "G2", "L"]
    // Порядок проєкту: власник раніше за підлеглий, рядки довідника — за ключем.
    const byId = (...keys: string[]) =>
      keys.sort((a, b) => (t.id(a) < t.id(b) ? -1 : 1))
    const order = [
      ...["G", ...byId("G1", "G2")].map((key) => ["Party", key] as const),
      ...byId("D", "D1").map((key) => ["Deal", key] as const),
      ["Line", "L"] as const,
    ]
    await withRuntime(env, async (runtime) => {
      for (const value of [true, false]) {
        const before = await t.stored()
        const result = await runtime.run(
          all(),
          markOp(PARTY, t.id("G"), before.G!.version, value)
        )
        const after = await t.stored()
        expect(await t.marked()).toEqual(value ? tree : [])
        expect(result.operations).toEqual([
          {
            row: expect.objectContaining({ ref: t.id("G") }),
            previousVersion: before.G!.version,
            writtenVersion: after.G!.version,
          },
        ])
        expect(
          result.changes.map(({ object, id, version }) => [
            object.name,
            id,
            version,
          ])
        ).toEqual(
          order.map(([name, key]) => [name, t.id(key), after[key]!.version])
        )
      }
    })
  })

  it("unmarking also clears a row marked separately before", async () => {
    const t = await plant(env, [
      ...chain(),
      ["own", "deal", { ...under("$G"), deletion_mark: true }],
    ])
    await withRuntime(env, async (runtime) => {
      const { G } = await t.stored()
      const marked = await runtime.run(
        all(),
        markOp(PARTY, t.id("G"), G!.version)
      )
      // Стан: рядок з потрібним значенням перша команда не чіпала.
      expect(marked.changes.map((c) => t.keyOf(c.id))).toEqual([
        "G",
        "G1",
        "D",
        "L",
      ])
      expect(await t.marked()).toEqual(["D", "G", "G1", "L", "own"])
      const unmarked = await runtime.run(
        all(),
        markOp(PARTY, t.id("G"), (await t.stored()).G!.version, false)
      )
      expect(unmarked.changes).toHaveLength(5)
      expect(await t.marked()).toEqual([])
    })
  })

  // Стан: на саму групу право є, угода — чужого виконавця.
  it("a target without the right refuses before any hook of a target and changes no row", async () => {
    const t = await plant(env, chain({ assignee_id: env.all.member }))
    const seen: string[] = []
    await withRuntime(
      env,
      async (runtime) => {
        const before = await t.stored()
        const mark = () =>
          runtime.run(
            sessionOf(env.own.user),
            markOp(PARTY, t.id("G"), before.G!.version)
          )
        expect(await refusal(mark())).toStrictEqual({
          code: "command.forbidden",
          reason: "subordinate",
          operation: "markDeletion",
          fate: "not_applied",
        })
        expect(await t.stored()).toEqual(before)
        expect(seen).toEqual(["before G true", "after G true"])
        // Контроль: з правом ті самі хуки цілей викликано.
        await committed(env.owner, async () => {
          await env.owner.query(
            "UPDATE public.deal SET assignee_id = $1 WHERE id = $2",
            [env.own.members[0], t.id("D")]
          )
        })
        seen.length = 0
        await mark()
        expect(seen).toEqual(
          ["G", "G1", "D", "L"].flatMap((key) => [
            `before ${key} true`,
            `after ${key} true`,
          ])
        )
      },
      { objectModules: watching((id) => t.keyOf(id), seen) }
    )
  })

  // Відмова хука, а не бази: помилка SQL сама перервала б транзакцію.
  it("a rejection in onWrite of the last target rolls back every phase before it", async () => {
    const t = await plant(env, chain())
    const seen: string[] = []
    let statements: RecordedStatement[] = []
    const modules = watching((id) => t.keyOf(id), seen)
    const line = modules["Catalog.Line"]!
    await withRuntime(
      env,
      async (runtime) => {
        const before = await t.stored()
        expect(
          await refusal(
            runtime.run(all(), markOp(PARTY, t.id("G"), before.G!.version))
          )
        ).toStrictEqual({
          code: "command.rejected",
          reason: "line-locked",
          fate: "not_applied",
        })
        // Стан: усі фази, зокрема остання, відбулися.
        expect(cores(statements)).toEqual(["party", "party", "deal", "aline"])
        expect(statements.filter((s) => s.failed !== undefined)).toEqual([])
        expect(seen.at(-1)).toBe("after L true")
        expect(await t.stored()).toEqual(before)
      },
      {
        objectModules: {
          ...modules,
          "Catalog.Line": {
            ...line,
            async onWrite(input) {
              await line.onWrite!(input)
              input.ctx.reject("line-locked", { path: "description" })
            },
          },
        },
        wrap: (inner) => {
          const recorded = recordingDatabase(inner)
          statements = recorded.statements
          return recorded.database
        },
      }
    )
  })

  it("ctx.run(markDeletion) of a hook spreads the mark too", async () => {
    const t = await plant(env, [
      ...chain(),
      ["V", "vendor"],
      ["outside", "deal", under("$V", "vendor")],
    ])
    const before = await t.stored()
    await withRuntime(
      env,
      async (runtime) => {
        const { changes } = await runtime.run(all(), {
          action: "update",
          object: DEAL,
          id: t.id("outside"),
          expectedVersion: before.outside!.version,
          values: { description: "closed" },
        })
        expect(changes.map(({ id }) => t.keyOf(id))).toEqual([
          "outside",
          "G",
          "G1",
          "D",
          "L",
        ])
        expect(await t.marked()).toEqual(["D", "G", "G1", "L"])
      },
      {
        objectModules: {
          "Catalog.Deal": {
            async onWrite({ ctx }) {
              if (ctx.action !== "update") return
              await ctx.run(markOp(PARTY, t.id("G"), before.G!.version))
            },
          },
        },
      }
    )
  })

  it("a predefined target refuses the mark and does not hinder unmarking", async () => {
    const t = await plant(env, [
      ["G", "party"],
      ["fixed", "party", { parent_id: "$G", predefined_name: "fixed" }],
      ["marked", "party", { deletion_mark: true }],
      ["D", "deal", { ...under("$marked"), deletion_mark: true }],
      ["base", "party", { parent_id: "$marked", predefined_name: "base" }],
    ])
    await withRuntime(env, async (runtime) => {
      const before = await t.stored()
      expect(
        await refusal(
          runtime.run(all(), markOp(PARTY, t.id("G"), before.G!.version))
        )
      ).toStrictEqual({
        code: "command.invalid",
        reason: "predefined",
        fate: "not_applied",
      })
      expect(await t.stored()).toEqual(before)
      await runtime.run(
        all(),
        markOp(PARTY, t.id("marked"), before.marked!.version, false)
      )
      expect(await t.marked()).toEqual([])
    })
  })

  it("a rights catalog spreads the mark to its subordinate rows", async () => {
    const { assignment, note, version } = await seedAssignment()
    await withRuntime(env, async (runtime) => {
      const result = await runtime.run(
        all(),
        markOp(ASSIGNMENTS, assignment, version)
      )
      expect(result.changes.map(({ object, id }) => [object.name, id])).toEqual(
        [
          [ASSIGNMENTS.name, assignment],
          [NOTE.name, note],
        ]
      )
    })
    const { rows } = await env.owner.query(
      `SELECT deletion_mark AS mark FROM public.org_role_assignments WHERE id = $1
       UNION ALL SELECT deletion_mark FROM public.note WHERE id = $2`,
      [assignment, note]
    )
    expect(rows).toEqual([{ mark: true }, { mark: true }])
  })

  // Пакет, у якому рядок змінила лише платформа, проходить, а зміна хука
  // не губиться. Хук кореня міняє рядок до фази цілі: версія «до» тоді не
  // версія операції.
  describe("a batch of the group and its row", () => {
    const text = { values: { description: "batch" } }
    const update = { action: "update", object: DEAL, ...text } as const
    type Case = {
      row: "D" | "L"
      /** Значення позначки групи в пакеті. */
      mark: boolean
      /** Ядро пізнішої операції: конфлікт має дати саме воно. */
      core: string
      batch: (row: string, version: number, mark: Operation) => Operation[]
      done: (state: { published: boolean | null; row?: object }) => void
    }
    it.each<[string, Case]>([
      [
        "update with its own version",
        {
          row: "D",
          mark: true,
          core: "deal_save",
          batch: (id, version, mark) => [
            mark,
            { ...update, id, expectedVersion: version },
          ],
          done: ({ row }) =>
            expect(row).toMatchObject({ mark: true, description: "batch" }),
        },
      ],
      [
        "update with the inherited version",
        {
          row: "D",
          mark: true,
          core: "deal_save",
          batch: (id, version, mark) => [
            { ...update, id, expectedVersion: version, values: {} },
            mark,
            { ...update, id },
          ],
          done: ({ row }) =>
            expect(row).toMatchObject({ mark: true, description: "batch" }),
        },
      ],
      [
        "publish",
        {
          row: "L",
          mark: false,
          core: "aline_publish",
          batch: (id, version, mark) => [
            mark,
            { action: "publish", object: LINE, id, expectedVersion: version },
          ],
          done: ({ row, published }) => {
            expect(row).toMatchObject({ mark: false })
            expect(published).toBe(true)
          },
        },
      ],
      [
        "unpublish",
        {
          row: "L",
          mark: false,
          core: "aline_unpublish",
          batch: (id, version, mark) => [
            mark,
            { action: "unpublish", object: LINE, id, expectedVersion: version },
          ],
          done: ({ row, published }) => {
            expect(row).toMatchObject({ mark: false })
            expect(published).toBe(false)
          },
        },
      ],
    ])("%s", async (_, { row, mark, core, batch, done }) => {
      const t = await plant(
        env,
        chain().map(([key, table, values]) => [
          key,
          table,
          { ...values, deletion_mark: !mark },
        ])
      )
      const object = row === "D" ? DEAL : LINE
      const before = await t.stored()
      const operations = batch(
        t.id(row),
        before[row]!.version,
        markOp(PARTY, t.id("G"), before.G!.version, mark)
      )
      const hook: ObjectModule<object> = {
        async onWrite({ ctx }) {
          if (ctx.id !== t.id("G")) return
          const { rows } = await ctx.read({ object, id: t.id(row) })
          await ctx.run({
            action: "update",
            object,
            id: t.id(row),
            expectedVersion: rows[0]!.version as number,
            values: { description: "hook" },
          })
        },
      }
      let statements: RecordedStatement[] = []
      await withRuntime(
        env,
        async (runtime) => {
          expect(await refusal(runtime.run(all(), operations))).toStrictEqual({
            code: "command.conflict",
            reason: "version",
            object,
            currentVersion: expect.any(Number),
            fate: "not_applied",
          })
          // Позначка й усі її цілі пройшли, а відмовило ядро пізнішої операції.
          expect(cores(statements)).toEqual(["party", "party", "deal", "aline"])
          const failed = statements.filter((s) => s.failed !== undefined)
          expect(failed).toHaveLength(1)
          expect(failed[0]!.text).toContain(`"${core}"`)
          expect(failed[0]!.params.join()).toContain(t.id(row))
          expect(await t.stored()).toEqual(before)
        },
        {
          objectModules: { "Catalog.Party": hook },
          wrap: (inner) => {
            const recorded = recordingDatabase(inner)
            statements = recorded.statements
            return recorded.database
          },
        }
      )
      await withRuntime(env, (runtime) => runtime.run(all(), operations))
      const { rows } = await env.owner.query<{ published: boolean }>(
        "SELECT published FROM public.aline WHERE id = $1",
        [t.id("L")]
      )
      done({
        row: (await t.stored())[row],
        published: rows[0]?.published ?? null,
      })
    })
  })

  it("above the merge threshold every catalog of the targets is invalidated", async () => {
    const t = await plant(env, chain())
    const outbox = `${quoteIdent(SIGNAL_OUTBOX.schema)}.${quoteIdent(SIGNAL_OUTBOX.name)}`
    const { rows: last } = await env.owner.query<{ id: string }>(
      `SELECT coalesce(max(id), 0)::text AS id FROM ${outbox}`
    )
    await withRuntime(
      env,
      async (runtime) =>
        runtime.run(
          all(),
          markOp(PARTY, t.id("G"), (await t.stored()).G!.version)
        ),
      { signalMergeThreshold: 1 }
    )
    const { rows } = await env.owner.query<{
      payload: { channel: string; data: { op: string } }
    }>(`SELECT payload FROM ${outbox} WHERE id > $1::bigint ORDER BY id`, [
      last[0]!.id,
    ])
    const catalogOf = (channel: string) =>
      env.catalog.objects.find((o) => channel.includes(o.id))?.name
    expect(
      rows.map(({ payload }) => [catalogOf(payload.channel), payload.data.op])
    ).toEqual([
      ["Party", "markDeletion"],
      ["Party", "invalidate"],
      ["Deal", "invalidate"],
      ["Line", "invalidate"],
    ])
  })

  // Відмова на `COMMIT`: порушення настає у фазі цілі, а відмову дає вже
  // команда, тож вона називає об'єкт, але не id рядка й не версію.
  it("a deferred constraint broken by a target's hook refuses on COMMIT, unreduced", async () => {
    const t = await plant(env, chain())
    const { assignment, version } = await seedAssignment()
    const { rows } = await env.owner.query<{ name: string }>(
      `SELECT conname AS name FROM pg_constraint
       WHERE contype = 'f' AND conrelid = 'public.note'::regclass AND confrelid = 'public.org_role_assignments'::regclass`
    )
    expect(rows).toHaveLength(1)
    const defer = (how: string) =>
      env.owner.query(
        `ALTER TABLE public.note ALTER CONSTRAINT ${quoteIdent(rows[0]!.name)} ${how}`
      )
    const before = await t.stored()
    let statements: RecordedStatement[] = []
    await defer("DEFERRABLE INITIALLY DEFERRED")
    try {
      await withRuntime(
        env,
        async (runtime) => {
          expect(
            await refusal(
              runtime.run(all(), markOp(PARTY, t.id("G"), before.G!.version))
            )
          ).toStrictEqual({
            code: "command.invalid",
            reason: "referenced",
            object: ASSIGNMENTS,
            fate: "not_applied",
          })
        },
        {
          objectModules: {
            "Catalog.Line": {
              async onWrite({ ctx }) {
                await ctx.run({
                  action: "delete",
                  object: ASSIGNMENTS,
                  id: assignment,
                  expectedVersion: version,
                })
              },
            },
          },
          wrap: (inner) => {
            const recorded = recordingDatabase(inner)
            statements = recorded.statements
            return recorded.database
          },
        }
      )
    } finally {
      await defer("NOT DEFERRABLE")
    }
    // Стан: відмовила база, саме на `COMMIT`.
    expect(statements.filter((s) => s.failed !== undefined)).toEqual([
      expect.objectContaining({
        text: "COMMIT",
        failed: expect.objectContaining({ code: "23503" }),
      }),
    ])
    expect(await t.stored()).toEqual(before)
  })

  // Епоха версій викликача (`docs/architecture/server-command.md` «Кроки
  // команди», крок 7): звірка — після фаз цілей, і відкочує їх лише Postgres.
  describe("versionEpoch of the caller", () => {
    const OUTBOX = `${quoteIdent(SIGNAL_OUTBOX.schema)}.${quoteIdent(SIGNAL_OUTBOX.name)}`
    const signals = async () =>
      (
        await env.owner.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ${OUTBOX}`
        )
      ).rows[0]!.n
    const epochNow = async () =>
      (
        await env.owner.query<{ epoch: string }>(
          "SELECT simetra.row_version_epoch() AS epoch"
        )
      ).rows[0]!.epoch
    /** Нова епоха бази; повертає стару й чинну. */
    async function resetEpoch() {
      const old = await epochNow()
      await env.owner.query("SELECT simetra.reset_row_version_epoch()")
      const current = await epochNow()
      expect(current).not.toBe(old)
      return { old, current }
    }

    it("a foreign epoch with an equal version rolls back the row and its targets; the current one marks them all", async () => {
      const t = await plant(env, chain())
      const read = await t.stored()
      const { old, current } = await resetEpoch()
      // Чуже значення під тим самим номером: звичайний запис номер підняв би.
      await committed(env.owner, async () => {
        await env.owner.query("ALTER TABLE public.party DISABLE TRIGGER USER")
        await env.owner.query(
          "UPDATE public.party SET description = 'foreign' WHERE id = $1",
          [t.id("G")]
        )
        await env.owner.query("ALTER TABLE public.party ENABLE TRIGGER USER")
      })
      const before = await t.stored()
      expect(before).toEqual({
        ...read,
        G: { ...read.G!, description: "foreign" },
      })
      const sent = await signals()
      const ran: string[] = []
      const counting: ObjectModule<object> = {
        onWrite({ ctx }) {
          ctx.afterCommit(() => {
            ran.push(t.keyOf(ctx.id))
          })
        },
      }
      let statements: RecordedStatement[] = []
      await withRuntime(
        env,
        async (runtime) => {
          const mark = markOp(PARTY, t.id("G"), read.G!.version)
          const refused = await refusal(
            runtime.run(all(), mark, { versionEpoch: old })
          )
          // Стан — перед кодом відмови: звірка після `COMMIT` дала б той самий
          // код над уже позначеним деревом.
          expect(await t.stored()).toEqual(before)
          expect(ran).toEqual([])
          expect(await signals()).toBe(sent)
          // Усі фази відбулися, а епоху прочитано раз і після останньої.
          expect(
            statements.flatMap((s) =>
              s.text.includes("row_version_epoch") ? ["epoch"] : cores([s])
            )
          ).toEqual(["party", "party", "deal", "aline", "epoch"])
          expect(refused).toStrictEqual({
            code: "command.conflict",
            reason: "version",
            object: PARTY,
            fate: "not_applied",
          })

          // Контроль: з чинною епохою та сама команда позначає всіх.
          await runtime.run(all(), mark, { versionEpoch: current })
          expect(await t.marked()).toEqual(["D", "G", "G1", "L"])
          expect(ran).toEqual(["G", "G1", "D", "L"])
          expect(await signals()).toBeGreaterThan(sent)
        },
        {
          objectModules: {
            "Catalog.Party": counting,
            "Catalog.Deal": counting,
            "Catalog.Line": counting,
          },
          wrap: (inner) => {
            const recorded = recordingDatabase(inner)
            statements = recorded.statements
            return recorded.database
          },
        }
      )
    })

    it("without the field an equal version of another epoch marks the row and its targets", async () => {
      const t = await plant(env, chain())
      const { G } = await t.stored()
      await resetEpoch()
      await withRuntime(env, (runtime) =>
        runtime.run(all(), markOp(PARTY, t.id("G"), G!.version))
      )
      expect(await t.marked()).toEqual(["D", "G", "G1", "L"])
    })

    // Версію групи дає ланцюг пакета, версію цілі — ядро: клієнт не дав жодної.
    it("versions T3 reads itself need no epoch of the caller", async () => {
      const { old } = await resetEpoch()
      const [group, child] = [randomUUID(), randomUUID()]
      const create = (id: string, values: object = {}): Operation => ({
        action: "create",
        object: PARTY,
        id,
        values: { description: "Party", org: env.all.org, ...values },
      })
      const { changes } = await withRuntime(env, (runtime) =>
        runtime.run(
          all(),
          [
            create(group, { isFolder: true }),
            create(child, { parent: group }),
            { action: "markDeletion", object: PARTY, id: group, mark: true },
          ],
          { versionEpoch: old }
        )
      )
      // Стан: фаза цілі відбулася.
      expect(changes.map(({ id, operation }) => [id, operation])).toEqual([
        [group, "create"],
        [child, "create"],
        [group, "markDeletion"],
        [child, "markDeletion"],
      ])
      const { rows } = await env.owner.query(
        "SELECT deletion_mark AS mark FROM public.party WHERE id = ANY($1::uuid[])",
        [[group, child]]
      )
      expect(rows).toEqual([{ mark: true }, { mark: true }])
    })
  })
})
