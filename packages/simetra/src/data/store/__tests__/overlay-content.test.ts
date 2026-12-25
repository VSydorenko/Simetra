import { describe, expect, it } from "vitest"
import type { CommandError } from "simetra/model"
import { mutationStatus } from "../mutation-status"
import type { Mutation } from "../types"
import {
  POSTING_OBJECTS,
  S,
  TASK,
  isCard,
  key,
  mutationOf,
  readsOf,
  settle,
  watch,
  type AnyMutationStatus,
} from "./core-support"
import {
  K,
  cardOf,
  harness,
  holdReads,
  mounted,
  rowOf,
  type Harness,
} from "./overlay-harness"

/*
 * Строк життя введеного в журналі (`docs/architecture/client-write.md`):
 * збережена застосунком `Mutation` тримає спробу, а спроба — запис. Проба бере
 * самі записи до події й питає їхній вміст після неї: лічильник журналу дав би
 * нуль і тоді, коли введене лишилось у пам'яті.
 */

const BUSY: CommandError = { code: "command.busy", fate: "not_applied" }
const LOST: CommandError = { code: "command.unavailable", fate: "unknown" }

const VALUES = { org: S, title: "mine" }
const LINES = [
  { ref: key(12), qty: 2 },
  { ref: key(11), qty: 1 },
]
const CONTENT = { values: VALUES, tabularSections: { lines: LINES } }

const create = (h: Harness, k = K): Mutation =>
  h.core.perform(TASK, "create", { new: true, key: k }, CONTENT)

const opened = () => harness({}, { objects: POSTING_OBJECTS })

const statusOf = (m: Mutation): AnyMutationStatus => mutationStatus(m)

/** The content readers of the journal now; each one still holds the input. */
function probe(h: Harness, entries: number) {
  const contents = h.inspect.mutationContents()
  expect(contents.map((read) => read())).toEqual(Array(entries).fill(CONTENT))
  return () => contents.map((read) => read())
}

/** A create the server refused, in the journal with its actions. */
async function refused(h: Harness, error: CommandError, k = K) {
  h.port.refuse = error
  const m = create(h, k)
  expect(await m.settled).toMatchObject({ ok: false, error })
  await settle()
  h.port.refuse = undefined
  return m
}

/** A create in flight over a row shown `removed`: the state that gives `cancel`. */
async function cancelledInFlight(h: Harness) {
  h.fake.insert(TASK, { ref: K, ...VALUES })
  const list = h.core.view({ kind: "keys", object: TASK, keys: [K] })
  watch(list)
  await settle()
  h.fake.remove(TASK, K)
  list.refresh()
  await settle()
  expect(rowOf(list).state).toBe("removed")
  h.port.hold = true
  const m = create(h)
  await settle()
  const contents = probe(h, 1)
  expect(mutationOf(rowOf(list))!.cancel!()).toBe(true)
  expect(h.inspect.mutations()).toEqual([])
  return { m, contents }
}

describe("the input of a mutation that is over is let go", () => {
  it("settled ok", async () => {
    const h = opened()
    h.port.hold = true
    const m = create(h)
    await settle()
    const contents = probe(h, 1)
    h.port.release()
    expect(await m.settled).toMatchObject({ ok: true })
    expect(contents()).toEqual([undefined])
  })

  it.each([
    { action: "cancel", error: BUSY },
    { action: "dismiss", error: LOST },
  ] as const)("a refusal the user took out: $action", async (row) => {
    const h = opened()
    const m = await refused(h, row.error)
    const contents = probe(h, 1)
    expect(statusOf(m)[row.action]!()).toBe(true)
    expect(contents()).toEqual([undefined])
  })

  it("a refusal replaced by a newer create; the newer one keeps its own", async () => {
    const h = opened()
    await refused(h, BUSY)
    const contents = probe(h, 1)
    h.port.hold = true
    create(h)
    await settle()
    expect(h.inspect.mutations()).toHaveLength(1)
    probe(h, 1)
    expect(contents()).toEqual([undefined])
  })

  // Відмову покрила правка в черзі: вміст пішов, а форма перечитування — ні.
  it("a refusal replaced as it settles still re-reads its lazy field", async () => {
    const h = opened()
    const { version } = await mounted(h)
    h.port.hold = true
    const edit = (notes: string) =>
      h.core.update(TASK, K, { notes }, { expectedVersion: version })
    const older = edit("a")
    edit("b")
    await settle()
    const [read] = h.inspect.mutationContents()
    expect(read!()).toEqual({ values: { notes: "a" } })
    const from = readsOf(h.fake, TASK).length
    h.port.refuse = { code: "command.forbidden", fate: "not_applied" }
    h.port.release()
    expect(await older.settled).toMatchObject({ ok: false })
    await settle()
    expect(read!()).toBeUndefined()
    expect(readsOf(h.fake, TASK).slice(from).map(isCard)).toEqual([true])
  })

  it("cancelled in flight: kept until its late answer, which writes nothing", async () => {
    const h = opened()
    const { m, contents } = await cancelledInFlight(h)
    expect(contents()).toEqual([CONTENT])
    h.port.release()
    expect(await m.settled).toMatchObject({ ok: true, rows: [undefined] })
    await settle()
    expect(contents()).toEqual([undefined])
    expect(h.inspect.ownPending(TASK, K)).toBe(false)
  })
})

