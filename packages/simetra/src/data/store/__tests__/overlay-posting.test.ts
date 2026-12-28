import { describe, expect, it } from "vitest"
import type { ServerPort } from "../source"
import type { Mutation, MutationStatus, PerformPayload, Values } from "../types"
import { mutationStatus } from "../mutation-status"
import {
  POSTING_OBJECTS,
  S,
  TASK,
  mutationOf,
  key,
  settle,
  taskValues,
  watch,
} from "./core-support"
import {
  EPOCH,
  K,
  OTHER_EPOCH,
  cardOf,
  harness,
  holdReads,
  rowOf,
  shown,
  withoutRows,
} from "./overlay-harness"

/*
 * Команди проведення в журналі (спека пакета команди §5.2, §5.3) над справжнім
 * ядром і фейковим сервером: що пішло на дріт і що лишилось користувачеві.
 */

type Request = Parameters<ServerPort["run"]>[0]
const operationsOf = (request: Request | undefined) =>
  request === undefined ? [] : (request.batch ?? [request.operation])
const actionsOf = (request: Request | undefined) =>
  operationsOf(request).map((op) => op.action)
const codeOf = async (m: Mutation) => {
  const result = await m.settled
  return result.ok ? "ok" : result.error.code
}

/** Змонтована картка одного документа, проведеного чи чернетки. */
async function opened(posted: boolean, values: Values = {}) {
  const h = harness({}, { objects: POSTING_OBJECTS })
  h.fake.insert(TASK, taskValues(1, { posted, deletionMark: false, ...values }))
  const card = cardOf(h.core)
  const seen = watch(card)
  await settle()
  const target = () => ({
    key: K,
    expectedVersion: shown(rowOf(card)).version,
  })
  const perform = (action: string, values?: Values, at = target()) =>
    h.core.perform(TASK, action, at, values === undefined ? {} : { values })
  const stored = () => h.fake.row(TASK, K)!
  const wire = () => h.port.requests.map(actionsOf)
  return { ...h, h, card, seen, target, perform, stored, wire }
}

const statusOf = (m: Mutation): MutationStatus => mutationStatus(m)
/** Відмова з `retry`: те саме введене може пройти пізніше. */
const BUSY = { code: "command.busy", fate: "not_applied" } as const
const retryOf = (m: Mutation) => {
  const status = statusOf(m)
  return status.state === "failed" ? status.retry : undefined
}

