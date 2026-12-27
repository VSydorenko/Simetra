import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { ESLint } from "eslint"
import { describe, expect, it } from "vitest"

const PACKAGES = join(dirname(fileURLToPath(import.meta.url)), "../..")
const RULE = "test-database/own-drop"

/** Скільки разів правило спрацювало у файлі `file` пакета `pkg`. */
async function drops(pkg: string, file: string, code: string) {
  const cwd = join(PACKAGES, pkg)
  // Три пакети в одному процесі: без явного кореня парсер не вибере tsconfig
  const languageOptions = { parserOptions: { tsconfigRootDir: cwd } }
  const eslint = new ESLint({ cwd, overrideConfig: { languageOptions } })
  const [result] = await eslint.lintText(code, {
    filePath: join(cwd, file),
    warnIgnored: true,
  })
  const messages = result?.messages ?? []
  // Збій парсингу чи пропущений файл не має зеленіти як «нуль порушень».
  const broken = messages.filter((m) => m.fatal || m.ruleId === null)
  if (broken.length > 0) throw new Error(broken[0]!.message)
  return messages.filter((m) => m.ruleId === RULE).length
}

const OWN =
  'await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)\n'

describe("a test drops a database only through dropTestDatabase", () => {
  it.each([
    ["simetra", "test/db/x.db.test.ts"],
    ["simetra", "test/db/x.support.ts"],
    ["simetra", "src/schema/__tests__/x.test.ts"],
    ["designer", "src/__tests__/support/x.ts"],
    ["designer", "test/packaging/x.ts"],
    ["create-simetra-app", "e2e/x.ts"],
    ["create-simetra-app", "test/x.ts"],
  ])(
    "refuses its own drop in %s/%s",
    async (pkg, file) => {
      expect(await drops(pkg, file, OWN)).toBe(1)
    },
    60_000
  )

  it.each([
    [
      "lower case in a plain string",
      'run("drop database c with (force)")\n',
      1,
    ],
    ["FORCE without WITH", 'run("DROP DATABASE c (FORCE)")\n', 1],
    ["a drop without FORCE", 'run("DROP DATABASE c")\n', 0],
    [
      "a command shown to a person",
      'say("  DROP DATABASE c WITH (FORCE);")\n',
      0,
    ],
    [
      "an expectation",
      'expect(sql).toEqual(["DROP DATABASE c WITH (FORCE)"])\n',
      0,
    ],
  ])(
    "%s",
    async (_, code, count) => {
      expect(await drops("simetra", "test/db/x.ts", code)).toBe(count)
    },
    60_000
  )

  it("the helper itself and product code are free", async () => {
    expect(await drops("simetra", "test/db/drop-database.ts", OWN)).toBe(0)
    expect(await drops("designer", "src/testing/x.ts", OWN)).toBe(0)
  }, 60_000)
})
