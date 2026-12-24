import type { CommandError } from "simetra/model"
import { describe, expect, it } from "vitest"
import { mutationStatus } from "../mutation-status"
import type { CoreLimits, Mutation, MutationResult } from "../types"
import {
  TASK,
  key,
  mutationOf,
  settle,
  taskValues,
  watch,
  type AnyMutationStatus,
} from "./core-support"
import {
  K,
  OTHER_EPOCH,
  cardOf,
  harness,
  holdReads,
  mounted,
  rowOf,
  shown,
  withoutRows,
} from "./overlay-harness"

/*
 * Одна незбережена клітинка на поле й одне правило версії
 * (`docs/architecture/client-write.md` «`update`: база — клітинки й версія»,
 * «Черга ключа запису й доказ бази»). Інваріант: ядро не перезаписує без
 * `conflict` значення, відмінне від бази правки, а база — значення, яке
 * людина бачила в цьому полі. Кожен сценарій іде обома шляхами звірки: за
 * полями й за версією (`beforeWrite`).
 */

type Fields = Readonly<Record<string, unknown>>

const BUSY: CommandError = { code: "command.busy", fate: "not_applied" }
/** Refused with a re-read of the row. */
const INTERNAL: CommandError = { code: "command.internal", fate: "not_applied" }
const LOST: CommandError = { code: "command.internal", fate: "unknown" }

const PATHS = [
  { path: "by fields", beforeWrite: false },
  { path: "by version", beforeWrite: true },
] as const

const SEEDED = { title: "t1", notes: "body 1" }

/** A mounted task whose `run`s wait for {@link World.answer}. */
async function open(beforeWrite: boolean, limits?: Partial<CoreLimits>) {
  const h = harness(limits, beforeWrite ? { beforeWrite: [TASK] } : {})
  const { card, version } = await mounted(h)
  h.port.hold = true
  const calls: Mutation[] = []
  const results: (MutationResult | undefined)[] = []
  const track = (m: Mutation) => {
    const at = calls.push(m) - 1
    results[at] = undefined
    void m.settled.then((r) => (results[at] = r))
    return m
  }
  const row = () => shown(rowOf(card))
  /** What the field shows: its unsaved edit, else the confirmed row. */
  const shownIn = (field: string) =>
    row().fields[field]?.value ?? row().values[field]
  const world = {
    h,
    card,
    version,
    calls,
    results,
    track,
    row,
    shownIn,
    /** An edit over the values the fields show, or over `base`. */
    edit: (values: Fields, base?: Fields) =>
      track(
        h.core.update(TASK, K, values, {
          expectedVersion: row().version,
          baseValues:
            base ??
            Object.fromEntries(Object.keys(values).map((f) => [f, shownIn(f)])),
        })
      ),
    command: (
      values: Fields,
      expectedVersion = row().version,
      versionEpoch?: string
    ) =>
      track(h.core.update(TASK, K, values, { expectedVersion, versionEpoch })),
    mark: (
      mark = true,
      expectedVersion = row().version,
      versionEpoch?: string
    ) =>
      track(
        h.core.markDeletion(TASK, K, mark, { expectedVersion, versionEpoch })
      ),
    foreign: (values: Fields) => h.fake.edit(TASK, K, values),
    /** Answers the `run` in flight: refused with `error`, else served. */
    async answer(error?: CommandError) {
      h.port.refuse = error
      h.port.release()
      await settle()
      h.port.refuse = undefined
    },
    async drain() {
      for (let i = 0; i < 6; i++) await world.answer()
    },
    async retry(at: number) {
      track(world.status(at).retry!()!)
      await settle()
    },
    status: (at: number): AnyMutationStatus => mutationStatus(calls[at]!)!,
    /** Per call: `ok`, the refusal code, `-` while not settled. */
    outcomes: () =>
      results.map((r) =>
        r === undefined
          ? "-"
          : r.ok
            ? "ok"
            : r.error.code.replace("command.", "")
      ),
    server: () => h.fake.row(TASK, K)!.values,
    /** `expectedValues` of every `run`, in order. */
    bases: () =>
      h.port.requests.map(
        ({ operation }) =>
          (operation as { expectedValues?: unknown }).expectedValues
      ),
    versions: () =>
      h.port.requests.map(
        ({ operation }) =>
          (operation as { expectedVersion?: number }).expectedVersion
      ),
  }
  return world
}

