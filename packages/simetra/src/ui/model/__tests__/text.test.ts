import { describe, expect, it, vi } from "vitest"
import { en, resolveText, resolveTitle, uk } from "simetra/ui/model"

describe("resolveText", () => {
  it("translate застосунку старший за каталог і дістає params", () => {
    const translate = vi.fn(() => "Over the limit")
    expect(
      resolveText(
        "outcome.rejected",
        { locale: "uk", translate },
        { code: "command.rejected", reason: "credit" }
      )
    ).toBe("Over the limit")
    expect(translate).toHaveBeenCalledWith("outcome.rejected", {
      code: "command.rejected",
      reason: "credit",
    })
  })

  it.each([
    ["undefined", () => undefined],
    ["рівна ключу", (key: string) => key],
  ])("відповідь translate %s — тексту немає", (_name, translate) => {
    expect(resolveText("action.save", { locale: "uk", translate })).toBe(
      uk["action.save"]
    )
  })

  it.each([
    [
      "en",
      "2,000 records are shown, which is the limit. Narrow the filter.",
      "2,000",
    ],
    [
      "uk",
      "Показано 2\u00a0000 записів — це межа, звузьте відбір",
      "2\u00a0000",
    ],
  ])(
    "текст платформи (%s) дістає params на місце {назви}",
    (locale, text, count) => {
      expect(resolveText("result.atLimit", { locale }, { count })).toBe(text)
    }
  )

  it("без параметра місце лишається, а не стає порожнім", () => {
    expect(
      resolveText("result.atLimit", { locale: "en" }, { constructor: "x" })
    ).toContain("{count}")
  })

  it.each(["de", "constructor"])("мова %s без каталогу — en", (locale) => {
    expect(resolveText("action.save", { locale })).toBe(en["action.save"])
  })
})

describe("resolveTitle", () => {
  const KEY = "catalog.Catalog.Client.country"
  const title = { uk: "Країна", en: "Country" }

  it("translate старший за title", () => {
    const translate = vi.fn(() => "Land")
    expect(
      resolveTitle(KEY, title, "country", { locale: "uk", translate })
    ).toBe("Land")
    expect(translate).toHaveBeenCalledWith(KEY, undefined)
  })

  it.each([
    ["undefined", () => undefined],
    ["рівна ключу", (key: string) => key],
  ])("відповідь translate %s — title мовою інтерфейсу", (_name, translate) => {
    expect(
      resolveTitle(KEY, title, "country", { locale: "uk", translate })
    ).toBe("Країна")
  })

  it("без title мовою інтерфейсу — title.en", () => {
    for (const locale of ["de", "constructor"])
      expect(resolveTitle(KEY, title, "country", { locale })).toBe("Country")
    expect(
      resolveTitle(KEY, { en: "Country" }, "country", { locale: "uk" })
    ).toBe("Country")
  })

  it("без title мовою інтерфейсу й без title.en — логічне ім'я", () => {
    expect(
      resolveTitle(KEY, { uk: "Країна" }, "country", { locale: "de" })
    ).toBe("country")
    expect(resolveTitle(KEY, undefined, "country", { locale: "uk" })).toBe(
      "country"
    )
  })
})
