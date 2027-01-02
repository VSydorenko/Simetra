// @vitest-environment jsdom
import { act } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import {
  isCard,
  isPage,
  key,
  settle,
} from "../../../data/store/__tests__/core-support"
import { serverEvents } from "../../../data/store/testing/server-events"
import { OBJECT } from "./documents.support"
import {
  OTHER,
  TARGET,
  at,
  chosen,
  conflict,
  mount as mountPort,
} from "./port.support"

/** Типовий варіант цілі над справжнім ядром даних (#1406). */

const mount = () => mountPort({ chosen: true, seed: 0 })
type Port = Awaited<ReturnType<typeof mount>>

/** Застосунок із засіяними типовими; номер — і ключ, і час зміни. */
async function withDefaults(
  ...documents: (readonly [n: number, values: Record<string, unknown>])[]
) {
  const o = await mount()
  for (const [n, values] of documents) o.seed(n, values)
  await o.show(false)
  await o.show(true)
  return o
}

const current = (o: Port) => o.seen.choice!.current
const ready = (variant: string) => ({ state: "ready", variant })

/** Дії, які прийшли на сервер, за порядком. */
const writes = (o: Port) =>
  o.runs().flatMap(({ request }) => {
    const { operation, batch } = request as {
      operation?: { action: string }
      batch?: { action: string }[]
    }
    return (batch ?? [operation!]).map(({ action }) => action)
  })

/** Дія дійшла до читання, яке стоїть. */
const held = async (o: Port) => {
  for (let i = 0; i < 2_000 && o.fake.pending.length === 0; i++)
    await settle(50)
  expect(o.fake.pending).toHaveLength(1)
}

const marked = (o: Port, ...documents: number[]) =>
  documents.map((n) => o.stored(n).deletionMark)

describe("the default variant that is read", () => {
  it("without the object there is no choice and nothing is read", async () => {
    const o = await mountPort({ chosen: true, without: true })
    expect(o.seen.choice).toEqual({
      available: false,
      current: { state: "none" },
    })
    expect(o.fake.log).toEqual([])
  })

  it("nothing is chosen for the target", async () => {
    const o = await withDefaults([1, { ...chosen("a"), target: OTHER }])
    expect(current(o)).toEqual({ state: "none" })
  })

  it("of two the one changed last is in force, whatever its id", async () => {
    const o = await withDefaults(
      [1, { ...chosen("newer"), updatedAt: at(50) }],
      [2, chosen("older")]
    )
    expect(current(o)).toEqual(ready("newer"))
  })

  it("of two changed at one moment the larger id is in force", async () => {
    const o = await withDefaults(
      [1, { ...chosen("small"), updatedAt: at(50) }],
      [2, { ...chosen("large"), updatedAt: at(50) }]
    )
    expect(current(o)).toEqual(ready("large"))
  })

  it.each([
    ["format-unknown", { format: 9 }],
    ["damaged", { color: 1 }],
  ])(
    "an unreadable one gives none with the reason %s, not the older one",
    async (reason, extra) => {
      const o = await withDefaults(
        [1, chosen("older")],
        [2, chosen("x", extra)]
      )
      expect(current(o)).toEqual({ state: "none", reason })
    }
  )

  it("is being read until its body comes, and a failed read is repeated", async () => {
    const o = await mount()
    o.seed(1, chosen("a"))
    await o.show(false)
    o.fake.hold = isCard
    await o.show(true)
    expect(current(o)).toEqual({ state: "reading" })
    await act(async () => {
      o.fake.hold = undefined
      o.fake.take().fail("command.forbidden")
      await settle(1_000)
    })
    const failed = current(o)
    if (failed.state !== "failed") throw new Error(failed.state)
    expect(failed.error).toMatchObject({ code: "command.forbidden" })
    await act(async () => {
      failed.retry!()
      await settle(1_000)
    })
    expect(current(o)).toEqual(ready("a"))
  })
})

