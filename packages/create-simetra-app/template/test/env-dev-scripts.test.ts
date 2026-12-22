import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import pkg from "../package.json"

const TEMPLATE = resolve(import.meta.dirname, "..")
const FLAG = "--env-file-if-exists=.env.dev"
const scripts: Record<string, string> = pkg.scripts

/** Argv of a script from package.json: `node <flag> <file> …`. */
function argvOf(name: string): string[] {
  const argv = scripts[name]?.split(" ") ?? []
  expect(argv[0], `${name} starts node`).toBe("node")
  return argv.slice(1)
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true })
})

/** Runs the `dev-user` script of package.json in a directory with the given `.env.dev`. */
function runDevUser(envFile: string | undefined) {
  const cwd = mkdtempSync(join(tmpdir(), "env-dev-"))
  dirs.push(cwd)
  if (envFile !== undefined) writeFileSync(join(cwd, ".env.dev"), envFile)
  // Скрипт — з теки шаблону, `.env.dev` — з поточної; решта оточення чиста
  const argv = argvOf("dev-user").map((arg) =>
    arg.startsWith("scripts/") ? join(TEMPLATE, arg) : arg
  )
  const env = { ...process.env }
  delete env.SIMETRA_AUTH_DATABASE_URL
  return spawnSync(process.execPath, argv, { cwd, env, encoding: "utf8" })
}

describe("scripts that read .env.dev", () => {
  it("dev-user takes the database from .env.dev and refuses a non-loopback host", () => {
    const run = runDevUser(
      "SIMETRA_AUTH_DATABASE_URL=postgresql://u:p@db.example.com:5432/app\n"
    )
    expect(run.status).toBe(1)
    expect(run.stderr).toContain("testing.not-local")
  })

  it("dev-user without .env.dev refuses with the variable not set", () => {
    const run = runDevUser(undefined)
    expect(run.status).toBe(1)
    expect(run.stderr).toContain("SIMETRA_AUTH_DATABASE_URL is not set")
  })

  it.each([
    ["dev", "node_modules/vite/bin/vite.js"],
    ["test:db", "node_modules/vitest/vitest.mjs"],
    ["dev-user", "scripts/dev-user.mjs"],
    ["seed", "scripts/seed.mjs"],
    ["accounts:import", "scripts/import-accounts.mjs"],
  ])("%s carries the flag and points at a file that exists", (name, file) => {
    const argv = argvOf(name)
    expect(argv[0]).toBe(FLAG)
    expect(argv[1]).toBe(file)
    expect(existsSync(join(TEMPLATE, file))).toBe(true)
  })
})
