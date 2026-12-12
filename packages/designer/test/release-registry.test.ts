import { describe, expect, it } from "vitest"
// Скрипти релізу лежать у корені репо, де немає vitest; їхні чисті функції
// тестуються тут, у пакеті з тестовим раннером
import {
  distTagFor,
  publishedState,
} from "../../../scripts/release/registry.mjs"
import {
  changesPackage,
  decidePrerelease,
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

describe("changesPackage", () => {
  it.each([
    ["packages/simetra/src/server/runtime.ts", true],
    ["packages/designer/skills/simetra-metadata/SKILL.md", false],
    ["packages/designer/package.json", true],
    ["packages/simetra/src/server/__tests__/runtime.test.ts", false],
    ["packages/designer/test/release-registry.test.ts", false],
    ["packages/simetra/test/db/access.db.test.ts", false],
    ["packages/create-simetra-app/template/src/app.ts", false],
    ["docs/architecture/release.md", false],
    [".github/workflows/ci.yml", false],
  ])("%s → %s", (path, expected) => {
    expect(changesPackage(path)).toBe(expected)
  })
})

describe("decidePrerelease", () => {
  const base = { releasePending: false, lastHead: "abc", changed: [] }

  it("skips when only documentation changed", () => {
    const d = decidePrerelease({ ...base, changed: ["docs/ROADMAP.md"] })
    expect(d.publish).toBe(false)
  })

  it("publishes when a package file changed and names it", () => {
    const d = decidePrerelease({
      ...base,
      changed: ["docs/a.md", "packages/simetra/src/model/index.ts"],
    })
    expect(d).toMatchObject({ publish: true })
    expect(d.reason).toContain("packages/simetra/src/model/index.ts")
  })

  it("publishes when the last next has no gitHead or it is unknown to git", () => {
    expect(decidePrerelease({ ...base, lastHead: undefined }).publish).toBe(
      true
    )
    expect(decidePrerelease({ ...base, changed: undefined }).publish).toBe(true)
  })

  it("skips while a stable release is pending, whatever changed", () => {
    const d = decidePrerelease({
      ...base,
      releasePending: true,
      changed: ["packages/simetra/src/model/index.ts"],
    })
    expect(d.publish).toBe(false)
  })
})
