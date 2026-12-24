import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { DataRequest, DataResponse, DataTransport } from "simetra/model"
import { writerOf } from "../../data-writer"
import {
  OBJECTS,
  TASK,
  isValued,
  key,
  seed,
  settle,
} from "../../store/__tests__/core-support"
import { createFakeSource } from "../../store/testing/fake-source"
import {
  TEST_SCOPE,
  createTestRuntime,
  testCatalog,
} from "../../store/testing/test-runtime"
import { runtimeHandleOf } from "../handle"
import { createDataRuntime, type DataRuntimeOptions } from "../runtime"
import type { Mutation, MutationResult } from "../../store/types"

/*
 * Межа часу запису (`docs/architecture/client-write.md` «Помилки»). Сервер міг
 * виконати запис пізніше за межу, тож кожен випадок судить дві речі: введене не
 * зникає мовчки (воно на сервері або видно у відмові) і другого запису немає.
 * Часи — літерали: межа 75 с.
 */

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

const SECOND = 1_000
const go = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms)
  await settle()
}
const K = key(1)
const LINE = "00000000-0000-4000-8000-0000000000f1"

interface Held {
  readonly signal: AbortSignal | undefined
  /** Сервер виконує запис зараз; відповідь дістає і завислий запит. */
  readonly commit: () => Promise<DataResponse>
}

async function open(
  options: { beforeWrite?: boolean; limits?: DataRuntimeOptions["limits"] } = {}
) {
  const fake = createFakeSource({
    objects: OBJECTS,
    epoch: "e".repeat(64),
    ...(options.beforeWrite === true ? { beforeWrite: [TASK] } : {}),
  })
  seed(fake, 1, 1)
  fake.setLines(TASK, K, "lines", [{ ref: LINE, qty: 1, title: "x" }])
  const held: Held[] = []
  const state = { hang: 0 }
  const over =
    (transport: DataTransport): DataTransport =>
    (body: DataRequest, requestOptions) => {
      if (body.request.type !== "run" || state.hang === 0)
        return transport(body, requestOptions)
      state.hang--
      return new Promise((resolve) => {
        held.push({
          signal: requestOptions?.signal,
          commit: async () => {
            const response = await transport(body)
            resolve(response)
            await settle()
            return response
          },
        })
      })
    }
  const catalog = testCatalog(OBJECTS)
  const { runtime } = createTestRuntime({
    fake,
    catalog,
    create: (wired) =>
      createDataRuntime({
        ...wired,
        catalog,
        transport: over(wired.transport),
        ...(options.limits === undefined ? {} : { limits: options.limits }),
      }),
  })
  const { core } = runtimeHandleOf(runtime)
  const card = core.view({ kind: "card", object: TASK, key: K })
  card.subscribe(() => {})
  core
    .view({ kind: "section", object: TASK, owner: K, section: "lines" })
    .subscribe(() => {})
  await go(100)
  return {
    fake,
    runtime,
    core,
    held,
    state,
    writer: writerOf(runtime),
    title: () => fake.row(TASK, K)!.values.title,
    qty: () => fake.linesOf(TASK, K, "lines").map((l) => l.qty),
    /** Поле `title`, яким його бачить людина. */
    field: () => {
      const [row] = card.getSnapshot().rows
      return row !== undefined && isValued(row) ? row.fields?.title : undefined
    },
  }
}
type Opened = Awaited<ReturnType<typeof open>>

/** Осідання без чекання: незавершене — `undefined`. */
const outcomeOf = (m: Mutation) => {
  const box: { result?: MutationResult } = {}
  void m.settled.then((r) => void (box.result = r))
  return box
}
const lost = {
  ok: false,
  error: { code: "command.timeout", fate: "unknown" },
}
const refused = {
  ok: false,
  error: { code: "command.conflict", fate: "not_applied" },
}
const setTitle = (h: Opened, title: string, base: string) =>
  h.writer.update(
    TASK,
    K,
    { title },
    {
      expectedVersion: h.fake.row(TASK, K)!.version,
      versionEpoch: h.fake.epoch ?? undefined,
      baseValues: { title: base },
    }
  )

/** Перший запис завис, межа минула, перечитування ключа осіло. */
async function hung(h: Opened, write: () => Mutation) {
  h.state.hang = 1
  const first = outcomeOf(write())
  await go(74 * SECOND)
  expect(h.held).toHaveLength(1)
  expect(first.result).toBeUndefined()
  await go(2 * SECOND)
  expect(first.result).toMatchObject(lost)
  expect(h.held[0]!.signal?.aborted).toBe(true)
  return h.held[0]!
}

