import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { CENTRIFUGO_IMAGE } from "../testing/centrifugo-image"

// Пін стенда сигналів вбудовано в збірку сталою; єдине місце піну монорепо —
// файл, який читають стенди demo, e2e і DB-тестів
describe("CENTRIFUGO_IMAGE", () => {
  it("equals the pin in docker/centrifugo-image.txt", () => {
    const pin = readFileSync(
      resolve(__dirname, "../../../../docker/centrifugo-image.txt"),
      "utf8"
    ).trim()
    expect(CENTRIFUGO_IMAGE).toBe(pin)
  })
})
