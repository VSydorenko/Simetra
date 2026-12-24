import { afterEach, describe, expect, it, vi } from "vitest"
import { coreInternals } from "../core"
import type { RowViews } from "../snapshot"
import type { ViewHandle, ViewSpec } from "../types"
import {
  S,
  TASK,
  keysIn,
  settle,
  watch,
  mutationOf as rowMutationOf,
  type AnyRowMutation,
} from "./core-support"
import {
  K,
  harness,
  holdReads,
  mounted,
  rowOf,
  shown,
  type Harness,
} from "./overlay-harness"

// Ревізію рядка ключа читаємо з тих самих `RowViews`, що й ядро: торкання
// ключа інакше ніщо не видно — вигляд, що не змінився, лишається тим самим.
const created = vi.hoisted(() => [] as RowViews[])

vi.mock("../snapshot", async (importActual) => {
  const actual = await importActual<typeof import("../snapshot")>()
  return {
    ...actual,
    createRowViews: (...args: Parameters<typeof actual.createRowViews>) => {
      const views = actual.createRowViews(...args)
      created.push(views)
      return views
    },
  }
})

afterEach(() => {
  vi.useRealTimers()
})

/*
 * Відкладений суд власного запису (§5.2 спеки розміщення рядка): суд
 * переживає «Перезаписати» й скасовану заміну, стирання ключа й `purge`
 * пари знімають його і за порожньої черги, зміна предиката `ownPending`
 * торкає ключ. Слід суду — вихід рядка з вигляду, фільтр якого він уже не
 * проходить: доки суд стоїть, рядок у складі й `ownPending` правдивий. Передумови сценаріїв перевіряються в самих тестах: без них
 * тест зелений і на базі, і з мутацією.
 */

const T = "00000000-0000-4000-8000-0000000000b2"
const forbidden = { code: "command.forbidden", fate: "not_applied" } as const

// `title`, який пише `update` A, фільтр не приймає: суд власного запису
// виводить рядок зі складу.
const notZzz: ViewSpec = {
  kind: "full",
  object: TASK,
  where: { attribute: "title", op: "ne", value: "zzz" },
}
const filteredView = async (h: Harness) => {
  const handle = h.core.view(notZzz)
  watch(handle)
  await settle()
  return handle
}
const composed = (handle: ViewHandle) => keysIn(handle.getSnapshot())
/** Суд ще попереду: рядок у складі, предикат правдивий. */
const expectAwaitsJudge = (h: Harness, filtered: ViewHandle) => {
  expect(composed(filtered)).toEqual([K])
  expect(h.inspect.ownPending(TASK, K)).toBe(true)
}
/** Суд відбувся: рядок вийшов зі складу, предикат хибний. */
const expectJudged = (h: Harness, filtered: ViewHandle) => {
  expect(composed(filtered)).toEqual([])
  expect(h.inspect.ownPending(TASK, K)).toBe(false)
}

const revisionOf = () => created.at(-1)!.revision(TASK, K)
const slotOf = (h: Harness) =>
  coreInternals(h.core).objects.get(TASK)!.rows.get(K)
const mutationOf = (handle: ViewHandle): AnyRowMutation => {
  const row = rowOf(handle)
  const mutation = rowMutationOf(row)
  if (row.state === "removed" || mutation === undefined)
    throw new Error("no own mutation")
  return mutation
}
const release = async (h: Harness) => {
  h.fake.hold = undefined
  h.fake.deliverAll()
  await settle()
}

/**
 * `update` A змінює `title` так, що фільтр його не приймає, й осідає `ok` — суд A стоїть, бо наступник
 * B (`markDeletion`) з черги відмовлено `forbidden`: відмова чекає користувача.
 * Перечитування підтвердження відмови утримане, коли `held`: ключ зайнятий.
 */
async function behindRefusal(h: Harness, held: boolean) {
  const { card, version } = await mounted(h)
  const filtered = await filteredView(h)
  h.port.hold = true
  const a = h.core.update(
    TASK,
    K,
    { title: "zzz" },
    { expectedVersion: version, baseValues: { title: "t1" } }
  )
  await settle()
  const b = h.core.markDeletion(TASK, K, true, { expectedVersion: version })
  await settle()
  h.port.release()
  await settle()
  expect((await a.settled).ok).toBe(true)
  h.port.hold = false
  h.port.refuse = forbidden
  if (held) holdReads(h.fake)
  h.port.release()
  expect((await b.settled).ok).toBe(false)
  h.port.refuse = undefined
  await settle()
  expect(rowMutationOf(shown(rowOf(card)))?.state).toBe("failed")
  // Суд A стоїть: відмова B ще чекає користувача.
  expectAwaitsJudge(h, filtered)
  return { card, filtered }
}

