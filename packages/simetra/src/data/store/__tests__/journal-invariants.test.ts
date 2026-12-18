import { describe, expect, it } from "vitest"
import type { MutationStatus, RowView, Values } from "../types"
import {
  carrierAt,
  judgeAction,
  judgeActions,
  judgeCovered,
  judgeFull,
  judgeNoRun,
  judgeReplaced,
  judgeWire,
  judgeWrite,
  type JournalException,
  type JudgeName,
  type JudgedAction,
  type JudgedCall,
  type JudgedState,
  type JudgedWrite,
  type Verdict,
} from "./journal-invariants"

/*
 * Умови шляху винятків `JOURNAL_EXCEPTIONS` над ручними записами (Б0 #864):
 * кожен рядок ЗП вибачає лише свою послідовність, а поряд — від'ємний
 * випадок, якого він не вибачає. Модель журналу цього не бачить: нинішній
 * код не дає падінь поза рядками, тож розширена умова там непомітна.
 */

const K = "k1"
const L = "l1"

interface Made {
  seq: number
  values: Values
  base?: Values
  method?: "update" | "line"
  line?: string
  seen?: number
  step?: number
  before?: [JudgedCall, JudgedState, boolean][]
  busyAt?: boolean
  recounted?: JudgedCall[]
  accepted?: boolean
  full?: boolean
  status?: Partial<MutationStatus> & { state: MutationStatus["state"] }
  inJournal?: boolean
  erasedAt?: number
  refused?: boolean
  runs?: (string | undefined)[]
}

const call = (m: Made): JudgedCall => ({
  subject: {},
  seq: m.seq,
  key: K,
  method: m.method ?? "update",
  line: m.line,
  values: m.values,
  base: m.base,
  seen: m.seen,
  step: m.step ?? m.seq,
  before: new Map(
    (m.before ?? []).map(([p, state, inJournal]) => [p, { state, inJournal }])
  ),
  busyAt: m.busyAt ?? false,
  recounted: new Set(m.recounted ?? []),
  accepted: () => m.accepted ?? true,
  full: () => m.full ?? false,
  status: () =>
    m.status === undefined
      ? undefined
      : ({ id: `m${m.seq}`, ...m.status } as MutationStatus),
  inJournal: () => m.inJournal ?? true,
  erasedAt: () => m.erasedAt,
  refused: () => m.refused ?? false,
  attemptRuns: () => m.runs ?? [],
})

/** Every judgement, with the label its path gave on a failure. */
const judged = (run: (v: Verdict) => void) => {
  const out: {
    judge: JudgeName
    pass: boolean
    label: JournalException | undefined
  }[] = []
  run((judge, _subjects, pass, _why, path) =>
    out.push({ judge, pass, label: pass ? undefined : path?.() })
  )
  return out
}
const failures = (run: (v: Verdict) => void) =>
  judged(run).filter((j) => !j.pass)
/** The one failed judgement and its label: a wider pass would hide it. */
const failed = (run: (v: Verdict) => void, judge?: JudgeName) => {
  const out = failures(run).filter(
    (f) => judge === undefined || f.judge === judge
  )
  expect(out).toHaveLength(1)
  return out[0]!.label
}

const row = (values: Values): RowView => ({
  key: K,
  version: 2,
  values,
  state: "synced",
  staleFields: [],
})
const noop = () => {}

