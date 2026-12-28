// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, describe, expect, it } from "vitest"
import type { CommandError } from "simetra/model"
import { OBJECTS, TASK } from "../../data/store/__tests__/core-support"
import { testCatalog } from "../../data/store/testing/test-runtime"
import { CatalogProvider } from "../catalog"
import { MessagesProvider } from "../messages"
import { RefusalText } from "../refusal"

afterEach(cleanup)

const [kind, name] = TASK.split(".") as ["Catalog", string]
const refusal = (
  paths: readonly (string | undefined)[],
  over: Pick<CommandError, "problems" | "problemsTruncated"> = {}
): CommandError => ({
  code: "command.rejected",
  fate: "not_applied",
  reason: "fill.required",
  object: { kind, name },
  problems: paths.map((path) => ({
    code: "fill.required",
    ...(path === undefined ? {} : { path }),
  })),
  ...over,
})
const WORDS = { uk: "Вкажіть договір" }

function said(error: CommandError, catalog = true, locale = "uk") {
  const text = createElement(RefusalText, { error })
  return render(
    createElement(
      MessagesProvider,
      { locale },
      catalog
        ? createElement(
            CatalogProvider,
            { catalog: testCatalog(OBJECTS) },
            text
          )
        : text
    )
  ).container.textContent
}

describe("RefusalText поза карткою: перша причина й скільки ще", () => {
  it.each([
    ["поле", "title", "title: Заповніть це поле. Ще причин: 2."],
    [
      "клітинка",
      "lines.1.qty",
      "lines, рядок 2, qty: Заповніть це поле. Ще причин: 2.",
    ],
  ])("назва місця з каталогу під рукою: %s", (_, first, words) => {
    expect(said(refusal([first, "notes", undefined]))).toBe(words)
  })

  it("англійською число не ламає множини", () => {
    expect(said(refusal(["title", "notes"]), true, "en")).toBe(
      "title: Fill in this field. More reasons: 1."
    )
  })

  it("без каталогу й без місця «Заповніть це поле» не каже: чого — невідомо", () => {
    const common = "Ще причин: 1."
    for (const words of [
      said(refusal(["title", "notes"]), false),
      said(refusal([undefined, "notes"])),
    ]) {
      expect(words).toContain(common)
      expect(words).not.toContain("Заповніть")
    }
  })

  it("слова застосунку без крапки від лічильника відокремлено", () => {
    const problems = [
      { code: "contract", path: "title", message: WORDS },
      { code: "price" },
    ]
    expect(said(refusal([], { problems }))).toBe(
      "title: Вкажіть договір. Ще причин: 1."
    )
  })

  it("«обов'язкове» платформи і слова застосунку про те саме місце — одна причина, його словами", () => {
    const problems = [
      { code: "fill.required", path: "title" },
      { code: "contract", path: "title", message: WORDS },
    ]
    expect(said(refusal([], { problems }))).toBe("title: Вкажіть договір")
  })

  it("обрізаний перелік не видає прийнятого числа за справжнє", () => {
    const many = Array.from({ length: 100 }, () => undefined)
    expect(
      said(refusal(["title", ...many.slice(1)], { problemsTruncated: true }))
    ).toBe("title: Заповніть це поле. Ще причин: понад 99.")
  })

  it("одна причина, також з обрізаного переліку, — лише її слова: назву каже місце", () => {
    expect(said(refusal(["title"], { problemsTruncated: true }))).toBe(
      "Заповніть це поле."
    )
  })
})
