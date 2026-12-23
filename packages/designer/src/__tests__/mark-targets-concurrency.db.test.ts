import { randomUUID } from "node:crypto"
import type pg from "pg"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import type { Operation } from "simetra/model"
import type { CommandDatabase } from "simetra/server"
import { DEAL_ID, LINE_ID, waitForLock } from "../../../simetra/test/support"
import {
  failureOf,
  openCommand,
  session,
  withObserver,
} from "./command-sessions.support"
import {
  DEAL,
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
  beforeStatement,
  committed,
  sessionOf,
} from "./support/db"

/**
 * Замки поширення позначки (`docs/architecture/write-core.md` «Поширення
 * позначки», «Порядок замків»): що бачить команда після очікування й чи чекає вона взагалі, вирішує Postgres між
 * з'єднаннями над закоміченими даними.
 */

const SUBORDINATE = {
  code: "42501",
  message: "command.forbidden",
  detail: "subordinate",
}

interface Row {
  object: string
  key: string
}
const TARGETS =
  "SELECT object::text, key::text FROM public.party_mark_targets($1, true, 100)"

const target = heldMarkEnv()
let env: MarkEnv
let owner: pg.Client
let holder: pg.Client
let caller: pg.Client
beforeAll(async () => {
  env = await target.open()
  owner = env.owner
  holder = await session(env.url)
  caller = await session(env.url)
}, 180_000)
afterAll(async () => {
  await caller?.end()
  await holder?.end()
  await target.close()
}, 60_000)

/** Команди кейсу, що ще можуть іти, коли він упав. */
const running: Promise<unknown>[] = []
// Червоний кейс не лишає наступному ні замка, ні команди в черзі: відкат
// тримача відпускає тих, хто на нього чекає.
afterEach(async () => {
  await holder.query("ROLLBACK")
  await caller.query("ROLLBACK")
  await Promise.allSettled(running.splice(0))
})

const listed = (object: string, ...keys: string[]): Row[] =>
  [...keys].sort().map((key) => ({ object, key }))