describe("a refusal left after an own write keeps the judge across «Перезаписати» (row-placement spec §5.2 (1), (2))", () => {
  it("(1) «Перезаписати» by a markDeletion that settles: the filter exit of the first update is judged", async () => {
    const h = harness()
    const { card, filtered } = await behindRefusal(h, false)
    const version = shown(rowOf(card)).version
    const again = h.core.markDeletion(TASK, K, false, {
      expectedVersion: version,
    })
    expect((await again.settled).ok).toBe(true)
    await settle()
    expectJudged(h, filtered)
    expect(h.inspect.violations()).toEqual([])
  })

  it("(2) the replacement refused and cancelled while its re-read is held: the judge of the first update still happens", async () => {
    const h = harness()
    const { card, filtered } = await behindRefusal(h, false)
    const version = shown(rowOf(card)).version
    h.port.refuse = forbidden
    holdReads(h.fake)
    const again = h.core.markDeletion(TASK, K, false, {
      expectedVersion: version,
    })
    expect((await again.settled).ok).toBe(false)
    h.port.refuse = undefined
    await settle()
    // Передумова: заміна відмовлена, спроба тримає ключ, суд ще не відбувся.
    expect(h.inspect.keyBusy(TASK, K)).toBe(true)
    expectAwaitsJudge(h, filtered)
    mutationOf(card).cancel!()
    await settle()
    expect(h.inspect.mutations()).toEqual([])
    // Спроба ще тримає ключ: скасування відмови саме суду не робить.
    expectAwaitsJudge(h, filtered)
    await release(h)
    expectJudged(h, filtered)
    expect(h.inspect.violations()).toEqual([])
  })

  it("the predicate stays true across the replacement and drops with the judge", async () => {
    const h = harness()
    const { card, filtered } = await behindRefusal(h, false)
    expect(h.inspect.ownPending(TASK, K)).toBe(true)
    const version = shown(rowOf(card)).version
    h.port.hold = true
    const again = h.core.markDeletion(TASK, K, false, {
      expectedVersion: version,
    })
    await settle()
    // Відмову замінено, нова спроба в польоті; суд A не загублено разом з чергою.
    expect(h.inspect.mutations()).toHaveLength(1)
    expectAwaitsJudge(h, filtered)
    h.port.hold = false
    h.port.release()
    expect((await again.settled).ok).toBe(true)
    await settle()
    expectJudged(h, filtered)
  })
})

describe("a covered refusal that leaves does not judge the own write itself (field-refusal spec §5.4)", () => {
  // Заміна на зайнятому ключі: суд чекає кінця нової мутації, інакше рядок
  // зник би з вигляду, поки правка людини ще в черзі.
  it("replaced on a busy key: the judge waits for the replacement", async () => {
    const h = harness()
    const { card, filtered } = await behindRefusal(h, true)
    expect(h.inspect.keyBusy(TASK, K)).toBe(true)
    const again = h.core.markDeletion(TASK, K, false, {
      expectedVersion: shown(rowOf(card)).version,
    })
    expect(h.inspect.mutations().map((m) => m.id)).toEqual([again.id])
    expectAwaitsJudge(h, filtered)
    await release(h)
    expect((await again.settled).ok).toBe(true)
    await settle()
    expectJudged(h, filtered)
  })

  // Без зняття `unknown` суд першого запису не настав би ніколи.
  it("a covered unknown that leaves at the ok of the newer lets the judge go in that commit", async () => {
    const h = harness()
    const { version } = await mounted(h)
    const filtered = await filteredView(h)
    h.port.hold = true
    const write = (values: Record<string, unknown>) =>
      h.core.update(TASK, K, values, { expectedVersion: version })
    const answer = async () => {
      h.port.release()
      await settle()
      h.port.refuse = undefined
    }
    const a = write({ title: "zzz" })
    write({ notes: "lost" })
    const c = h.core.update(
      TASK,
      K,
      { notes: "kept" },
      { expectedVersion: version, baseValues: { notes: "body 1" } }
    )
    await answer()
    expect((await a.settled).ok).toBe(true)
    h.port.refuse = { code: "command.unavailable", fate: "unknown" }
    await answer()
    expect(h.inspect.mutations().map((m) => m.state)).toEqual([
      "unknown",
      "pending",
    ])
    expectAwaitsJudge(h, filtered)
    await answer()
    expect((await c.settled).ok).toBe(true)
    expect(h.inspect.mutations()).toEqual([])
    expectJudged(h, filtered)
    expect(h.inspect.violations()).toEqual([])
  })
})

