import type { WriteFate } from "simetra/model"
import { describe, expect, it } from "vitest"
import type { MutationStatus, Values } from "../types"
import type { AnyMutationStatus } from "./core-support"
import { KEPT, type Erasure } from "./journal-facts"
import {
  coversEdit,
  expectedBases,
  handedOver,
  isBase,
  wroteNothing,
  type EditFacts,
} from "./journal-base"

/*
 * Самотест спільних фактів моделі: обидві родини суддів читають їх з одного
 * модуля, тож хибний факт осліпив би обидві. Очікування — літерали з правила
 * (`docs/architecture/client-write.md` «`update`: база — клітинки й версія»),
 * а не друге виведення.
 */

type State = MutationStatus["state"]
interface Rec extends EditFacts {
  state: State | undefined
  wrote: WriteFate
  gone: Erasure
}

const made = (
  seq: number,
  values: Values,
  base: Values | undefined,
  over: Partial<Pick<Rec, "method" | "line" | "key">> = {}
): Rec => {
  const c: Rec = {
    seq,
    key: "k1",
    method: "update",
    line: undefined,
    ...over,
    values,
    base,
    state: undefined,
    wrote: "not_applied",
    gone: KEPT,
    status: () =>
      c.state === undefined
        ? undefined
        : ({
            id: `m${seq}`,
            state: c.state,
            ...(c.state === "settled" ? { result: { ok: false } } : {}),
          } as AnyMutationStatus),
    fate: () => c.wrote,
    erased: () => c.gone,
  }
  return c
}

/** A run of calls over one key; each joins the journal in `state`. */
const world = () => {
  const facts = expectedBases<Rec>()
  let seq = 0
  const join = (
    values: Values,
    base: Values | undefined,
    state: State = "queued",
    over: Partial<Pick<Rec, "method" | "line" | "key">> = {}
  ) => {
    const c = made(seq++, values, base, over)
    facts.calling(c)
    c.state = state
    facts.called(true)
    return c
  }
  const refuse = (c: Rec, state: State = "failed", wrote?: WriteFate) => {
    c.state = state
    if (wrote !== undefined) c.wrote = wrote
    facts.sync()
  }
  const base = (c: Rec, f = "title") => facts.baseOf(c, f).values
  return { facts, join, refuse, base }
}
const title = (value: string) => ({ title: value })

