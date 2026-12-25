import { describe, expect, it } from "vitest"
import { isUnknownValue } from "simetra/data"

describe("isUnknownValue", () => {
  // Імена з прототипу: реквізит може зватись і так, а успадковане — не прислане.
  it.each(["status", "constructor", "__proto__"])(
    "tells the three states of %s apart",
    (field) => {
      const row = (value: unknown) => Object.fromEntries([[field, value]])
      expect(isUnknownValue({}, field)).toBe(false)
      expect(isUnknownValue(row(null), field)).toBe(false)
      expect(isUnknownValue(row("Open"), field)).toBe(false)
      expect(isUnknownValue(row(undefined), field)).toBe(true)
    }
  )
})