describe("the erase of a key and the purge of a pair lift the judge of a queue with no mutation (row-placement spec §5.2 (3), (4′))", () => {
  const purged = [
    [
      "the purge of the key",
      (h: Harness) =>
        h.core.commit((w) => w.purge(TASK, { keys: [K] }), h.core.token()),
    ],
    [
      "the purge of the pair",
      (h: Harness) =>
        h.core.commit((w) => w.purge(TASK, { scope: S }), h.core.token()),
    ],
  ] as const

  it.each(purged)(
    "(3) %s: no judge at once, while the re-read of the confirmation is still held; none after it",
    async (_, purge) => {
      const h = harness()
      const { card, filtered } = await behindRefusal(h, true)
      mutationOf(card).cancel!()
      await settle()
      // Передумова: черга без запису, спроба тримає ключ, суд A стоїть.
      expect(h.inspect.mutations()).toEqual([])
      expect(h.inspect.keyBusy(TASK, K)).toBe(true)
      expectAwaitsJudge(h, filtered)
      purge(h)
      expect(h.inspect.ownPending(TASK, K)).toBe(false)
      // Purge сам прибирає рядок, і суду по відсутньому рядку не видно.
      // Тож рядок повертає читання після чужої зміни `title`, яку фільтр
      // приймає: суд, що пережив стирання, при звільненні спроби вивів би
      // його за значеннями A.
      h.fake.hold = undefined
      h.fake.edit(TASK, K, { title: "t1" })
      filtered.refresh()
      await settle()
      expect(composed(filtered)).toEqual([K])
      expect(h.inspect.keyBusy(TASK, K)).toBe(true)
      await release(h)
      expect(composed(filtered)).toEqual([K])
      expect(h.inspect.ownPending(TASK, K)).toBe(false)
      expect(h.inspect.keyBusy(TASK, K)).toBe(false)
      expect(h.inspect.violations()).toEqual([])
    }
  )

  it("(4′) the purge of the old pair of a row a read moved to another scope lifts the judge and touches the key", async () => {
    const h = harness()
    const { card, filtered } = await behindRefusal(h, true)
    mutationOf(card).cancel!()
    await settle()
    // Читання, що перенесло рядок у скоуп T (перечитування A лишається
    // утриманим): суд тримає скоуп S з миті запису.
    h.fake.hold = undefined
    h.fake.edit(TASK, K, { org: T })
    const again = h.core.view({ kind: "keys", object: TASK, keys: [K] })
    watch(again)
    await settle()
    expect(slotOf(h)?.scope).toBe(T)
    expect(h.inspect.keyBusy(TASK, K)).toBe(true)
    expectAwaitsJudge(h, filtered)
    const before = revisionOf()
    h.core.commit((w) => w.purge(TASK, { scope: S }), h.core.token())
    // Рядка в прибраній парі немає: ключа не торкає ні `dropped`, ні `erase`.
    expect(slotOf(h)).toBeDefined()
    expect(h.inspect.ownPending(TASK, K)).toBe(false)
    expect(revisionOf()).not.toBe(before)
    await release(h)
    expect(h.inspect.keyBusy(TASK, K)).toBe(false)
    // Суд знято, а не відбувся: звільнення спроби рядка не виводить.
    expect(composed(filtered)).toEqual([K])
    expect(h.inspect.violations()).toEqual([])
  })

  it("the purge of another pair keeps the judge of a queue with no mutation", async () => {
    const h = harness()
    const { card, filtered } = await behindRefusal(h, true)
    mutationOf(card).cancel!()
    await settle()
    h.core.commit((w) => w.purge(TASK, { scope: T }), h.core.token())
    expectAwaitsJudge(h, filtered)
    await release(h)
    expectJudged(h, filtered)
  })
})

