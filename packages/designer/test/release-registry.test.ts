import { describe, expect, it } from "vitest"
// Скрипти релізу лежать у корені репо, де немає vitest; їхні чисті функції
// тестуються тут, у пакеті з тестовим раннером
import {
  distTagFor,
  publishedState,
} from "../../../scripts/release/registry.mjs"
import {
  nextPrerelease,
  prereleaseBase,
} from "../../../scripts/release/prerelease.mjs"

describe("publishedState", () => {
  it.each([
    [{ code: 0, stdout: '"0.1.0"\n', stderr: "" }, "published"],
    // Пакет у реєстрі є, цієї версії — немає: npm view мовчить з кодом 0
    [{ code: 0, stdout: "", stderr: "" }, "absent"],
    // Пакета в реєстрі немає взагалі
    [{ code: 1, stdout: "", stderr: "npm error code E404\n" }, "absent"],
  ] as const)("%o → %s", (result, expected) => {
    expect(publishedState(result, "0.1.0")).toBe(expected)
  })

  it("throws on a registry error that is not 404", () => {
    expect(() =>
      publishedState(
        { code: 1, stdout: "", stderr: "npm error code ETIMEDOUT\n" },
        "0.1.0"
      )
    ).toThrow(/ETIMEDOUT/)
  })

  it("throws when the registry reports another version", () => {
    expect(() =>
      publishedState({ code: 0, stdout: '"0.0.9"\n', stderr: "" }, "0.1.0")
    ).toThrow()
  })
})

describe("distTagFor", () => {
  it.each([
    ["0.1.0", "latest"],
    ["1.0.0-rc.1", "next"],
  ])("%s → %s", (version, tag) => {
    expect(distTagFor(version)).toBe(tag)
  })
})

describe("prereleaseBase", () => {
  it.each([
    ["0.2.0", undefined, "0.3.0"],
    ["0.3.0-next.4", undefined, "0.3.0"],
    ["0.2.0", "1.0.0", "1.0.0"],
    ["0.2.0", "", "0.3.0"],
  ])("%s with %s → %s", (manifest, explicit, base) => {
    expect(prereleaseBase(manifest, explicit)).toBe(base)
  })

  it("rejects an explicit base that is not X.Y.Z", () => {
    expect(() => prereleaseBase("0.2.0", "1.0.0-rc.1")).toThrow(/X\.Y\.Z/)
  })
})

describe("nextPrerelease", () => {
  it("starts at 1 when nothing of the base is published", () => {
    expect(nextPrerelease("0.3.0", ["0.2.0", "0.2.1-next.7"])).toBe(
      "0.3.0-next.1"
    )
  })

  it("takes one above the highest published number, not the count", () => {
    expect(
      nextPrerelease("0.3.0", ["0.3.0-next.1", "0.3.0-next.9", "0.3.0-next.10"])
    ).toBe("0.3.0-next.11")
  })

  it("ignores other prerelease channels and malformed tails", () => {
    expect(
      nextPrerelease("0.3.0", ["0.3.0-rc.5", "0.3.0-next.x", "0.3.0-next.01"])
    ).toBe("0.3.0-next.1")
  })
})
