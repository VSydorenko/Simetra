// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, expect, it } from "vitest"
import { MessagesProvider } from "../../messages"
import { UnreadableText } from "../unreadable-text"

afterEach(cleanup)

it.each([
  [
    "uk",
    "format-unknown",
    "Цей документ збережено новішою версією застосунку. Оновіть сторінку.",
  ],
  [
    "uk",
    "damaged",
    "Документ пошкоджено: показати його не можна. Його можна перейменувати чи видалити.",
  ],
  [
    "en",
    "format-unknown",
    "A newer version of the app saved this document. Reload the page.",
  ],
  [
    "en",
    "damaged",
    "The document is damaged and cannot be shown. You can rename or delete it.",
  ],
] as const)("%s: %s", (locale, reason, text) => {
  const { container } = render(
    createElement(
      MessagesProvider,
      { locale },
      createElement(UnreadableText, { reason })
    )
  )
  expect(container.textContent).toBe(text)
})
