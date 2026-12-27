import { describe, expect, it } from "vitest"
import { parseNumber, valueText, type ValueAttribute } from "simetra/ui/model"

const NBSP = "\u00a0"
const NUMERIC = { type: "Numeric", scale: 2 } as const
const STATUS: ValueAttribute = {
  type: "Ref",
  enumValues: [
    { name: "Open", label: "open", title: { uk: "Відкрито", en: "Opened" } },
    { name: "Held", label: "held", title: { en: "On hold" } },
    { name: "Closed", label: "closed" },
  ],
}

const text = (attribute: ValueAttribute, value: unknown, locale: string) =>
  valueText(attribute, value, { locale, timezone: "Europe/Kyiv" })

describe("valueText", () => {
  it.each<[string, ValueAttribute, unknown, string, string]>([
    ["розряди", NUMERIC, "75000.00", `75${NBSP}000,00`, "75,000.00"],
    [
      "понад точність number",
      { type: "Numeric", scale: 9 },
      "-12345678901234567890.123456789",
      `-12${NBSP}345${NBSP}678${NBSP}901${NBSP}234${NBSP}567${NBSP}890,123456789`,
      "-12,345,678,901,234,567,890.123456789",
    ],
    ["дріб доповнено", NUMERIC, "5", "5,00", "5.00"],
    ["зайвий дріб не обрізано", NUMERIC, "5.125", "5,125", "5.125"],
    ["три цифри", { type: "Integer" }, 999, "999", "999"],
    ["ціле", { type: "Integer" }, 2026, `2${NBSP}026`, "2,026"],
    [
      "код і номер — цифри як є",
      { type: "BigInt", identifier: true },
      "1234567890",
      "1234567890",
      "1234567890",
    ],
    ["не число — як є", NUMERIC, "12 грн", "12 грн", "12 грн"],
    ["дата", { type: "Date" }, "2026-12-25", "25.12.2026", "2026-12-25"],
    [
      "дата з часом у поясі проєкту",
      { type: "DateTime" },
      "2026-12-31T22:30:00Z",
      "01.01.2027 00:30",
      "2027-01-01 00:30",
    ],
    [
      "день без часу, який поставить сервер",
      { type: "DateTime" },
      "2026-12-25",
      "25.12.2026",
      "2026-12-25",
    ],
    ["так", { type: "Boolean" }, true, "Так", "Yes"],
    ["перелік: назва мовою", STATUS, "Open", "Відкрито", "Opened"],
    ["перелік: лише en", STATUS, "Held", "On hold", "On hold"],
    ["перелік: без назви — ім'я", STATUS, "Closed", "Closed", "Closed"],
  ])("%s", (_, attribute, value, uk, en) => {
    expect(text(attribute, value, "uk")).toEqual({ type: "text", text: uk })
    expect(text(attribute, value, "en")).toEqual({ type: "text", text: en })
    // Мова без власного формату читає `en`, як і тексти платформи.
    if (attribute !== STATUS)
      expect(text(attribute, value, "pl")).toEqual({ type: "text", text: en })
  })

  it("порожнє, невідоме й ключ цілі названо окремо від тексту", () => {
    expect(text({ type: "String" }, null, "uk")).toEqual({ type: "empty" })
    expect(text({ type: "Ref" }, "k", "uk")).toEqual({
      type: "object",
      key: "k",
    })
    expect(
      valueText(STATUS, null, { locale: "uk", timezone: "UTC", unknown: true })
    ).toEqual({ type: "unknown" })
  })
})

describe("parseNumber", () => {
  it.each(["75000.00", "-1234567.5", "0.05", "12345678901234567890.12"])(
    "%s: показане поле читає назад у те саме значення",
    (value) => {
      for (const locale of ["uk", "en"]) {
        const shown = text({ type: "Numeric" }, value, locale)
        expect(
          shown.type === "text" && parseNumber(shown.text, { locale })
        ).toBe(value)
      }
    }
  )

  it.each<[string, string, string | undefined]>([
    ["uk", "1 234,5", "1234.5"],
    ["uk", "1234.5", "1234.5"],
    ["uk", "1 23", undefined],
    ["en", "1,234", "1234"],
    // Не 15 і не 1234,5: число не здогадується.
    ["en", "1,5", undefined],
    ["en", "0,125", undefined],
    ["en", "-0,125", undefined],
    ["uk", "0 125", undefined],
    ["en", "1,23,456", undefined],
    ["en", "1e3", undefined],
  ])("%s «%s» → %s", (locale, typed, value) => {
    expect(parseNumber(typed, { locale })).toBe(value)
  })
})
