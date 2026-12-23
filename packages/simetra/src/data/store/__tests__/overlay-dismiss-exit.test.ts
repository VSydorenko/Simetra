import { expect, it } from "vitest"
import { TASK, mutationOf, settle } from "./core-support"
import { K, harness, holdReads, mounted, rowOf, shown } from "./overlay-harness"

/*
 * Доля `unknown` бази не передає (`docs/architecture/client-write.md`
 * «`update`: база — клітинки й версія»): її `run` міг закомітитись, тож вихід
 * `dismiss` лишає наступниці базу її викликача.
 */

it.each([
  { committed: true, outcome: { ok: true }, server: "c", runs: 2 },
  {
    committed: false,
    outcome: {
      ok: false,
      error: { code: "command.conflict", reason: "fields" },
    },
    server: "t1",
    runs: 1,
  },
])(
  "a dismissed unknown write hands its base to nobody, committed $committed",
  async ({ committed, outcome, server, runs }) => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    h.port.refuse = { code: "command.internal", fate: "unknown" }
    const first = h.core.update(
      TASK,
      K,
      { title: "b" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    const second = h.core.update(
      TASK,
      K,
      { title: "c" },
      { expectedVersion: version, baseValues: { title: "b" } }
    )
    holdReads(h.fake)
    if (committed) h.fake.edit(TASK, K, { title: "b" })
    h.port.release()
    expect(await first.settled).toMatchObject({ ok: false })
    h.port.refuse = undefined
    h.port.hold = false
    // Друга ще чекає перечитування: `dismiss` іде до її старту.
    expect(h.inspect.mutations().map((m) => m.state)).toEqual([
      "unknown",
      "queued",
    ])
    mutationOf(shown(rowOf(card)))!.dismiss!()
    h.fake.hold = undefined
    h.fake.deliverAll()
    await settle()
    expect(await second.settled).toMatchObject(outcome)
    expect(h.port.runs).toBe(runs)
    expect(h.fake.row(TASK, K)!.values.title).toBe(server)
  }
)
