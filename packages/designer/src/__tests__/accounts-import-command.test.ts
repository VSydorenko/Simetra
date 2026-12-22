import { execFile } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  describeFailure,
  formatReport,
  runAccountsImport,
} from "../commands/accounts-import"

// Команда без бази: модуль `--auth` тесту дає екземпляр на пулі-заглушці.
// Запис через справжній Better Auth доводять `accounts-import.db.test.ts` і
// `import-accounts.db.test.ts` шаблону.

const exec = promisify(execFile)
const BIN = resolve(__dirname, "../../bin/simetra.mjs")
const ID = "0b7e2a14-5c3d-4e8f-9a6b-1c2d3e4f5a6b"
const EMAIL = "secret.person@example.test"
const DSN = "postgresql://simetra_auth:secret-pw@db.example.test:5433/app"
const ENV = { SIMETRA_DATABASE_URL: DSN }
const ROW = {
  id: ID,
  email: EMAIL,
  name: null,
  emailVerified: true,
  createdAt: null,
  deleted: false,
}

let dir = ""
const at = (name: string) => join(dir, name)

/** Події модуля `--auth` в порядку виклику. */
const calls = (): string[] =>
  ((globalThis as Record<string, unknown>).accountAuthCalls ??= []) as string[]

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "simetra-accounts-import-"))
  await writeFile(at("good.jsonl"), `${JSON.stringify(ROW)}\n`)
  await writeFile(
    at("bad.jsonl"),
    `${JSON.stringify({ ...ROW, extra: "secret-value" })}\n`
  )
  const module = (query: string) => `
const calls = globalThis.accountAuthCalls ??= []
export function openAccountAuth(databaseUrl) {
  calls.push("open " + databaseUrl)
  return {
    auth: {
      options: { database: { query: async (text) => { ${query} } } },
      get $context() { throw new Error("no write expected") },
    },
    close: async () => void calls.push("close"),
  }
}`
  // Обидва тригери є, обліковий запис рядка вже записаний
  await writeFile(
    at("auth.mjs"),
    module(`return { rows: text.includes("pg_trigger")
      ? [{ tgname: "simetra_provision_user" }, { tgname: "simetra_invalidate_user" }]
      : [{ id: "${ID}", email: "${EMAIL}" }] }`)
  )
  await writeFile(at("no-triggers.mjs"), module("return { rows: [] }"))
  await writeFile(
    at("throws.mjs"),
    'throw new Error("load cause\\nsecond line")'
  )
  await writeFile(at("empty.mjs"), "export const other = 1")
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function run(
  o: { file?: string; auth?: string },
  env: Record<string, string> = ENV
) {
  calls().length = 0
  const announced: string[] = []
  const result = await runAccountsImport(
    { file: o.file, auth: o.auth },
    env,
    (line) => {
      announced.push(line)
      calls().push("announce")
    }
  )
  const output = announced.join("") + result.stdout + result.stderr
  // Жоден шлях не друкує пароля, email чи значення рядка
  for (const secret of ["secret-pw", EMAIL, "secret-value"])
    expect(output).not.toContain(secret)
  expect(output).not.toMatch(/\n\s+at /)
  return { ...result, announced, calls: [...calls()] }
}

describe("simetra accounts-import", () => {
  it("names the target, imports, prints ids only and closes the instance", async () => {
    const r = await run({ file: at("good.jsonl"), auth: at("auth.mjs") })
    expect(r).toMatchObject({ exitCode: 0, stderr: "" })
    expect(r.stdout).toBe(
      `written: 0\npresent: 1\n  ${ID}\ndeleted: 0\nunverified: 0\n`
    )
    expect(r.announced.join("")).toContain("db.example.test:5433/app")
    expect(r.calls).toEqual(["announce", `open ${DSN}`, "close"])
  })

  it.each([
    ["no --file", {}, ENV, "accounts-file-missing"],
    ["an empty --file", { file: "" }, ENV, "accounts-file-missing"],
    [
      "an unreadable file",
      { file: "missing.jsonl" },
      ENV,
      "accounts-file-unreadable",
    ],
    ["no DSN", { file: "good.jsonl" }, {}, "accounts-database-url-missing"],
    [
      "no --auth",
      { file: "good.jsonl", auth: "" },
      ENV,
      "accounts-auth-module-invalid",
    ],
  ])("refuses %s with exit 2 before opening", async (_n, o, env, code) => {
    const file = "file" in o && o.file !== "" ? at(o.file) : undefined
    const auth = "auth" in o ? o.auth : at("auth.mjs")
    const r = await run(
      { ...(file === undefined ? {} : { file }), auth },
      env as Record<string, string>
    )
    expect(r.exitCode).toBe(2)
    expect(r.stderr).toContain(`(${code})`)
    expect(r.calls).toEqual([])
  })

  it("tells a module that does not load from one without openAccountAuth", async () => {
    const file = at("good.jsonl")
    const broken = await run({ file, auth: at("throws.mjs") })
    const empty = await run({ file, auth: at("empty.mjs") })
    for (const r of [broken, empty]) {
      expect(r.exitCode).toBe(2)
      expect(r.stderr).toContain("(accounts-auth-module-invalid)")
      expect(r.stderr.trimEnd()).not.toContain("\n")
      expect(r.calls).toEqual([])
    }
    expect(broken.stderr).toContain("cannot load")
    expect(broken.stderr).toContain("load cause")
    expect(empty.stderr).toContain("exports no function openAccountAuth")
  })

  it("refuses a bad row before the instance is opened", async () => {
    const r = await run({ file: at("bad.jsonl"), auth: at("auth.mjs") })
    expect(r.exitCode).toBe(1)
    expect(r.stderr).toContain("accounts.file-invalid")
    expect(r.calls).toEqual([])
  })

  it("exits 1 with the import's code and still closes the instance", async () => {
    const r = await run({ file: at("good.jsonl"), auth: at("no-triggers.mjs") })
    expect(r.exitCode).toBe(1)
    expect(r.stderr).toContain("accounts.provisioning-missing: ")
    expect(r.calls.at(-1)).toBe("close")
  })

  it("prints every list of the report by id", () => {
    expect(
      formatReport({
        written: ["a", "b"],
        present: [],
        deleted: ["c"],
        unverified: ["b"],
      })
    ).toBe(
      "written: 2\n  a\n  b\npresent: 0\ndeleted: 1\n  c\nunverified: 1\n  b"
    )
  })

  it("describes a driver error by code and message, without detail", () => {
    const error = Object.assign(new Error("duplicate key"), {
      code: "23505",
      detail: `Key (email)=(${EMAIL}) already exists.`,
    })
    expect(describeFailure(error)).toBe("23505: duplicate key")
  })

  it("bin loads the command and an --auth module under plain node", async () => {
    const { stdout, stderr } = await exec(
      process.execPath,
      [
        BIN,
        "accounts-import",
        "--file",
        at("good.jsonl"),
        "--auth",
        at("auth.mjs"),
      ],
      { cwd: dir, env: { PATH: process.env.PATH ?? "", ...ENV } }
    )
    expect(stdout).toContain("present: 1")
    expect(stderr).toContain("db.example.test:5433/app")
  }, 60_000)
})
