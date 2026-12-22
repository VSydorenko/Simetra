import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createJournalRun, type CallRecord } from "./journal-oracle-runner"
import type { Step } from "./journal-oracle-steps"

/*
 * Вид виходу `dismiss` — не `cancel` (`docs/architecture/client-write.md`
 * «Черга ключа запису й доказ бази»): `run` мутації `unknown` міг
 * закомітитись, тож її клітинка лишається наступникам. Послідовність поза
 * `SCENARIOS` моделі журналу: генератор бере сценарії звідти, і новий зсунув
 * би закріплений прогін.
 */

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

const title = (value: string): Step => ({
  t: "field",
  k: 0,
  field: "title",
  value,
  base: "shown",
})
const act = (what: "dismiss" | "cancel", back: number): Step => ({
  t: "act",
  back,
  act: what,
  from: "now",
  source: "status",
})

// `rebaseQueued` перераховує клітинки M лише після `cancel` Q: якби `dismiss`
// лишив P скасованим, клітинкою M стала б показана база `t1`, і
// передперевірка проти рядка `b` відмовила б без `run`.
it("a dismissed unknown write still gives its cell to a successor after the one between them is cancelled", async () => {
  const run = await createJournalRun({ beforeWrite: false })
  const state = (call: CallRecord) => run.statusOf(call)?.state
  try {
    for (const step of [title("b"), title("c"), title("a")])
      await run.step(step)
    const [p, q, m] = run.calls as [CallRecord, CallRecord, CallRecord]
    // Передумова: уся черга стоїть з тією самою показаною базою.
    expect([p, q, m].map((c) => c.baseValues)).toEqual([
      { title: "t1" },
      { title: "t1" },
      { title: "t1" },
    ])
    expect([p, q, m].map(state)).toEqual(["pending", "queued", "queued"])

    await run.step({ t: "answer", pick: 0, how: "committed" })
    expect(state(p)).toBe("unknown")
    await run.step(act("dismiss", 2))
    expect(state(p)).toBe("settled")

    // Утримане перечитування відмови Q тримає ключ: M ще не стартувала, коли
    // `cancel` перераховує її клітинки.
    await run.step({ t: "holdReads", on: true })
    await run.step({ t: "answer", pick: 0, how: "failed" })
    expect([q, m].map(state)).toEqual(["failed", "queued"])
    await run.step(act("cancel", 1))
    expect([q, m].map(state)).toEqual(["settled", "queued"])

    await run.step({ t: "holdReads", on: false })
    expect(run.runs).toHaveLength(3)
    expect(run.runs[2]!.operation).toMatchObject({
      values: { title: "a" },
      expectedValues: { title: "b" },
    })
    await run.step({ t: "answer", pick: 0, how: "ok" })
    expect(await m.mutation!.settled).toMatchObject({ ok: true })
    expect(run.fake.row("Catalog.Task", m.key)?.values.title).toBe("a")
  } finally {
    await run.close()
  }
})
