import { describe, expect, it } from "vitest"
import type { MarkDeletionOptions, UpdateOptions } from "../overlay"
import type { Mutation } from "../types"
import {
  TASK,
  isCard,
  isKeys,
  key,
  settle,
  taskValues,
  watch,
} from "./core-support"
import {
  EPOCH,
  K,
  OTHER_EPOCH,
  harness,
  mounted,
  rowOf,
  shown,
  type Harness,
} from "./overlay-harness"

/*
 * Епоха версії на дроті (`docs/architecture/client-write.md` «Версія спроби»,
 * «Дріт, епоха»). База відновлена з копії: рядок має той самий номер версії й
 * чужі значення в іншій епосі. Без епохи в запиті сервер прийняв би номер за
 * свій і стер би чуже. Кожен тест спершу твердить, що номер той самий, а
 * наприкінці — що лежить на сервері.
 */

const conflict = {
  ok: false,
  error: { code: "command.conflict", reason: "version", fate: "not_applied" },
}

/** The pair of every request, in order. */
const pairs = (h: Harness) =>
  h.port.requests.map((r) => [
    (r.operation as { expectedVersion?: number }).expectedVersion,
    r.versionEpoch,
  ])

const server = (h: Harness) => h.fake.row(TASK, K)!

/** The restore of the row under the number the client holds. */
const restore = (
  h: Harness,
  version: number,
  values: Record<string, unknown>
) => {
  h.fake.restore(OTHER_EPOCH, TASK, K, values)
  expect(server(h)).toMatchObject({ version, values })
}

describe("a write over a row restored in another epoch under the same number", () => {
  const BASE = { baseValues: { title: "t1" } }
  const writes: Record<
    string,
    (h: Harness, options: UpdateOptions) => Mutation
  > = {
    "update without baseValues": (h, options) =>
      h.core.update(TASK, K, { title: "mine" }, options),
    "update with baseValues": (h, options) =>
      h.core.update(TASK, K, { title: "mine" }, { ...options, ...BASE }),
    markDeletion: (h, options: MarkDeletionOptions) =>
      h.core.markDeletion(TASK, K, true, options),
  }

  it.each(Object.entries(writes))(
    "%s: conflict, the foreign value is kept",
    async (_, write) => {
      const h = harness(undefined, { beforeWrite: [TASK] })
      const { version } = await mounted(h)
      restore(h, version, { title: "theirs" })
      const m = write(h, { expectedVersion: version })
      expect(await m.settled).toMatchObject(conflict)
      expect(pairs(h)).toEqual([[version, EPOCH]])
      expect(server(h)).toMatchObject({ version, values: { title: "theirs" } })
      expect(server(h).values.deletionMark).not.toBe(true)
    }
  )
})