describe.each(PATHS)("one unsaved cell per field, $path", ({ beforeWrite }) => {
  it("a refused edit under a newer one leaves with its real refusal; the newer runs over the base the user saw", async () => {
    const t = await open(beforeWrite)
    t.edit({ title: "b" })
    t.edit({ title: "c" })
    await t.answer(BUSY)
    expect(t.status(0)).toMatchObject({
      state: "settled",
      result: { ok: false, error: BUSY },
    })
    expect(t.results[0]).toEqual({ ok: false, error: BUSY })
    await t.drain()
    expect(t.outcomes()).toEqual(["busy", "ok"])
    expect(t.bases()).toEqual([{ title: "t1" }, { title: "t1" }])
    expect(t.versions()).toEqual([t.version, t.version])
    expect(t.server().title).toBe("c")
  })

  it("the same on a free key: the newer edit takes the base before its start is judged", async () => {
    const t = await open(beforeWrite)
    t.edit({ title: "b" })
    await t.answer(BUSY)
    expect(t.shownIn("title")).toBe("b")
    t.edit({ title: "c" })
    expect(t.h.inspect.mutations()).toHaveLength(1)
    await t.drain()
    expect(t.outcomes()).toEqual(["busy", "ok"])
    expect(t.bases()[1]).toEqual({ title: "t1" })
    expect(t.server().title).toBe("c")
  })

  // Головний шлях: чужий запис, рівний відмовленому, лишається цілим.
  it("a foreign write equal to the refused value: conflict, the foreign value intact; cancel shows it and the next edit passes", async () => {
    const t = await open(beforeWrite)
    t.edit({ title: "b" })
    t.edit({ title: "c" })
    t.foreign({ title: "b" })
    await t.answer(BUSY)
    await t.drain()
    expect(t.outcomes()).toEqual(["busy", "conflict"])
    expect(t.server().title).toBe("b")
    mutationOf(t.row())!.cancel!()
    await settle()
    expect(t.h.inspect.mutations()).toEqual([])
    expect(t.shownIn("title")).toBe("b")
    t.edit({ title: "d" })
    await t.drain()
    expect(t.server().title).toBe("d")
  })

  it("a refused edit over a foreign change: the newer gets its own conflict and shows it", async () => {
    const t = await open(beforeWrite)
    t.edit({ title: "b" })
    t.edit({ title: "c" })
    t.foreign({ title: "x" })
    await t.drain()
    expect(t.outcomes()).toEqual(["conflict", "conflict"])
    expect(t.server().title).toBe("x")
    expect(t.row().fields.title).toMatchObject({
      value: "c",
      state: "conflict",
    })
  })

  // Єдиний наслідок, що різний за шляхом: без нього обидва рядки `PATHS`
  // пройшли б і над сервером, що завжди звіряє за полями.
  it("a foreign change of another field: one run by fields, a second one by version", async () => {
    const t = await open(beforeWrite)
    t.edit({ title: "b" })
    t.foreign({ notes: "theirs" })
    await t.drain()
    expect(t.outcomes()).toEqual(["ok"])
    expect(t.versions()).toEqual(
      beforeWrite ? [t.version, t.version + 1] : [t.version]
    )
    expect(t.server()).toMatchObject({ title: "b", notes: "theirs" })
  })

  it("a wider newer edit takes the base of the refused field only", async () => {
    const t = await open(beforeWrite)
    t.edit({ title: "b" })
    t.edit({ title: "c", notes: "y" })
    await t.answer(BUSY)
    await t.drain()
    expect(t.outcomes()).toEqual(["busy", "ok"])
    expect(t.bases()[1]).toEqual(SEEDED)
    expect(t.server()).toMatchObject({ title: "c", notes: "y" })
  })

  it("a refusal covered only in part neither leaves nor hands its base over", async () => {
    const t = await open(beforeWrite)
    t.edit({ title: "b", notes: "y" })
    t.edit({ title: "c" })
    await t.answer(BUSY)
    await t.drain()
    expect(t.status(0).state).toBe("failed")
    expect(t.outcomes()).toEqual(["busy", "conflict"])
    expect(t.h.port.runs).toBe(1)
    expect(t.server()).toMatchObject(SEEDED)
  })

  it("a base other than the refused value stays the caller's", async () => {
    const t = await open(beforeWrite)
    t.edit({ title: "b" })
    t.edit({ title: "c" }, { title: "z" })
    await t.answer(BUSY)
    await t.drain()
    expect(t.status(0).state).toBe("settled")
    expect(t.outcomes()).toEqual(["busy", "conflict"])
    expect(t.server().title).toBe("t1")
  })

  it.each([
    { base: { title: "b", notes: "q" }, differs: "notes" },
    { base: { title: "q", notes: "y" }, differs: "title" },
  ])(
    "one base of two differs from the refused value ($differs): no base is handed over, conflict, the server intact",
    async ({ base }) => {
      const t = await open(beforeWrite)
      t.edit({ title: "b", notes: "y" })
      t.edit({ title: "c", notes: "z" }, base)
      await t.answer(BUSY)
      await t.drain()
      expect(t.status(0).state).toBe("settled")
      expect(t.outcomes()).toEqual(["busy", "conflict"])
      expect(t.bases()).toEqual([SEEDED])
      expect(t.server()).toMatchObject(SEEDED)
    }
  )

  it("only the nearest newer edit takes the base, not a later one over the same value", async () => {
    const t = await open(beforeWrite)
    for (const title of ["b", "x", "b", "c"]) t.edit({ title })
    await t.answer(BUSY)
    await t.drain()
    expect(t.outcomes()).toEqual(["busy", "ok", "ok", "ok"])
    expect(t.bases().slice(1)).toEqual([
      { title: "t1" },
      { title: "x" },
      { title: "b" },
    ])
  })

  it("a nearest neighbour that does not fit is never skipped", async () => {
    const t = await open(beforeWrite)
    t.edit({ title: "b" })
    t.command({ title: "x" })
    t.edit({ title: "b" })
    t.edit({ title: "d" })
    await t.answer(BUSY)
    await t.answer()
    await t.answer()
    expect(t.outcomes().slice(0, 3)).toEqual(["busy", "ok", "ok"])
    // База четвертої — `b`, а не `t1` першої: чужого `t1` вона не затре.
    t.foreign({ title: "t1" })
    await t.drain()
    expect(t.outcomes()[3]).toBe("conflict")
    expect(t.server().title).toBe("t1")
  })

  it("two refusals side by side: the base comes from the newer, not the older", async () => {
    const t = await open(beforeWrite)
    t.edit({ title: "b", notes: "y" })
    await t.answer(BUSY)
    // Те саме значення, що в старшої: базу третьої підходять обидві відмови.
    t.edit({ title: "b" }, { title: "z" })
    await t.drain()
    expect(t.h.inspect.mutations()).toHaveLength(2)
    t.edit({ title: "c", notes: "z" })
    await t.drain()
    expect(t.outcomes()).toEqual(["busy", "conflict", "conflict"])
    expect(t.server()).toMatchObject(SEEDED)
  })

  it("a refusal between the older refusal and the newer edit hands over its own base", async () => {
    const t = await open(beforeWrite)
    t.edit({ title: "b" })
    t.edit({ title: "c" }, { title: "z" })
    t.edit({ title: "d" })
    await t.answer(BUSY)
    await t.drain()
    expect(t.outcomes()).toEqual(["busy", "conflict", "conflict"])
    expect(t.server().title).toBe("t1")
  })

  it("a command between stops the base; the refused edit leaves all the same", async () => {
    const t = await open(beforeWrite)
    t.edit({ title: "b" })
    t.command({ title: "x" })
    t.edit({ title: "c" })
    await t.answer(BUSY)
    await t.answer(BUSY)
    await t.drain()
    expect(t.status(0).state).toBe("settled")
    expect(t.outcomes()).toEqual(["busy", "busy", "conflict"])
    expect(t.server().title).toBe("t1")
  })

  it("an unknown edit under a newer one neither leaves nor hands its base over", async () => {
    const t = await open(beforeWrite)
    t.edit({ title: "b" })
    t.edit({ title: "c" })
    await t.answer(LOST)
    await t.drain()
    expect(t.status(0).state).toBe("unknown")
    expect(t.outcomes()[1]).toBe("conflict")
    expect(t.server().title).toBe("t1")
  })

  it("an unknown edit on a free key is replaced by the newer one without its base", async () => {
    const t = await open(beforeWrite)
    t.edit({ title: "b" })
    await t.answer(LOST)
    t.edit({ title: "c" })
    await t.drain()
    expect(t.status(0).state).toBe("settled")
    expect(t.outcomes()[1]).toBe("conflict")
    expect(t.server().title).toBe("t1")
  })

  it("a partly covered refusal retried while a newer edit flies moves no base in flight", async () => {
    const t = await open(beforeWrite)
    t.edit({ title: "b", notes: "y" })
    await t.answer(BUSY)
    t.edit({ title: "c" }, { title: "t1" })
    await t.retry(0)
    t.edit({ title: "d", notes: "z" }, { title: "b", notes: "y" })
    t.foreign({ title: "x" })
    await t.drain()
    expect(t.bases()[1]).toEqual({ title: "t1" })
    expect(t.outcomes().slice(1)).toEqual(["conflict", "conflict", "conflict"])
    expect(t.server().title).toBe("x")
  })

  describe("an edit is never lost", () => {
    it("data.journal-full for the newer leaves the refused one with its actions", async () => {
      const t = await open(beforeWrite, { journalMax: 1 })
      t.edit({ title: "b" })
      t.edit({ title: "c" })
      await t.answer(BUSY)
      expect(t.outcomes()).toEqual(["busy", "data.journal-full"])
      const status = t.status(0)
      expect(status.state).toBe("failed")
      expect(status.retry).toBeDefined()
      expect(status.cancel).toBeDefined()
      expect(t.shownIn("title")).toBe("b")
    })

    it("cancel of the newer shows the confirmed value: the one that left does not return", async () => {
      const t = await open(beforeWrite)
      t.edit({ title: "b" })
      t.edit({ title: "c" })
      await t.answer(BUSY)
      await t.answer(BUSY)
      expect(t.shownIn("title")).toBe("c")
      t.status(1).cancel!()
      await settle()
      expect(t.h.inspect.mutations()).toEqual([])
      expect(t.shownIn("title")).toBe("t1")
    })

    it.each(["command.forbidden", "command.invalid"] as const)(
      "%s for both: the newer stays with its refusal, no loop",
      async (code) => {
        const t = await open(beforeWrite)
        t.edit({ title: "b" })
        t.edit({ title: "c" })
        await t.answer({ code, fate: "not_applied" })
        await t.answer({ code, fate: "not_applied" })
        await t.drain()
        expect(t.outcomes()).toEqual([code.slice(8), code.slice(8)])
        expect(t.h.port.runs).toBe(2)
        expect(t.h.inspect.mutations()).toMatchObject([
          { id: t.calls[1]!.id, state: "failed" },
        ])
      }
    )

    it("command.stale-client: the newer is refused without a run, no loop", async () => {
      const t = await open(beforeWrite)
      t.edit({ title: "b" })
      t.edit({ title: "c" })
      await t.answer({ code: "command.stale-client", fate: "not_applied" })
      await t.drain()
      expect(t.outcomes()).toEqual(["stale-client", "stale-client"])
      expect(t.h.port.runs).toBe(1)
    })

    it("two views of the row: an edit over the value the other view shows has the same outcome", async () => {
      const t = await open(beforeWrite)
      const other = cardOf(t.h.core)
      watch(other)
      await settle()
      t.edit({ title: "b" })
      await t.answer(BUSY)
      const value = shown(rowOf(other)).fields.title!.value
      expect(value).toBe("b")
      t.edit({ title: "c" }, { title: value })
      await t.drain()
      expect(t.outcomes()).toEqual(["busy", "ok"])
      for (const view of [t.card, other])
        expect(shown(rowOf(view)).values.title).toBe("c")
    })
  })

  describe("a base erased with the rights reaches nobody", () => {
    it("purged in flight, then refused: the edit made after the purge keeps its own base", async () => {
      const t = await open(beforeWrite)
      const { version } = t
      t.edit({ title: "b" })
      t.h.core.commit((w) => w.purge(TASK, { keys: [K] }), t.h.core.token())
      expect(t.h.inspect.mutations()).toMatchObject([{ erased: true }])
      t.track(
        t.h.core.update(
          TASK,
          K,
          { title: "c" },
          { expectedVersion: version, baseValues: { title: "b" } }
        )
      )
      await t.answer(BUSY)
      await t.drain()
      expect(t.outcomes()).toEqual(["busy", "conflict"])
      expect(t.bases()).toEqual([{ title: "t1" }])
      expect(t.server().title).toBe("t1")
    })

    it("removed between the refusal and the newer edit", async () => {
      const t = await open(beforeWrite)
      t.edit({ title: "b" })
      holdReads(t.h.fake)
      await t.answer(INTERNAL)
      t.h.fake.remove(TASK, K)
      t.h.fake.hold = undefined
      t.h.fake.deliverAll()
      await settle()
      const runs = t.h.port.runs
      t.track(
        t.h.core.update(
          TASK,
          K,
          { title: "c" },
          { expectedVersion: t.version, baseValues: { title: "b" } }
        )
      )
      await t.drain()
      expect(t.outcomes()).toEqual(["internal", "data.mutation-erased"])
      expect(t.h.port.runs).toBe(runs)
    })
  })

  /*
   * Прийняте обмеження (`client-write.md` «Відомі обмеження»): звірка йде за
   * значенням, тож чужий запис, рівний показаній базі, від неї не
   * відрізняється.
   */
  describe("a foreign write equal to the shown base is overwritten (known limitation)", () => {
    it("the foreign value came back to the base", async () => {
      const t = await open(beforeWrite)
      t.edit({ title: "b" })
      t.edit({ title: "c" })
      t.foreign({ title: "x" })
      t.foreign({ title: "t1" })
      await t.answer(INTERNAL)
      await t.drain()
      expect(t.outcomes()).toEqual(["internal", "ok"])
      expect(t.server().title).toBe("c")
    })

    it("N1: the older edit is unknown and was not written", async () => {
      const t = await open(beforeWrite)
      t.edit({ title: "b" })
      t.foreign({ title: "b" })
      await t.answer(LOST)
      t.edit({ title: "c" })
      await t.drain()
      expect(t.outcomes()).toEqual(["internal", "ok"])
      expect(t.server().title).toBe("c")
    })

    it.each([true, false])(
      "the refused edit is covered only in part, the newer queued %s",
      async (queued) => {
        const t = await open(beforeWrite)
        t.edit({ title: "b", notes: "y" })
        if (queued) t.edit({ title: "c" })
        t.foreign({ title: "b" })
        await t.answer(INTERNAL)
        if (!queued) t.edit({ title: "c" })
        await t.drain()
        expect(t.outcomes()).toEqual(["internal", "ok"])
        expect(t.server().title).toBe("c")
      }
    )

    /*
     * `internal` перечитує рядок. Після `busy` рядок старий, та база пізнішої
     * звіряється з ним лише до `run`, а далі — сервером.
     */
    it.each([
      { refusal: INTERNAL, code: "internal" },
      { refusal: BUSY, code: "busy" },
    ])(
      "a command between the refused edit and the newer one, after $code",
      async ({ refusal, code }) => {
        const t = await open(beforeWrite)
        t.edit({ title: "b" })
        t.command({ title: "x" })
        t.edit({ title: "c" }, { title: "b" })
        t.foreign({ title: "b" })
        await t.answer(refusal)
        await t.drain()
        expect(t.outcomes()).toEqual([code, "conflict", "ok"])
        expect(t.server().title).toBe("c")
      }
    )

    it.each([
      { refusal: INTERNAL, code: "internal" },
      { refusal: BUSY, code: "busy" },
    ])(
      "a later edit over an older shown value, the refused one already gone, after $code",
      async ({ refusal, code }) => {
        const t = await open(beforeWrite)
        t.edit({ title: "b" })
        t.edit({ title: "d" })
        t.foreign({ title: "b" })
        await t.answer(refusal)
        t.edit({ title: "c" }, { title: "b" })
        await t.drain()
        expect(t.outcomes()).toEqual([code, "conflict", "ok"])
        expect(t.server().title).toBe("c")
      }
    )
  })

  // Шість форм, які перезаписували чуже значення мовчки (#1144).
  describe("the forms that overwrote a foreign value silently", () => {
    it("an older mark retried while a newer command flies keeps its version", async () => {
      const t = await open(beforeWrite)
      // Позначки команда не покриває: вона лишається, і є що повторити.
      t.mark()
      t.command({ title: "c" })
      await t.answer(BUSY)
      await t.retry(0)
      await t.drain()
      expect(t.outcomes()).toEqual(["busy", "ok", "conflict"])
      expect(t.versions()).toEqual([t.version, t.version, t.version])
      expect(t.server().title).toBe("c")
      expect(t.server().deletionMark).not.toBe(true)
    })

    it.each(["command", "mark"] as const)(
      "a hook that wrote the same row: the waiting %s gets a conflict, the value of the hook intact",
      async (kind) => {
        const t = await open(beforeWrite)
        let first = true
        t.h.port.transform = (value) => {
          if (!first) return value
          first = false
          // Хук пише після власної фази: `writtenVersion` його не несе.
          const version = t.foreign({ notes: "HOOK" })
          const changes = value.changes as object[]
          return { ...value, changes: [...changes, { ...changes[0], version }] }
        }
        t.edit({ title: "a" })
        if (kind === "command") t.command({ notes: "mine" })
        else t.mark()
        await t.drain()
        expect(t.outcomes()).toEqual(["ok", "conflict"])
        // Рухається лише версія позначки — до версії власної фази, без хука.
        expect(t.versions()).toEqual([
          t.version,
          kind === "mark" ? t.version + 1 : t.version,
        ])
        expect(t.server()).toMatchObject({ title: "a", notes: "HOOK" })
        expect(t.server().deletionMark).not.toBe(true)
      }
    )

    it("a toggle four times, the first refused: every write runs over the value before it", async () => {
      const t = await open(beforeWrite)
      for (const title of ["b", "t1", "b", "t1"]) t.edit({ title })
      await t.answer(BUSY)
      t.foreign({ notes: "theirs" })
      await t.drain()
      expect(t.outcomes()).toEqual(["busy", "ok", "ok", "ok"])
      expect(t.server()).toMatchObject({ title: "t1", notes: "theirs" })
    })

    it("two edits refused: only the newer has a retry, over the base of the older", async () => {
      const t = await open(beforeWrite)
      t.edit({ title: "b" })
      t.edit({ title: "c" })
      await t.answer(BUSY)
      await t.answer(BUSY)
      expect(t.status(0).retry).toBeUndefined()
      await t.retry(1)
      await t.drain()
      expect(t.outcomes()).toEqual(["busy", "busy", "ok"])
      expect(t.bases()[2]).toEqual({ title: "t1" })
      expect(t.server().title).toBe("c")
    })

    it("a foreign write of the refused value while the newer flies: conflict, the foreign value intact", async () => {
      const t = await open(beforeWrite)
      t.edit({ title: "b" })
      t.edit({ title: "c" })
      await t.answer(BUSY)
      expect(t.h.port.runs).toBe(2)
      expect(t.status(0).retry).toBeUndefined()
      t.foreign({ title: "b" })
      await t.drain()
      expect(t.outcomes()).toEqual(["busy", "conflict"])
      expect(t.server().title).toBe("b")
    })
  })
})

