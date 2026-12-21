import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { ESLint } from "eslint"
import { beforeAll, describe, expect, it } from "vitest"

// Негативні тести лінту споживача (`docs/architecture/host-template.md`
// «Лінт споживача»): кожне правило має кейс
// «відмовляє» і парний кейс «дозволено», щоб правило не позеленіло порожнім.
const ROOT = fileURLToPath(new URL("..", import.meta.url))
const eslint = new ESLint({ cwd: ROOT })

// Літерал імені пакета оракула в цьому файлі зламав би тест дерева шаблону
const TEST_HOST = ["test", "host"].join("-")
const TESTING_ENTRY = `simetra/${"data"}/testing`

beforeAll(async () => {
  await eslint.lintText("", { filePath: join(ROOT, "src/router.tsx") })
}, 60_000)

type Group = "imports" | "syntax" | "console" | "outside"
const RULES: Record<Group, string> = {
  imports: "@typescript-eslint/no-restricted-imports",
  syntax: "no-restricted-syntax",
  console: "no-console",
  outside: "template/no-outside-import",
}

/** Повідомлення правила; фатальна помилка розбору — виняток, а не порожній масив. */
async function lint(code: string, file: string, group: Group) {
  const [result] = await eslint.lintText(code, {
    filePath: join(ROOT, file),
  })
  const messages = result?.messages ?? []
  const broken = messages.filter((m) => m.fatal || m.ruleId === null)
  if (broken.length > 0)
    throw new Error(
      `${file}: lint did not run: ${broken.map((m) => m.message).join("; ")}`
    )
  return messages.filter((m) => m.ruleId === RULES[group]).map((m) => m.message)
}

async function expectRefused(
  group: Group,
  file: string,
  code: string,
  text: string
) {
  const messages = await lint(code, file, group)
  expect(messages, `${file}: ${code}`).toHaveLength(1)
  expect(messages[0]).toContain(text)
}

async function expectAllowed(group: Group, file: string, code: string) {
  expect(await lint(code, file, group), `${file}: ${code}`).toEqual([])
}

const use = (specifier: string) =>
  `import { probe } from "${specifier}"\nexport const used = probe\n`

