import { afterEach, describe, expect, it, vi } from "vitest"
import type { CommandError } from "simetra/model"
import { mutationStatus } from "../mutation-status"
import type { CoreLimits, Mutation } from "../types"
import { TASK, key, settle, type AnyMutationStatus } from "./core-support"
import {
  K,
  harness,
  holdReads,
  mounted,
  rowOf,
  shown,
  type Harness,
} from "./overlay-harness"

afterEach(() => {
  vi.useRealTimers()
})

/*
 * Таблиця відкидання `update` (спека відмови поля §5.2, рядок 1): поле, рівне
 * базі викликача, не йде за будь-якого стану черги ключа, а `update` без
 * жодного поля — локальний `noop` поза журналом. Хибне «рівне» губить правку
 * людини як `ok`, тож поруч стоять значення, які відрізняються від бази, але
 * дорівнюють значенню попередника чи відмови.
 */

const BUSY: CommandError = { code: "command.busy", fate: "not_applied" }
const LOST: CommandError = { code: "command.unavailable", fate: "unknown" }

const NOOP = {
  ok: true,
  key: K,
  rows: [undefined],
  writtenVersions: [undefined],
  versionEpoch: undefined,
}

async function open(limits?: Partial<CoreLimits>) {
  const h = harness(limits)
  const { card, seen, version } = await mounted(h)
  h.port.hold = true
  const edit = (
    values: Record<string, unknown>,
    baseValues: Record<string, unknown>
  ) => h.core.update(TASK, K, values, { expectedVersion: version, baseValues })
  return { h, card, seen, version, edit }
}

/** Everything a `noop` must leave as it is: the journal, the row, the wire. */
const worldOf = (h: Harness, calls: readonly Mutation[]) => ({
  journal: h.inspect.mutations(),
  size: h.inspect.serviceSizes().journal,
  busy: h.inspect.keyBusy(TASK, K),
  statuses: calls.map(mutationStatus),
  runs: h.port.runs,
  reads: h.fake.log.length,
  server: { ...h.fake.row(TASK, K)!.values },
})

const answer = async (h: Harness, error?: CommandError) => {
  h.port.refuse = error
  h.port.release()
  await settle()
  h.port.refuse = undefined
}

type Opened = Awaited<ReturnType<typeof open>>

/** The state of the key queue at the call: the first column of the table. */
const QUEUES: readonly {
  name: string
  states: readonly string[]
  make: (t: Opened) => Promise<Mutation[]>
}[] = [
  { name: "nothing in the queue", states: [], make: async () => [] },
  {
    name: "a predecessor in flight",
    states: ["pending"],
    make: async (t) => [t.edit({ title: "b" }, { title: "t1" })],
  },
  {
    name: "a waiting predecessor",
    states: ["pending", "queued"],
    make: async (t) => [
      t.edit({ title: "b" }, { title: "t1" }),
      t.edit({ title: "c" }, { title: "b" }),
    ],
  },
  {
    name: "a refusal `failed`",
    states: ["failed"],
    make: async (t) => {
      const m = t.edit({ title: "b" }, { title: "t1" })
      await answer(t.h, BUSY)
      return [m]
    },
  },
  {
    name: "a refusal `conflict`",
    states: ["conflict"],
    make: async (t) => {
      const m = t.edit({ title: "b" }, { title: "other" })
      await settle()
      return [m]
    },
  },
  {
    name: "a refusal `unknown`",
    states: ["unknown"],
    make: async (t) => {
      const m = t.edit({ title: "b" }, { title: "t1" })
      await answer(t.h, LOST)
      return [m]
    },
  },
  {
    name: "a refusal `unknown` with its re-read open",
    states: ["unknown"],
    make: async (t) => {
      holdReads(t.h.fake)
      const m = t.edit({ title: "b" }, { title: "t1" })
      await answer(t.h, LOST)
      expect(t.h.inspect.keyBusy(TASK, K)).toBe(true)
      return [m]
    },
  },
]