describe("<t>_mark_targets: locks", () => {
  /** Група з двома угодами виконавця `mine`; у першої — рядок. */
  async function seedGroup(mine: string) {
    const [party, other, first, second, line] = Array.from({ length: 5 }, () =>
      randomUUID()
    ) as [string, string, string, string, string]
    await committed(owner, async () => {
      await owner.query(
        "INSERT INTO public.party (id, org_id) VALUES ($1, $3), ($2, $3)",
        [party, other, env.all.org]
      )
      await owner.query(
        "INSERT INTO public.deal (id, org_id, owner_type, owner_id, assignee_id) VALUES ($1, $3, 'party', $4, $5), ($2, $3, 'party', $4, $5)",
        [first, second, env.all.org, party, mine]
      )
      await owner.query(
        "INSERT INTO public.aline (id, org_id, owner_id) VALUES ($1, $2, $3)",
        [line, env.all.org, first]
      )
    })
    return { party, other, first, second, line }
  }

  const open = (user: string, party: string, isolation?: string) =>
    openCommand(
      caller,
      user,
      { action: "markDeletion", object: "party", root: party },
      isolation
    )

  /**
   * Перелік, поки `change` іншої сесії тримає рядок цілі незакоміченим (рядок,
   * а не advisory-замок: їх функція не бере): функція стає в чергу на рядок,
   * і лише тоді зміна комітиться.
   */
  async function afterWait(
    user: string,
    party: string,
    change: [sql: string, params: unknown[]][]
  ): Promise<unknown> {
    await holder.query("BEGIN")
    for (const [sql, params] of change) await holder.query(sql, params)
    await open(user, party)
    const { rows } = await caller.query<{ pid: number }>(
      "SELECT pg_backend_pid() AS pid"
    )
    const pending = caller.query<Row>(TARGETS, [party]).then(
      (result) => result.rows,
      (error: unknown) => failureOf(Promise.reject(error))
    )
    await withObserver((observer) => waitForLock(observer, rows[0]!.pid))
    await holder.query("COMMIT")
    const outcome = await pending
    await caller.query("ROLLBACK")
    return outcome
  }

  // Хто має право — чекає на рядок (стан), хто не має — дістає відмову,
  // не торкнувшись замка.
  it("a row without the right is refused, not waited for", async () => {
    const g = await seedGroup(env.all.member)
    await holder.query("BEGIN")
    await holder.query(
      "SELECT 1 FROM public.deal WHERE id = $1 FOR NO KEY UPDATE",
      [g.first]
    )
    for (const [user, refusal] of [
      [env.all.user, { code: "55P03" }],
      [env.own.user, SUBORDINATE],
    ] as const) {
      await open(user, g.party)
      await caller.query("SET LOCAL lock_timeout = '500ms'")
      expect
        .soft(await failureOf(caller.query(TARGETS, [g.party])))
        .toMatchObject(refusal)
      await caller.query("ROLLBACK")
    }
    await holder.query("ROLLBACK")
  })

  // Чужа зміна без впливу на право — контроль: перелік той самий.
  it("a right lost while waiting for the row is judged again", async () => {
    const g = await seedGroup(env.own.members[0]!)
    expect
      .soft(
        await afterWait(env.own.user, g.party, [
          ["UPDATE public.deal SET description = 'x' WHERE id = $1", [g.first]],
        ])
      )
      .toEqual([
        ...listed(DEAL_ID, g.first, g.second),
        ...listed(LINE_ID, g.line),
      ])
    expect
      .soft(
        await afterWait(env.own.user, g.party, [
          [
            "UPDATE public.deal SET assignee_id = $2 WHERE id = $1",
            [g.first, env.all.member],
          ],
        ])
      )
      .toMatchObject(SUBORDINATE)
  })

  // Випадає перенесена угода й рядок під нею, решта лишається.
  it("a row moved to another owner while waiting is not listed", async () => {
    const g = await seedGroup(env.all.member)
    expect(
      await afterWait(env.all.user, g.party, [
        [
          "UPDATE public.deal SET owner_id = $2 WHERE id = $1",
          [g.first, g.other],
        ],
      ])
    ).toEqual(listed(DEAL_ID, g.second))
  })

  // Новий рядок з тим самим id обхід бачить, але функція його не замкнула.
  it("a row deleted and created again while waiting is not listed", async () => {
    const g = await seedGroup(env.all.member)
    expect
      .soft(
        await afterWait(env.all.user, g.party, [
          ["DELETE FROM public.deal WHERE id = $1", [g.second]],
          [
            "INSERT INTO public.deal (id, org_id, owner_type, owner_id) VALUES ($1, $2, 'party', $3)",
            [g.second, env.all.org, g.party],
          ],
        ])
      )
      .toEqual([...listed(DEAL_ID, g.first), ...listed(LINE_ID, g.line)])
    // Стан: створений знову рядок справді підлеглий.
    await open(env.all.user, g.party)
    const { rows } = await caller.query<Row>(TARGETS, [g.party])
    expect.soft(rows).toHaveLength(3)
    await caller.query("ROLLBACK")
  })

  // І-5а: сталий знімок не побачив би закоміченого за час очікування.
  it("refuses outside READ COMMITTED", async () => {
    const g = await seedGroup(env.all.member)
    await open(env.all.user, g.party, "REPEATABLE READ")
    expect
      .soft(await failureOf(caller.query(TARGETS, [g.party])))
      .toMatchObject({ code: "0A000", message: "mark-targets.isolation" })
    await caller.query("ROLLBACK")
  })
})

/**
 * Дві команди через `run` одночасно. `maxAttempts: 1` — щоб повтор `40P01` не
 * сховав взаємоблокування. Чого чекає команда, каже `pg_locks`: просте
 * «чекає на замок» не відрізнило б advisory-замка від рядка.
 */