describe("post in the journal: one command, one run", () => {
  it("saves and posts in one batch; only the first operation carries the version", async () => {
    const t = await opened(false)
    const before = t.target().expectedVersion
    const result = await t.perform("post", { title: "new" }).settled
    await settle()
    expect(t.wire()).toEqual([["update", "post"]])
    const [first, second] = operationsOf(t.port.requests[0])
    expect(first).toMatchObject({ expectedVersion: before })
    expect(second).not.toHaveProperty("expectedVersion")
    expect(t.port.requests[0]).toMatchObject({ versionEpoch: EPOCH })
    expect(t.stored().values).toMatchObject({ title: "new", posted: true })
    // Базу наступного збереження дає останній елемент.
    expect(result).toMatchObject({ ok: true, key: K, versionEpoch: EPOCH })
    if (!result.ok) return
    expect(result.rows).toHaveLength(2)
    expect(result.writtenVersions).toHaveLength(2)
    expect(result.writtenVersions[1]).toBe(t.stored().version)
    expect(result.writtenVersions[0]).not.toBe(t.stored().version)
    const next = t.core.update(
      TASK,
      K,
      { title: "next" },
      { expectedVersion: result.writtenVersions[1]!, versionEpoch: EPOCH }
    )
    // Версія чинна: проведений документ сервер проводить знову сам.
    expect(await codeOf(next)).toBe("ok")
  })

  it("the views never show the state between the operations", async () => {
    const t = await opened(false)
    const states: unknown[] = []
    t.card.subscribe(() => {
      const { values } = shown(rowOf(t.card))
      states.push([values.title, values.posted])
    })
    await t.perform("post", { title: "new" }).settled
    await settle()
    expect(states.at(-1)).toEqual(["new", true])
    expect(states).not.toContainEqual(["new", false])
  })

  it("a foreign change since the caller read the row is a conflict and writes nothing", async () => {
    const t = await opened(false)
    const at = t.target()
    t.fake.edit(TASK, K, { notes: "theirs" })
    const refused = t.perform("post", { title: "new" }, at)
    expect(await codeOf(refused)).toBe("command.conflict")
    expect(t.stored().values).toMatchObject({
      title: "t1",
      notes: "theirs",
      posted: false,
    })
  })

  it("an answer without rows is re-read: only the last element carries the row", async () => {
    const t = await opened(false)
    t.port.transform = withoutRows
    const result = await t.perform("post", { title: "new" }).settled
    expect(result).toMatchObject({
      ok: true,
      rows: [undefined, { values: { title: "new", posted: true } }],
    })
  })

  it("a refused posting keeps the input in the row and writes nothing", async () => {
    const t = await opened(false)
    t.fake.postingRefuses = true
    const post = t.perform("post", { title: "new" })
    expect(await codeOf(post)).toBe("command.rejected")
    await settle()
    expect(t.stored().values).toMatchObject({ title: "t1", posted: false })
    const row = shown(rowOf(t.card))
    expect(row.values.title).toBe("t1")
    expect(row.fields.title).toMatchObject({ state: "failed", value: "new" })
  })

  it.each([
    ["post alone", "post", undefined, undefined, false],
    ["post with a field", "post", { title: "new" }, undefined, true],
    ["post with lines only", "post", undefined, { lines: [] }, true],
    ["an update", "update", { title: "new" }, undefined, true],
  ] as const)(
    "a refused attempt tells its action and whether it carried edits: %s",
    async (_, action, values, tabularSections, carries) => {
      const t = await opened(false)
      t.port.refuse = BUSY
      const sent = t.core.perform(TASK, action, t.target(), {
        ...(values === undefined ? {} : { values }),
        ...(tabularSections === undefined ? {} : { tabularSections }),
      })
      expect(await codeOf(sent)).toBe("command.busy")
      await settle()
      expect(mutationOf(rowOf(t.card))).toMatchObject({
        state: "failed",
        action,
        carries,
      })
      expect(carries && action === "post").toBe(
        t.wire()[0]?.join() === "update,post"
      )
      // Вміст стерто: що це була за спроба, лишається.
      t.core.commit((w) => w.purge(TASK, { keys: [K] }), t.core.token())
      t.card.refresh()
      await settle()
      expect(mutationOf(rowOf(t.card))).toMatchObject({
        action,
        carries,
        retry: undefined,
      })
    }
  )

  it("a row whose access is checked tells neither", async () => {
    const t = await opened(false)
    t.port.refuse = {
      ...BUSY,
      problems: [{ code: "x", message: { uk: "Слова" } }],
    } as never
    await t.perform("post", { title: "new" }).settled
    await settle()
    holdReads(t.fake)
    t.core.commit((w) => w.hide(TASK, [K]), t.core.token())
    await settle()
    const row = rowOf(t.card)
    expect(row.state).toBe("hidden")
    expect(mutationOf(row)).toEqual({
      id: expect.any(String),
      state: "failed",
      error: BUSY,
      cancel: expect.any(Function),
    })
  })

  it("post without values and unpost send one operation; unpost ignores values", async () => {
    const t = await opened(false)
    await t.perform("post").settled
    await settle()
    await t.perform("unpost", { title: "ignored" }).settled
    expect(t.wire()).toEqual([["post"], ["unpost"]])
    expect(t.stored().values).toMatchObject({ title: "t1", posted: false })
  })
})

describe("the package is built at the start of the attempt", () => {
  // Перша мутація ще летить, коли користувач зберігає: рядок сховища каже
  // протилежне до того, що застане пакет.
  // Проведений документ сервер проводить знову сам (ADR-0216): другий `post`
  // дав би зайве проведення.
  it("a save of a posted row is one update, whatever the row is", async () => {
    const t = await opened(true)
    expect(await codeOf(t.perform("update", { title: "new" }))).toBe("ok")
    await settle()
    expect(t.stored().values).toMatchObject({ title: "new", posted: true })
    expect(t.wire()).toEqual([["update"]])
  })

  // Після відновлення бази номери починаються спочатку: більший номер старої
  // епохи не означає новішого рядка.
  it("a higher version of another epoch is an honest conflict, not a missing row", async () => {
    const t = await opened(true)
    const at = { key: K, expectedVersion: 50, versionEpoch: OTHER_EPOCH }
    const save = t.perform("update", { title: "new" }, at)
    expect(await codeOf(save)).toBe("command.conflict")
    expect(t.stored().values).toMatchObject({ title: "t1", posted: true })
  })
})

/*
 * Проведення за неосілим власним записом: після його відмови версія рядка та
 * сама, і сервер провів би документ без щойно введеного.
 */
