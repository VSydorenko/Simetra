import { randomUUID } from "node:crypto"
import type pg from "pg"
import { describe, expect, it } from "vitest"
import { compile } from "simetra/compiler"
import {
  DEAL_ID,
  LINE_ID,
  MARK_ALL_ROLE_ID,
  MARK_OWN_DEALS_ROLE_ID,
  markPropagationLayer,
  policyDomain,
  profileLayer,
  waitForLock,
} from "../../../simetra/test/support"
import {
  failureOf,
  openCommand,
  session,
  withObserver,
} from "./command-sessions.support"
import {
  committed,
  seedMember,
  seedRuntimeActor,
  withModelTarget,
  type RuntimeActor,
} from "./support/db"

/**
 * Замки `<t>_mark_targets` (спека поширення позначки §5.2): що бачить функція
 * після очікування й чи чекає вона взагалі, вирішує Postgres між двома
 * з'єднаннями над закоміченими даними. Тримає інша сесія рядок цілі, а не
 * advisory-замок: advisory-замків функція не бере.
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

/** Група з двома власними угодами `mine`; у першої — рядок. */
async function seedGroup(owner: pg.Client, actor: RuntimeActor, mine: string) {
  const [party, other, first, second, line] = Array.from({ length: 5 }, () =>
    randomUUID()
  ) as [string, string, string, string, string]
  await committed(owner, async () => {
    await owner.query(
      "INSERT INTO public.party (id, org_id) VALUES ($1, $3), ($2, $3)",
      [party, other, actor.org]
    )
    await owner.query(
      "INSERT INTO public.deal (id, org_id, owner_type, owner_id, assignee_id) VALUES ($1, $3, 'party', $4, $5), ($2, $3, 'party', $4, $5)",
      [first, second, actor.org, party, mine]
    )
    await owner.query(
      "INSERT INTO public.aline (id, org_id, owner_id) VALUES ($1, $2, $3)",
      [line, actor.org, first]
    )
  })
  return { party, other, first, second, line }
}

const listed = (object: string, ...keys: string[]): Row[] =>
  [...keys].sort().map((key) => ({ object, key }))

describe("<t>_mark_targets: locks", () => {
  it("judges, locks and re-reads the targets under their row locks", async () => {
    const { model, diagnostics } = await compile(
      policyDomain(markPropagationLayer(), profileLayer())
    )
    expect(diagnostics).toEqual([])
    await withModelTarget(model!, async (url) => {
      const owner = await session(url)
      const holder = await session(url)
      const caller = await session(url)
      try {
        const all = await seedRuntimeActor(owner, [MARK_ALL_ROLE_ID])
        const own = await seedMember(owner, [all.org], [MARK_OWN_DEALS_ROLE_ID])
        const ownMember = own.members[0]!

        const open = (user: string, party: string, isolation?: string) =>
          openCommand(
            caller,
            user,
            { action: "markDeletion", object: "party", root: party },
            isolation
          )
        /**
         * Перелік, поки `change` іншої сесії тримає рядок цілі незакоміченим:
         * функція стає в чергу на рядок, і лише тоді зміна комітиться.
         */
        const afterWait = async (
          user: string,
          party: string,
          change: [sql: string, params: unknown[]][]
        ): Promise<unknown> => {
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

        // І-2: рядок без права замкнено іншою сесією. Хто має право — чекає на
        // нього (стан), хто не має — дістає відмову, не торкнувшись замка.
        {
          const g = await seedGroup(owner, all, all.member)
          await holder.query("BEGIN")
          await holder.query(
            "SELECT 1 FROM public.deal WHERE id = $1 FOR NO KEY UPDATE",
            [g.first]
          )
          for (const [user, refusal] of [
            [all.user, { code: "55P03" }],
            [own.user, SUBORDINATE],
          ] as const) {
            await open(user, g.party)
            await caller.query("SET LOCAL lock_timeout = '500ms'")
            expect
              .soft(await failureOf(caller.query(TARGETS, [g.party])))
              .toMatchObject(refusal)
            await caller.query("ROLLBACK")
          }
          await holder.query("ROLLBACK")
        }

        // І-3: право на ціль зникло, поки функція чекала її рядок. Чужа зміна
        // без впливу на право — контроль: перелік той самий.
        {
          const g = await seedGroup(owner, all, ownMember)
          const complete = [
            ...listed(DEAL_ID, g.first, g.second),
            ...listed(LINE_ID, g.line),
          ]
          expect
            .soft(
              await afterWait(own.user, g.party, [
                [
                  "UPDATE public.deal SET description = 'x' WHERE id = $1",
                  [g.first],
                ],
              ])
            )
            .toEqual(complete)
          expect
            .soft(
              await afterWait(own.user, g.party, [
                [
                  "UPDATE public.deal SET assignee_id = $2 WHERE id = $1",
                  [g.first, all.member],
                ],
              ])
            )
            .toMatchObject(SUBORDINATE)
        }

        // І-12: угоду перенесли до іншого власника — випадає вона й рядок під
        // нею, решта лишається.
        {
          const g = await seedGroup(owner, all, all.member)
          expect
            .soft(
              await afterWait(all.user, g.party, [
                [
                  "UPDATE public.deal SET owner_id = $2 WHERE id = $1",
                  [g.first, g.other],
                ],
              ])
            )
            .toEqual(listed(DEAL_ID, g.second))
        }

        // Рядок видалили й створили знову з тим самим id: новий рядок обхід
        // бачить, але функція його не замкнула, тож і не повертає.
        {
          const g = await seedGroup(owner, all, all.member)
          expect
            .soft(
              await afterWait(all.user, g.party, [
                ["DELETE FROM public.deal WHERE id = $1", [g.second]],
                [
                  "INSERT INTO public.deal (id, org_id, owner_type, owner_id) VALUES ($1, $2, 'party', $3)",
                  [g.second, all.org, g.party],
                ],
              ])
            )
            .toEqual([...listed(DEAL_ID, g.first), ...listed(LINE_ID, g.line)])
          // Стан: створений знову рядок справді підлеглий.
          await open(all.user, g.party)
          const { rows } = await caller.query<Row>(TARGETS, [g.party])
          expect.soft(rows).toHaveLength(3)
          await caller.query("ROLLBACK")
        }

        // І-5а: сталий знімок не побачив би закоміченого за час очікування.
        {
          const g = await seedGroup(owner, all, all.member)
          await open(all.user, g.party, "REPEATABLE READ")
          expect
            .soft(await failureOf(caller.query(TARGETS, [g.party])))
            .toMatchObject({ code: "0A000", message: "mark-targets.isolation" })
          await caller.query("ROLLBACK")
        }
      } finally {
        for (const client of [caller, holder, owner]) await client.end()
      }
    })
  }, 240_000)
})