// Об'єкт з `beforeWrite`: сервер судить версію, а не базу. Черга версії правок
// не рухає, і `ok` вони мають без повтору: версію дає звірений рядок.
describe("quick autosave edits judged by version", () => {
  it("two fields, the second before the answer to the first: both ok, one run each", async () => {
    const t = await open(true)
    t.edit({ title: "a" })
    t.edit({ notes: "n" })
    await t.drain()
    expect(t.outcomes()).toEqual(["ok", "ok"])
    expect(t.versions()).toEqual([t.version, t.version + 1])
    expect(t.server()).toMatchObject({ title: "a", notes: "n" })
  })

  it("three in a row, one field twice: all ok, one run each", async () => {
    const t = await open(true)
    t.edit({ title: "a" })
    t.edit({ notes: "n" })
    t.edit({ title: "b" })
    await t.drain()
    expect(t.outcomes()).toEqual(["ok", "ok", "ok"])
    expect(t.versions()).toEqual([t.version, t.version + 1, t.version + 2])
    expect(t.server()).toMatchObject({ title: "b", notes: "n" })
  })

  it("a foreign change of the field of the second between them: conflict, the foreign value intact", async () => {
    const t = await open(true)
    t.edit({ title: "a" })
    t.edit({ notes: "mine" })
    await t.answer()
    t.foreign({ notes: "theirs" })
    await t.drain()
    expect(t.outcomes()).toEqual(["ok", "conflict"])
    expect(t.server()).toMatchObject({ title: "a", notes: "theirs" })
  })

  it("the answer to the first carries no rows: the second is ok after the re-read, one run each", async () => {
    const t = await open(true)
    t.h.port.transform = withoutRows
    holdReads(t.h.fake)
    t.edit({ title: "a" })
    t.edit({ notes: "n" })
    await t.answer()
    // Рядка відповіді немає: друга чекає перечитування підтвердження.
    expect(t.versions()).toEqual([t.version])
    t.h.port.transform = undefined
    t.h.fake.hold = undefined
    t.h.fake.deliverAll()
    await settle()
    await t.drain()
    expect(t.outcomes()).toEqual(["ok", "ok"])
    expect(t.versions()).toEqual([t.version, t.version + 1])
    expect(t.server()).toMatchObject({ title: "a", notes: "n" })
  })
})