describe("consumer lint", () => {
  it("lets a Postgres driver in only the runtime and auth pool modules", async () => {
    for (const driver of ["pg", "postgres", "@neondatabase/serverless"])
      await expectRefused(
        "imports",
        "src/routes/x.tsx",
        use(driver),
        "A Postgres driver"
      )
    await expectRefused(
      "imports",
      "src/server/data-fn.ts",
      use("pg"),
      "A Postgres driver"
    )
    for (const file of ["src/server/runtime.ts", "src/server/auth-db.ts"])
      await expectAllowed("imports", file, use("pg"))
    // Тип драйвера пул не відкриває, а `test/` і `scripts/` поза правилом
    await expectAllowed(
      "imports",
      "src/server/auth.ts",
      'import type { Pool } from "pg"\nexport type P = Pool\n'
    )
    await expectAllowed("imports", "test/x.db.test.ts", use("pg"))
    await expectAllowed("imports", "scripts/x.mjs", use("pg"))
  })

  it("lets only runtime.ts read the runtime DSN variable", async () => {
    const read =
      'export const url = process.env["SIMETRA_RUNTIME_DATABASE_URL"]'
    const dotted = "export const url = process.env.SIMETRA_RUNTIME_DATABASE_URL"
    const name = "export const name = `SIMETRA_RUNTIME_DATABASE_URL`"
    const destructured =
      "export const { SIMETRA_RUNTIME_DATABASE_URL: url } = process.env"
    const destructuredLiteral =
      'export const { "SIMETRA_RUNTIME_DATABASE_URL": url } = process.env'
    for (const code of [read, dotted, name, destructured, destructuredLiteral])
      await expectRefused(
        "syntax",
        "src/server/auth.ts",
        code,
        "SIMETRA_RUNTIME_DATABASE_URL"
      )
    for (const code of [read, dotted, destructured])
      await expectAllowed("syntax", "src/server/runtime.ts", code)
  })

  it("forbids session SQL strings and templates outside runtime.ts", async () => {
    const cases = [
      'export const q = "SET ROLE simetra_command"',
      'export const q = "set role x"',
      "export const q = \"SELECT set_config('a', 'b', true)\"",
      'export const q = "simetra.environment"',
      'export const q = "request.jwt.claims"',
      "export const q = `SET ROLE ${role}`",
    ]
    for (const code of cases) {
      await expectRefused("syntax", "src/server/auth.ts", code, "Session SQL")
      await expectAllowed("syntax", "src/server/runtime.ts", code)
    }
    // `simetra/server` — не `simetra.`: імпорт пакета рядкового правила не чіпає
    await expectAllowed("syntax", "src/server/auth.ts", use("simetra/model"))
    await expectAllowed("syntax", "test/x.test.ts", cases[0]!)
  })

  it("forbids createRequire and a dynamic import with a non-literal argument", async () => {
    await expectRefused(
      "syntax",
      "src/server/auth.ts",
      'import { createRequire } from "node:module"\nexport const r = createRequire',
      "createRequire"
    )
    await expectRefused(
      "syntax",
      "src/server/auth.ts",
      'import * as m from "node:module"\nexport const r = m.createRequire(import.meta.url)',
      "createRequire"
    )
    for (const code of [
      "export const m = (name: string) => import(name)",
      "export const m = (name: string) => import(`./${name}`)",
    ])
      await expectRefused("syntax", "src/server/auth.ts", code, "literal")
    await expectAllowed(
      "syntax",
      "src/server/auth.ts",
      'export const m = () => import("./config")'
    )
    // Правило лише для `src/`
    await expectAllowed(
      "syntax",
      "scripts/x.mjs",
      "export const m = (name) => import(name)"
    )
  })

  it("keeps simetra/server inside src/server", async () => {
    for (const file of ["src/routes/x.tsx", "src/router.tsx", "src/client.tsx"])
      await expectRefused(
        "imports",
        file,
        use("simetra/server"),
        "src/server/**"
      )
    await expectRefused(
      "imports",
      "src/routes/x.tsx",
      use("simetra/server/internal"),
      "src/server/**"
    )
    for (const file of ["src/server/x.ts", "src/server.ts"])
      await expectAllowed("imports", file, use("simetra/server"))
    await expectAllowed("imports", "src/routes/x.tsx", use("simetra/model"))
  })

  it("lets only s3-store.ts import the S3 client", async () => {
    for (const file of [
      "src/routes/x.tsx",
      "src/server/data-fn.ts",
      "src/server/runtime.ts",
      "src/server/files.ts",
    ])
      await expectRefused(
        "imports",
        file,
        use("@aws-sdk/client-s3"),
        "src/server/s3-store.ts"
      )
    await expectRefused(
      "imports",
      "src/server/signal-routes.ts",
      use("@aws-sdk/lib-storage"),
      "src/server/s3-store.ts"
    )
    await expectAllowed(
      "imports",
      "src/server/s3-store.ts",
      use("@aws-sdk/client-s3")
    )
    // Скрипти оператора й тести лінт шаблону не обмежує
    await expectAllowed("imports", "scripts/x.mjs", use("@aws-sdk/client-s3"))
    await expectAllowed("imports", "test/x.test.ts", use("@aws-sdk/client-s3"))
  })

  it("applies the S3 grant to dynamic import() too", async () => {
    await expectRefused(
      "syntax",
      "src/server/data-fn.ts",
      'export const load = () => import("@aws-sdk/client-s3")\n',
      "src/server/s3-store.ts"
    )
    await expectAllowed(
      "syntax",
      "src/server/s3-store.ts",
      'export const load = () => import("@aws-sdk/client-s3")\n'
    )
  })

  it("lets the inProcess literal appear only in ssr-transport.ts", async () => {
    const property = "export const o = { inProcess: true }"
    const string = 'export const o = { "inProcess": true }'
    for (const code of [property, string]) {
      await expectRefused("syntax", "src/server/data-fn.ts", code, "inProcess")
      await expectRefused("syntax", "src/routes/x.tsx", code, "inProcess")
      await expectAllowed("syntax", "src/server/ssr-transport.ts", code)
    }
  })

  it("forbids createServerFn in ssr-transport.ts and router.tsx", async () => {
    const code =
      'import { createServerFn } from "@tanstack/react-start"\nexport const f = createServerFn({ method: "GET" })'
    for (const file of ["src/server/ssr-transport.ts", "src/router.tsx"]) {
      const messages = await lint(code, file, "syntax")
      // Імпорт дає кілька збігів ідентифікатора, виклик — ще один
      expect(messages.length, file).toBeGreaterThan(1)
      expect(messages[0]).toContain("createServerFn")
    }
    await expectAllowed("syntax", "src/server/data-fn.ts", code)
  })

  it("lets only router.tsx import ssr-transport", async () => {
    for (const [file, specifier] of [
      ["src/server/data-fn.ts", "./ssr-transport"],
      ["src/routes/x.tsx", "../server/ssr-transport"],
      ["src/server.ts", "./server/ssr-transport"],
    ] as const)
      await expectRefused("imports", file, use(specifier), "src/router.tsx")
    await expectAllowed(
      "imports",
      "src/router.tsx",
      use("./server/ssr-transport")
    )
  })

  it("keeps the oracle package and testing entries out of the whole template", async () => {
    for (const file of [
      "src/server/x.ts",
      "test/x.test.ts",
      "scripts/x.mjs",
      "src/routes/x.tsx",
    ]) {
      await expectRefused("imports", file, use(TEST_HOST), "oracle")
      await expectRefused("imports", file, use(`${TEST_HOST}/oracle`), "oracle")
      await expectRefused("imports", file, use(TESTING_ENTRY), "testing")
    }
    await expectAllowed("imports", "test/x.test.ts", use("simetra/model"))
  })

  it("keeps the designer testing entry out of src, every extension and grant included", async () => {
    // Спека тестового входу §4, п. 2: тести споживача імпортують вхід, production-код
    // — ніколи; `allowJs` пускає в `src/` і не-TS файли
    const entry = "@simetrajs/designer/testing"
    const dynamic = `export const m = () => import("${entry}")`
    for (const file of [
      "src/routes/x.tsx",
      "src/x.jsx",
      "src/server/runtime.ts",
    ]) {
      await expectRefused("imports", file, use(entry), "testing entry")
      await expectRefused("syntax", file, dynamic, "testing entry")
    }
    await expectAllowed("imports", "test/x.test.ts", use(entry))
    await expectAllowed("syntax", "test/x.test.ts", dynamic)
  })

  it("lets only the named points import #instrument", async () => {
    for (const file of [
      "src/routes/index.tsx",
      "src/server.ts",
      "src/server/auth.ts",
    ])
      await expectRefused("imports", file, use("#instrument"), "#instrument")
    for (const file of [
      "src/router.tsx",
      "src/client.tsx",
      "src/data-transport.ts",
      "src/server/runtime.ts",
      "src/server/data-fn.ts",
      "src/server/data-request.ts",
    ])
      await expectAllowed("imports", file, use("#instrument"))
  })

  it("never lets src import a script, dev-user included", async () => {
    for (const specifier of [
      "../scripts/dev-user.mjs",
      "../../scripts/seed.mjs",
    ])
      await expectRefused(
        "imports",
        "src/server/auth.ts",
        use(specifier),
        "Scripts"
      )
    await expectAllowed(
      "imports",
      "test/x.test.ts",
      use("../scripts/dev-user.mjs")
    )
  })

  it("applies the import grants to dynamic import() too", async () => {
    const dynamic = (specifier: string) =>
      `export const m = () => import("${specifier}")`
    const cases: [string, string, string][] = [
      ["src/routes/x.tsx", "pg", "Postgres driver"],
      ["src/server/data-fn.ts", "postgres", "Postgres driver"],
      ["src/routes/x.tsx", "simetra/server", "src/server/**"],
      ["src/server/auth.ts", "#instrument", "#instrument"],
      ["src/server/data-fn.ts", "./ssr-transport", "src/router.tsx"],
      ["src/server/auth.ts", "../../scripts/dev-user.mjs", "Scripts"],
    ]
    for (const [file, specifier, text] of cases)
      await expectRefused("syntax", file, dynamic(specifier), text)
    await expectAllowed("syntax", "src/server/runtime.ts", dynamic("pg"))
    await expectAllowed("syntax", "src/server/x.ts", dynamic("simetra/server"))
    await expectAllowed(
      "syntax",
      "src/router.tsx",
      dynamic("./server/ssr-transport")
    )
  })

  it("catches inProcess and createServerFn as template-literal or computed keys", async () => {
    for (const code of [
      "export const o = { [`inProcess`]: true }",
      'export const o = { ["inProcess"]: true }',
      'export const p = (o: Record<string, unknown>) => o["inProcess"]',
    ])
      await expectRefused("syntax", "src/server/data-fn.ts", code, "inProcess")
    for (const code of [
      "export const f = (o: Record<string, unknown>) => o[`createServerFn`]",
      'export const f = (o: Record<string, unknown>) => o["createServerFn"]',
    ])
      await expectRefused("syntax", "src/router.tsx", code, "createServerFn")
  })

  it("matches ssr-transport with a trailing slash or a query", async () => {
    for (const specifier of [
      "./ssr-transport/",
      "./ssr-transport?raw",
      "./ssr-transport.ts?raw",
    ])
      await expectRefused(
        "imports",
        "src/server/data-fn.ts",
        use(specifier),
        "src/router.tsx"
      )
  })

  it("forbids console in the server code and lets mail-dev.ts and the commented hydration line through (Р-Ж4-10)", async () => {
    const code = 'console.warn("x")\nexport const x = 1\n'
    // Кожен дозволений шлях має сусіда-відмову в тій самій теці
    for (const file of [
      "src/server/auth.ts",
      "src/server/a-new-file.ts",
      "src/server/a-new-file.tsx",
      "src/server.ts",
      "src/router.tsx",
    ])
      await expectRefused("console", file, code, "console")
    await expectAllowed("console", "src/server/mail-dev.ts", code)
    // Поза зоною правила: клієнт, сесія хоста, скрипти, тести
    for (const file of [
      "src/client.tsx",
      "src/host-session.ts",
      "src/routes/x.tsx",
      "scripts/x.mjs",
      "test/x.test.ts",
    ])
      await expectAllowed("console", file, code)
    // Справжній router.tsx чистий лише завдяки рядку-коментарю з причиною
    const real = readFileSync(join(ROOT, "src/router.tsx"), "utf8")
    expect(real).toContain("eslint-disable-next-line no-console -- ")
    await expectAllowed("console", "src/router.tsx", real)
    const stripped = real
      .split("\n")
      .filter((l) => !l.includes("eslint-disable-next-line no-console"))
      .join("\n")
    expect(stripped).not.toBe(real)
    await expectRefused("console", "src/router.tsx", stripped, "console")
  })

  it("forbids a relative import that leaves the template folder, in every import form (Р-974-1)", async () => {
    const forms = (specifier: string) => [
      use(specifier),
      `export { probe } from "${specifier}"`,
      `export * from "${specifier}"`,
      `export const m = () => import("${specifier}")`,
      `import probe = require("${specifier}")\nexport const used = probe`,
      `import type { Probe } from "${specifier}"\nexport type P = Probe`,
    ]
    for (const [file, specifier] of [
      ["test/x.test.ts", "../../../simetra/test/support"],
      ["src/routes/x.tsx", "../../../app"],
      ["scripts/x.mjs", "../../x"],
      ["test/x.test.ts", "../.."],
    ] as const)
      for (const code of forms(specifier))
        await expectRefused("outside", file, code, "template.outside-import")
    // Правило не регекс: `../../app` законний, поки не виходить за теку шаблону
    for (const [file, specifier] of [
      ["src/routes/clients/x.tsx", "../../app"],
      ["src/routes/x.tsx", "../server/auth"],
      ["test/x.test.ts", "../scripts/dev-user.mjs"],
      ["test/x.test.ts", "./helpers"],
      ["test/x.test.ts", ".."],
      ["src/routes/x.tsx", "simetra/model"],
      ["src/routes/x.tsx", "@simetrajs/designer/testing"],
    ] as const)
      for (const code of forms(specifier))
        await expectAllowed("outside", file, code)
  })

  // Правило не має винятків: тести на DB-рівні, що найдовше імпортували
  // монорепо, підлягають йому так само, як будь-який інший файл
  it("has no outside-import exception, the formerly exempt files included", async () => {
    const code = use("../../../simetra/test/support")
    for (const file of [
      "test/agent-oauth-helpers.ts",
      "test/auth-options.test.ts",
      "test/dev-user.db.test.ts",
      "test/seed.db.test.ts",
      "test/self-sign-up.db.test.ts",
      "test/sign-in-code.db.test.ts",
    ])
      await expectRefused("outside", file, code, "template.outside-import")
  })
})
