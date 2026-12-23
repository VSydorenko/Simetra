import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { SourceAdapter } from "simetra/model"
import { pairId } from "../epoch"
import type { FakeSource } from "../testing/fake-source"
import type { ViewHandle } from "../types"
import {
  BOTH,
  AT,
  PAUSE,
  LINES,
  SECTION,
  titleOf,
  readsIn,
  release,
  second,
  passes,
  stateOf,
  sectionReads,
} from "./read-path-support"
import { TASK, isKeys, settle, setup, taskValues, watch } from "./core-support"
import { harness, holdReads, withoutRows } from "./overlay-harness"
import { T, scopes } from "./rights-support"
import { K1, S } from "./store-support"
import { expectMarks } from "./verdict-oracle"
import { openRow } from "./verdict-world"

/*
 * Що віддає відкинута відповідь (спека вердикту, §6.2 «Сховище ТЧ», §6.3 «Рядок
 * журналу», А.2; план #954, Р-954-15, Р-954-16): рядок `settled`, рядки ТЧ і
 * межа джерела, за яку рядок без скоупу не проходить.
 */

const judged = vi.hoisted(() => ({ calls: [] as unknown[][] }))
// Ядро сесії назовні не дає, тож суд слухає її власна фабрика.
vi.mock("../session", async (original) => {
  const real = await original<typeof import("../session")>()
  return {
    ...real,
    createSession: (...args: Parameters<typeof real.createSession>) => {
      const session = real.createSession(...args)
      const { judge } = session.verdict
      Object.assign(session.verdict, {
        judge(...call: Parameters<typeof judge>) {
          judged.calls.push(call)
          return judge(...call)
        },
      })
      return session
    },
  }
})

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, "random").mockReturnValue(0.5)
  judged.calls.length = 0
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe("the row of `settled` after a confirming re-read", () => {
  /** An own update saved in S; its confirming read waits. */
  async function confirming() {
    const h = harness()
    h.fake.insert(TASK, taskValues(1, { ref: K1 }))
    const list = h.core.view({ kind: "full", object: TASK })
    watch(list)
    await settle()
    h.port.transform = withoutRows
    holdReads(h.fake)
    const m = h.core.update(
      TASK,
      K1,
      { title: "saved" },
      { expectedVersion: 1 }
    )
    await settle()
    const [confirm, ...others] = h.fake.pending
    expect([isKeys(confirm!), others]).toEqual([true, []])
    /** A read of the view that ends before the confirming one. */
    const reread = async (at?: number) => {
      void h.core.revalidate(TASK, { visibleOnly: true })
      await settle()
      while (h.fake.pending.some((r) => r !== confirm)) {
        h.fake.take((r) => r !== confirm).answer(at)
        await settle()
      }
    }
    const settledBy = async (at?: number) => {
      h.fake.take((r) => r === confirm).answer(at)
      await settle()
      const result = await m.settled
      return result.ok ? result.rows : result
    }
    return { ...h, list, reread, settledBy }
  }

  it("without a mark: the row", async () => {
    const c = await confirming()
    expect(await c.settledBy()).toMatchObject([{ values: { title: "saved" } }])
    c.core.close("disposed")
  })

  // Запис лишається живим, тож рядок зупиняє лише суд без запису.
  it("a lower version from a pair purged meanwhile: none", async () => {
    const c = await confirming()
    const inT = c.fake.edit(TASK, K1, { title: "in T", org: T })
    c.fake.edit(TASK, K1, { title: "in S", org: S })
    await c.reread()
    c.core.commit((w) => w.purge(TASK, { scope: T }), c.core.token())
    await settle()
    const rows = await c.settledBy(inT)
    expect(titleOf(c.list.getSnapshot())).toBe("in S")
    expect(rows).toEqual([undefined])
    c.core.close("disposed")
  })

  // Слот поставив доказ відсутності: позначки в `Epochs` немає.
  it("a slot that another read placed meanwhile: none", async () => {
    const c = await confirming()
    const gone = c.fake.setObjectScopes(TASK, [])
    c.fake.setObjectScopes(TASK, undefined)
    await c.reread(gone)
    expect(titleOf(c.list.getSnapshot())).toBe("removed")
    expect(await c.settledBy()).toEqual([undefined])
    c.core.close("disposed")
  })
})

