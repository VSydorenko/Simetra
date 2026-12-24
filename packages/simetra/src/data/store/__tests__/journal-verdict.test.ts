import { describe, expect, it } from "vitest"
import type { Tri, Unknown } from "./journal-facts"
import type { JournalException, Proof } from "./journal-invariants"
import { verdictOf, type Counted, type Fired } from "./journal-verdict"

/*
 * Конвеєр суду оракула журналу (спека #810 §5.8) на ручних судженнях: по тесту на
 * кожну гілку union. Перевіряється те, що отримало сховище адаптера, — саме
 * це рахують лічильники обох раннерів.
 */

const S = {}

const judge = (
  proof: Proof,
  pass: Tri,
  path?: () => JournalException | Unknown | undefined
) => {
  const counted: Counted[] = []
  const fired: Fired[] = []
  const violations: string[] = []
  verdictOf({
    count: (j) => counted.push(j),
    fired: (j) => fired.push(j),
    violation: (m) => violations.push(m),
  })("таблиця дій", [S], proof, pass, () => "why", path)
  return { counted, fired, violations }
}

const NOTHING = { counted: [], fired: [], violations: [] }

describe("the one pipeline of the journal judges", () => {
  it("a judgement without proof reaches no counter, passed, excused or unknown", () => {
    expect(judge("no proof", true)).toEqual(NOTHING)
    expect(judge("no proof", false, () => "ЗП-4")).toEqual(NOTHING)
    expect(judge("no proof", false, () => ({ unknown: "Н-1" }))).toEqual(
      NOTHING
    )
    expect(judge("no proof", { unknown: "Н-3" })).toEqual(NOTHING)
  })

  it("a judgement without proof that fails unexcused is a violation", () => {
    expect(judge("no proof", false)).toEqual({
      ...NOTHING,
      violations: ["таблиця дій: why"],
    })
  })

  it("an unknown fact is counted by its cause, never excused", () => {
    const unknown = {
      judge: "таблиця дій",
      subjects: [S],
      kind: "unknown",
      cause: "Н-2",
    }
    expect(judge("proof", { unknown: "Н-2" })).toEqual({
      ...NOTHING,
      counted: [unknown],
    })
    expect(judge("proof", false, () => ({ unknown: "Н-2" }))).toEqual({
      ...NOTHING,
      counted: [unknown],
    })
  })

  it("an excused failure reaches only the exceptions fired", () => {
    expect(judge({ cell: "update erased" }, false, () => "ЗП-4")).toEqual({
      ...NOTHING,
      fired: [
        {
          judge: "таблиця дій",
          subjects: [S],
          kind: "excused",
          label: "ЗП-4",
        },
      ],
    })
  })

  it("a passed judgement is counted demanding, with its cell", () => {
    expect(judge({ cell: "update erased" }, true)).toEqual({
      ...NOTHING,
      counted: [
        {
          judge: "таблиця дій",
          subjects: [S],
          kind: "demanding",
          cell: "update erased",
        },
      ],
    })
    expect(judge("proof", true).counted).toEqual([
      {
        judge: "таблиця дій",
        subjects: [S],
        kind: "demanding",
        cell: undefined,
      },
    ])
  })

  it("an unexcused failure is a violation, counted by nothing", () => {
    expect(judge("proof", false)).toEqual({
      ...NOTHING,
      violations: ["таблиця дій: why"],
    })
    expect(judge("proof", false, () => undefined)).toEqual({
      ...NOTHING,
      violations: ["таблиця дій: why"],
    })
  })

  it("the path is read only on a failure", () => {
    const path = () => {
      throw new Error("the path of a passed judgement was read")
    }
    expect(judge("proof", true, path).counted).toHaveLength(1)
    expect(judge("proof", { unknown: "Н-1" }, path).counted).toHaveLength(1)
  })
})
