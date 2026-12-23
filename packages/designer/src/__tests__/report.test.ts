import { diagnostic } from "simetra/compiler"
import { describe, expect, it } from "vitest"
import { formatDiagnostics } from "../io/report"

const call = (name: string, unit: string) =>
  diagnostic("sql.closed-function-call", "sql/app/calls.sql", "", {
    schema: "sets",
    name,
    function: `sets.${name}`,
    unit,
  })
const text = (calls: ReturnType<typeof call>[]) =>
  formatDiagnostics(calls, { dir: "metadata", locale: "en", format: "text" })

describe("summary of sql.closed-function-call", () => {
  it("counts the calls of each function after the full list", () => {
    const report = text([call("a", "v1"), call("b", "v1"), call("b", "v2")])
    expect(report.match(/ error sql\.closed-function-call /g)).toHaveLength(3)
    expect(report).toContain(
      [
        "sql.closed-function-call by function:",
        "  sets.b: 2 call(s)",
        "  sets.a: 1 call(s)",
        "3 error(s), 0 warning(s)",
      ].join("\n")
    )
  })

  it("adds nothing when no function repeats", () => {
    expect(text([call("a", "v1"), call("b", "v1")])).not.toContain(
      "by function"
    )
  })
})