describe("the version of the key queue", () => {
  // #1250: автор другої першого запису не бачив, хоч обидва — цієї вкладки.
  it.each([{ title: "b" }, { notes: "n" }])(
    "an update without a base behind an own write keeps the caller's version: conflict (%o)",
    async (values) => {
      const t = await open(false)
      t.command({ title: "a" })
      t.command(values)
      await t.drain()
      expect(t.outcomes()).toEqual(["ok", "conflict"])
      expect(t.versions()).toEqual([t.version, t.version])
      expect(t.server()).toMatchObject({ ...SEEDED, title: "a" })
    }
  )

  it("only a newer mark moves: the older one retried behind the write keeps its version", async () => {
    const t = await open(false)
    t.mark()
    t.command({ notes: "n" })
    await t.answer(BUSY)
    await t.retry(0)
    t.mark(false)
    await t.drain()
    expect(t.versions()).toEqual([
      t.version,
      t.version,
      t.version,
      t.version + 1,
    ])
    expect(t.outcomes()).toEqual(["busy", "ok", "conflict", "ok"])
  })

  it.each(["before", "after"] as const)(
    "a foreign change %s the own write is not covered by the waiting mark",
    async (when) => {
      const t = await open(false)
      t.edit({ title: "a" })
      t.mark()
      if (when === "before") t.foreign({ notes: "theirs" })
      await t.answer()
      if (when === "after") t.foreign({ notes: "theirs" })
      await t.drain()
      expect(t.outcomes()).toEqual(["ok", "conflict"])
      expect(t.versions()[1]).toBe(
        when === "before" ? t.version : t.version + 1
      )
      expect(t.server()).toMatchObject({ title: "a", notes: "theirs" })
      expect(t.server().deletionMark).not.toBe(true)
    }
  )

  // #863: після відмови перечитування приносить чужу версію, та її не беруть.
  it.each([true, false])(
    "a refusal moves nothing, the refused edit with a base %s: the mark sends the caller's version and gets the server's conflict",
    async (based) => {
      const t = await open(false)
      t.foreign({ title: "theirs" })
      if (based) t.edit({ title: "a" })
      else t.command({ title: "a" })
      t.mark(true, t.version)
      await t.answer()
      expect(t.row().version).toBe(t.version + 1)
      await t.drain()
      expect(t.outcomes()).toEqual(["conflict", "conflict"])
      expect(t.versions()).toEqual([t.version, t.version])
      expect(t.server().title).toBe("theirs")
      expect(t.server().deletionMark).not.toBe(true)
    }
  )

  /** The session takes another version epoch by a read of another key. */
  async function switchEpoch(t: Awaited<ReturnType<typeof open>>) {
    const other = key(2)
    t.h.fake.insert(TASK, taskValues(2))
    t.h.fake.epoch = OTHER_EPOCH
    // Утримані читання ключа лишаються утриманими.
    t.h.fake.hold = undefined
    watch(t.h.core.view({ kind: "keys", object: TASK, keys: [other] }))
    await settle()
    expect(t.h.inspect.versionEpochs().current).toBe(OTHER_EPOCH)
  }

  it("the epoch changed between the answer and the settle: the version stays", async () => {
    const t = await open(false)
    t.command({ title: "a" })
    t.mark()
    t.h.port.transform = withoutRows
    holdReads(t.h.fake)
    await t.answer()
    expect(t.results[0]).toBeUndefined()
    await switchEpoch(t)
    t.h.fake.deliverAll()
    await settle()
    expect(t.results[0]).toMatchObject({
      ok: true,
      writtenVersions: [undefined],
    })
    expect(t.versions()).toEqual([t.version, t.version])
  })

  it("the epoch changed between the queue entry and the run of the write before it: the version stays", async () => {
    const t = await open(false)
    // Пара першої — вже нової епохи: інакше сервер відхилив би її, і рухати
    // версію другої не було б чому. Номер той самий, а рядок — інший.
    t.command({ title: "a" }, t.version, OTHER_EPOCH)
    t.mark()
    await switchEpoch(t)
    await t.answer()
    expect(t.results[0]).toMatchObject({
      ok: true,
      writtenVersions: [expect.any(Number)],
    })
    await t.drain()
    expect(t.outcomes()).toEqual(["ok", "conflict"])
    expect(t.versions()).toEqual([t.version, t.version])
  })

  it("the epoch changed before the retry: a retried mark keeps the version of its call", async () => {
    const t = await open(false)
    t.command({ title: "a" }, t.version, OTHER_EPOCH)
    t.mark()
    await t.answer(BUSY)
    await t.answer(BUSY)
    await switchEpoch(t)
    await t.retry(0)
    await t.retry(1)
    expect([t.status(2).state, t.status(3).state]).toEqual([
      "pending",
      "queued",
    ])
    await t.drain()
    expect(t.versions()).toEqual(Array(4).fill(t.version))
    expect(t.outcomes()).toEqual(["busy", "busy", "ok", "conflict"])
  })
})
