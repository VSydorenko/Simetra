import type { ArgsDef } from "citty"
import { runCommand } from "citty"
import { afterEach, describe, expect, it, vi } from "vitest"
import { commandByName } from "../cli/command"
import { repeatedFlag, withoutRepeatedFlags } from "../cli/repeated-flags"

const ARGS: ArgsDef = {
  plan: { type: "positional" },
  allow: { type: "string" },
  "database-url-env": { type: "string" },
  format: { type: "enum", options: ["text", "json"] },
  yes: { type: "boolean" },
}

afterEach(() => vi.restoreAllMocks())

describe("repeated flags", () => {
  it.each([
    { name: "two = forms", argv: ["--allow=s1", "--allow=s2"], flag: "allow" },
    {
      name: "a mixed form",
      argv: ["--allow", "s1", "p.json", "--allow=s2"],
      flag: "allow",
    },
    {
      name: "the camelCase spelling",
      argv: ["--database-url-env=A", "--databaseUrlEnv=B"],
      flag: "database-url-env",
    },
    {
      name: "an enum",
      argv: ["--format=json", "--format=text"],
      flag: "format",
    },
  ])("refuses $name", ({ argv, flag }) => {
    expect(repeatedFlag(argv, ARGS)).toContain(
      `cli.flag-repeated: --${flag} is given more than once`
    )
  })

  it.each([
    { name: "one flag with a list", argv: ["p.json", "--allow=s1,s2"] },
    { name: "a repeated boolean", argv: ["--yes", "--yes"] },
    { name: "text after --", argv: ["--allow=s1", "--", "--allow=s2"] },
  ])("accepts $name", ({ argv }) => {
    expect(repeatedFlag(argv, ARGS)).toBeUndefined()
  })

  it("names the comma form only for a list and never quotes a value", () => {
    expect(repeatedFlag(["--allow=s1", "--allow=s2"], ARGS)).toContain(
      "--allow=<a>,<b>"
    )
    const url = "postgres://u:secret@h/d"
    const text = repeatedFlag(
      [`--database-url-env=${url}`, `--database-url-env=${url}`],
      ARGS
    )
    expect(text).toContain("Keep one --database-url-env")
    expect(text).not.toContain("secret")
  })

  it("the command exits with 2 before its own work", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true)
    const exitCode = process.exitCode
    try {
      // Плану немає: до читання файлу команда не доходить
      await runCommand(withoutRepeatedFlags(commandByName("apply")), {
        rawArgs: ["missing.plan.json", "--allow=s1", "--allow=s2"],
      })
      expect(process.exitCode).toBe(2)
    } finally {
      process.exitCode = exitCode
    }
    expect(stderr.mock.calls.map((c) => String(c[0]))).toEqual([
      expect.stringContaining("cli.flag-repeated"),
    ])
  })
})
