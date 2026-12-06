import { runtimeObjectSchema, type RuntimeObject } from "simetra/model"
import { describe, expect, it } from "vitest"
import { checkNumberPrefix } from "../number-prefix"
import { sample } from "./fixtures"

/** Об'єкт `sample` з реквізитом-номером `code` заданого типу. */
const numbered = (
  number: { type: "String" | "Integer" | "BigInt"; maxLength?: number } = {
    type: "String",
    maxLength: 9,
  }
): RuntimeObject =>
  runtimeObjectSchema.parse({
    ...sample,
    numbering: { attribute: "code" },
    attributes: sample.attributes.map((a) =>
      a.name === "code" ? { ...a, ...number } : a
    ),
  })

const REFUSED = { code: "command.invalid", reason: "number-prefix" }

describe("checkNumberPrefix", () => {
  it.each(["AB-", "INV/", "№", "Q1-", "ÄÖ-"])("accepts %s", (prefix) => {
    expect(checkNumberPrefix(numbered(), prefix)).toBeUndefined()
  })

  it("accepts an empty prefix everywhere", () => {
    expect(checkNumberPrefix(numbered(), "")).toBeUndefined()
    expect(checkNumberPrefix(numbered({ type: "Integer" }), "")).toBeUndefined()
  })

  it.each(["AB1", "7", "AB-0"])(
    "refuses %s: the last character is a digit",
    (prefix) => {
      expect(checkNumberPrefix(numbered(), prefix)).toEqual(REFUSED)
    }
  )

  it("refuses a prefix longer than the number, counting code points", () => {
    expect(checkNumberPrefix(numbered(), "ABCDEFGHI-")).toEqual(REFUSED)
    expect(checkNumberPrefix(numbered(), "ABCDEFGH-")).toBeUndefined()
    // дев'ять кодових точок у вісімнадцяти одиницях UTF-16
    expect(checkNumberPrefix(numbered(), "😀".repeat(8) + "-")).toBeUndefined()
  })

  it.each(["Integer", "BigInt"] as const)(
    "refuses any prefix of a numeric (%s) numerator",
    (type) => {
      expect(checkNumberPrefix(numbered({ type }), "AB-")).toEqual(REFUSED)
    }
  )

  it("has nothing to check for an object without numbering", () => {
    expect(checkNumberPrefix(sample, "AB-")).toBeUndefined()
  })
})
