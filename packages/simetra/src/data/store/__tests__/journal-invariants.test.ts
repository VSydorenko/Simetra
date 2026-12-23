import { readPartToWire, type WriteFate } from "simetra/model"
import { describe, expect, it } from "vitest"
import { DataError, what } from "../../errors"
import {
  createFakeSource,
  type FakeReadLog,
  type FakeSource,
} from "../testing/fake-source"
import {
  DEFAULT_CORE_LIMITS,
  type Key,
  type MutationStatus,
  type RowView,
  type Values,
} from "../types"
import {
  FREE,
  HELD,
  emptyUnits,
  erasureClassifier,
  keyReadHeld,
  queueErasures,
  unknownOverBound,
  type Erasure,
  type KeyHold,
  type Tri,
  type Unknown,
} from "./journal-facts"
import { OBJECTS, key, type AnyMutationStatus } from "./core-support"
import type { ExpectedBase } from "./journal-base"
import {
  confirmedCells,
  judgeAction,
  JUDGES,
  judgeActions,
  judgeCovered,
  judgeFull,
  judgeNoRun,
  judgeNoop,
  judgeReplaced,
  judgeWire,
  judgeWrite,
  type JournalException,
  type JudgeName,
  type JudgedAction,
  type JudgedCall,
  type JudgedState,
  type JudgedWrite,
  type Proof,
  type Verdict,
} from "./journal-invariants"

/*
 * Умови шляху винятків `JOURNAL_EXCEPTIONS` над ручними записами (спека #810 §5.13):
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
  method?: JudgedCall["method"]
  line?: string
  seen?: number
  step?: number
  before?: [JudgedCall, JudgedState, boolean][]
  busyAt?: boolean | KeyHold
  /** The expected base by field; else the caller's. */
  expected?: Readonly<Record<string, ExpectedBase>>
  accepted?: boolean
  full?: boolean
  status?: Partial<AnyMutationStatus> & { state: MutationStatus["state"] }
  inJournal?: boolean
  erasedAt?: number
  erased?: Erasure
  fate?: WriteFate
  runs?: (string | undefined)[]
  retryable?: boolean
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
  busyAt:
    typeof m.busyAt === "object" ? m.busyAt : m.busyAt === true ? HELD : FREE,
  expected: (f) => m.expected?.[f] ?? { values: [m.base?.[f]] },
  accepted: () => m.accepted ?? true,
  full: () => m.full ?? false,
  status: () =>
    m.status === undefined
      ? undefined
      : ({ id: `m${m.seq}`, ...m.status } as MutationStatus),
  inJournal: () => m.inJournal ?? true,
  erased: () =>
    m.erased ??
    (m.erasedAt === undefined
      ? { kind: "kept" }
      : { kind: "erased", step: m.erasedAt }),
  fate: () => m.fate ?? "not_applied",
  attemptRuns: () => m.runs ?? [],
  retryable: () => m.retryable ?? true,
})

/** Every judgement, with the label its path gave on a failure. */
const judged = (run: (v: Verdict) => void) => {
  const out: {
    judge: JudgeName
    pass: Tri
    label: JournalException | Unknown | undefined
  }[] = []
  run((judge, _subjects, _proof, pass, _why, path) =>
    out.push({ judge, pass, label: pass === false ? path?.() : undefined })
  )
  return out
}
const failures = (run: (v: Verdict) => void) =>
  judged(run).filter((j) => j.pass === false)
/** The causes of the judgements not made: the fact was unknown (pass or path). */
const unknowns = (run: (v: Verdict) => void) =>
  judged(run).flatMap((j) =>
    typeof j.pass === "object"
      ? [j.pass.unknown]
      : typeof j.label === "object"
        ? [j.label.unknown]
        : []
  )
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
  stale: false,
  staleFields: [],
  fields: {},
})
const noop = () => {}