describe("a new mutation on a queue that holds only a judge", () => {
  it("keeps the predicate true and the judge of the earlier write", async () => {
    const h = harness()
    const { card, filtered } = await behindRefusal(h, true)
    mutationOf(card).cancel!()
    await settle()
    expect(h.inspect.mutations()).toEqual([])
    const before = revisionOf()
    const next = h.core.update(
      TASK,
      K,
      { notes: "x" },
      { expectedVersion: shown(rowOf(card)).version }
    )
    await settle()
    expectAwaitsJudge(h, filtered)
    expect(revisionOf()).not.toBe(before)
    await release(h)
    expect((await next.settled).ok).toBe(true)
    await settle()
    // Суд відбувся разом із чергою: `title`, якого не приймає фільтр,
    // записала саме A.
    expectJudged(h, filtered)
  })
})

describe("an erased write that settles later sets no judge", () => {
  it("the run answer of an update erased by `removed` leaves no judge: a refusal of the successor, cancelled, leaves the predicate false", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    const a = h.core.update(
      TASK,
      K,
      { title: "new" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    await settle()
    // Ключ пішов у `removed` (права), поки `run` A у польоті: A стерто.
    h.fake.setVisibleScopes([])
    card.refresh()
    await settle()
    expect(rowOf(card).state).toBe("removed")
    h.fake.setVisibleScopes(undefined)
    // Наступник стоїть за A; після осідання A він стартує, а A суду не лишає.
    const c = h.core.update(
      TASK,
      K,
      { notes: "x" },
      { expectedVersion: version, baseValues: { notes: "body 1" } }
    )
    await settle()
    h.port.release()
    await settle()
    expect((await a.settled).ok).toBe(true)
    h.port.hold = false
    h.port.refuse = forbidden
    holdReads(h.fake)
    h.port.release()
    expect((await c.settled).ok).toBe(false)
    h.port.refuse = undefined
    await settle()
    // Передумова: відмова C ще чекає користувача, перечитування утримане.
    expect(h.inspect.keyBusy(TASK, K)).toBe(true)
    expect(h.inspect.ownPending(TASK, K)).toBe(true)
    mutationOf(card).cancel!()
    await settle()
    expect(h.inspect.mutations()).toEqual([])
    expect(h.inspect.keyBusy(TASK, K)).toBe(true)
    expect(h.inspect.ownPending(TASK, K)).toBe(false)
    await release(h)
    expect(h.inspect.violations()).toEqual([])
  })
})

describe("a queue with no mutation, no attempt and no judge is forgotten", () => {
  it.each(["cancel", "release"] as const)(
    "after the judge (%s) nothing of the key is left in the journal",
    async (how) => {
      const h = harness()
      const queues = h.inspect.serviceSizes().journalQueues
      const { card, filtered } = await behindRefusal(h, false)
      // Передумова: черга ключа в журналі є.
      expect(h.inspect.serviceSizes().journalQueues).toBe(queues + 1)
      expect(h.inspect.keyBusy(TASK, K)).toBe(false)
      if (how === "cancel") mutationOf(card).cancel!()
      else {
        const next = h.core.markDeletion(TASK, K, false, {
          expectedVersion: shown(rowOf(card)).version,
        })
        expect((await next.settled).ok).toBe(true)
      }
      await settle()
      expectJudged(h, filtered)
      expect(h.inspect.keyBusy(TASK, K)).toBe(false)
      expect(h.inspect.mutations()).toEqual([])
      expect(h.inspect.serviceSizes().journal).toBe(0)
      expect(h.inspect.serviceSizes().journalQueues).toBe(queues)
    }
  )

  it.each([
    [
      "the purge of the key",
      (h: Harness) =>
        h.core.commit((w) => w.purge(TASK, { keys: [K] }), h.core.token()),
    ],
    [
      "the purge of the pair",
      (h: Harness) =>
        h.core.commit((w) => w.purge(TASK, { scope: S }), h.core.token()),
    ],
  ] as const)(
    "%s: a queue with only a judge is gone once the held attempt is released",
    async (_, purge) => {
      const h = harness()
      const queues = h.inspect.serviceSizes().journalQueues
      const { card } = await behindRefusal(h, true)
      mutationOf(card).cancel!()
      await settle()
      expect(h.inspect.serviceSizes().journalQueues).toBe(queues + 1)
      purge(h)
      await release(h)
      expect(h.inspect.ownPending(TASK, K)).toBe(false)
      expect(h.inspect.keyBusy(TASK, K)).toBe(false)
      expect(h.inspect.serviceSizes().journal).toBe(0)
      expect(h.inspect.serviceSizes().journalQueues).toBe(queues)
    }
  )
})