describe("an honest edit in a new epoch passes after one retry", () => {
  it.each([[true], [false]])(
    "the field equals its base, another one is foreign (beforeWrite: %s): ok with two runs, the foreign value is kept",
    async (hook) => {
      const h = harness(undefined, hook ? { beforeWrite: [TASK] } : {})
      const { version } = await mounted(h)
      restore(h, version, { notes: "theirs" })
      const m = h.core.update(
        TASK,
        K,
        { title: "mine" },
        { expectedVersion: version, baseValues: { title: "t1" } }
      )
      expect(await m.settled).toMatchObject({
        ok: true,
        versionEpoch: OTHER_EPOCH,
      })
      // Номер той самий: повтор веде пара, а не він.
      expect(pairs(h)).toEqual([
        [version, EPOCH],
        [version, OTHER_EPOCH],
      ])
      expect(server(h).values).toMatchObject({ title: "mine", notes: "theirs" })
    }
  )

  it("the retry takes the pair of the re-read row, not currentVersion of the refusal", async () => {
    const h = harness(undefined, { beforeWrite: [TASK] })
    const { version } = await mounted(h)
    restore(h, version, { notes: "theirs" })
    const refused = h.fake.edit(TASK, K, { notes: "theirs too" })
    expect(refused).not.toBe(version)
    h.fake.hold = (read) => isKeys(read) || isCard(read)
    const m = h.core.update(
      TASK,
      K,
      { title: "mine" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    await settle()
    expect(h.port.runs).toBe(1)
    // Ще одна зміна між відмовою й перечитуванням.
    const read = h.fake.edit(TASK, K, { notes: "last" })
    expect(read).not.toBe(refused)
    h.fake.hold = undefined
    h.fake.deliverAll()
    expect(await m.settled).toMatchObject({ ok: true })
    expect(pairs(h)).toEqual([
      [version, EPOCH],
      [read, OTHER_EPOCH],
    ])
    expect(server(h).values).toMatchObject({ title: "mine", notes: "last" })
  })

  it("another epoch and another number, the field is foreign: conflict without a second run", async () => {
    const h = harness(undefined, { beforeWrite: [TASK] })
    const { version } = await mounted(h)
    restore(h, version, { notes: "restored" })
    h.fake.edit(TASK, K, { title: "theirs" })
    const m = h.core.update(
      TASK,
      K,
      { title: "mine" },
      { expectedVersion: version, baseValues: { title: "t1" } }
    )
    expect(await m.settled).toMatchObject(conflict)
    expect(pairs(h)).toEqual([[version, EPOCH]])
    expect(server(h).values.title).toBe("theirs")
  })
})

describe("the epoch of the attempt, not of the session", () => {
  /** Another view, whose re-read moves the session to the epoch of the server. */
  async function switcher(h: Harness) {
    h.fake.insert(TASK, taskValues(2))
    const other = h.core.view({ kind: "keys", object: TASK, keys: [key(2)] })
    watch(other)
    await settle()
    return async () => {
      other.refresh()
      await settle()
      expect(h.inspect.versionEpochs().current).toBe(OTHER_EPOCH)
    }
  }

  it("the session is already in the new epoch, the held row is not: the request carries the epoch of the row", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    const switchEpoch = await switcher(h)
    restore(h, version, { title: "theirs" })
    await switchEpoch()
    expect(shown(rowOf(card))).toMatchObject({ version, versionEpoch: EPOCH })
    const m = h.core.markDeletion(TASK, K, true, { expectedVersion: version })
    expect(await m.settled).toMatchObject(conflict)
    expect(pairs(h)).toEqual([[version, EPOCH]])
    expect(server(h).values.deletionMark).not.toBe(true)
  })

  it("a write queued in the old epoch while a re-read moves the session: the request carries the old one", async () => {
    const h = harness()
    const { version } = await mounted(h)
    const switchEpoch = await switcher(h)
    h.port.hold = true
    const first = h.core.update(
      TASK,
      K,
      { notes: "first" },
      { expectedVersion: version }
    )
    const queued = h.core.update(
      TASK,
      K,
      { title: "mine" },
      { expectedVersion: version }
    )
    expect(h.port.runs).toBeLessThan(2)
    restore(h, version, { title: "theirs" })
    await switchEpoch()
    h.port.release()
    await settle()
    h.port.release()
    expect(await first.settled).toMatchObject(conflict)
    expect(await queued.settled).toMatchObject(conflict)
    expect(pairs(h)).toEqual([
      [version, EPOCH],
      [version, EPOCH],
    ])
    expect(server(h).values).toMatchObject({ title: "theirs", notes: "body 1" })
  })

  it("the pair of the caller goes as given, though the row was re-read in the new epoch under the same number", async () => {
    const h = harness()
    const { card, version } = await mounted(h)
    restore(h, version, { title: "theirs" })
    card.refresh()
    await settle()
    card.refresh()
    await settle()
    expect(shown(rowOf(card))).toMatchObject({
      version,
      versionEpoch: OTHER_EPOCH,
    })
    const m = h.core.update(
      TASK,
      K,
      { title: "mine" },
      { expectedVersion: version, versionEpoch: EPOCH }
    )
    expect(await m.settled).toMatchObject(conflict)
    expect(pairs(h)).toEqual([[version, EPOCH]])
    expect(server(h).values.title).toBe("theirs")
  })
})

/*
 * Передача бази (`client-write.md` «Передача бази»): відмовлена правка віддає
 * новішій свою клітинку, а номер і епоха новішої лишаються її власні. Епоха
 * виклику новішої — стара, а звірений рядок уже в новій: інакше епоха виклику
 * й епоха рядка збіглися б, і підміни не було б видно.
 */
describe("a base handed over between epochs", () => {
  async function handedOver(restored: Record<string, unknown>) {
    const h = harness()
    const { card, version } = await mounted(h)
    h.port.hold = true
    const edit = (title: string, base: string) =>
      h.core.update(
        TASK,
        K,
        { title },
        {
          expectedVersion: version,
          versionEpoch: EPOCH,
          baseValues: { title: base },
        }
      )
    const refused = edit("b", "t1")
    await settle()
    const newer = edit("c", "b")
    restore(h, version, restored)
    card.refresh()
    await settle()
    card.refresh()
    await settle()
    expect(shown(rowOf(card))).toMatchObject({
      version,
      versionEpoch: OTHER_EPOCH,
    })
    h.port.refuse = { code: "command.busy", fate: "not_applied" }
    h.port.release()
    expect(await refused.settled).toMatchObject({
      ok: false,
      error: { code: "command.busy" },
    })
    h.port.refuse = undefined
    h.port.hold = false
    await settle()
    h.port.release()
    return { h, version, newer }
  }

  it("the cell equals the confirmed row: the request carries the number and the epoch of that row", async () => {
    const { h, version, newer } = await handedOver({ notes: "theirs" })
    expect(await newer.settled).toMatchObject({ ok: true })
    expect(pairs(h)).toEqual([
      [version, EPOCH],
      [version, OTHER_EPOCH],
    ])
    expect(server(h).values).toMatchObject({ title: "c", notes: "theirs" })
  })

  it("a foreign value under the same number: conflict, it is kept", async () => {
    const { h, version, newer } = await handedOver({ title: "theirs" })
    expect(await newer.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict" },
    })
    expect(pairs(h)).toEqual([[version, EPOCH]])
    expect(server(h)).toMatchObject({ version, values: { title: "theirs" } })
  })
})

describe("requests without the field", () => {
  // «Відомі обмеження»: сервер судить лише номер.
  it("no epoch is known and there is no base", async () => {
    const h = harness(undefined, { epoch: null })
    const { version } = await mounted(h)
    h.core.update(TASK, K, { title: "mine" }, { expectedVersion: version })
    await settle()
    expect(h.port.requests).toHaveLength(1)
    expect(h.port.requests[0]).not.toHaveProperty("versionEpoch")
  })

  it("create, though the session knows its epoch", async () => {
    const h = harness()
    await mounted(h)
    expect(h.inspect.versionEpochs().current).toBe(EPOCH)
    const { org } = server(h).values
    const m = h.core.create(TASK, { org, title: "new" })
    expect(await m.settled).toMatchObject({ ok: true })
    expect(h.port.requests).toHaveLength(1)
    expect(h.port.requests[0]).not.toHaveProperty("versionEpoch")
  })
})
