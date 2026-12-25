// @vitest-environment jsdom
import { act } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  isPage,
  settle,
  type FakeRead,
} from "../../../data/store/__tests__/core-support"
import { EPOCH, chosen, mount as mountPort } from "./port.support"

/**
 * Встановлення й зняття типового варіанта завжди завершуються (#1406): дії
 * йдуть чергою, тож одна, що не завершилась, спинила б усі наступні.
 */

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

const OK = { ok: true }
const NEXT_EPOCH = "f".repeat(64)
/** `limits.readTimeoutMs` ядра за замовчуванням. */
const READ_TIMEOUT_MS = 30_000

/** Ціль з одним типовим варіантом `a`, показаним людині. */
async function mount() {
  const o = await mountPort({ chosen: true, seed: 0 })
  o.seed(1, chosen("a"))
  await o.show(false)
  await o.show(true)
  expect(o.seen.choice!.current).toEqual({ state: "ready", variant: "a" })
  return o
}
type Port = Awaited<ReturnType<typeof mount>>

const pass = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
    await settle(50)
  })

/** Дія типового варіанта: чим і за скільки часу годинника вона завершилась. */
function start(o: Port, call: "clear" | { set: string }) {
  const { choice } = o.seen
  if (choice?.available !== true) throw new Error("no choice to make")
  let answer: unknown
  void (call === "clear" ? choice.clear() : choice.set(call.set)).then(
    (value) => (answer = value)
  )
  return {
    answer: () => answer,
    async within(ms: number) {
      for (let at = 0; at < ms && answer === undefined; at += 100)
        await pass(100)
      return answer ?? `not settled in ${ms} ms`
    },
  }
}

const variant = (o: Port) => (o.stored(1).body as { variant: string }).variant

/** Наступна дія йде: черга не стоїть. */
async function nextGoes(o: Port) {
  expect(await start(o, { set: "next" }).within(1_000)).toEqual(OK)
  expect(variant(o)).toBe("next")
}

/** Відповіді далі — з епохи, яку сесія вже лишила: кожну відкинуто. */
async function discarding(o: Port) {
  o.fake.epoch = NEXT_EPOCH
  await o.show(false)
  await o.show(true)
  o.fake.epoch = EPOCH
}

describe("an action over the default variant always settles", () => {
  it("the answer brings the same rows and nothing changes", async () => {
    const o = await mountPort({ chosen: true, seed: 0 })
    const before = o.pages()
    expect(await start(o, "clear").within(1_000)).toEqual(OK)
    expect(await start(o, "clear").within(1_000)).toEqual(OK)
    expect(o.pages()).toBe(before + 2)
    expect(await start(o, { set: "b" }).within(1_000)).toEqual(OK)
    expect(o.runs()).toHaveLength(1)
  })

  it("the list waits for its pause after a failure", async () => {
    const o = await mount()
    o.fake.hold = isPage
    const first = start(o, { set: "b" })
    await pass(0)
    o.fake.take().fail("command.unavailable")
    o.fake.hold = undefined
    expect(await first.within(1_000)).toMatchObject({
      ok: false,
      error: { code: "command.unavailable" },
    })
    expect(o.runs()).toEqual([])
    await nextGoes(o)
  })

  it("the list waits for its pause after a discarded answer", async () => {
    const o = await mount()
    await discarding(o)
    const before = o.pages()
    // Перше читання дії відкинуто: вигляд чекає паузи.
    const first = start(o, { set: "b" })
    await pass(50)
    expect(o.pages()).toBe(before + 1)
    const second = start(o, { set: "c" })
    await pass(50)
    expect([first.answer(), second.answer()]).toEqual([undefined, undefined])
    o.fake.epoch = NEXT_EPOCH
    expect(await first.within(1_000)).toEqual(OK)
    expect(await second.within(1_000)).toEqual(OK)
    expect(variant(o)).toBe("c")
    await nextGoes(o)
  })

  it("a click while the shown list already waits for that pause", async () => {
    const o = await mount()
    await discarding(o)
    const before = o.pages()
    await o.show(false)
    await o.show(true)
    // Читання показу відкинуто, повтор — після паузи.
    expect(o.pages()).toBe(before + 1)
    const action = start(o, { set: "b" })
    await pass(50)
    expect(o.pages()).toBe(before + 1)
    expect(action.answer()).toBeUndefined()
    o.fake.epoch = NEXT_EPOCH
    expect(await action.within(1_000)).toEqual(OK)
    expect(variant(o)).toBe("b")
    await nextGoes(o)
  })

  it("the core reads no more until a new session", async () => {
    const o = await mount()
    await discarding(o)
    const refused = { ok: false, error: { code: "command.unavailable" } }
    expect(await start(o, { set: "b" }).within(20_000)).toMatchObject(refused)
    // Межу відкинутих пройдено: сам вигляд уже не читає й за хвилину.
    const before = o.pages()
    await pass(70_000)
    expect(o.pages()).toBe(before)
    const next = [start(o, { set: "c" }), start(o, "clear")]
    for (const action of next)
      expect(await action.within(1_000)).toMatchObject(refused)
    expect(o.runs()).toEqual([])
  })

  it.each(["while it is hidden", "after it is shown again"])(
    "the tab is hidden right after the click, the answer comes %s",
    async (when) => {
      const o = await mount()
      o.fake.hold = isPage
      // Дія читає перелік уже на прихованій вкладці.
      const action = start(o, { set: "b" })
      act(() => o.runtime.suspend())
      expect(o.runtime.visible).toBe(false)
      expect(o.fake.pending).toEqual([])
      await pass(5_000)
      expect(o.fake.pending).toHaveLength(1)
      const answer = () => {
        o.fake.hold = undefined
        o.fake.deliverAll()
      }
      if (when === "while it is hidden") {
        answer()
        await pass(1_000)
      }
      act(() => o.runtime.resume())
      if (when !== "while it is hidden") answer()
      expect(await action.within(1_000)).toEqual(OK)
      expect(variant(o)).toBe("b")
      await nextGoes(o)
    }
  )

  it("the list never comes after a creation: the creation is told", async () => {
    const o = await mountPort({ chosen: true, seed: 0 })
    o.beforeRun(() => (o.fake.hold = isPage))
    const action = start(o, { set: "b" })
    await pass(READ_TIMEOUT_MS - 1_000)
    expect(o.fake.pending).toHaveLength(1)
    expect(action.answer()).toBeUndefined()
    expect(await action.within(2_000)).toEqual(OK)
    expect(o.runs()).toHaveLength(1)
    o.fake.hold = undefined
    expect(await start(o, "clear").within(1_000)).toEqual(OK)
  })

  // Читання документа, що не дочекалось відповіді, ядро повторює, доки пауза
  // збоїв не переросте межу читання: чотири межі, а не одна.
  it.each([
    ["list", () => true, 1],
    ["document", (read: FakeRead) => !isPage(read), 4],
  ] as const)(
    "the %s never comes: a refusal past the read limit, nothing is written",
    async (_, hold, limits) => {
      const o = await mount()
      o.fake.hold = hold
      const action = start(o, { set: "b" })
      await pass(READ_TIMEOUT_MS - 1_000)
      expect(o.fake.pending).toHaveLength(1)
      expect(action.answer()).toBeUndefined()
      expect(
        await action.within((limits - 1) * READ_TIMEOUT_MS + 2_000)
      ).toMatchObject({ ok: false, error: { code: "command.timeout" } })
      expect(o.runs()).toEqual([])
      o.fake.hold = undefined
      await nextGoes(o)
    }
  )
})
