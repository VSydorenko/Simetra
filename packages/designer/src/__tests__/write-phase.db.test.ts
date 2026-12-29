import { randomUUID } from "node:crypto"
import type pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type {
  CommandError,
  MetadataRef,
  ObjectModule,
  Operation,
  SessionClaims,
} from "simetra/model"
import {
  ROLE_FILE,
  grant,
  objects,
  role,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import { uuid } from "../../../simetra/test/support"
import { session } from "./command-sessions.support"
import {
  LINE,
  PARTY,
  heldMarkEnv,
  markOp,
  plant,
  withRuntime,
  type MarkEnv,
} from "./mark-propagation.support"
import {
  asSuperuser,
  commandRefusal,
  seedMember,
  seedRuntimeActor,
  seedUnderMaintenance,
  sessionOf,
  type SeededMember,
} from "./support/db"

/**
 * Фаза запису об'єкта з `beforeWrite` і без нього (ADR-0204): хто запускає код
 * застосунку, що бачить хук і чи однакові відповіді двох шляхів. Право, замок і
 * порядок перевірок вирішує Postgres; порядок операторів — у
 * `phase-admission.test.ts`.
 */

const READER_ID = uuid(8895)
const target = heldMarkEnv({
  // Лише читає угоди й рядки: рядок бачить, а змінити не може.
  [ROLE_FILE("DealReader")]: role(
    READER_ID,
    "DealReader",
    { scopeKind: "org" },
    {
      grants: [
        grant(
          objects(["Catalog", "Deal"], ["Catalog", "Line"]),
          ["read"],
          "any"
        ),
      ],
    }
  ),
  "catalogs/Line/Line.meta.json": {
    tabularSections: [
      {
        id: uuid(8896),
        name: "parts",
        physicalName: "aline_parts",
        attributes: [
          {
            id: uuid(8897),
            name: "note",
            physicalName: "note",
            type: "String",
            length: 50,
          },
        ],
      },
    ],
  },
})

let env: MarkEnv
let reader: SeededMember
/** Користувач іншого тенанта з усіма правами там. */
let stranger: { org: string; user: string }
let observer: pg.Client

beforeAll(async () => {
  env = await target.open()
  reader = await seedMember(env.owner, [env.all.org], [READER_ID])
  stranger = await seedRuntimeActor(env.owner)
  observer = await session(asSuperuser(env.url))
}, 180_000)
afterAll(async () => {
  await observer?.end()
  await target.close()
}, 60_000)

type Modules = Record<string, ObjectModule<object>>

/** Новий код рядка: у межах тенанта він унікальний. */
const freshCode = () => randomUUID().slice(0, 8)

/** Угода `D` в організації `all` і рядок `L` під нею. */
const pair = (code = freshCode()) =>
  plant(env, [
    ["G", "party"],
    [
      "D",
      "deal",
      { owner_type: "party", owner_id: "$G", assignee_id: env.all.member },
    ],
    ["L", "aline", { owner_id: "$D", description: "old", code }],
  ])

/** Модуль, що пише кожен свій `beforeWrite` у `seen` і чернетки не міняє. */
const watching = (seen: string[]): ObjectModule<object> => ({
  beforeWrite({ ctx, draft }) {
    seen.push(`${ctx.object.name} ${ctx.action}`)
    return draft
  },
})
const all = () => sessionOf(env.all.user)
const NO_RIGHT = { code: "command.forbidden", reason: "no-right" } as const

describe("no application code runs without the right", () => {
  const line = (id: string, expectedVersion: number) => ({
    object: LINE,
    id,
    expectedVersion,
  })
  const changes: [string, (id: string, version: number) => Operation][] = [
    [
      "update",
      (id, v) => ({
        ...line(id, v),
        action: "update",
        values: { description: "new" },
      }),
    ],
    ["markDeletion", (id, v) => markOp(LINE, id, v)],
    ["publish", (id, v) => ({ ...line(id, v), action: "publish" })],
    ["unpublish", (id, v) => ({ ...line(id, v), action: "unpublish" })],
  ]

  // Рядок, який людина бачить, але змінити не може; рядок чужого тенанта;
  // рядок, якого немає. Відповідь одна, інакше вона розповіла б, що рядок є.
  it.each(changes)("%s of an existing row", async (action, of) => {
    const t = await pair()
    const { version } = (await t.stored()).L!
    const seen: string[] = []
    await withRuntime(
      env,
      async (runtime) => {
        const visible = await runtime.read(sessionOf(reader.user), {
          object: LINE,
          id: t.id("L"),
        })
        expect(visible.rows).toHaveLength(1)
        for (const [who, id] of [
          [reader.user, t.id("L")],
          [stranger.user, t.id("L")],
          [env.all.user, randomUUID()],
        ] as const)
          expect(
            await commandRefusal(runtime.run(sessionOf(who), of(id, version)))
          ).toEqual({ ...NO_RIGHT, operation: action, fate: "not_applied" })
        expect(seen).toEqual([])
        // Контроль: з правом той самий хук іде.
        await runtime.run(all(), of(t.id("L"), version))
        expect(seen).toEqual([`Line ${action}`])
      },
      { objectModules: { "Catalog.Line": watching(seen) } }
    )
  })

  it("create: without the right, in a foreign scope and in one that does not exist", async () => {
    const t = await pair()
    const seen: string[] = []
    const create = (org: string): Operation => ({
      action: "create",
      object: LINE,
      id: randomUUID(),
      values: { description: "Line", org, owner: t.id("D") },
    })
    await withRuntime(
      env,
      async (runtime) => {
        for (const [who, org] of [
          [reader.user, env.all.org],
          [env.all.user, stranger.org],
          [env.all.user, randomUUID()],
        ] as const) {
          const refused = (rt: typeof runtime) =>
            commandRefusal(rt.run(sessionOf(who), create(org)))
          const hooked = await refused(runtime)
          expect(hooked).toEqual({
            ...NO_RIGHT,
            operation: "create",
            fate: "not_applied",
          })
          // Без хука судить саме ядро, а відповідь та сама.
          expect(await withRuntime(env, refused)).toEqual(hooked)
        }
        expect(seen).toEqual([])
        await runtime.run(all(), create(env.all.org))
        expect(seen).toEqual(["Line create"])
      },
      { objectModules: { "Catalog.Line": watching(seen) } }
    )
  })

  // Право на цілі судить перелік, а вдруге — замок самої цілі: між ними стоїть
  // код застосунку попередніх цілей.
  it("a mark target whose right was lost after the list", async () => {
    const own = await seedMember(env.owner, [env.all.org], [])
    const assignment = randomUUID()
    const { rows } = await env.owner.query<{ archetype: string }>(
      "SELECT archetype FROM public.org_role_assignments WHERE subject = $1",
      [env.all.member]
    )
    await seedUnderMaintenance(env.owner, async () => {
      await env.owner.query(
        "INSERT INTO public.org_role_assignments (id, org_id, subject, archetype) VALUES ($1, $2, $3, $4)",
        [assignment, env.all.org, own.members[0], rows[0]!.archetype]
      )
    })
    const t = await pair()
    const before = await t.stored()
    const seen: string[] = []
    await withRuntime(
      env,
      async (runtime) => {
        expect(
          await commandRefusal(
            runtime.run(
              sessionOf(own.user),
              markOp(PARTY, t.id("G"), before.G!.version)
            )
          )
        ).toEqual({
          code: "command.forbidden",
          reason: "subordinate",
          fate: "not_applied",
        })
      },
      {
        objectModules: {
          "Catalog.Deal": {
            ...watching(seen),
            async onWrite() {
              await seedUnderMaintenance(env.owner, async () => {
                await env.owner.query(
                  "DELETE FROM public.org_role_assignments WHERE id = $1",
                  [assignment]
                )
              })
            },
          },
          "Catalog.Line": watching(seen),
        },
      }
    )
    expect(seen).toEqual(["Deal markDeletion"])
    expect(await t.stored()).toEqual(before)
  })

  it("a right revoked between the lock and the core is refused by the core", async () => {
    const own = await seedMember(env.owner, [env.all.org], [])
    const assignment = randomUUID()
    await seedUnderMaintenance(env.owner, async () => {
      await env.owner.query(
        `INSERT INTO public.org_role_assignments (id, org_id, subject, archetype)
         SELECT $1, $2, $3, archetype FROM public.org_role_assignments WHERE subject = $4`,
        [assignment, env.all.org, own.members[0], env.all.member]
      )
    })
    const t = await pair()
    const before = await t.stored()
    let hooks = 0
    await withRuntime(
      env,
      async (runtime) => {
        expect(
          await commandRefusal(
            runtime.run(sessionOf(own.user), {
              ...line(t.id("L"), before.L!.version),
              action: "update",
              values: { description: "new" },
            })
          )
        ).toEqual({ ...NO_RIGHT, operation: "update", fate: "not_applied" })
      },
      {
        objectModules: {
          "Catalog.Line": {
            async beforeWrite({ draft }) {
              hooks++
              await seedUnderMaintenance(env.owner, async () => {
                await env.owner.query(
                  "DELETE FROM public.org_role_assignments WHERE id = $1",
                  [assignment]
                )
              })
              return draft
            },
          },
        },
      }
    )
    // Стан: замок право мав, і хук пройшов.
    expect(hooks).toBe(1)
    expect(await t.stored()).toEqual(before)
  })
})

/**
 * Один об'єкт, один вхід, два шляхи: ядро саме чи замок і ядро. Відмова,
 * причина й версія «до» мусять збігатися, інакше хук міняв би правила об'єкта.
 */
describe("an object with an empty hook answers as one without it", () => {
  interface Row {
    id: string
    /** Версія рядка в базі на мить команди. */
    version: number
    /** Версія, яку знав клієнт до чужої зміни. */
    stale: number
  }
  interface Case {
    /** Хто пише: типово той, хто має всі права. */
    as?: () => SessionClaims
    /** Чужа зміна між читанням клієнта й записом. */
    foreign?: Record<string, unknown>
    /** Стан рядка до чужої зміни, колонками. */
    given?: Record<string, unknown>
    op: (row: Row) => unknown
    /** Відмова чи `"done"`. */
    outcome: Omit<CommandError, "fate" | "object"> | "done"
  }
  const FIELDS = {
    values: { description: "mine" },
    expectedValues: { description: "old" },
  }
  const update = (row: Row, rest: object) => ({
    action: "update",
    object: LINE,
    id: row.id,
    expectedVersion: row.stale,
    ...rest,
  })
  const asReader = () => sessionOf(reader.user)
  /** ТЧ без рядка, який у базі є. */
  const missingPart = { tabularSections: { parts: [] } }

  it.each<[string, Case]>([
    [
      "another version",
      {
        foreign: { code: "another" },
        op: (row) => update(row, { values: { description: "mine" } }),
        outcome: { code: "command.conflict", reason: "version" },
      },
    ],
    [
      "by fields: the same field",
      {
        foreign: { description: "theirs" },
        op: (row) => update(row, FIELDS),
        outcome: { code: "command.conflict", reason: "fields" },
      },
    ],
    [
      "by fields: another field",
      {
        foreign: { code: "another" },
        op: (row) => update(row, FIELDS),
        outcome: "done",
      },
    ],
    [
      "by version: nothing changed",
      {
        op: (row) => update(row, { values: { description: "mine" } }),
        outcome: "done",
      },
    ],
    [
      "no right over a visible row",
      { as: asReader, op: (row) => update(row, FIELDS), outcome: NO_RIGHT },
    ],
    [
      "a row of another tenant",
      {
        as: () => sessionOf(stranger.user),
        op: (row) => update(row, FIELDS),
        outcome: NO_RIGHT,
      },
    ],
    [
      "a field without its expected value",
      {
        op: (row) =>
          update(row, { ...FIELDS, values: { ...FIELDS.values, code: "Y" } }),
        outcome: { code: "command.invalid", path: "expectedValues" },
      },
    ],
    [
      "fields together with a section",
      {
        op: (row) => update(row, { ...FIELDS, tabularSections: { parts: [] } }),
        outcome: { code: "command.invalid", path: "expectedValues" },
      },
    ],
    [
      "no right, another version and another value at once",
      {
        as: asReader,
        foreign: { description: "theirs" },
        op: (row) => update(row, FIELDS),
        outcome: NO_RIGHT,
      },
    ],
    [
      "a section without a stored row",
      {
        op: (row) => update(row, missingPart),
        outcome: { code: "command.invalid", reason: "tabular-rows-missing" },
      },
    ],
    [
      "a section without a stored row, and no right",
      {
        as: asReader,
        op: (row) => update(row, missingPart),
        outcome: NO_RIGHT,
      },
    ],
    [
      "a section without a stored row, and another version",
      {
        foreign: { code: "another" },
        op: (row) => update(row, missingPart),
        outcome: { code: "command.conflict", reason: "version" },
      },
    ],
    [
      "a mark of another version without the right",
      {
        as: asReader,
        foreign: { code: "another" },
        op: (row) => markOp(LINE, row.id, row.stale),
        outcome: NO_RIGHT,
      },
    ],
    [
      "a mark",
      { op: (row) => markOp(LINE, row.id, row.version), outcome: "done" },
    ],
    [
      "a publication of a marked row of another version",
      {
        given: { deletion_mark: true },
        foreign: { code: "another" },
        op: ({ id, stale }) => ({
          action: "publish",
          object: LINE,
          id,
          expectedVersion: stale,
        }),
        outcome: { code: "command.conflict", reason: "version" },
      },
    ],
    [
      "a publication of a marked row",
      {
        given: { deletion_mark: true },
        op: ({ id, version }) => ({
          action: "publish",
          object: LINE,
          id,
          expectedVersion: version,
        }),
        outcome: { code: "command.invalid", reason: "marked" },
      },
    ],
  ])("%s", async (_, { as = all, foreign, given, op, outcome }) => {
    const answers: unknown[] = []
    let hooks = 0
    const empty: Modules = {
      "Catalog.Line": {
        beforeWrite({ draft }) {
          hooks++
          return draft
        },
      },
    }
    for (const objectModules of [{}, empty]) {
      const t = await pair()
      const id = t.id("L")
      const change = async (values: Record<string, unknown> = {}) => {
        for (const [column, value] of Object.entries(values))
          await env.owner.query(
            `UPDATE public.aline SET ${column} = $2 WHERE id = $1`,
            [id, column === "code" ? freshCode() : value]
          )
      }
      await env.owner.query(
        "INSERT INTO public.aline_parts (id, org_id, parent_id, line_number, note) VALUES ($1, $2, $3, 1, 'n')",
        [randomUUID(), env.all.org, id]
      )
      await change(given)
      const stale = (await t.stored()).L!.version
      await change(foreign)
      const { version } = (await t.stored()).L!
      expect(version === stale).toBe(foreign === undefined)
      answers.push(
        await withRuntime(
          env,
          (runtime) =>
            runtime
              .run(as(), op({ id, version, stale }) as Operation)
              .then(({ operations: [done] }) => ({
                done: true,
                previous: done!.previousVersion === version,
              }))
              .catch(async (error: unknown) => {
                const { currentVersion, ...rest } = await commandRefusal(
                  Promise.reject(error as Error)
                )
                return {
                  ...rest,
                  ...(currentVersion === undefined
                    ? {}
                    : { current: currentVersion === version }),
                }
              }),
          { objectModules }
        )
      )
    }
    const [plain, hooked] = answers
    expect(hooked).toEqual(plain)
    if (outcome === "done") {
      expect(plain).toEqual({ done: true, previous: true })
      expect(hooks).toBe(1)
      return
    }
    expect(plain).toMatchObject(outcome)
    if (outcome.code === "command.conflict")
      expect(plain).toMatchObject({ current: true })
  })
})

describe("two people over one object with beforeWrite", () => {
  /** Чекає, доки сесія `name` стане на замок рядка. */
  async function waiting(name: string) {
    for (let waited = 0; waited < 10_000; waited += 50) {
      const { rows } = await observer.query(
        "SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND datname = current_database() AND wait_event_type = 'Lock'",
        [name]
      )
      if (rows.length > 0) return
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new Error(`the command ${name} never waited on a lock`)
  }

  /**
   * Перша команда стоїть у хуку, друга стала в чергу на її рядок. Повертає,
   * чим скінчилась друга, і який опис рядка бачив кожен хук.
   */
  async function meet(second: (code: string) => object) {
    const code = freshCode()
    const t = await pair(code)
    const id = t.id("L")
    const { version } = (await t.stored()).L!
    const seen: unknown[] = []
    let entered = () => {}
    const inHook = new Promise<void>((resolve) => (entered = resolve))
    let release = () => {}
    const released = new Promise<void>((resolve) => (release = resolve))
    let hooks = 0
    const modules: Modules = {
      "Catalog.Line": {
        async beforeWrite({ ctx, draft }) {
          const { rows } = await ctx.read({ object: LINE, id: ctx.id })
          seen.push(rows[0]?.description)
          if (hooks++ === 0) {
            entered()
            await released
          }
          return draft
        },
      },
    }
    const change = (rest: object) =>
      ({
        action: "update",
        object: LINE,
        id,
        expectedVersion: version,
        ...rest,
      }) as Operation
    const run = (name: string, rest: object) =>
      withRuntime(env, (runtime) => runtime.run(all(), change(rest)), {
        name,
        objectModules: modules,
      })
    const first = run("write_phase_first", {
      values: { description: "first" },
      expectedValues: { description: "old" },
    })
    const running: Promise<unknown>[] = [first]
    try {
      await Promise.race([inHook, first])
      const other = run("write_phase_second", second(code))
      running.push(other)
      other.catch(() => undefined)
      await waiting("write_phase_second")
      release()
      await first
      const outcome = await other.then(
        ({ operations }) => operations[0]!.row,
        (error: unknown) => commandRefusal(Promise.reject(error as Error))
      )
      return { outcome, seen }
    } finally {
      release()
      await Promise.allSettled(running)
    }
  }

  it("different fields: both pass, and the second hook reads the row as the first left it", async () => {
    const { outcome, seen } = await meet((code) => ({
      values: { code: `2${code}` },
      expectedValues: { code },
    }))
    expect(outcome).toMatchObject({
      description: "first",
      code: expect.stringMatching(/^2/),
    })
    expect(seen).toEqual(["old", "first"])
  })

  it("the same field: the second is a conflict of fields, and its hook does not run", async () => {
    const { outcome, seen } = await meet(() => ({
      values: { description: "second" },
      expectedValues: { description: "old" },
    }))
    expect(outcome).toMatchObject({
      code: "command.conflict",
      reason: "fields",
    })
    expect(seen).toEqual(["old"])
  })
})

// Подію визначає операція, а не контекст ядра.
it("publish and unpublish run beforeWrite and onWrite under their own action", async () => {
  const t = await pair()
  const seen: unknown[] = []
  await withRuntime(
    env,
    async (runtime) => {
      for (const action of ["publish", "unpublish"] as const) {
        const { version } = (await t.stored()).L!
        const { operations } = await runtime.run(all(), {
          action,
          object: LINE as MetadataRef,
          id: t.id("L"),
          expectedVersion: version,
        })
        expect(operations[0]!.previousVersion).toBe(version)
      }
    },
    {
      objectModules: {
        "Catalog.Line": {
          beforeWrite({ ctx, draft }) {
            seen.push(["before", ctx.action, draft])
            return draft
          },
          onWrite({ ctx, row }) {
            seen.push([
              "after",
              ctx.action,
              (row as { published: unknown }).published,
            ])
          },
        },
      },
    }
  )
  expect(seen).toEqual([
    ["before", "publish", {}],
    ["after", "publish", true],
    ["before", "unpublish", {}],
    ["after", "unpublish", false],
  ])
})
