import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { describe, expect, it } from "vitest"

// Одне місце запису рядків `user`/`account`: ядро — єдиний писар, інакше
// форма рядка й перевірка id розходяться між шляхами
const SRC = join(dirname(fileURLToPath(import.meta.url)), "../src")
const CORE = "accounts/write-account.ts"
// Точки входу Better Auth, що пишуть користувача чи обліковий запис самі
const ENTRY_POINTS =
  /^(?:createUser|updateUser|deleteUser|linkAccount|createAccount|updateAccount|deleteAccount)$/
const ADAPTER_CALL = /^(?:create|update|delete)/
const SQL_WRITE =
  /\b(?:insert\s+into|update|delete\s+from)\s+"?better_auth"?\."?(?:user|account)\b/i

function isRowModel(node: ts.Expression | undefined): boolean {
  return (
    node !== undefined &&
    ts.isStringLiteralLike(node) &&
    (node.text === "user" || node.text === "account")
  )
}

/** Місця запису `user`/`account` у тексті файлу: рядок:виклик. */
function writes(text: string): string[] {
  const file = ts.createSourceFile("x.ts", text, ts.ScriptTarget.Latest, true)
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      const name = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ts.isIdentifier(callee)
          ? callee.text
          : ""
      const byModel =
        ts.isPropertyAccessExpression(callee) &&
        ADAPTER_CALL.test(name) &&
        node.arguments.some(
          (a) =>
            ts.isObjectLiteralExpression(a) &&
            a.properties.some(
              (p) =>
                ts.isPropertyAssignment(p) &&
                p.name.getText(file) === "model" &&
                isRowModel(p.initializer)
            )
        )
      if (byModel || ENTRY_POINTS.test(name)) found.push(name)
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node))
      if (SQL_WRITE.test(node.getText(file))) found.push("sql")
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

function productionFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name)
    if (e.isDirectory())
      return e.name === "__tests__" ? [] : productionFiles(path)
    return /\.ts$/.test(e.name) && !/\.(?:test|support)\.ts$/.test(e.name)
      ? [path]
      : []
  })
}

function offenders(files: Record<string, string>): string[] {
  return Object.entries(files)
    .filter(([name, text]) => name !== CORE && writes(text).length > 0)
    .map(([name]) => name)
}

describe("account rows are written only by the core", () => {
  it("finds no write of user/account outside the core in src", () => {
    const files = Object.fromEntries(
      productionFiles(SRC).map((f) => [
        relative(SRC, f),
        readFileSync(f, "utf8"),
      ])
    )
    expect(Object.keys(files)).toContain(CORE)
    expect(writes(files[CORE] ?? "")).not.toEqual([])
    expect(offenders(files)).toEqual([])
  })

  it.each([
    ["adapter.create", 'await ctx.adapter.create({\n model: "user", data })'],
    ["reordered keys", 'await trx.create({ data, model: "account" })'],
    ["generic call", 'await a.create<U>({ model: "user", data })'],
    ["deleteMany", 'await a.deleteMany({ model: "user", where })'],
    ["createUser", "await ctx.internalAdapter.createUser(data)"],
    ["linkAccount", "await ctx.internalAdapter.linkAccount(data)"],
    ["createAccount", "await ctx.internalAdapter.createAccount(data)"],
    [
      "raw sql",
      'await c.query(`insert into better_auth."user" (id) values ($1)`)',
    ],
  ])("flags %s outside the core", (_name, code) => {
    expect(offenders({ "testing/x.ts": code, [CORE]: "" })).toEqual([
      "testing/x.ts",
    ])
  })

  it("does not flag reads of the user model", () => {
    expect(
      offenders({ "testing/x.ts": 'await a.findOne({ model: "user" })' })
    ).toEqual([])
  })
})