describe("a write the server commits after the deadline", () => {
  describe.each([false, true])("beforeWrite %s", (beforeWrite) => {
    it("lands before the next edit of the field: that edit is a conflict, both values are seen", async () => {
      const h = await open({ beforeWrite })
      const late = await hung(h, () => setTitle(h, "a", "t1"))
      expect(h.field()).toMatchObject({ state: "unknown", value: "a" })
      await late.commit()
      const next = outcomeOf(setTitle(h, "b", "t1"))
      await go(SECOND)
      expect(next.result).toMatchObject(refused)
      expect(h.title()).toBe("a")
      expect(h.field()).toMatchObject({ state: "conflict", value: "b" })
      h.runtime.dispose()
    })

    it("arrives after the next edit of the field: the server refuses the old one", async () => {
      const h = await open({ beforeWrite })
      const late = await hung(h, () => setTitle(h, "a", "t1"))
      const next = outcomeOf(setTitle(h, "b", "t1"))
      await go(SECOND)
      expect(next.result).toMatchObject({ ok: true })
      expect(await late.commit()).toMatchObject({
        ok: false,
        error: { code: "command.conflict" },
      })
      expect(h.title()).toBe("b")
      h.runtime.dispose()
    })

    it("finds a successor that waited in the key queue: its text is on the server or in a conflict", async () => {
      const h = await open({ beforeWrite })
      h.state.hang = 1
      const first = outcomeOf(setTitle(h, "a", "t1"))
      await settle()
      const next = outcomeOf(setTitle(h, "b", "a"))
      await go(74 * SECOND)
      expect(next.result).toBeUndefined()
      await go(7 * SECOND)
      expect(first.result).toMatchObject(lost)
      expect(next.result).toMatchObject(refused)
      expect(h.field()).toMatchObject({ state: "conflict", value: "b" })
      await h.held[0]!.commit()
      await go(60 * SECOND)
      expect(h.title()).toBe("a")
      expect(h.field()).toMatchObject({ state: "conflict", value: "b" })
      h.runtime.dispose()
    })
  })

  it("a deletion mark arrives after another edit: the server refuses it", async () => {
    const h = await open()
    const late = await hung(h, () =>
      h.writer.markDeletion(TASK, K, true, {
        expectedVersion: h.fake.row(TASK, K)!.version,
        versionEpoch: h.fake.epoch ?? undefined,
      })
    )
    const next = outcomeOf(setTitle(h, "b", "t1"))
    await go(SECOND)
    expect(next.result).toMatchObject({ ok: true })
    expect(await late.commit()).toMatchObject({
      ok: false,
      error: { code: "command.conflict", reason: "version" },
    })
    expect(h.title()).toBe("b")
    h.runtime.dispose()
  })

  describe("a line delta", () => {
    const setQty = (h: Opened, qty: number, base: number) =>
      h.writer.updateLine(
        TASK,
        K,
        "lines",
        LINE,
        { qty },
        { baseValues: { qty: base } }
      )

    it("lands before the next edit of the line: that edit is a conflict", async () => {
      const h = await open()
      const late = await hung(h, () => setQty(h, 2, 1))
      await late.commit()
      const next = outcomeOf(setQty(h, 3, 1))
      await go(SECOND)
      expect(next.result).toMatchObject(refused)
      expect(h.qty()).toEqual([2])
      h.runtime.dispose()
    })

    it("arrives after the next edit of the line: the server refuses the old array", async () => {
      const h = await open()
      const late = await hung(h, () => setQty(h, 2, 1))
      const next = outcomeOf(setQty(h, 3, 1))
      await go(SECOND)
      expect(next.result).toMatchObject({ ok: true })
      expect(await late.commit()).toMatchObject({
        ok: false,
        error: { code: "command.conflict" },
      })
      expect(h.qty()).toEqual([3])
      h.runtime.dispose()
    })
  })

  describe("a create with the key of the caller", () => {
    const NEW = key(7)
    const create = (h: Opened) =>
      h.writer.create(TASK, { org: TEST_SCOPE, title: "new" }, { key: NEW })
    const rows = (h: Opened) =>
      [h.fake.row(TASK, NEW)].filter((r) => r !== undefined).length

    it("lands before the repeat: the repeat is refused, one row", async () => {
      const h = await open()
      const late = await hung(h, () => create(h))
      await late.commit()
      const again = outcomeOf(create(h))
      await go(SECOND)
      expect(again.result).toMatchObject({ ok: false })
      expect(rows(h)).toBe(1)
      h.runtime.dispose()
    })

    it("arrives after the repeat: the server refuses the old one, one row", async () => {
      const h = await open()
      const late = await hung(h, () => create(h))
      const again = outcomeOf(create(h))
      await go(SECOND)
      expect(again.result).toMatchObject({ ok: true })
      expect(await late.commit()).toMatchObject({ ok: false })
      expect(rows(h)).toBe(1)
      h.runtime.dispose()
    })
  })
})

describe("the deadline of a write", () => {
  it("an answer before the deadline settles ok and leaves no timer of it", async () => {
    const h = await open()
    h.state.hang = 1
    const m = outcomeOf(setTitle(h, "a", "t1"))
    await go(60 * SECOND)
    await h.held[0]!.commit()
    expect(m.result).toMatchObject({ ok: true })
    await go(30 * SECOND)
    expect(h.held[0]!.signal?.aborted).toBe(false)
    expect(m.result).toMatchObject({ ok: true })
    h.runtime.dispose()
  })

  it("the close of the runtime leaves the write in flight and drops its deadline", async () => {
    const h = await open()
    h.state.hang = 1
    const m = outcomeOf(setTitle(h, "a", "t1"))
    await go(SECOND)
    h.runtime.dispose()
    await settle()
    expect(m.result).toMatchObject({ ok: false, error: { fate: "unknown" } })
    expect(h.held[0]!.signal?.aborted).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("takes the deadline from limits.runTimeoutMs", async () => {
    const h = await open({ limits: { runTimeoutMs: 5 * SECOND } })
    h.state.hang = 1
    const m = outcomeOf(setTitle(h, "a", "t1"))
    await go(4 * SECOND)
    expect(m.result).toBeUndefined()
    await go(SECOND)
    expect(m.result).toMatchObject(lost)
    h.runtime.dispose()
  })
})