describe("journal judges: the path of each exception (field-refusal spec §5.13)", () => {
  // Очікувана база — викликача чи передана: клітинка попередника й запис
  // поверх неї — порушення, яких жоден виняток не вибачає.
  describe("НТП: no exception excuses a base that is not the expected one", () => {
    const p = call({
      seq: 0,
      values: { title: "v" },
      base: { title: "a" },
      status: { state: "failed", cancel: noop },
      erased: { kind: "unknown", cause: "Н-1", step: 0 },
    })
    const m = (expected?: ExpectedBase) =>
      call({
        seq: 1,
        step: 3,
        values: { title: "m" },
        base: { title: "b" },
        before: [[p, "pending", true]],
        ...(expected === undefined ? {} : { expected: { title: expected } }),
      })
    const wire = (c: JudgedCall, sent: unknown) =>
      judged((v) =>
        judgeWire(c, { values: { title: "m" }, expected: { title: sent } }, v)
      ).find((j) => j.judge === "НТП (а)")!
    const write = (own: JudgedCall, prior: unknown) =>
      judged((v) =>
        judgeWrite(
          [
            {
              key: K,
              version: 5,
              own,
              fields: ["title"],
              cells: [],
              prior: () => prior,
            },
          ],
          0,
          v
        )
      )[0]!
    const violation = { pass: false, label: undefined }

    it("the predecessor's value on the wire and on the fake, its erasure unknown", () => {
      expect(wire(m(), "v")).toMatchObject(violation)
      expect(write(m(), "v")).toMatchObject(violation)
      expect(wire(m(), "b").pass).toBe(true)
      expect(write(m(), "b").pass).toBe(true)
    })

    it("a handed over base takes the place of the caller's", () => {
      const handed = m({ values: ["a"] })
      expect(wire(handed, "a").pass).toBe(true)
      expect(wire(handed, "b")).toMatchObject(violation)
      expect(write(handed, "b")).toMatchObject(violation)
    })

    // «Невідомо» — лише між двома кандидатами: третє значення засуджується.
    it("an unknown hand-over is unknown between its two bases only", () => {
      const either = m({ values: ["b", "a"], unknown: { unknown: "Н-1" } })
      expect(wire(either, "a").pass).toEqual({ unknown: "Н-1" })
      expect(wire(either, "b").pass).toEqual({ unknown: "Н-1" })
      expect(wire(either, "v")).toMatchObject(violation)
      expect(write(either, "v")).toMatchObject(violation)
    })

    it("a write without a base over a foreign one the caller did not see, behind a refused predecessor", () => {
      const own = call({
        seq: 1,
        values: { title: "c" },
        seen: 1,
        before: [[p, "pending", true]],
      })
      const writes: JudgedWrite[] = [
        { key: K, version: 2, own: undefined, fields: ["title"], cells: [] },
        { key: K, version: 3, own, fields: ["title"], cells: [] },
      ]
      expect(failed((v) => judgeWrite(writes, 1, v))).toBeUndefined()
    })
  })

  describe("Б2: exactly the fields that differ from the base go", () => {
    const red = [{ judge: "Б2", pass: false, label: undefined }]
    const base = { title: "a", notes: "x" }

    it.each([
      { name: "the changed field alone", sent: { title: "b" }, failed: [] },
      { name: "a field equal to its base too", sent: { ...base, title: "b" } },
      { name: "none of the changed", sent: {} },
    ])("the run carries $name", ({ sent, failed = red }) => {
      const c = call({ seq: 0, values: { title: "b" }, base })
      const wire = {
        values: sent,
        expected: Object.fromEntries(
          Object.keys(sent).map((f) => [f, base[f as keyof typeof base]])
        ),
      }
      expect(failures((v) => judgeWire(c, wire, v))).toEqual(failed)
    })

    const noopStatus = {
      state: "settled",
      result: {
        ok: true,
        key: K,
        rows: [undefined],
        writtenVersions: [undefined],
      },
    } as const
    const row = { ref: K, version: 2, values: {} }
    const written = {
      state: "settled",
      result: { ...noopStatus.result, rows: [row], writtenVersions: [2] },
    } as unknown as NonNullable<Made["status"]>
    const refusal = (state: JudgedState) =>
      call({ seq: 0, values: { title: "b" }, base, status: { state } })
    it.each<{
      name: string
      values: Values
      status: NonNullable<Made["status"]>
      /** The state of a refusal `failed` before the call, now. */
      now?: JudgedState
      failed?: typeof red
    }>([
      { name: "nothing changed", values: {}, status: noopStatus, failed: [] },
      {
        name: "a change",
        values: { title: "b" },
        status: { state: "queued" },
        failed: [],
      },
      {
        name: "a change settled as a noop",
        values: { title: "b" },
        status: noopStatus,
      },
      {
        name: "nothing changed, in the journal",
        values: {},
        status: { state: "pending" },
      },
      {
        name: "nothing changed, settled with a row",
        values: {},
        status: written,
      },
      {
        name: "a noop that took a refusal out",
        values: {},
        status: noopStatus,
        now: "settled",
      },
    ])("at the call: $name", ({ values, status, now, failed = red }) => {
      const c = call({
        seq: 1,
        values,
        base,
        status,
        before: [[refusal(now ?? "failed"), "failed", true]],
      })
      expect(failures((v) => judgeNoop(c, v))).toEqual(failed)
    })
  })

  describe("ЗП-3 over a covered refusal", () => {
    // Без бази: покрита правка з базою, яка нічого не записала, виходить і на
    // осіданні, тож її ЗП-3 не вибачає (нижче).
    const f = (erasedAt?: number, base?: Values) =>
      call({
        seq: 0,
        values: { title: "b" },
        base,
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
    it("not excused: an edit with a base that wrote nothing; an unknown one stays", () => {
      const based = f(undefined, { title: "a" })
      expect(label(based, m(based, { busyAt: true }))).toBeUndefined()
      expect(label(based, m(based, { state: "pending" }))).toBeUndefined()
      const lost = call({
        seq: 0,
        values: { title: "b" },
        base: { title: "a" },
        status: { state: "unknown", dismiss: noop },
        fate: "unknown",
      })
      expect(label(lost, m(lost, { state: "pending" }))).toBe("ЗП-3")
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
    /** The failed actions of the call with their labels, in table order. */
    const failedActions = (c: JudgedCall, shown: RowView | undefined) => {
      const out: [string, JournalException | Unknown | undefined][] = []
      judgeActions(
        [c],
        () => shown,
        (_judge, _s, _proof, pass, why, path) => {
          if (pass === false)
            out.push([why().split(": ")[1]!.split(" ")[0]!, path?.()])
        }
      )
      return out
    }

    it("excuses only the missing overwrite of a one-field conflict with a known server", () => {
      expect(
        failedActions(
          refusal({ state: "conflict", cancel: noop }),
          row({ title: "x" })
        )
      ).toEqual([["overwrite", "ЗП-4"]])
    })
    it("the other actions of that cell stay demanding", () => {
      expect(
        failedActions(
          refusal({ state: "conflict", cancel: noop, dismiss: noop }),
          row({ title: "x" })
        )
      ).toEqual([
        ["dismiss", undefined],
        ["overwrite", "ЗП-4"],
      ])
    })
    it("excuses the extra cancel and the missing dismiss of an erased refusal", () => {
      expect(
        failedActions(
          refusal({ state: "failed", cancel: noop }, { erasedAt: 1 }),
          undefined
        )
      ).toEqual([
        ["cancel", "ЗП-4"],
        ["dismiss", "ЗП-4"],
      ])
    })
    it("does not excuse a retry offered on an erased refusal", () => {
      expect(
        failedActions(
          refusal(
            { state: "failed", cancel: noop, retry: () => undefined },
            { erasedAt: 1 }
          ),
          undefined
        )
      ).toEqual([
        ["retry", undefined],
        ["cancel", "ЗП-4"],
        ["dismiss", "ЗП-4"],
      ])
    })
    it("not a conflict without cancel, nor a failed refusal without its actions", () => {
      expect(
        failedActions(refusal({ state: "conflict" }), row({ title: "x" }))
      ).toEqual([
        ["cancel", undefined],
        ["overwrite", "ЗП-4"],
      ])
      expect(
        failedActions(
          refusal({ state: "failed", dismiss: noop }),
          row({ title: "x" })
        )
      ).toEqual([
        ["retry", undefined],
        ["cancel", undefined],
        ["dismiss", undefined],
      ])
    })
    it("a markDeletion conflict wants cancel only, in its own cell", () => {
      const m = call({
        seq: 0,
        method: "markDeletion",
        values: {},
        status: { state: "conflict", cancel: noop },
      })
      expect(failedActions(m, row({ title: "x" }))).toEqual([])
      const cells: Proof[] = []
      judgeActions(
        [m],
        () => row({ title: "x" }),
        (_j, _s, proof) => cells.push(proof)
      )
      const cell = { cell: "markDeletion conflict" }
      expect(cells).toEqual([cell, cell, cell, "no proof"])
      expect(
        failedActions(
          call({
            seq: 0,
            method: "markDeletion",
            values: {},
            status: { state: "conflict" },
          }),
          row({ title: "x" })
        )
      ).toEqual([["cancel", undefined]])
    })
    it("counts in the cell of the refusal each action the code can offer", () => {
      const cells: Proof[] = []
      judgeActions(
        [refusal({ state: "conflict", cancel: noop })],
        () => row({ title: "x" }),
        (_j, _s, proof) => cells.push(proof)
      )
      // `overwrite` нинішній код не дає: його судження нічого не доводить.
      const cell = { cell: "one-field conflict, server known" }
      expect(cells).toEqual([cell, cell, cell, "no proof"])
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
    const run = (one: JudgedCall) => (v: Verdict) =>
      judgeNoRun([one], () => undefined, v)
    expect(failures(run(c([])))).toEqual([])
    expect(failures(run(c(["command.conflict"])))).toEqual([])
    expect(failures(run(c(["command.internal"])))).toHaveLength(1)
  })

  it("НТП: a conflict without a run is owed to a base that differs from the confirmed value", () => {
    const c = (expected: ExpectedBase, runs: string[] = []) =>
      call({
        seq: 0,
        values: { title: "b" },
        base: { title: "b" },
        expected: { title: expected },
        status: { state: "conflict", cancel: noop },
        runs,
      })
    const over = (one: JudgedCall, shown: RowView | undefined) =>
      judged((v) => judgeNoRun([one], (x) => confirmedCells(x, shown), v)).map(
        (j) => j.pass
      )
    const a = row({ title: "a" })
    expect(over(c({ values: ["b"] }), a)).toEqual([true, true])
    expect(over(c({ values: ["a"] }), a)).toEqual([true, false])
    expect(
      over(c({ values: ["b", "a"], unknown: { unknown: "Н-1" } }), a)
    ).toEqual([true, { unknown: "Н-1" }])
    // Судиться лише відмова без `run` над підтвердженою клітинкою, раз.
    expect(over(c({ values: ["a"] }, ["command.conflict"]), a)).toEqual([true])
    expect(over(c({ values: ["a"] }), undefined)).toEqual([true])
    expect(
      over(c({ values: ["a"] }), { ...a, staleFields: ["title"] } as RowView)
    ).toEqual([true])
    const once = c({ values: ["b"] })
    expect([over(once, a), over(once, a)]).toEqual([[true, true], [true]])
  })
})

describe("the classifier of model facts (field-refusal spec §5.11): erased, kept, unknown", () => {
  /** A call of the classifier: its key, and whether it is in the journal. */
  interface Rec {
    key: Key
    journal: boolean
  }
  const setup = () => {
    const calls: Rec[] = []
    let step = 0
    const c = erasureClassifier<Rec>({
      calls: () => calls,
      keyOf: (r) => r.key,
      inJournal: (r) => r.journal,
      step: () => step,
    })
    const make = (key: Key = K, journal = true) => {
      const r = { key, journal }
      calls.push(r)
      return r
    }
    const shown = (state: "synced" | "removed"): RowView =>
      state === "removed" ? { key: K, state } : row({ title: "a" })
    /** One moment: the row of K (`undefined` — no view shows it), call statuses, answers. */
    const moment = (
      r: RowView | undefined,
      over: {
        statuses?: [Rec, MutationStatus][]
        answers?: { asked: Key[]; found: Key[] }[]
        readsInFlight?: boolean
      } = {}
    ) => {
      c.observe({
        statuses: new Map(over.statuses ?? []),
        rows: new Map([[K, r]]),
        answers: over.answers ?? [],
        readsInFlight: over.readsInFlight ?? false,
      })
      step++
    }
    const noRow = { asked: [K], found: [] }
    return { c, make, shown, moment, noRow }
  }

  it("erased: a purge of the model erases the queue of the key in the journal", () => {
    const { c, make } = setup()
    const a = make()
    const out = make(K, false)
    const other = make("k2")
    c.purge(K)
    expect(c.of(a)).toEqual({ kind: "erased", step: 0 })
    expect(c.of(out)).toEqual({ kind: "kept" })
    expect(c.of(other)).toEqual({ kind: "kept" })
  })

  describe("a call of the queue settled data.mutation-erased", () => {
    const status = (state: MutationStatus["state"], erased = false) =>
      ({
        id: "m",
        state,
        ...(erased
          ? {
              error: new DataError(
                "data.mutation-erased",
                what`A model erasure`
              ),
            }
          : {}),
      }) as MutationStatus
    it("erased: queued at the last moment, it erases the key queue, itself too", () => {
      const { c, make, shown, moment } = setup()
      const a = make()
      const gone = make()
      moment(shown("synced"), { statuses: [[gone, status("queued")]] })
      gone.journal = false
      moment(shown("synced"), {
        statuses: [[gone, status("dropped", true)]],
      })
      expect(c.of(a)).toEqual({ kind: "erased", step: 1 })
      expect(c.of(gone)).toEqual({ kind: "erased", step: 1 })
    })
    // Виклик у польоті ядро осідає стертим пізніше за стирання: його
    // осідання не датує стирання черги, у яку вже стали нові виклики.
    it("kept: settled from flight, the erasure is not dated by it", () => {
      const { c, make, shown, moment } = setup()
      const gone = make()
      moment(shown("synced"), { statuses: [[gone, status("pending")]] })
      const a = make()
      gone.journal = false
      moment(shown("synced"), {
        statuses: [[gone, status("dropped", true)]],
      })
      expect(c.of(a)).toEqual({ kind: "kept" })
    })
  })

  it("erased: the first transition of the key's view into removed", () => {
    const { c, make, shown, moment } = setup()
    const a = make()
    moment(shown("synced"))
    expect(c.of(a)).toEqual({ kind: "kept" })
    moment(shown("removed"))
    expect(c.of(a)).toEqual({ kind: "erased", step: 1 })
  })

  it("kept: an answer «no row» while the view shows the row, and a removed episode with no answer", () => {
    const { c, make, shown, moment, noRow } = setup()
    const a = make()
    moment(shown("synced"), { answers: [noRow] })
    moment(shown("removed"))
    const b = make()
    moment(shown("removed"))
    expect(c.of(a)).toEqual({ kind: "erased", step: 1 })
    expect(c.of(b)).toEqual({ kind: "kept" })
  })

  it("unknown Н-1: a repeated answer «no row» in a removed episode", () => {
    const { c, make, shown, moment, noRow } = setup()
    moment(shown("removed"), { answers: [noRow] })
    const b = make()
    moment(shown("removed"), { answers: [noRow] })
    expect(c.of(b)).toEqual({ kind: "unknown", cause: "Н-1", step: 1 })
  })

  it("unknown Н-2: a list answer of several keys without the key", () => {
    const { c, make, shown, moment } = setup()
    const a = make()
    moment(shown("synced"), { answers: [{ asked: [K, "k2"], found: ["k2"] }] })
    const b = make()
    moment(shown("synced"), { answers: [{ asked: [K, "k2"], found: [K] }] })
    expect(c.of(a)).toEqual({ kind: "unknown", cause: "Н-2", step: 0 })
    expect(c.of(b)).toEqual({ kind: "kept" })
  })

  it("unknown Н-3: an answer «no row» for a key no view shows", () => {
    const { c, make, moment, noRow } = setup()
    const a = make()
    moment(undefined, { answers: [noRow] })
    expect(c.of(a)).toEqual({ kind: "unknown", cause: "Н-3", step: 0 })
  })

  // Рядок видалено, доки його не показував жоден вигляд: показ переходу не
  // датує, тож правку, зроблену після видалення, він не стирає.
  it.each<{ by: string; before: ("synced" | undefined)[] }>([
    { by: "shown, then hidden from the views", before: ["synced", undefined] },
    { by: "never shown", before: [undefined] },
  ])(
    "unknown Н-3: a row first shown removed was not shown the moment before: $by",
    ({ before }) => {
      const { c, make, shown, moment } = setup()
      for (const state of before)
        moment(state === undefined ? undefined : shown(state))
      const step = before.length
      const a = make()
      moment(shown("removed"))
      expect(c.of(a)).toEqual({ kind: "unknown", cause: "Н-3", step })
      // Далі епізод уже показано: новий виклик він не чіпає.
      const b = make()
      moment(shown("removed"))
      expect(c.of(b)).toEqual({ kind: "kept" })
    }
  )

  it("sticky: an unknown stays unknown after an exact cause, an erasure keeps its step", () => {
    const { c, make, shown, moment, noRow } = setup()
    const a = make()
    moment(undefined, { answers: [noRow] })
    c.purge(K)
    expect(c.of(a)).toEqual({ kind: "unknown", cause: "Н-3", step: 0 })
    const b = make()
    moment(shown("synced"))
    moment(shown("removed"))
    moment(shown("removed"), { answers: [noRow] })
    expect(c.of(b)).toEqual({ kind: "erased", step: 2 })
  })

  // Н-5 вузький: пара стирає лише черги, чий ключ міг мати її скоуп від
  // виклику; ключ, що від старту мав лише інший скоуп, лишається «не стерто».
  it("unknown Н-5: a pair purge only for a key that could have had its scope since the call", () => {
    const { c, make } = setup()
    // Мить перед викликами й мить після: скоупи ключів на фейку.
    const scoped = () =>
      c.observe({
        statuses: new Map(),
        rows: new Map(),
        answers: [],
        readsInFlight: false,
        scopes: new Map<Key, (string | undefined)[]>([
          [K, ["s1"]],
          ["k2", ["s2"]],
          ["k3", [undefined]],
        ]),
      })
    scoped()
    const a = make()
    const b = make("k2")
    const d = make("k3")
    scoped()
    c.purgeScope("s2")
    expect(c.of(a)).toEqual({ kind: "kept" })
    expect(c.of(b)).toEqual({ kind: "unknown", cause: "Н-5", step: 0 })
    expect(c.of(d)).toEqual({ kind: "unknown", cause: "Н-5", step: 0 })
  })

  // Одиниця стирання — черга ключа, як у ядрі (`eraseScope`): переїзд рядка
  // дає двом викликам ключа різні скоупи, а стирає їх пара одного.
  it("unknown Н-5: a pair purge takes the whole queue of the key, by the scope of one call of it", () => {
    const { c, make } = setup()
    const scoped = (scope: string) =>
      c.observe({
        statuses: new Map(),
        rows: new Map(),
        answers: [],
        readsInFlight: false,
        scopes: new Map([
          [K, [scope]],
          ["k2", ["s2"]],
        ]),
      })
    scoped("s1")
    const moved = make()
    scoped("s2")
    const later = make()
    const other = make("k2")
    scoped("s2")
    c.purgeScope("s1")
    const unknown = { kind: "unknown", cause: "Н-5", step: 0 }
    expect([moved, later, other].map(c.of)).toEqual([
      unknown,
      unknown,
      { kind: "kept" },
    ])
  })

  it("kept: a removed row shown again after no view showed it is the same episode", () => {
    const { c, make, shown, moment } = setup()
    moment(shown("removed"))
    const a = make()
    moment(undefined)
    moment(shown("removed"))
    expect(c.of(a)).toEqual({ kind: "kept" })
  })

  // Відсутність прочитано до виклику, а застосовано після: ядро стирає в мить
  // застосування, і публічно її не видно, доки фейк тримає ще одне читання.
  it("unknown Н-1: a call made while an absence read before it may not be applied yet", () => {
    const { c, make, shown, moment, noRow } = setup()
    /** The absences answered at the moment the row goes `removed`, then a call. */
    const during = (absences: number, readsInFlight = true) => {
      moment(shown("synced"))
      moment(shown("removed"), {
        answers: Array.from({ length: absences }, () => noRow),
        readsInFlight,
      })
      const a = make()
      moment(shown("removed"), { readsInFlight })
      return c.of(a)
    }
    // Перехід у `removed` — застосування одної відсутності; друга ще чекає.
    expect(during(2)).toEqual({ kind: "unknown", cause: "Н-1", step: 2 })
    expect(during(2, false)).toEqual({ kind: "kept" })
    expect(during(1)).toEqual({ kind: "kept" })
  })

  describe("the queue erased with a slot that left the store (Ж1–Ж4)", () => {
    const TASK_ID = key(1)
    /** One card read answered «no row» in each epoch; the slot leaves with the last. */
    const erasedBy = async (
      epochs: string[],
      leaves: "before" | "with" | "never" = "with"
    ) => {
      const fake = createFakeSource({ objects: OBJECTS, mode: "manual" })
      const slots = new Map<Key, { removed?: unknown }>([[TASK_ID, {}]])
      const events: string[] = []
      const erasures = queueErasures({
        fake,
        slots: () => slots,
        queues: {
          eraseKeys: (keys) => events.push(...[...keys].map(() => "erased")),
          eraseScope: () => events.push("scope"),
          mayErase: () => events.push("by the core's journal"),
          removedSlot: () => events.push("removed"),
        },
      })
      const send = () => {
        const part = readPartToWire(fake.index, {
          type: "query",
          query: { object: { kind: "Catalog", name: "Task" }, id: TASK_ID },
        })
        if (!part.ok) throw new Error("fixture: query does not map")
        return fake.server.read([part.value])
      }
      // Читання без відповіді попереду журналу не ховає пізніших.
      void send()
      erasures.check()
      for (const [i, epoch] of epochs.entries()) {
        fake.epoch = epoch
        const answer = send()
        if (leaves === "before") slots.delete(TASK_ID)
        fake.take(1).answer()
        await answer
        if (i < epochs.length - 1) erasures.check()
      }
      if (leaves === "with") slots.delete(TASK_ID)
      erasures.check()
      return events
    }
    it.each<{ by: string; epochs: string[]; events: string[] }>([
      { by: "no answer", epochs: [], events: [] },
      { by: "an answer «no row»", epochs: ["a"], events: ["erased"] },
      {
        by: "the first answer of a new epoch",
        epochs: ["a", "b"],
        events: ["erased"],
      },
      {
        by: "an answer of an abandoned epoch",
        epochs: ["a", "b", "a"],
        events: ["by the core's journal"],
      },
    ])("$by: $events", async ({ epochs, events }) => {
      expect(await erasedBy(epochs)).toEqual(events)
    })
    // Вигляд відпущено до відповіді: слота вона вже не застала.
    it("a slot gone before the answer «no row» is not erased by it", async () => {
      expect(await erasedBy(["a"], "before")).toEqual([])
    })
    it("a slot that stays is not erased by an answer of an abandoned epoch", async () => {
      expect(await erasedBy(["a", "b", "a"], "never")).toEqual([])
    })
  })

  describe("the re-read holds the key: held, free, unknown Н-4", () => {
    const card = (key: Key) =>
      ({ query: { object: {}, id: key } }) as unknown as FakeReadLog
    const fake = (pending: FakeReadLog[], log: FakeReadLog[], inFlight = 0) =>
      ({
        pending: pending.map((l) => ({ query: l.query, log: l })),
        log,
        inFlight,
      }) as unknown as Pick<FakeSource, "pending" | "log" | "inFlight">
    const full = DEFAULT_CORE_LIMITS.readParallel
    /** Refused at log index `from`, clock 1000; judged at `now`. */
    const held = (
      f: Pick<FakeSource, "pending" | "log" | "inFlight">,
      from: number,
      now = 1000
    ) => keyReadHeld(f, K, { from, at: 1000 }, now)
    it("held: the fake holds a read of the key received since the refusal", () => {
      const read = card(K)
      expect(held(fake([read], [read]), 0)).toEqual({ kind: "held" })
      expect(held(fake([read], [read]), 1)).toEqual({ kind: "free" })
    })
    it("unknown Н-4: the limiter is full and no read of exactly the key reached the fake", () => {
      expect(held(fake([], [], full), 0)).toEqual({
        kind: "unknown",
        cause: "Н-4",
      })
      expect(held(fake([], [card(K)], full), 0)).toEqual({
        kind: "free",
      })
      expect(held(fake([], [], full - 1), 0)).toEqual({
        kind: "free",
      })
    })
    // Ядро звільняє ключ за `REREAD_TIMEOUT_MS` від відмови, хоч читання ще
    // тримає фейк чи обмежувач.
    it("free once the re-read's deadline passed, held or Н-4 before it", () => {
      const read = card(K)
      // Строк — літерал: `REREAD_TIMEOUT_MS` ядра = 5 с.
      const deadline = 1000 + 5_000
      expect(held(fake([read], [read]), 0, deadline - 1)).toEqual({
        kind: "held",
      })
      expect(held(fake([read], [read]), 0, deadline)).toEqual({ kind: "free" })
      expect(held(fake([], [], full), 0, deadline)).toEqual({ kind: "free" })
    })
  })
})

describe("journal judges on an unknown fact: not judged, counted, never excused", () => {
  const unknownErased: Erasure = { kind: "unknown", cause: "Н-1", step: 0 }

  it("the action table does not judge a refusal whose erasure is unknown", () => {
    const c = call({
      seq: 0,
      values: { title: "b" },
      base: { title: "a" },
      status: { state: "failed", cancel: noop },
      erased: unknownErased,
    })
    const run = (v: Verdict) => judgeActions([c], () => undefined, v)
    expect(failures(run)).toEqual([])
    expect(unknowns(run)).toEqual(["Н-1"])
  })

  // «Повторити» над ключем без вигляду (Н-3): дія не судиться, але не
  // мовчки — судження «невідомо»; решту дій клітинки судять вимогливо.
  it("the action table counts retry over a key no view shows as unknown (Н-3)", () => {
    const c = call({
      seq: 0,
      values: { title: "b" },
      base: { title: "a" },
      status: { state: "failed", retry: () => undefined, cancel: noop },
    })
    const run = (v: Verdict) => judgeActions([c], () => undefined, v)
    expect(failures(run)).toEqual([])
    expect(unknowns(run)).toEqual(["Н-3"])
    // `cancel`, `dismiss` і `overwrite` (останнє — «не доказ») судяться далі.
    expect(judged(run).filter((j) => j.pass === true)).toHaveLength(3)
  })

  it("ЗП-3 excuses only a known busy key: Н-4 is counted, not excused", () => {
    const f = call({ seq: 0, values: { title: "b" }, base: { title: "a" } })
    const held: KeyHold = { kind: "unknown", cause: "Н-4" }
    const full = call({
      seq: 1,
      values: { title: "c" },
      base: { title: "b" },
      full: true,
      busyAt: held,
      before: [[f, "failed", true]],
    })
    expect(unknowns((v) => judgeFull(full, v))).toEqual(["Н-4"])
    // Без бази: покрита правка з базою виходить на будь-якому ключі.
    const older = call({
      seq: 0,
      values: { title: "b" },
      status: { state: "failed", cancel: noop },
    })
    const covering = call({
      seq: 1,
      values: { title: "c" },
      base: { title: "b" },
      busyAt: held,
      before: [[older, "failed", true]],
    })
    expect(unknowns((v) => judgeCovered([older, covering], v))).toEqual(["Н-4"])
  })

  it("the bound by the refusal: refusals only unknown over those judged demanding are named", () => {
    const [a, b, c, d] = [{}, {}, {}, {}]
    const units = () => emptyUnits(JUDGES)
    const ok = units()
    // Відмова, суджена вимогливо хоч раз, не рахується «лише невідомою».
    ok["І-поле"].demanding.add(a)
    ok["І-поле"].unknown.add(a).add(b)
    expect(unknownOverBound(ok)).toEqual([])
    const over = units()
    over["І-поле"].demanding.add(a)
    over["І-поле"].unknown.add(b).add(c)
    expect(unknownOverBound(over)).toEqual([
      "І-поле: 2 refusals only unknown over 1 judged demanding",
    ])
    over["таблиця дій"].unknown.add(d)
    expect(unknownOverBound(over, ["І-поле"])).toEqual([
      "таблиця дій: 1 refusals only unknown over 0 judged demanding",
    ])
  })
})