describe("the input does not outlive the loss of access", () => {
  it("a purge of the pair erases a refused repeat of a create", async () => {
    const h = opened()
    h.fake.afterWrite = "unknown"
    const first = create(h)
    expect(await first.settled).toMatchObject({ ok: false })
    h.fake.afterWrite = undefined
    const card = cardOf(h.core)
    watch(card)
    await settle()
    const m = await refused(h, BUSY)
    expect(statusOf(m).retry).toBeTypeOf("function")
    const contents = probe(h, 1)
    h.core.commit((w) => w.purge(TASK, { scope: S }), h.core.token())
    expect(contents()).toEqual([undefined])
    expect(h.inspect.mutations()).toMatchObject([{ erased: true }])
    expect(statusOf(m).retry).toBeUndefined()
  })

  it("the close of the core: in flight, refused and cancelled in flight", async () => {
    const h = opened()
    const { contents: cancelled } = await cancelledInFlight(h)
    create(h, key(2))
    await settle()
    h.port.hold = false
    await refused(h, BUSY, key(3))
    expect(h.inspect.mutations().map((m) => m.state)).toEqual([
      "pending",
      "failed",
    ])
    const contents = probe(h, 2)
    expect(cancelled()).toEqual([CONTENT])
    h.core.close("disposed")
    expect([...cancelled(), ...contents()]).toEqual(Array(3).fill(undefined))
    // Пізні відповіді застають записи без вмісту.
    h.port.release()
    await settle()
    expect(cancelled()).toEqual([undefined])
  })
})

// Спека рядків ТЧ §5.1: `beforeWrite` міг змінити рядки, тож послані — не доказ.
it("a create that succeeded puts no lines into the section store: only a read does", async () => {
  const h = opened()
  holdReads(h.fake)
  // Картка читає й ліниве поле, тож новий рядок мусить його мати.
  const m = h.core.perform(
    TASK,
    "create",
    { new: true, key: K },
    { ...CONTENT, values: { ...VALUES, notes: "long" } }
  )
  expect(await m.settled).toMatchObject({ ok: true, key: K })
  await settle()
  expect(h.fake.linesOf(TASK, K, "lines")).toEqual(LINES)
  // Новий вигляд показує те, що вже є в сховищі.
  const section = h.core.view({
    kind: "section",
    object: TASK,
    owner: K,
    section: "lines",
  })
  watch(section)
  await settle()
  const lines = () => section.getSnapshot().section?.lines ?? []
  expect(lines()).toEqual([])
  h.fake.hold = undefined
  h.fake.deliverAll()
  await settle()
  expect(lines()).toMatchObject(
    LINES.map((line) => ({ key: line.ref, values: line }))
  )
})

/*
 * Повтор створення: на сервері один документ, кожен рядок раз. Оракул — рядки
 * фейкового сервера й `run` на дроті, а не журнал.
 */
describe("a repeat of a create neither doubles nor loses lines", () => {
  const operationOf = (request: Harness["port"]["requests"][number]) =>
    request.operation
  const linesIn = (h: Harness) => h.fake.linesOf(TASK, K, "lines")

  it.each(["create", "post"] as const)(
    "%s: retry of a refusal sends the same lines",
    async (action) => {
      const h = opened()
      h.port.refuse = BUSY
      const m = h.core.perform(TASK, action, { new: true, key: K }, CONTENT)
      expect(await m.settled).toMatchObject({ ok: false })
      await settle()
      expect(linesIn(h)).toEqual([])
      h.port.refuse = undefined
      const again = statusOf(m).retry!()!
      expect(await again.settled).toMatchObject({ ok: true, key: K })
      const [first, second] = h.port.requests
      expect(h.port.requests).toHaveLength(2)
      const { operation, batch } = second!
      const creation = operation ?? batch![0]
      expect(creation).toHaveProperty("tabularSections")
      expect({ operation, batch }).toEqual({
        operation: first!.operation,
        batch: first!.batch,
      })
      expect(linesIn(h)).toEqual(LINES)
      // Рядки несе лише створення, і пакет проведення йде весь.
      const sent = (batch ?? [operation!]).map((op) => [
        op.action,
        "tabularSections" in op,
      ])
      expect(sent).toEqual(
        action === "post"
          ? [
              ["create", true],
              ["post", false],
            ]
          : [["create", true]]
      )
      expect(h.fake.row(TASK, K)!.values.posted === true).toBe(
        action === "post"
      )
    }
  )

  it("the answer is lost after the write: the repeat with the same key is refused, the lines stand once", async () => {
    const h = opened()
    h.fake.afterWrite = "unknown"
    const first = create(h)
    expect(await first.settled).toMatchObject({ ok: false })
    expect(statusOf(first).state).toBe("unknown")
    await settle()
    h.fake.afterWrite = undefined
    const again = create(h)
    expect(await again.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "exists" },
    })
    const [one, two] = h.port.requests.map(operationOf)
    expect(one).toHaveProperty("tabularSections")
    expect(two).toEqual(one)
    expect(linesIn(h)).toEqual(LINES)
  })

  it("the request is lost before the write: the repeat writes every line once", async () => {
    const h = opened()
    const first = await refused(h, LOST)
    expect(statusOf(first).state).toBe("unknown")
    expect(linesIn(h)).toEqual([])
    expect(await create(h).settled).toMatchObject({ ok: true })
    const [one, two] = h.port.requests.map(operationOf)
    expect(two).toEqual(one)
    expect(linesIn(h)).toEqual(LINES)
  })
})
