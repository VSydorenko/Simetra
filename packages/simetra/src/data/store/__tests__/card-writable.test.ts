import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cardStore } from "../../card-reader"
import { DEFAULT_CORE_LIMITS, type ViewSpec } from "../types"
import { ORG, S, TASK, key, seed, settle, setup, watch } from "./core-support"

// Чи можна правити картку, кажуть лише факти її рядка й об'єкта (#1609). Інший
// вигляд того самого ключа (назва в «Відкритих») картка не слухає: відповідь,
// що залежала б від нього, лишилась би в знімку назавжди.

const K = key(1)

const cores: { close(reason: "disposed"): void }[] = []
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
})
afterEach(() => {
  for (const core of cores.splice(0)) core.close("disposed")
  vi.useRealTimers()
})

const OTHERS: readonly [string, ViewSpec][] = [
  [
    "a card with another include",
    { kind: "card", object: TASK, key: K, include: ["org"] },
  ],
  [
    "a section the card does not show",
    { kind: "section", object: TASK, owner: K, section: "lines" },
  ],
]

/** A read card and another view of its key with a requirement and no listener. */
async function besideRequired(other: ViewSpec) {
  const h = setup()
  cores.push(h.core)
  seed(h.fake, 1, 1)
  h.fake.insert(ORG, { ref: S })
  h.fake.setLines(TASK, K, "lines", [{ ref: key(11), qty: 1 }])
  const card = cardStore(h.core, undefined, { object: TASK, id: K })
  // Кожен знімок, який побачив би екран
  const answers: string[] = []
  const see = () => answers.push(card.getSnapshot().writable)
  card.subscribe(see)
  const view = h.core.view(other)
  const { unsubscribe } = watch(view)
  await settle()
  expect(card.getSnapshot().writable).toBe("ok")
  h.fake.mode = "manual"
  unsubscribe()
  answers.length = 0
  h.core.commit(
    (w) => w.markViews(TASK, { unconfirmedSince: h.core.readEpoch() }),
    h.core.token()
  )
  // Стан досягнуто: вимога стоїть, і читати її нікому.
  expect(view.getSnapshot().needsRefresh).toBe(true)
  return { ...h, card, answers, see }
}

describe("a card beside another view of its key that waits for a read", () => {
  it.each(OTHERS)("%s: the card stays editable", async (_, other) => {
    const { core, fake, card, answers, see } = await besideRequired(other)
    await settle()
    fake.deliverAll()
    await settle()
    vi.advanceTimersByTime(DEFAULT_CORE_LIMITS.releaseDelayMs)
    await settle()
    see()
    expect(new Set(answers)).toEqual(new Set(["ok"]))
    expect(card.getSnapshot().writable).toBe(core.writable(TASK, K))
  })

  // Вимога, що стоїть, не відкриває того, що забрали права.
  it.each(OTHERS)("%s: hidden values stay closed", async (_, other) => {
    const { core, card } = await besideRequired(other)
    core.commit((w) => w.hide(TASK, [K]), core.token())
    expect(card.getSnapshot().row?.state).toBe("hidden")
    expect(card.getSnapshot().writable).toBe("hidden")
    expect(card.getSnapshot().fieldWritable("title")).toBe("hidden")
  })

  it.each(OTHERS)("%s: a purged row stays closed", async (_, other) => {
    const { core, card } = await besideRequired(other)
    core.commit((w) => w.purge(TASK, { keys: [K] }), core.token())
    expect(card.getSnapshot().status).toBe("purged")
    expect(card.getSnapshot().writable).toBe("stale-row")
    expect(card.getSnapshot().fieldWritable("title")).toBe("stale-row")
  })
})

// Вигляд задач із `include` тримає рядок організації, але застарілий у збірці
// лише об'єкт задач.
it("a stale object closes its own cards, not the card of a target it includes", async () => {
  const { core, fake } = setup()
  cores.push(core)
  fake.insert(ORG, { ref: S })
  seed(fake, 1, 1)
  const target = cardStore(core, undefined, { object: ORG, id: S })
  target.subscribe(() => {})
  const task = cardStore(core, undefined, {
    object: TASK,
    id: K,
    include: ["org"],
  })
  task.subscribe(() => {})
  await settle()
  expect(target.getSnapshot().writable).toBe("ok")
  core.staleClient(TASK)
  expect(task.getSnapshot().writable).toBe("stale-client")
  expect(core.writable(ORG, S)).toBe("ok")
  expect(target.getSnapshot().writable).toBe("ok")
})
