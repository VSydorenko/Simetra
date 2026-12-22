import { expect } from "vitest"

/**
 * Коду помилки людина не бачить (UI-3а, §5.13): поза `data-*` атрибутами в HTML
 * його немає.
 */
export function expectNoRawCode(html: string): void {
  expect(html.replace(/ data-[a-z-]+="[^"]*"/g, "")).not.toMatch(
    /\b(command|data|invitation|principal)\.[a-z]/
  )
}
