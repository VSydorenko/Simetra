import { describe, expect, expectTypeOf, it } from "vitest"
import {
  DATA_ERROR_TEXT,
  DataError,
  count,
  ident,
  isDataCallerCode,
  namesOf,
  what,
  type DataCallerCode,
  type DataErrorCode,
  type DataStateCode,
} from "../errors"
import { WRITER_ACTIONS } from "../store/command-package"
import { STANDARD_ACTIONS } from "simetra/model"

const CODES = Object.keys(DATA_ERROR_TEXT) as DataErrorCode[]

/*
 * Форма тексту (спека §5.6): одна властивість над усіма кодами таблиці.
 * Повноту таблиці ґарантує компілятор: `DataErrorCode` — ключі самої таблиці,
 * тож код без рядка неможливий, а рядок без каналу не проходить `satisfies`.
 */
describe("DataError", () => {
  it("is an Error with its code and name", () => {
    const error = new DataError("data.views-limit", what`A form is refused`)
    expect(error).toBeInstanceOf(Error)
    expect(error.code).toBe("data.views-limit")
    expect(error.name).toBe("DataError")
  })

  it.each(CODES)(
    "%s: the message holds what, the rule, the fix and the code in this order",
    (code) => {
      const text = what`What is wrong at the call site of ${ident(code)}`
      const { rule, fix } = DATA_ERROR_TEXT[code]
      expect(rule.length).toBeGreaterThan(0)
      expect(fix.length).toBeGreaterThan(0)
      expect(new DataError(code, text).message).toBe(
        `${text}. ${rule} ${fix} (${code})`
      )
    }
  )
})

describe("namesOf", () => {
  const item = (name: string) => ({ name })

  it("lists the names, says (none) for an empty list and cuts a long one", () => {
    expect(namesOf([item("a"), item("b")])).toBe("a, b")
    expect(namesOf([])).toBe("(none)")
    const long = namesOf(Array.from({ length: 25 }, (_, i) => item(`n${i}`)))
    expect(long).toContain("n19")
    expect(long).not.toContain("n20")
    expect(long).toContain("… (25 in all)")
  })
})

describe("what", () => {
  it("joins the text with the identifiers and the counters", () => {
    expect(what`${ident("Catalog.Task")} holds ${count(3)} rows`).toBe(
      "Catalog.Task holds 3 rows"
    )
  })

  it("takes a nested what and no raw value", () => {
    const inner = what`inner ${ident("a")}`
    expect(what`outer ${inner}`).toBe("outer inner a")
    // Сирий рядок чи число — значення даних, а не ідентифікатор (Р-871-10).
    // @ts-expect-error a raw string is not an identifier
    expect(what`raw ${"value"}`).toBe("raw value")
    // @ts-expect-error a raw number is not a counter
    expect(what`raw ${5}`).toBe("raw 5")
    // @ts-expect-error a raw string is not a what
    new DataError("data.views-limit", "raw text")
  })
})

describe("the channel of a code", () => {
  it("the subtypes do not overlap and together are DataErrorCode", () => {
    expectTypeOf<DataStateCode & DataCallerCode>().toEqualTypeOf<never>()
    expectTypeOf<
      DataStateCode | DataCallerCode
    >().toEqualTypeOf<DataErrorCode>()
  })

  it("the state codes are those that settle into a state (Р-871-9)", () => {
    expectTypeOf<DataStateCode>().toEqualTypeOf<
      | "data.unsupported-predicate"
      | "data.full-too-large"
      | "data.journal-full"
      | "data.mutation-erased"
    >()
    expect(CODES.filter((c) => !isDataCallerCode(c)).sort()).toEqual([
      "data.full-too-large",
      "data.journal-full",
      "data.mutation-erased",
      "data.unsupported-predicate",
    ])
  })

  it.each(CODES)("%s: the guard reads the channel of its row", (code) => {
    expect(isDataCallerCode(code)).toBe(
      DATA_ERROR_TEXT[code].channel === "caller"
    )
  })
})

describe("data.perform-* fix lists the actions the writer performs (І-871-6)", () => {
  const performed = STANDARD_ACTIONS.filter(
    (a) => "performs" in WRITER_ACTIONS[a]
  )
  const listed = (fix: string): string[] => {
    const tail = fix.split("performs only ")[1]
    if (tail === undefined) throw new Error("the fix has no performs-only list")
    return tail
      .split(".")[0]!
      .split(/,\s*/)
      .map((w) => w.trim())
  }

  it.each([
    "data.perform-unknown-action",
    "data.perform-not-performable",
  ] as const)("%s", (code) => {
    expect(listed(DATA_ERROR_TEXT[code].fix).sort()).toEqual(
      [...performed].sort()
    )
  })
})
