import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const REPO = fileURLToPath(new URL("../../..", import.meta.url))

// Р-Ж4-17: основу події (`schema: 1`) будує лише T3. Виробник поза T3 бере
// `diagnosticEventBase`; друга копія основи розійшлася б із першою мовчки.
describe("the one base of a diagnostic event", () => {
  it("`schema: 1,` outside tests is only in call-scope.ts", () => {
    const out = execFileSync(
      "git",
      ["grep", "-ln", "schema: 1,", "--", "packages", ":!*test*"],
      { cwd: REPO, encoding: "utf8" }
    )
    expect(out.trim().split("\n")).toEqual([
      "packages/simetra/src/server/call-scope.ts",
    ])
  })
})