describe("a field equal to its base is no edit (field-refusal spec §5.2, row 1)", () => {
  it.each(QUEUES)(
    "$name: an update with no field left is a local noop and touches nothing",
    async ({ make, states }) => {
      const t = await open()
      const calls = await make(t)
      expect(calls.map((m) => mutationStatus(m).state)).toEqual(states)
      const before = worldOf(t.h, calls)
      const row = rowOf(t.card)
      const notified = t.seen.seen.length

      const m = t.edit({ title: "t1" }, { title: "t1" })

      // Осілий одразу: хост не бачить `pending`, якого ніхто не завершить.
      expect(mutationStatus(m)).toEqual({
        id: m.id,
        state: "settled",
        result: NOOP,
      })
      expect(await m.settled).toEqual(NOOP)
      await settle()
      const after = worldOf(t.h, calls)
      expect(after).toEqual(before)
      // Ті самі об'єкти: дії відмови, які вже тримає хост, лишаються чинними.
      after.statuses.forEach((s, i) => expect(s).toBe(before.statuses[i]))
      expect(rowOf(t.card)).toBe(row)
      expect(t.seen.seen.length).toBe(notified)
    }
  )

  it.each(QUEUES)(
    "$name: the fields left go alone, with their own bases",
    async ({ make }) => {
      const t = await open()
      const calls = await make(t)
      const m = t.edit(
        { title: "t1", notes: "n" },
        { title: "t1", notes: "body 1" }
      )
      const carried = () =>
        t.h.inspect.mutations().find((entry) => entry.id === m.id)
      expect(carried()).toBeDefined()
      // Відмову `title` правка `notes` не покриває: значення людини на місці.
      expect(shown(rowOf(t.card)).fields.title?.value).toBe(
        calls.length === 0 ? undefined : calls.length === 1 ? "b" : "c"
      )
      t.h.fake.hold = undefined
      t.h.fake.deliverAll()
      for (let i = 0; i < 4; i++) await answer(t.h)
      expect(await m.settled).toMatchObject({ ok: true })
      expect(t.h.port.requests.at(-1)!.operation).toMatchObject({
        values: { notes: "n" },
        expectedValues: { notes: "body 1" },
      })
      expect(
        Object.keys(
          (t.h.port.requests.at(-1)!.operation as { values: object }).values
        )
      ).toEqual(["notes"])
      expect(t.h.fake.row(TASK, K)!.values.notes).toBe("n")
    }
  )

  it("a value that differs from the base goes, also when it equals the value of the predecessor", async () => {
    const t = await open()
    t.edit({ title: "b" }, { title: "t1" })
    const repeat = t.edit({ title: "b" }, { title: "t1" })
    expect(mutationStatus(repeat).state).toBe("queued")
    // Повернення до підтвердженого значення поверх власної правки — правка.
    const back = t.edit({ title: "t1" }, { title: "b" })
    expect(mutationStatus(back).state).toBe("queued")
  })

  it("a value that differs from the base goes, also when the confirmed row already has it", async () => {
    const t = await open()
    const m = t.edit({ title: "t1" }, { title: "seen earlier" })
    await settle()
    expect(await m.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "fields" },
    })
  })

  it("an update given no field at all is a noop, the same as one left with none", async () => {
    const t = await open()
    expect(mutationStatus(t.edit({}, {}))).toMatchObject({
      state: "settled",
      result: NOOP,
    })
    expect(t.h.inspect.mutations()).toEqual([])
    expect(t.h.port.runs).toBe(0)
  })

  it("without baseValues every given field goes, also one equal to the row", async () => {
    const t = await open()
    t.h.port.hold = false
    const m = t.h.core.update(
      TASK,
      K,
      { title: "t1", notes: "n" },
      { expectedVersion: t.version }
    )
    expect(await m.settled).toMatchObject({ ok: true })
    expect(t.h.port.requests[0]!.operation).toMatchObject({
      values: { title: "t1", notes: "n" },
    })
  })

  // Обмеження §5.11 «Відкидання звужує покриття»: значення `y` не зникає без
  // показу — відмова з ним лишається в журналі з діями.
  it("a refusal with a discarded field is not covered: it stays with both values", async () => {
    const t = await open()
    const refused = t.edit(
      { title: "b", notes: "y" },
      { title: "t1", notes: "body 1" }
    )
    await answer(t.h, BUSY)
    const next = t.edit({ title: "c", notes: "y" }, { title: "b", notes: "y" })
    await settle()
    expect(mutationStatus(next)).toMatchObject({ state: "conflict" })
    expect(mutationStatus(refused)).toMatchObject({
      state: "failed",
      retry: expect.any(Function),
      cancel: expect.any(Function),
    })
    expect(shown(rowOf(t.card)).fields).toMatchObject({
      title: { value: "c" },
      notes: { value: "y" },
    })
    expect(t.h.port.runs).toBe(1)
    // Обидва відмовлені значення цілі: їх видно, щойно новішу скасовано.
    const status: AnyMutationStatus = mutationStatus(next)!
    status.cancel!()
    await settle()
    expect(shown(rowOf(t.card)).fields).toMatchObject({
      title: { value: "b" },
      notes: { value: "y" },
    })
  })

  // Покриття рахують за полями, що йдуть, а не за даними: інакше межа
  // пропустила б виклик, який місця не звільняє.
  it("over a full journal such an edit is refused: it covers nothing", async () => {
    const t = await open({ journalMax: 1 })
    const refused = t.edit(
      { title: "b", notes: "y" },
      { title: "t1", notes: "body 1" }
    )
    await answer(t.h, BUSY)
    const next = t.edit({ title: "c", notes: "y" }, { title: "b", notes: "y" })
    expect(mutationStatus(next)).toMatchObject({
      state: "refused",
      error: { code: "data.journal-full" },
    })
    expect(mutationStatus(refused)?.state).toBe("failed")
  })
})