describe("the facts both families of journal judges share", () => {
  describe("the expected base", () => {
    it("is the caller's, whatever the predecessor carries, in flight or written", () => {
      const { join, refuse, base } = world()
      const a = join(title("b"), title("a"), "pending")
      const b = join(title("c"), title("a"))
      expect(base(b)).toEqual(["a"])
      refuse(a, "settled", "applied")
      expect(base(b)).toEqual(["a"])
    })

    it("goes from a refused edit to the newer one made from its value; the refused leaves", () => {
      const { facts, join, refuse, base } = world()
      const a = join(title("b"), title("a"), "pending")
      const b = join(title("c"), title("b"))
      expect(base(b)).toEqual(["b"])
      refuse(a)
      expect(base(b)).toEqual(["a"])
      expect(handedOver(b, facts.baseOf(b, "title"), "title")).toBe(true)
      expect(facts.leftFor(a)).toBe(true)
      expect(facts.leftFor(b)).toBe(false)
    })

    it("goes on over a second refusal, and on a free key too", () => {
      const { join, refuse, base } = world()
      const a = join(title("b"), title("a"), "pending")
      refuse(a)
      const b = join(title("c"), title("b"), "pending")
      expect(base(b)).toEqual(["a"])
      refuse(b)
      expect(base(join(title("d"), title("c"), "pending"))).toEqual(["a"])
    })

    it("a run inside the call asks before the call returned", () => {
      const { facts, join, refuse } = world()
      refuse(join(title("b"), title("a"), "pending"))
      const b = made(9, title("c"), title("b"))
      facts.calling(b)
      expect(facts.baseOf(b, "title").values).toEqual(["a"])
    })

    it("comes from the newer of two refusals, not the older", () => {
      const { join, refuse, base } = world()
      const wide = { title: "b", notes: "y" }
      refuse(join(wide, { title: "a", notes: "x" }, "pending"))
      refuse(join(title("b"), title("z"), "pending"))
      const c = join({ title: "c", notes: "w" }, wide, "pending")
      expect([base(c), base(c, "notes")]).toEqual([["z"], ["y"]])
    })

    it("is handed over for every field or for none: one base of two differs", () => {
      const { facts, join, refuse, base } = world()
      const refused = { title: "b", notes: "y" }
      const next = { title: "c", notes: "z" }
      const a = join(refused, { title: "a", notes: "x" }, "pending")
      const c = join(next, { title: "b", notes: "q" })
      refuse(a)
      expect([base(c), base(c, "notes")]).toEqual([["b"], ["q"]])
      expect(facts.leftFor(a)).toBe(true)
    })

    it("goes only to the nearest newer edit, not to a later one from the same value", () => {
      const { join, refuse, base } = world()
      const a = join(title("b"), title("a"), "pending")
      const rest = [
        join(title("a"), title("b")),
        join(title("b"), title("a")),
        join(title("a"), title("b")),
      ]
      refuse(a)
      expect(rest.map((c) => base(c))).toEqual([["a"], ["a"], ["b"]])
    })

    it.each([
      ["a command", { title: "x" }, undefined],
      ["an edit from another value", { title: "x" }, { title: "q" }],
    ])("%s next to the refused edit stops it", (_, values, own) => {
      const { join, refuse, base } = world()
      const a = join(title("b"), title("a"), "pending")
      join(values, own)
      const c = join(title("c"), title("b"))
      refuse(a)
      expect(base(c)).toEqual(["b"])
    })

    it("a line delta is no neighbour, a cancelled predecessor hands nothing over", () => {
      const { facts, join, refuse, base } = world()
      const a = join(title("b"), title("a"), "pending")
      join(title("z"), title("b"), "queued", { method: "line", line: "l1" })
      const c = join(title("c"), title("b"))
      refuse(a)
      expect(base(c)).toEqual(["a"])

      const wide = join({ notes: "y", title: "e" }, { notes: "x", title: "d" })
      refuse(wide)
      facts.acted(wide)
      wide.state = "settled"
      const narrow = join({ notes: "w", title: "f" }, wide.values)
      expect(base(narrow, "notes")).toEqual(["y"])
    })

    it("an edit the user cancelled before its run leaves by the user: it hands nothing over", () => {
      const { facts, join, refuse, base } = world()
      const a = join(title("b"), title("a"), "pending")
      const c = join(title("c"), title("b"))
      facts.acted(a)
      refuse(a, "settled")
      expect(base(c)).toEqual(["b"])
      expect(facts.leftFor(a)).toBe(false)
    })

    it("stays the caller's: partial cover, another value, unknown, erased, a started edit", () => {
      const from = (
        older: Values,
        state: State,
        fate: WriteFate,
        gone: Erasure,
        own: State = "queued"
      ) => {
        const { facts, join, refuse, base } = world()
        const a = join(older, { title: "a", notes: "x" }, "pending")
        const c = join(title("c"), title("b"), own)
        a.gone = gone
        refuse(a, state, fate)
        return [base(c), facts.leftFor(a)]
      }
      const wide = { title: "b", notes: "y" }
      const gone: Erasure = { kind: "erased", step: 1 }
      const b = title("b")
      expect(from(wide, "failed", "not_applied", KEPT)).toEqual([["b"], false])
      expect(from(title("q"), "failed", "not_applied", KEPT)).toEqual([
        ["b"],
        true,
      ])
      expect(from(b, "unknown", "unknown", KEPT)).toEqual([["b"], false])
      expect(from(b, "unknown", "applied", KEPT)).toEqual([["b"], false])
      expect(from(b, "failed", "not_applied", gone)).toEqual([["b"], false])
      expect(from(b, "failed", "not_applied", KEPT, "pending")).toEqual([
        ["b"],
        true,
      ])
    })

    it("stays with a refusal whose newer edits were dropped, in its moment or before it", () => {
      for (const before of [false, true]) {
        const { facts, join, refuse, base } = world()
        const a = join(title("b"), title("a"), "pending")
        const newer = [
          join(title("c"), title("a")),
          join(title("d"), title("a")),
        ]
        // Історія прогону стирання ще не датувала: каже лише публічний стан.
        for (const c of newer) c.state = "dropped"
        if (before) facts.sync()
        refuse(a, "conflict")
        expect(facts.leftFor(a)).toBe(false)
        // Відмова досі в журналі: наступна правка бере її базу.
        const next = join(title("e"), title("b"))
        expect(base(next)).toEqual(["a"])
        expect(facts.leftFor(a)).toBe(true)
      }
    })

    it("one dropped newer edit does not hide the live one behind it", () => {
      const { facts, join, refuse, base } = world()
      const a = join(title("b"), title("a"), "pending")
      const gone = join(title("c"), title("b"))
      const live = join(title("d"), title("b"))
      gone.state = "dropped"
      refuse(a)
      expect(facts.leftFor(a)).toBe(true)
      expect(base(live)).toEqual(["a"])
    })

    it("an unknown erasure leaves two candidates; a third value is wrong all the same", () => {
      const { facts, join, refuse } = world()
      const a = join(title("b"), title("a"), "pending")
      const c = join(title("c"), title("b"))
      a.gone = { kind: "unknown", cause: "Н-1", step: 0 }
      refuse(a)
      const expected = facts.baseOf(c, "title")
      expect(expected.values).toEqual(["b", "a"])
      expect(isBase(expected, "a")).toEqual({ unknown: "Н-1" })
      expect(isBase(expected, "b")).toEqual({ unknown: "Н-1" })
      expect(isBase(expected, "z")).toBe(false)
      expect(facts.leftFor(a)).toEqual({ unknown: "Н-1" })
    })
  })

  it("cover: every field, the same cell, a newer call; a base only by a base", () => {
    const wide = { title: "b", notes: "y" }
    const older = made(1, title("b"), title("a"))
    const by = (
      values: Values,
      base: Values | undefined,
      seq = 2,
      over: Partial<Pick<Rec, "method" | "line" | "key">> = {}
    ) => coversEdit(made(seq, values, base, over), older)
    expect(by(wide, wide)).toBe(true)
    expect(by(title("c"), undefined)).toBe(false)
    expect(by({ notes: "y" }, { notes: "x" })).toBe(false)
    expect(by(title("c"), title("b"), 0)).toBe(false)
    expect(by(title("c"), title("b"), 2, { key: "k2" })).toBe(false)
    expect(by(title("c"), title("b"), 2, { method: "line", line: "l1" })).toBe(
      false
    )
    const command = made(1, title("b"), undefined)
    expect(coversEdit(made(2, title("c"), undefined), command)).toBe(true)
  })

  it.each<[State | undefined, WriteFate, boolean]>([
    ["failed", "not_applied", true],
    ["conflict", "not_applied", true],
    ["settled", "not_applied", true],
    ["unknown", "unknown", false],
    ["unknown", "applied", false],
    ["pending", "not_applied", false],
    ["queued", "not_applied", false],
    [undefined, "not_applied", false],
  ])("nothing written: %s with the fate %s → %s", (state, fate, expected) => {
    const c = made(0, title("b"), title("a"))
    c.state = state
    c.wrote = fate
    expect(wroteNothing(c)).toBe(expected)
  })
})
