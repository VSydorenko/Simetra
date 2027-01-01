import { diagnostic } from "simetra/compiler"
import {
  LOST_RULES_HEADER,
  removalItems,
  type GroupRules,
  type LostRule,
  type PermissionItem,
} from "simetra/schema"
import { describe, expect, it } from "vitest"
import { formatDiagnostics, informationLines, renderPlan } from "../io/report"
import type { PlanData } from "../tools/apply-tools"

const call = (name: string, unit: string) =>
  diagnostic("sql.closed-function-call", "sql/app/calls.sql", "", {
    schema: "sets",
    name,
    function: `sets.${name}`,
    unit,
  })
const text = (calls: ReturnType<typeof call>[]) =>
  formatDiagnostics(calls, { dir: "metadata", format: "text" })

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

const lost = (table: string): LostRule => ({
  schema: "app",
  table,
  kind: "check",
  name: `${table}_check`,
  definition: "CHECK ((n > 0))",
  consequence: "ruleGone",
})

const groupRules = (rules: LostRule[], unclaimed = 0): GroupRules => ({
  lost: rules,
  summary: {
    replaced: [],
    unclaimed: Array.from({ length: unclaimed }, () => ({
      schema: "app",
      table: "goods",
      kind: "check",
      name: "k",
    })),
    inactive: [],
    outsideKeys: [],
    widened: [],
    removed: {
      indexes: 0,
      defaults: 0,
      comments: 0,
      publications: 0,
      replicaIdentities: 0,
      sequences: 0,
    },
    deferred: [],
    filled: [],
    rights: [],
  },
})

const plan = (items: PermissionItem[], rules?: GroupRules) =>
  renderPlan(
    {
      file: "plans/a.plan.json",
      planHash: "h",
      fromHash: null,
      toHash: "b",
      drift: null,
      promotion: null,
      steps: [],
      locks: [],
      implicitLocks: [],
      requiredPermissions: items.map((i) => i.token),
      permissionItems: items,
      plpgsqlCheck: "installed",
      rightsOrphans: {} as PlanData["rightsOrphans"],
      deferredColumns: [],
      hostCompatibility: { status: "compatible" },
      ...(rules === undefined ? {} : { groupRules: rules }),
    },
    "",
    { ok: true, written: true }
  ).split("\n")

describe("old rules of a moved group in the plan", () => {
  const foreign: PermissionItem = {
    token: "remove:app.aaa",
    summary: ["a removal of a promotion"],
  }

  it("prints the header once, before the first item of the group", () => {
    const rules = [lost("goods"), lost("rates")]
    const lines = plan([foreign, ...removalItems(rules)], groupRules(rules))
    const header = lines.indexOf(`  ${LOST_RULES_HEADER}`)
    expect(lines.filter((l) => l.includes(LOST_RULES_HEADER))).toHaveLength(1)
    expect(lines[header - 1]).toBe("    a removal of a promotion")
    expect(lines[header + 1]).toBe(
      "  remove:app.goods (needs allow: remove:app.goods)"
    )
    expect(lines.filter((l) => l.includes("rows that break"))).toHaveLength(2)
  })

  it("prints no header without lost rules, and the summary still prints", () => {
    const lines = plan([foreign], groupRules([], 1))
    expect(lines.join("\n")).not.toContain(LOST_RULES_HEADER)
    expect(lines).toContain("for information, no consent needed:")
    expect(lines).toContain("    app.goods: check k")
  })

  it("adds nothing to a plan without a group", () => {
    const text = plan([foreign]).join("\n")
    expect(text).not.toContain(LOST_RULES_HEADER)
    expect(text).not.toContain("for information")
  })

  it("has no heading of information without rows", () => {
    expect(informationLines([])).toEqual([])
    expect(informationLines(["x: 1"])).toEqual([
      "for information, no consent needed:",
      "  x: 1",
    ])
  })
})