describe("post over an own mutation that has not settled", () => {
  it("settles refused without a run and leaves the journal as it was", async () => {
    const t = await opened(false)
    t.port.hold = true
    void t.perform("update", { title: "first" })
    await settle()
    const before = t.inspect.serviceSizes()
    const post = t.perform("post", { title: "second" })
    expect(statusOf(post)).toMatchObject({
      state: "refused",
      error: { code: "data.key-busy" },
    })
    expect(await codeOf(post)).toBe("data.key-busy")
    expect(t.inspect.serviceSizes()).toEqual(before)
    t.port.refuse = { code: "command.rejected", fate: "not_applied" }
    t.port.release()
    await settle()
    expect(t.wire()).toEqual([["update"]])
    expect(t.stored().values).toMatchObject({ title: "t1", posted: false })
  })

  it("in a selection only that row is refused", async () => {
    const t = await opened(false)
    t.fake.insert(TASK, taskValues(2, { posted: false, deletionMark: false }))
    const other = t.fake.row(TASK, key(2))!.version
    t.port.hold = true
    void t.perform("update", { title: "first" })
    const [busy, free] = t.core.perform(TASK, "post", [
      t.target(),
      { key: key(2), expectedVersion: other },
    ])
    expect(statusOf(busy!).state).toBe("refused")
    await settle()
    t.port.hold = false
    t.port.release()
    expect(await codeOf(free!)).toBe("ok")
  })

  it("a refusal already shown does not hold a new post back", async () => {
    const t = await opened(false)
    t.port.refuse = { code: "command.conflict", fate: "not_applied" }
    const save = t.perform("update", { title: "first" })
    await save.settled
    t.port.refuse = undefined
    // Перечитування підтвердження ще летить, а відмову вже видно.
    expect(await codeOf(t.perform("post", { title: "second" }))).toBe("ok")
    await settle()
    expect(t.stored().values).toMatchObject({ title: "second", posted: true })
  })

  it("retry of a refused post follows the same rule, and acts once the edit has settled", async () => {
    const t = await opened(false)
    t.port.refuse = BUSY
    const post = t.perform("post", { title: "one" })
    await post.settled
    await settle()
    t.port.refuse = undefined
    // Правка іншого поля відмови не покриває, тож «Повторити» лишається.
    t.port.hold = true
    const edit = t.perform("update", { notes: "two" })
    await settle()
    const busy = retryOf(post)!()!
    expect(statusOf(busy)).toMatchObject({
      state: "refused",
      error: { code: "data.key-busy" },
    })
    expect(statusOf(post).state).toBe("failed")
    t.port.refuse = { code: "command.rejected", fate: "not_applied" }
    t.port.release()
    expect(await codeOf(edit)).toBe("command.rejected")
    await settle()
    expect(t.wire()).toEqual([["update", "post"], ["update"]])
    expect(t.stored().values).toMatchObject({ title: "t1", posted: false })
    // Тепер зайнятого немає: власна відмова не рахується.
    t.port.refuse = undefined
    t.port.hold = false
    expect(await codeOf(retryOf(post)!()!)).toBe("ok")
    expect(t.stored().values).toMatchObject({ title: "one", posted: true })
  })

  // Повтор шле версію, від якої людина проводила: правка, що стала `ok` після
  // неї, для сервера — інша версія рядка.
  it("retry over a newer edit that settled ok is an honest conflict and keeps the input", async () => {
    const t = await opened(false)
    t.port.refuse = BUSY
    const post = t.perform("post", { title: "one" })
    await post.settled
    await settle()
    t.port.refuse = undefined
    expect(await codeOf(t.perform("update", { notes: "two" }))).toBe("ok")
    await settle()
    expect(await codeOf(retryOf(post)!()!)).toBe("command.conflict")
    await settle()
    expect(t.stored().values).toMatchObject({ title: "t1", posted: false })
    expect(shown(rowOf(t.card)).fields.title).toMatchObject({
      state: "conflict",
      value: "one",
    })
    // Вихід: нове проведення від свіжої версії проходить одразу, без «Скасувати»,
    // і саме знімає відмову, поля якої несе.
    expect(await codeOf(t.perform("post", { title: "one" }))).toBe("ok")
    await settle()
    expect(t.stored().values).toMatchObject({
      title: "one",
      notes: "two",
      posted: true,
    })
    const after = shown(rowOf(t.card))
    expect(after.fields.title).toBeUndefined()
    expect(mutationOf(after)).toBeUndefined()
  })

  it("an attempt cancelled in flight still holds a new post back: its run may write", async () => {
    const t = await opened(false)
    t.port.hold = true
    const save = t.perform("update", { title: "first" })
    await settle()
    const at = t.target()
    // «Скасувати» в польоті дає лише рядок, якого вже немає у вигляді.
    t.fake.setVisibleScopes([])
    t.card.refresh()
    await settle()
    const status = statusOf(save)
    expect(status.state === "pending" && status.cancel?.()).toBe(true)
    const post = t.perform("post", { title: "second" }, at)
    expect(statusOf(post)).toMatchObject({
      state: "refused",
      error: { code: "data.key-busy" },
    })
    t.port.release()
    await settle()
    expect(t.wire()).toEqual([["update"]])
  })

  it("unpost waits in the queue instead: it fixes no input", async () => {
    const t = await opened(true)
    t.port.hold = true
    void t.perform("update", { title: "first" })
    const unpost = t.perform("unpost")
    expect(statusOf(unpost).state).toBe("queued")
    t.port.hold = false
    t.port.release()
    await unpost.settled
  })
})