describe("journal judges: the path of each exception (§5.13)", () => {
  // ЗП-1 / ЗП-5: носій — попередник у польоті, чий `cancel` не подіяв.
  const p = call({ seq: 0, values: { title: "v" }, base: { title: "a" } })
  const queued = (recounted: boolean) =>
    call({
      seq: 1,
      values: { title: "m" },
      base: { title: "b" },
      before: [[p, "pending", true]],
      recounted: recounted ? [p] : [],
    })

  it("ЗП-1: a predecessor cancelled while the call waited is no carrier", () => {
    expect(carrierAt(queued(false), "title")).toBe(p)
    expect(carrierAt(queued(true), "title")).toBeUndefined()
  })

  it("ЗП-1 excuses НТП (а) only for the cell of a carrier not cancelled", () => {
    const wire = { values: { title: "m" }, expected: { title: "v" } }
    const of = (c: JudgedCall) =>
      failed((v) => judgeWire(c, wire, v), "НТП (а)")
    expect(of(queued(false))).toBe("ЗП-1")
    expect(of(queued(true))).toBeUndefined()
  })

  it("ЗП-1 excuses НТП (б) only when the fake held the carrier's value", () => {
    const m = queued(false)
    const write = (prior: unknown, carrier: JudgedCall): JudgedWrite[] => [
      {
        key: K,
        version: 5,
        own: carrier,
        fields: ["title"],
        cells: [],
        prior: () => prior,
        expected: { title: "v" },
      },
    ]
    expect(failed((v) => judgeWrite(write("v", m), 0, v))).toBe("ЗП-1")
    expect(failed((v) => judgeWrite(write("x", m), 0, v))).toBeUndefined()
    expect(
      failed((v) => judgeWrite(write("v", queued(true)), 0, v))
    ).toBeUndefined()
  })

  it("ЗП-5 excuses a write without a base only behind a carrier that settled refused", () => {
    const pre = (refused: boolean) =>
      call({ seq: 0, values: { title: "b" }, base: { title: "a" }, refused })
    const m = (carrier: JudgedCall) =>
      call({
        seq: 1,
        values: { title: "c" },
        seen: 1,
        before: [[carrier, "pending", true]],
      })
    const writes = (own: JudgedCall): JudgedWrite[] => [
      { key: K, version: 2, own: undefined, fields: ["title"], cells: [] },
      { key: K, version: 3, own, fields: ["title"], cells: [] },
    ]
    expect(failed((v) => judgeWrite(writes(m(pre(true))), 1, v))).toBe("ЗП-5")
    expect(
      failed((v) => judgeWrite(writes(m(pre(false))), 1, v))
    ).toBeUndefined()
  })

  it("ЗП-2 excuses a field sent equal to its base", () => {
    const c = call({ seq: 0, values: { title: "a" }, base: { title: "a" } })
    const wire = { values: { title: "a" }, expected: { title: "a" } }
    expect(failures((v) => judgeWire(c, wire, v))).toEqual([
      { judge: "Б2", pass: false, label: "ЗП-2" },
    ])
  })

  describe("ЗП-3 over a covered refusal", () => {
    const f = (erasedAt?: number) =>
      call({
        seq: 0,
        values: { title: "b" },
        base: { title: "a" },
        status: { state: "failed", cancel: noop },
        ...(erasedAt === undefined ? {} : { erasedAt }),
      })
    const m = (
      older: JudgedCall,
      over: { busyAt?: boolean; state?: JudgedState; step?: number }
    ) =>
      call({
        seq: 1,
        step: over.step ?? 3,
        values: { title: "c" },
        base: { title: "b" },
        busyAt: over.busyAt ?? false,
        before: [[older, over.state ?? "failed", true]],
      })
    const label = (older: JudgedCall, newer: JudgedCall) =>
      failed((v) => judgeCovered([older, newer], v))

    it("stays: the key was busy at the call", () => {
      const older = f()
      expect(label(older, m(older, { busyAt: true }))).toBe("ЗП-3")
    })
    it("stays: the refusal was in flight at the call (В22)", () => {
      const older = f()
      expect(label(older, m(older, { state: "pending" }))).toBe("ЗП-3")
    })
    it("stays: the refusal was erased after the call (А2)", () => {
      const older = f(5)
      expect(label(older, m(older, { step: 3 }))).toBe("ЗП-3")
    })
    it("not excused: a settled refusal on a free key, erased or not before", () => {
      const older = f()
      expect(label(older, m(older, {}))).toBeUndefined()
      const erased = f(1)
      expect(label(erased, m(erased, { step: 3 }))).toBeUndefined()
    })
  })

  describe("ЗП-3 over a replacement at the call", () => {
    const older = call({
      seq: 0,
      values: { title: "b" },
      base: { title: "a" },
    })
    const by = (values: Values, method: "update" | "line" = "update") =>
      call({
        seq: 1,
        values,
        method,
        ...(method === "line" ? { line: L } : {}),
      })

    it("excuses a call without a base that carries the fields of the refusal", () => {
      expect(failed((v) => judgeReplaced(by({ title: "c" }), [older], v))).toBe(
        "ЗП-3"
      )
    })
    it("not another field, nor another cell", () => {
      expect(
        failed((v) => judgeReplaced(by({ notes: "c" }), [older], v))
      ).toBeUndefined()
      expect(
        failed((v) => judgeReplaced(by({ title: 1 }, "line"), [older], v))
      ).toBeUndefined()
    })
    it("a covering call passes", () => {
      const covering = call({
        seq: 1,
        values: { title: "c" },
        base: { title: "b" },
      })
      expect(failures((v) => judgeReplaced(covering, [older], v))).toEqual([])
    })
  })

  it("ЗП-3 excuses data.journal-full of a covering call only on a busy key", () => {
    const f = call({ seq: 0, values: { title: "b" }, base: { title: "a" } })
    const m = (busyAt: boolean) =>
      call({
        seq: 1,
        values: { title: "c" },
        base: { title: "b" },
        full: true,
        busyAt,
        before: [[f, "failed", true]],
      })
    expect(failed((v) => judgeFull(m(true), v))).toBe("ЗП-3")
    expect(failed((v) => judgeFull(m(false), v))).toBeUndefined()
  })

  describe("ЗП-4 of the action table", () => {
    const refusal = (status: Made["status"], over: Partial<Made> = {}) =>
      call({
        seq: 0,
        values: { title: "b" },
        base: { title: "a" },
        status,
        ...over,
      })
    const label = (c: JudgedCall, shown: RowView | undefined) =>
      failed((v) => judgeActions([c], () => shown, v))

    it("excuses a one-field conflict with a known server offering cancel only", () => {
      expect(
        label(refusal({ state: "conflict", cancel: noop }), row({ title: "x" }))
      ).toBe("ЗП-4")
    })
    it("excuses cancel instead of dismiss of an erased refusal", () => {
      expect(
        label(
          refusal({ state: "failed", cancel: noop }, { erasedAt: 1 }),
          undefined
        )
      ).toBe("ЗП-4")
    })
    it("not a conflict without cancel, nor a failed refusal without its actions", () => {
      expect(
        label(refusal({ state: "conflict" }), row({ title: "x" }))
      ).toBeUndefined()
      expect(
        label(refusal({ state: "failed", dismiss: noop }), row({ title: "x" }))
      ).toBeUndefined()
    })
  })

  describe("ЗП-4 and ЗП-3 of the binding to the snapshot", () => {
    const c = call({ seq: 0, values: { title: "b" }, base: { title: "a" } })
    const act = (over: Partial<JudgedAction>): JudgedAction => ({
      subject: {},
      call: c,
      what: "cancel",
      held: true,
      state: "conflict",
      then: { value: "x" },
      now: { value: "x" },
      carrier: true,
      effect: true,
      made: undefined,
      sent: false,
      ...over,
    })
    const label = (a: JudgedAction) => failed((v) => judgeAction(a, v))

    it("excuses cancel with a changed server, not a cancel that was not held", () => {
      expect(label(act({ now: { value: "y" } }))).toBe("ЗП-4")
      expect(label(act({ held: false }))).toBeUndefined()
    })
    it("excuses an overwrite that wrote from a stale snapshot, not a retry", () => {
      expect(label(act({ what: "overwrite", carrier: false }))).toBe("ЗП-4")
      expect(label(act({ what: "retry", held: false }))).toBeUndefined()
    })
    it("НТП: a cancel or dismiss that took effect sends no run of the call", () => {
      expect(failed((v) => judgeAction(act({ sent: true }), v))).toBeUndefined()
      expect(failures((v) => judgeAction(act({}), v))).toEqual([])
      expect(
        failures((v) =>
          judgeAction(
            act({
              what: "dismiss",
              state: "unknown",
              then: undefined,
              now: undefined,
            }),
            v
          )
        )
      ).toEqual([])
    })
    it("excuses an overwrite refused journal-full only on a busy key", () => {
      const made = (busyAt: boolean) =>
        call({
          seq: 1,
          values: { title: "b" },
          base: { title: "x" },
          full: true,
          busyAt,
        })
      expect(
        label(act({ what: "overwrite", effect: false, made: made(true) }))
      ).toBe("ЗП-3")
      expect(
        label(act({ what: "overwrite", effect: false, made: made(false) }))
      ).toBeUndefined()
    })
  })

  it("НТП: a conflict comes from the server's answer or from no run", () => {
    const c = (runs: (string | undefined)[]) =>
      call({
        seq: 0,
        values: { title: "b" },
        base: { title: "a" },
        status: { state: "conflict", cancel: noop },
        runs,
      })
    expect(failures((v) => judgeNoRun([c([])], v))).toEqual([])
    expect(failures((v) => judgeNoRun([c(["command.conflict"])], v))).toEqual(
      []
    )
    expect(
      failures((v) => judgeNoRun([c(["command.internal"])], v))
    ).toHaveLength(1)
  })
})