describe("setting the default variant", () => {
  it("creates the document when there is none", async () => {
    const o = await mount()
    expect(await o.choose((c) => c.set("a"))).toEqual({ ok: true })
    expect(current(o)).toEqual(ready("a"))
    expect(writes(o)).toEqual(["create"])
  })

  // Документ, знайдений за ключем після втраченої відповіді, у перелік сам не
  // потрапляє.
  it("a lost answer of the creation: the variant is shown as the default one", async () => {
    const o = await mount()
    o.fake.afterWrite = "lost"
    expect(await o.choose((c) => c.set("a"))).toEqual({ ok: true })
    expect(writes(o)).toEqual(["create"])
    expect(current(o)).toEqual(ready("a"))
  })

  it("a list that cannot be read after the creation is no refusal of it", async () => {
    const o = await mount()
    o.beforeRun(() => (o.fake.hold = isPage))
    const pending = o.choose((c) => c.set("a"))
    await held(o)
    o.fake.hold = undefined
    o.fake.take().fail("command.forbidden")
    expect(await pending).toEqual({ ok: true })
    expect(writes(o)).toEqual(["create"])
  })

  it("changes the one in force and leaves the others alone", async () => {
    const o = await withDefaults([1, chosen("old")], [2, chosen("b")])
    const other = o.stored(1)
    expect(await o.choose((c) => c.set("c"))).toEqual({ ok: true })
    expect(writes(o)).toEqual(["update"])
    expect(o.stored(2)).toMatchObject(chosen("c"))
    expect(o.stored(1)).toEqual(other)
    expect(current(o)).toEqual(ready("c"))
  })

  it("changes a document another tab has created since the list was shown", async () => {
    const o = await mount()
    o.seed(1, chosen("theirs"))
    expect(await o.choose((c) => c.set("mine"))).toEqual({ ok: true })
    expect(writes(o)).toEqual(["update"])
    expect(o.stored(1)).toMatchObject(chosen("mine"))
  })

  it("never writes over a damaged one: a new document takes its place", async () => {
    const o = await withDefaults([1, chosen("x", { color: 1 })])
    const before = o.stored(1)
    expect(await o.choose((c) => c.set("a"))).toEqual({ ok: true })
    expect(writes(o)).toEqual(["create"])
    expect(o.stored(1)).toEqual(before)
    expect(current(o)).toEqual(ready("a"))
  })

  it("one of a newer format stays in force: the page has to be reloaded", async () => {
    const o = await withDefaults([1, chosen("x", { format: 9 })])
    const before = o.stored(1)
    for (const action of ["set", "clear"] as const)
      expect(
        await o.choose((c) => (action === "set" ? c.set("a") : c.clear()))
      ).toMatchObject({ ok: false, error: { code: "command.stale-client" } })
    expect(writes(o)).toEqual([])
    expect(o.stored(1)).toEqual(before)
  })

  // Сервер приймає запис у позначений документ, коли версія збігається: повтор
  // того самого запису лишив би людину без типового.
  it("another tab cleared it before the write: there is a default variant", async () => {
    const o = await withDefaults([1, chosen("a")])
    o.beforeRun((n) => {
      if (n === 0) o.foreign(1, { deletionMark: true })
    })
    expect(await o.choose((c) => c.set("b"))).toEqual({ ok: true })
    expect(writes(o)).toEqual(["update", "create"])
    expect(o.stored(1)).toMatchObject({ ...chosen("a"), deletionMark: true })
    expect(current(o)).toEqual(ready("b"))
  })

  it("another tab cleared it before it was opened: there is a default variant", async () => {
    const o = await withDefaults([1, chosen("a")])
    o.fake.hold = isCard
    const pending = o.choose((c) => c.set("b"))
    await held(o)
    o.foreign(1, { deletionMark: true })
    o.fake.hold = undefined
    o.fake.deliverAll()
    expect(await pending).toEqual({ ok: true })
    expect(writes(o)).toEqual(["create"])
    expect(current(o)).toEqual(ready("b"))
  })

  it("a second conflict is given to the person", async () => {
    const o = await withDefaults([1, chosen("a")])
    o.beforeRun((n) => o.foreign(1, chosen(`theirs ${n}`)))
    expect(await o.choose((c) => c.set("b"))).toMatchObject(conflict)
    expect(writes(o)).toEqual(["update", "update"])
    expect(o.stored(1)).toMatchObject(chosen("theirs 1"))
  })

  it("a list that cannot be read refuses the action before any write", async () => {
    const o = await withDefaults([1, chosen("a")])
    o.fake.hold = isPage
    const pending = o.choose((c) => c.set("b"))
    await held(o)
    o.fake.hold = undefined
    o.fake.take().fail("command.forbidden")
    expect(await pending).toMatchObject({
      ok: false,
      error: { code: "command.forbidden" },
    })
    expect(o.runs()).toEqual([])
    // Прочитане раніше збій повторного читання не забирає.
    expect(current(o)).toEqual(ready("a"))
  })

  it("two calls together: the later one wins, in one document", async () => {
    const o = await mount()
    expect(
      await o.choose((c) => Promise.all([c.set("a"), c.set("b")]))
    ).toEqual([{ ok: true }, { ok: true }])
    expect(writes(o)).toEqual(["create", "update"])
    expect(current(o)).toEqual(ready("b"))
  })

  it.each(["unmounted", "signed out"])(
    "a call whose component is %s settles and writes nothing",
    async (how) => {
      const o = await withDefaults([1, chosen("a")])
      o.fake.hold = isPage
      const pending = o.choose((c) => c.set("b"))
      await held(o)
      if (how === "unmounted") await o.show(false)
      else await act(async () => o.holder.replace(undefined, "signed-out"))
      expect(await pending).toMatchObject({
        ok: false,
        error: { code: "command.unavailable" },
      })
      expect(o.runs()).toEqual([])
    }
  )
})