describe("the noop comes after the caller errors and before the write admission", () => {
  it.each([
    {
      name: "no version",
      values: { title: "t1" },
      options: { baseValues: { title: "t1" } },
      code: "data.version-required",
    },
    {
      name: "an unknown field",
      values: { nope: 1 },
      options: { expectedVersion: 1, baseValues: { nope: 1 } },
      code: "data.unknown-attribute",
    },
    {
      name: "a field update does not write",
      values: { org: key(5) },
      options: { expectedVersion: 1, baseValues: { org: key(5) } },
      code: "data.field-not-writable",
    },
    {
      name: "a base that does not cover another field",
      values: { title: "t1", notes: "n" },
      options: { expectedVersion: 1, baseValues: { title: "t1" } },
      code: "data.base-values-incomplete",
    },
  ])("$name stays a caller error", async ({ values, options, code }) => {
    const t = await open()
    let thrown: unknown
    try {
      t.h.core.update(TASK, K, values, options as never)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toMatchObject({ code })
    expect(t.h.inspect.mutations()).toEqual([])
  })

  it("a full journal refuses a changed field and settles an unchanged one", async () => {
    const t = await open({ journalMax: 1 })
    t.h.core.update(TASK, key(2), { title: "x" }, { expectedVersion: 1 })
    expect(await t.edit({ title: "b" }, { title: "t1" }).settled).toMatchObject(
      { ok: false, error: { code: "data.journal-full" } }
    )
    expect(await t.edit({ title: "t1" }, { title: "t1" }).settled).toEqual(NOOP)
  })

  it("a closed core refuses a changed field and settles an unchanged one", async () => {
    const t = await open()
    t.h.core.close("disposed")
    expect(await t.edit({ title: "b" }, { title: "t1" }).settled).toMatchObject(
      { ok: false, error: { code: "command.unavailable" } }
    )
    expect(await t.edit({ title: "t1" }, { title: "t1" }).settled).toEqual(NOOP)
    expect(t.h.port.runs).toBe(0)
  })

  it("an object marked stale-client refuses a changed field and settles an unchanged one", async () => {
    const t = await open()
    t.edit({ title: "b" }, { title: "t1" })
    await answer(t.h, { code: "command.stale-client", fate: "not_applied" })
    expect(
      await t.edit({ notes: "n" }, { notes: "body 1" }).settled
    ).toMatchObject({ ok: false, error: { code: "command.stale-client" } })
    expect(await t.edit({ title: "t1" }, { title: "t1" }).settled).toEqual(NOOP)
    expect(t.h.port.runs).toBe(1)
  })
})