describe("the lines of a header the store refused", () => {
  const linesOf = (view: ViewHandle) => view.getSnapshot().section?.lines ?? []

  it("no stored header, the pair of the answer is denied: no lines", async () => {
    const w = await openRow(scopes(S), { kind: "keys", object: TASK, keys: [] })
    w.fake.edit(TASK, K1, { org: T })
    w.fake.setLines(TASK, K1, "lines", LINES)
    expect(w.rows.get(K1)).toBeUndefined()
    const section = await second(w, SECTION)
    expect(sectionReads(w)).toBe(1)
    expect(linesOf(section)).toEqual([])
    expect([w.rows.get(K1), w.sections.get(K1, "lines")]).toEqual([
      undefined,
      undefined,
    ])
    expect(await readsIn(w, passes(PAUSE))).toBe(0)
    w.close()
  })

  /** The list holds a header in S newer than the answer the section gets. */
  async function lagging(rights = scopes(S), org = T) {
    const w = await openRow(rights)
    w.fake.edit(TASK, K1, { org })
    const old = w.fake.setLines(TASK, K1, "lines", LINES)
    const version = w.fake.edit(TASK, K1, { title: "new", org: S })
    await w.reread()
    expect(w.rows.get(K1)).toMatchObject({ version, scope: S })
    w.hold()
    const section = await second(w, SECTION)
    const since = w.epochs.now()
    expect(w.sections.sizes().ownerVersions).toBe(0)
    /** The first answer of the section, from the lagging replica. */
    const answer = async () => {
      for (const read of w.pending()) w.fake.take((r) => r === read).answer(old)
      await settle()
    }
    return { w, section, since, answer }
  }

  it("a newer header in an allowed pair is stored: no lines of the denied one", async () => {
    const { w, section, since, answer } = await lagging()
    expectMarks(w, AT, ["DP<R"], since)
    await answer()
    expect(linesOf(section)).toEqual([])
    expect(w.sections.get(K1, "lines")).toBeUndefined()
    expect(stateOf(w)).toBe("new")
    release(w)
    // `older-version` хвоста не має; коли вертаються рядки ТЧ, спека не каже.
    expect(w.pending()).toEqual([])
    expect(await readsIn(w, passes(PAUSE))).toBe(0)
    w.close()
  })

  it("a horizon on the pair of a newer header: the lines come back by themselves", async () => {
    const { w, section, since, answer } = await lagging(BOTH, S)
    // Як `core.ts::buryNarrowed`: надгробок пари без `lastPairBurial`.
    w.epochs.bury(pairId(TASK, S))
    w.evict()
    expectMarks(w, AT, ["HZ:S"], since)
    expect(w.epochs.lastPairBurial(TASK)).toBeLessThanOrEqual(since)
    const before = w.reads()
    await answer()
    expect(linesOf(section)).toEqual([])
    // Рядок 3: відмова шапки дає хвіст, а він будить вигляд ТЧ.
    expect(w.pending().map((read) => isKeys(read))).toEqual([true])
    release(w)
    await w.drain()
    await passes(PAUSE)()
    await settle()
    expect([sectionReads(w), linesOf(section).length]).toEqual([2, 1])
    // Хвіст і одне читання ТЧ: рядки та шапка — дві частини.
    expect(w.reads() - before).toBe(3)
    w.close()
  })
})

describe("a row without its scope value never reaches the verdict", () => {
  /** The calls of `judge` about the row since the last look. */
  const callsOf = () =>
    judged.calls
      .splice(0)
      .filter(([, at]) => (at as { key: string }).key === K1)
      .map(([kind]) => kind)
  const withoutScope = (row: unknown) => {
    const rest = { ...(row as Record<string, unknown>) }
    delete rest.org_id
    return rest
  }

  /** The list has read the row; the next answers may lack the scope. */
  async function reading(broken: boolean) {
    let breaks = false
    const adapter = (fake: FakeSource): SourceAdapter => ({
      capabilities: fake.adapter.capabilities,
      async read(items) {
        const answer = await fake.adapter.read(items)
        if (!breaks) return answer
        const strip = (item: (typeof answer.items)[number]) =>
          item.ok && "rows" in item.value
            ? {
                ...item,
                value: {
                  ...item.value,
                  rows: item.value.rows.map(withoutScope),
                },
              }
            : item
        return { ...answer, items: answer.items.map(strip) }
      },
    })
    const { core, fake } = setup({ adapter })
    fake.insert(TASK, taskValues(1, { ref: K1, title: "old" }))
    const view = core.view({ kind: "full", object: TASK })
    watch(view)
    await settle()
    expect(titleOf(view.getSnapshot())).toBe("old")
    fake.edit(TASK, K1, { title: "new" })
    breaks = broken
    callsOf()
    void core.revalidate(TASK, { visibleOnly: true })
    await settle()
    const got = { snapshot: view.getSnapshot(), calls: callsOf() }
    core.close("disposed")
    return got
  }

  it("a read with the scope is judged", async () => {
    const { snapshot, calls } = await reading(false)
    expect(titleOf(snapshot)).toBe("new")
    expect(calls).toContain("read")
  })

  it("a read without it is refused at the source", async () => {
    const { snapshot, calls } = await reading(true)
    expect(snapshot).toMatchObject({
      status: "error",
      error: { code: "command.internal" },
    })
    expect([titleOf(snapshot), calls]).toEqual(["old", []])
  })

  it("a command result: judged with the scope, refused without it", async () => {
    const { core, fake, port } = harness()
    fake.insert(TASK, taskValues(1, { ref: K1 }))
    watch(core.view({ kind: "full", object: TASK }))
    await settle()
    const save = async (title: string, expectedVersion: number) => {
      callsOf()
      const m = core.update(TASK, K1, { title }, { expectedVersion })
      await settle()
      return { result: await m.settled, calls: callsOf() }
    }
    const good = await save("first", 1)
    expect(good.result).toMatchObject({ ok: true })
    expect(good.calls).toContain("write-back")
    port.transform = (value) => ({
      ...value,
      operations: (value.operations as { row: unknown }[]).map((operation) => ({
        ...operation,
        row: withoutScope(operation.row),
      })),
    })
    const { version } = fake.row(TASK, K1)!
    const bad = await save("second", version)
    expect(bad.result).toMatchObject({
      ok: false,
      error: { code: "command.internal", fate: "applied" },
    })
    expect(bad.calls).not.toContain("write-back")
    core.close("disposed")
  })
})
