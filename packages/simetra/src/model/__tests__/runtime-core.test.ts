import { describe, expect, it } from "vitest"
import { NUMBERING_ERRORS, isTextEncodedType } from "../runtime"
import { NUMBER_PREFIX_SETTING } from "../schemas"

describe("isTextEncodedType", () => {
  it.each(["bigint", "numeric(12,2)", "numeric", "numeric[]", "bigint[]"])(
    "encodes %s as text",
    (type) => {
      expect(isTextEncodedType(type)).toBe(true)
    }
  )

  it.each(["integer", "text", "numeric_x", "smallint", "jsonb"])(
    "keeps %s native",
    (type) => {
      expect(isTextEncodedType(type)).toBe(false)
    }
  )
})

describe("numbering reasons", () => {
  // Літерали — контракт між тригером нумерації (T1) і мапінгом помилок (T3).
  it("pins the trigger message, the reason and the setting name", () => {
    expect(NUMBERING_ERRORS).toEqual({
      errcode: "22023",
      overflow: { message: "numbering.overflow", reason: "number-overflow" },
      prefix: { message: "numbering.prefix", reason: "number-prefix" },
    })
    expect(NUMBER_PREFIX_SETTING).toBe("simetra.number_prefix")
  })
})