describe("what a newer mutation takes out", () => {
  const refusedPost = async (values?: Values) => {
    const t = await opened(false)
    t.fake.postingRefuses = true
    const post = t.perform("post", values)
    await post.settled
    await settle()
    t.fake.postingRefuses = false
    return { ...t, post }
  }

  it("a save of the fields of a refused post", async () => {
    const t = await refusedPost({ title: "bad" })
    expect(await codeOf(t.perform("update", { title: "good" }))).toBe("ok")
    await settle()
    const row = shown(rowOf(t.card))
    expect(row.values.title).toBe("good")
    expect(row.fields.title).toBeUndefined()
    expect(statusOf(t.post).state).toBe("settled")
  })

  it("not a save of other fields, nor of a post without fields", async () => {
    for (const values of [{ title: "bad" }, undefined]) {
      const t = await refusedPost(values)
      expect(await codeOf(t.perform("update", { notes: "good" }))).toBe("ok")
      await settle()
      expect(statusOf(t.post).state).toBe("failed")
    }
  })

  it.each(["update", "post"] as const)(
    "refused lines of %s stay until a mutation carries the section",
    async (action) => {
      const t = await opened(false)
      const save = (name: string, values: Values, tabularSections?: object) =>
        t.core.perform(TASK, name, t.target(), {
          values,
          ...(tabularSections === undefined ? {} : { tabularSections }),
        } as PerformPayload)
      const lines = [{ ref: key(11), qty: 1 }]
      t.port.refuse = { code: "command.rejected", fate: "not_applied" }
      const refused = save(action, { title: "bad" }, { lines })
      await refused.settled
      t.port.refuse = undefined
      expect(await codeOf(save("update", { title: "good" }))).toBe("ok")
      await settle()
      expect(statusOf(refused).state).toBe("failed")
      // Відмова лише з рядками — теж про введене, а не лише про проведення.
      expect(
        await codeOf(save("update", { title: "good" }, { lines: [] }))
      ).toBe("ok")
      await settle()
      expect(statusOf(refused).state).toBe("settled")

      t.port.refuse = { code: "command.rejected", fate: "not_applied" }
      const linesAlone = save(action, {}, { lines })
      await linesAlone.settled
      t.port.refuse = undefined
      expect(await codeOf(save("update", {}, { lines }))).toBe("ok")
      await settle()
      expect(statusOf(linesAlone).state).toBe("settled")
    }
  )

  it("a post of the fields of a refused save", async () => {
    const t = await opened(false)
    t.port.refuse = { code: "command.rejected", fate: "not_applied" }
    const save = t.perform("update", { title: "bad" })
    await save.settled
    t.port.refuse = undefined
    expect(await codeOf(t.perform("post", { title: "good" }))).toBe("ok")
    expect(statusOf(save).state).toBe("settled")
  })

  it("an unknown posting stays: a save does not tell whether the row is posted", async () => {
    const t = await opened(false)
    t.port.refuse = { code: "command.timeout", fate: "unknown" }
    const post = t.perform("post", { title: "bad" })
    await post.settled
    await settle()
    t.port.refuse = undefined
    expect(await codeOf(t.perform("update", { title: "good" }))).toBe("ok")
    await settle()
    expect(statusOf(post).state).toBe("unknown")
    // Нове проведення тих самих полів його знімає.
    await t.perform("post", { title: "good" }).settled
    expect(statusOf(post).state).toBe("settled")
  })
})