describe("mark propagation next to other commands", () => {
  let observer: pg.Client
  beforeAll(async () => {
    observer = await session(asSuperuser(env.url))
  })
  afterAll(() => observer?.end())

  const all = () => sessionOf(env.all.user)

  /** Фізичний рядок: ним `pg_locks` називає рядок, на який чекають. */
  async function rowOf(table: string, id: string): Promise<string> {
    const { rows } = await observer.query<{ at: string }>(
      `SELECT ctid::text AS at FROM public.${table} WHERE id = $1`,
      [id]
    )
    return `${table} ${rows[0]!.at}`
  }

  /**
   * Чого чекає команда `name`: `advisory <таблиця>` чи `<таблиця> <ctid>`.
   * Той, хто чекає рядок, стоїть на транзакції тримача й тримає замок самого
   * рядка (`tuple`), а другий у черзі стоїть на ньому.
   */
  async function waitOf(name: string): Promise<string> {
    for (let waited = 0; waited < 10_000; waited += 50) {
      const { rows } = await observer.query<{ wait: string | null }>(
        `SELECT CASE w.locktype
            WHEN 'advisory' THEN 'advisory ' || w.objid::regclass
            ELSE (SELECT t.relation::regclass || ' (' || t.page || ',' || t.tuple || ')'
                  FROM pg_locks t WHERE t.pid = w.pid AND t.locktype = 'tuple')
          END AS wait
         FROM pg_locks w JOIN pg_stat_activity a USING (pid)
         WHERE a.application_name = $1 AND a.datname = current_database() AND NOT w.granted`,
        [name]
      )
      if (rows[0]?.wait != null) return rows[0].wait
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new Error(`the command ${name} never waited on a lock`)
  }

  /** Позначка `op` над власним пулом: `name` відрізняє її сесію. */
  const marking = (name: string, op: ReturnType<typeof markOp>) => {
    const command = withRuntime(env, (runtime) => runtime.run(all(), op), {
      name,
      maxAttempts: 1,
    })
    // Відмову судить кейс; якщо він упав раніше, її дочекається `afterEach`.
    command.catch(() => undefined)
    running.push(command)
    return command
  }

  /**
   * Зміна рядка `op` через `run`, яка тримає свій замок перед `COMMIT`, поки
   * `meanwhile` не поверне керування.
   */
  async function whileHeld<T>(
    op: Operation,
    meanwhile: () => Promise<T>
  ): Promise<T> {
    let release = () => {}
    const released = new Promise<void>((resolve) => (release = resolve))
    let reached = () => {}
    const ready = new Promise<void>((resolve) => (reached = resolve))
    // Перевірка бази на створенні рантайму теж іде транзакцією: її не тримаємо.
    let armed = false
    const wrap = (inner: CommandDatabase) =>
      beforeStatement(inner, async (_, text) => {
        if (!armed || text !== "COMMIT") return
        reached()
        await released
      })
    const held = withRuntime(
      env,
      (runtime) => {
        armed = true
        return runtime.run(all(), op)
      },
      { wrap, maxAttempts: 1 }
    )
    try {
      // Відмова до `COMMIT` не має завісити кейс.
      await Promise.race([ready, held])
      return await meanwhile()
    } finally {
      release()
      await held
    }
  }

  // Ключ рядка `c` менший за ключ його групи `g`, тож позначка власника
  // замикає спершу `c`, а позначка групи — спершу `g`. Навхрест їм не дає стати
  // advisory-замок ієрархії угод: його бере й ядро власника.
  it("marks an owner and a group below it at once without a deadlock", async () => {
    const [c, g] = [randomUUID(), randomUUID()].sort() as [string, string]
    const t = await plant(
      env,
      [
        ["O", "party"],
        ["g", "deal", { owner_type: "party", owner_id: "$O" }],
        ["c", "deal", { owner_type: "party", owner_id: "$O", parent_id: "$g" }],
      ],
      { c, g }
    )
    const before = await t.stored()
    const rowC = await rowOf("deal", c)
    await holder.query("BEGIN")
    await holder.query(
      "SELECT 1 FROM public.deal WHERE id = $1 FOR NO KEY UPDATE",
      [c]
    )
    const ofOwner = marking(
      "mark_owner",
      markOp(PARTY, t.id("O"), before.O!.version)
    )
    const ownerWait = await waitOf("mark_owner")
    const ofGroup = marking("mark_group", markOp(DEAL, g, before.g!.version))
    const groupWait = await waitOf("mark_group")
    await holder.query("COMMIT")
    const [ownerDone, groupDone] = await Promise.allSettled([ofOwner, ofGroup])
    // Група змінилась під першою командою, тож друга чесно дістає конфлікт
    // версії, а не `40P01`, і жоден рядок не лишився без позначки.
    expect.soft(ownerDone).toMatchObject({
      status: "fulfilled",
      value: { changes: { length: 3 } },
    })
    expect.soft(groupDone).toMatchObject({
      status: "rejected",
      reason: { error: { code: "command.conflict", reason: "version" } },
    })
    expect.soft(await t.marked()).toEqual(["O", "c", "g"])
    expect([ownerWait, groupWait]).toEqual([rowC, "advisory deal"])
  })

  it("keeps a concurrent update of a target", async () => {
    const t = await plant(env, [
      ["O", "party"],
      ["D", "deal", { owner_type: "party", owner_id: "$O" }],
    ])
    const before = await t.stored()
    const row = await rowOf("deal", t.id("D"))
    let mark!: ReturnType<typeof marking>
    const wait = await whileHeld(
      {
        action: "update",
        object: DEAL,
        id: t.id("D"),
        expectedVersion: before.D!.version,
        values: { description: "updated" },
      },
      () => {
        mark = marking(
          "mark_updated",
          markOp(PARTY, t.id("O"), before.O!.version)
        )
        return waitOf("mark_updated")
      }
    )
    const result = await mark
    const after = await t.stored()
    expect(after.D).toMatchObject({ mark: true, description: "updated" })
    expect(
      result.changes.map(({ id, version }) => [t.keyOf(id), version])
    ).toEqual(["O", "D"].map((key) => [key, after[key]!.version]))
    expect(wait).toBe(row)
  })

  // Через увесь ланцюг: ні позначки, ні зняття публікації, ні зміни в
  // наборі.
  it("leaves alone a target moved to another owner meanwhile", async () => {
    const t = await plant(env, [
      ["O", "party"],
      ["D", "deal", { owner_type: "party", owner_id: "$O" }],
      ["other", "party"],
      ["E", "deal", { owner_type: "party", owner_id: "$other" }],
      ["L", "aline", { owner_id: "$D", published: true }],
    ])
    const before = await t.stored()
    const row = await rowOf("aline", t.id("L"))
    let mark!: ReturnType<typeof marking>
    const wait = await whileHeld(
      {
        action: "update",
        object: LINE,
        id: t.id("L"),
        expectedVersion: before.L!.version,
        values: { owner: t.id("E") },
      },
      () => {
        mark = marking(
          "mark_moved",
          markOp(PARTY, t.id("O"), before.O!.version)
        )
        return waitOf("mark_moved")
      }
    )
    const result = await mark
    expect(result.changes.map(({ id }) => t.keyOf(id))).toEqual(["O", "D"])
    const { rows } = await owner.query(
      "SELECT owner_id AS owner, deletion_mark AS mark, published FROM public.aline WHERE id = $1",
      [t.id("L")]
    )
    expect(rows).toEqual([{ owner: t.id("E"), mark: false, published: true }])
    expect(wait).toBe(row)
  })
})