describe("clearing the default variant", () => {
  // Порожній перелік після виходу — не «знімати нічого».
  it("a call whose session ended before the list was read is refused", async () => {
    const o = await withDefaults([1, chosen("a")])
    o.fake.hold = isPage
    const pending = o.choose((c) => c.clear())
    await held(o)
    await act(async () => o.holder.replace(undefined, "signed-out"))
    expect(await pending).toMatchObject({
      ok: false,
      error: { code: "command.unavailable" },
    })
    expect(marked(o, 1)).toEqual([false])
  })

  it("a call whose runtime was replaced before the list was read is refused", async () => {
    const o = await withDefaults([1, chosen("a")])
    o.fake.hold = isPage
    const pending = o.choose((c) => c.clear())
    await held(o)
    await o.swap()
    expect(await pending).toMatchObject({
      ok: false,
      error: { code: "command.unavailable" },
    })
    expect(marked(o, 1)).toEqual([false])
  })

  it("a call whose target was changed before the list was read is refused", async () => {
    const o = await withDefaults([1, chosen("a")])
    o.fake.hold = isPage
    const pending = o.choose((c) => c.clear())
    await held(o)
    o.fake.hold = undefined
    await o.aim(OTHER)
    expect(await pending).toMatchObject({
      ok: false,
      error: { code: "command.unavailable" },
    })
    expect(marked(o, 1)).toEqual([false])
  })

  // Перелік несумісного об'єкта не читається, тож порожній він нічого не каже.
  it("a build the server no longer accepts is refused, not told there is nothing to clear", async () => {
    const o = await mount()
    await act(() => serverEvents(o.runtime).kernelChanged(OBJECT))
    expect(current(o)).toMatchObject({ state: "failed" })
    expect(await o.choose((c) => c.clear())).toMatchObject({
      ok: false,
      error: { code: "command.stale-client" },
    })
  })

  it("a reading that began before the call is not taken for a new one", async () => {
    const o = await withDefaults([1, chosen("a")])
    await o.show(false)
    o.fake.hold = isPage
    await o.show(true)
    expect(o.fake.pending).toHaveLength(1)
    const pending = o.choose((c) => c.clear())
    await settle(50)
    o.fake.take().answer()
    o.seed(2, chosen("newer"))
    await held(o)
    o.fake.hold = undefined
    o.fake.deliverAll()
    expect(await pending).toEqual({ ok: true })
    expect(marked(o, 1, 2)).toEqual([true, true])
  })

  it("marks every document, the one in force last", async () => {
    const o = await withDefaults(
      [1, { ...chosen("in force"), updatedAt: at(50) }],
      [2, chosen("b")],
      [3, chosen("c")]
    )
    const left: unknown[] = []
    o.beforeRun(() => left.push(marked(o, 1, 2, 3)))
    expect(await o.choose((c) => c.clear())).toEqual({ ok: true })
    expect(left).toHaveLength(3)
    expect(left.at(-1)).toEqual([false, true, true])
    expect(marked(o, 1, 2, 3)).toEqual([true, true, true])
    expect(current(o)).toEqual({ state: "none" })
  })

  it("a failure in the middle is shown, and the one in force stays", async () => {
    const o = await withDefaults(
      [1, chosen("a")],
      [2, chosen("b")],
      [3, chosen("in force")]
    )
    o.beforeRun((n) => {
      if (n === 1) throw new Error("the transport broke")
    })
    expect(await o.choose((c) => c.clear())).toMatchObject({ ok: false })
    expect(o.stored(3).deletionMark).toBe(false)
    expect(current(o)).toEqual(ready("in force"))
    // Повтор доводить справу до кінця.
    expect(await o.choose((c) => c.clear())).toEqual({ ok: true })
    expect(marked(o, 1, 2, 3)).toEqual([true, true, true])
  })

  it("clears a document another tab has created since the list was shown", async () => {
    const o = await mount()
    o.seed(1, chosen("theirs"))
    expect(await o.choose((c) => c.clear())).toEqual({ ok: true })
    expect(marked(o, 1)).toEqual([true])
  })

  it("over a hundred documents: the one in force is shown, and all are marked", async () => {
    const o = await mount()
    const moment = (n: number) =>
      new Date(Date.UTC(2031, 0, 1, 0, 0, 0, n)).toISOString()
    const numbers = Array.from({ length: 120 }, (_, i) => i + 1)
    for (const n of numbers)
      o.fake.insert(OBJECT, {
        ref: key(n),
        description: "defaultVariant",
        sharing: "personal",
        target: TARGET,
        deletionMark: false,
        createdAt: moment(n),
        updatedAt: moment(n),
        ...chosen(`v${n}`),
      })
    await o.show(false)
    await o.show(true)
    expect(current(o)).toEqual(ready("v120"))
    let last: unknown
    o.beforeRun(() => (last = marked(o, ...numbers)))
    expect(await o.choose((c) => c.clear())).toEqual({ ok: true })
    expect(marked(o, ...numbers)).toEqual(numbers.map(() => true))
    // Чинний — останнім і тоді, коли переліків було кілька.
    expect(last).toEqual(numbers.map((n) => n !== 120))
    expect(current(o)).toEqual({ state: "none" })
  })

  it("a choice made right after it is not lost", async () => {
    const o = await withDefaults([1, chosen("a")])
    await o.choose((c) => Promise.all([c.clear(), c.set("b")]))
    expect(current(o)).toEqual(ready("b"))
    await o.choose((c) => Promise.all([c.set("c"), c.clear()]))
    expect(current(o)).toEqual({ state: "none" })
  })
})