describe("post of a new row", () => {
  const fresh = (title = "t5"): Values => ({ org: S, title, notes: "body 5" })
  const at = { new: true as const, key: key(5) }

  it("creates and posts in one batch and shows the posted row", async () => {
    const h = harness({}, { objects: POSTING_OBJECTS })
    h.fake.insert(TASK, taskValues(1, { posted: false }))
    const list = h.core.view({ kind: "full", object: TASK })
    watch(list)
    await settle()
    const made = h.core.perform(TASK, "post", at, { values: fresh() })
    expect(await made.settled).toMatchObject({ ok: true, key: key(5) })
    await settle()
    expect(h.port.requests.map(actionsOf)).toEqual([["create", "post"]])
    const row = list.getSnapshot().rows.find((r) => r.key === key(5))!
    expect(shown(row).values).toMatchObject({ title: "t5", posted: true })
  })

  it("the same key after a lost answer gives no second document and takes the refusal out", async () => {
    const h = harness({}, { objects: POSTING_OBJECTS })
    h.port.transform = () => {
      throw new Error("the answer is lost")
    }
    const first = h.core.perform(TASK, "post", at, { values: fresh() })
    await first.settled
    await settle()
    expect(statusOf(first).state).toBe("unknown")
    expect(h.port.runs).toBe(1)
    h.port.transform = undefined
    const again = h.core.perform(TASK, "post", at, { values: fresh() })
    expect(await again.settled).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "exists" },
    })
    expect(statusOf(first).state).toBe("settled")
  })

  it("a create and a post of the same key replace each other's refusal", async () => {
    for (const [older, newer] of [
      ["create", "post"],
      ["post", "create"],
    ] as const) {
      const h = harness({}, { objects: POSTING_OBJECTS })
      h.port.refuse = { code: "command.rejected", fate: "not_applied" }
      const refused = h.core.perform(TASK, older, at, { values: fresh() })
      await refused.settled
      await settle()
      h.port.refuse = undefined
      const made = h.core.perform(TASK, newer, at, {
        values: fresh("other"),
      })
      expect(await codeOf(made)).toBe("ok")
      expect(statusOf(refused).state, older).toBe("settled")
    }
  })
})

describe("access lost while a package is in flight", () => {
  it("the answer gives no row of any operation, and the view shows no values", async () => {
    const t = await opened(false)
    t.port.hold = true
    const post = t.perform("post", { title: "new" })
    await settle()
    t.core.commit((w) => w.purge(TASK, { scope: S }), t.core.token())
    t.port.release()
    const result = await post.settled
    await settle()
    expect(result).toMatchObject({ ok: true, rows: [undefined, undefined] })
    expect(result.ok && result.writtenVersions).toHaveLength(2)
    const row = t.card.getSnapshot().rows[0]
    expect(row === undefined || !("values" in row)).toBe(true)
  })

  it("a closed runtime drops the mutation, its fate unknown", async () => {
    const t = await opened(false)
    t.port.hold = true
    const post = t.perform("post", { title: "new" })
    await settle()
    t.core.close("disposed")
    expect(await post.settled).toMatchObject({
      ok: false,
      error: { code: "command.unavailable", fate: "unknown" },
    })
    expect(statusOf(post).state).toBe("dropped")
    t.port.release()
    await settle()
    expect(statusOf(post).state).toBe("dropped")
  })
})

describe("the version a mark takes from a package", () => {
  it("is the one its last operation left", async () => {
    const t = await opened(false)
    t.port.hold = true
    const post = t.perform("post", { title: "new" })
    const mark = t.core.perform(TASK, "markDeletion", t.target(), {
      mark: true,
    })
    await settle()
    t.port.hold = false
    t.port.release()
    // Версія, яку лишив `post` пакета: з іншою сервер відмовив би `conflict`.
    // Проведення знімає він сам, тож клієнт шле одну операцію.
    expect(await codeOf(mark)).toBe("ok")
    const result = await post.settled
    const left = result.ok ? result.writtenVersions.at(-1) : undefined
    expect(left).toBeTypeOf("number")
    expect(operationsOf(t.port.requests[1])).toMatchObject([
      { action: "markDeletion", expectedVersion: left },
    ])
    expect(t.stored()).toMatchObject({
      values: { posted: false, deletionMark: true },
    })
    expect(t.wire()[1]).toEqual(["markDeletion"])
  })
})
