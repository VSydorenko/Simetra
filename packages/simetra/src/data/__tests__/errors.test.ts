import { describe, expect, it } from "vitest"
import { DATA_ERROR_TEXT, DataError, type DataErrorCode } from "../errors"

const CODES = Object.keys(DATA_ERROR_TEXT) as DataErrorCode[]

/*
 * Форма тексту (спека §5.6): одна властивість над усіма кодами таблиці.
 * Повноту таблиці ґарантує компілятор (`Record<DataErrorCode, …>`), тож тут
 * лише те, що кожен рядок несе правило, виправлення й код.
 */
describe("DataError", () => {
  it("is an Error with its code and name", () => {
    const error = new DataError("data.views-limit", "A form is refused")
    expect(error).toBeInstanceOf(Error)
    expect(error.code).toBe("data.views-limit")
    expect(error.name).toBe("DataError")
  })

  it.each(CODES)(
    "%s: the message holds what, the rule, the fix and the code in this order",
    (code) => {
      const what = `What is wrong at the call site of ${code}`
      const { rule, fix } = DATA_ERROR_TEXT[code]
      expect(rule.length).toBeGreaterThan(0)
      expect(fix.length).toBeGreaterThan(0)
      expect(new DataError(code, what).message).toBe(
        `${what}. ${rule} ${fix} (${code})`
      )
    }
  )
})
