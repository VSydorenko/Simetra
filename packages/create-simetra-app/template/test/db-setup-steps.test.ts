import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { runNodeEntry } from "../scripts/db-setup-steps.mjs"

const MIB = 1024 * 1024

let dir = ""
const script = (name: string, body: string) => {
  const file = join(dir, name)
  writeFileSync(file, body)
  return file
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "run-simetra-"))
})
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe("runNodeEntry (the process behind runSimetra)", () => {
  it("returns the whole stdout of a child that prints more than the default maxBuffer", async () => {
    const file = script(
      "big.mjs",
      `const line = "x".repeat(1023) + "\\n"
for (let i = 0; i < 2 * 1024; i++) process.stdout.write(line)
process.stdout.write("END")`
    )
    const out = (await runNodeEntry(file, ["plan"], "postgres://x")) as string
    expect(out.length).toBe(2 * MIB + 3)
    expect(out.endsWith("END")).toBe(true)
  })

  it("passes the DSN through SIMETRA_DATABASE_URL, not argv", async () => {
    const file = script(
      "env.mjs",
      `process.stdout.write(process.env.SIMETRA_DATABASE_URL + "|" + process.argv.slice(2).join(","))`
    )
    await expect(
      runNodeEntry(file, ["plan", "a"], "postgres://dsn")
    ).resolves.toBe("postgres://dsn|plan,a")
  })

  it("names the command, the exit code and the stderr tail on a non-zero exit", async () => {
    const file = script(
      "fail.mjs",
      `process.stderr.write("noise ".repeat(1000) + "THE-CAUSE")
process.exit(3)`
    )
    const error = await runNodeEntry(file, ["apply"], "postgres://x").then(
      () => undefined,
      (e: unknown) => e as Error
    )
    expect(error?.message).toContain("simetra apply failed")
    expect(error?.message).toContain("exit code 3")
    expect(error?.message).toContain("THE-CAUSE")
    expect(error?.message).toContain("template.simetra-failed")
    // хвіст, а не весь stderr
    expect(error?.message.length).toBeLessThan(5500)
  })

  it("carries the cause the child prints to stdout when stderr is empty", async () => {
    const file = script(
      "fail-stdout.mjs",
      `process.stdout.write('{"ok":false,"code":"file.invalid-json"}')
process.exit(1)`
    )
    const error = await runNodeEntry(file, ["plan"], "postgres://x").then(
      () => undefined,
      (e: unknown) => e as Error
    )
    expect(error?.message).toContain("exit code 1")
    expect(error?.message).toContain("file.invalid-json")
  })

  it("names the signal when the child is killed", async () => {
    const file = script("kill.mjs", `process.kill(process.pid, "SIGKILL")`)
    await expect(runNodeEntry(file, ["roles"], "postgres://x")).rejects.toThrow(
      /simetra roles failed: signal SIGKILL/
    )
  })
})
