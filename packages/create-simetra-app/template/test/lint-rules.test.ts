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

type Group =
  "imports" | "syntax" | "console" | "outside" | "driver" | "server" | "testing"
const RULES: Record<Group, string> = {
  imports: "template/import-grants",
  syntax: "no-restricted-syntax",
  console: "no-console",
  outside: "template/no-outside-import",
  driver: "simetra/no-db-driver",
  server: "simetra/no-server-entry",
  testing: "simetra/no-testing-entry",
}

/** Усі повідомлення файлу; фатальна помилка розбору — виняток, а не порожній масив. */
async function reported(code: string, file: string) {
  const [result] = await eslint.lintText(code, {
    filePath: join(ROOT, file),
  })
  const messages = result?.messages ?? []
  const broken = messages.filter((m) => m.fatal || m.ruleId === null)
  if (broken.length > 0)
    throw new Error(
      `${file}: lint did not run: ${broken.map((m) => m.message).join("; ")}`
    )
  return messages
}

/** Повідомлення одного правила. */
async function lint(code: string, file: string, group: Group) {
  const messages = await reported(code, file)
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
        "driver",
        "src/routes/x.tsx",
        use(driver),
        RULES.driver
      )
    await expectRefused(
      "driver",
      "src/server/data-fn.ts",
      use("pg"),
      RULES.driver
    )
    for (const file of ["src/server/runtime.ts", "src/server/auth-db.ts"])
      await expectAllowed("driver", file, use("pg"))
    // Тип драйвера пул не відкриває, а `test/` і `scripts/` поза правилом
    await expectAllowed(
      "driver",
      "src/server/auth.ts",
      'import type { Pool } from "pg"\nexport type P = Pool\n'
    )
    await expectAllowed("driver", "test/x.db.test.ts", use("pg"))
    await expectAllowed("driver", "scripts/x.mjs", use("pg"))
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
      await expectRefused("server", file, use("simetra/server"), RULES.server)
    await expectRefused(
      "server",
      "src/routes/x.tsx",
      use("simetra/server/internal"),
      RULES.server
    )
    for (const file of ["src/server/x.ts", "src/server.ts"])
      await expectAllowed("server", file, use("simetra/server"))
    await expectAllowed("server", "src/routes/x.tsx", use("simetra/model"))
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
      "imports",
      "src/server/data-fn.ts",
      'export const load = () => import("@aws-sdk/client-s3")\n',
      "src/server/s3-store.ts"
    )
    await expectAllowed(
      "imports",
      "src/server/s3-store.ts",
      'export const load = () => import("@aws-sdk/client-s3")\n'
    )
  })

  it("lets the inProcess literal appear only in ssr-transport.ts and agent-tenants.ts", async () => {
    const property = "export const o = { inProcess: true }"
    const string = 'export const o = { "inProcess": true }'
    for (const code of [property, string]) {
      await expectRefused("syntax", "src/server/data-fn.ts", code, "inProcess")
      await expectRefused("syntax", "src/routes/x.tsx", code, "inProcess")
      // Зв'язування сервера авторизації саме `inProcess` не вживає
      await expectRefused(
        "syntax",
        "src/server/agent-oauth.ts",
        code,
        "inProcess"
      )
      await expectAllowed("syntax", "src/server/ssr-transport.ts", code)
      await expectAllowed("syntax", "src/server/agent-tenants.ts", code)
    }
  })

  it("forbids createServerFn in ssr-transport.ts, agent-tenants.ts and their importers", async () => {
    const code =
      'import { createServerFn } from "@tanstack/react-start"\nexport const f = createServerFn({ method: "GET" })'
    for (const file of [
      "src/server/ssr-transport.ts",
      "src/server/agent-tenants.ts",
      "src/server/agent-oauth.ts",
      "src/router.tsx",
    ]) {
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
      await expectRefused("testing", file, use(TESTING_ENTRY), RULES.testing)
    }
    await expectAllowed("imports", "test/x.test.ts", use("simetra/model"))
    await expectAllowed("testing", "test/x.test.ts", use("simetra/model"))
  })

  it("refuses import() of the oracle package in src, test and scripts", async () => {
    for (const file of ["src/routes/x.tsx", "test/x.test.ts", "scripts/x.mjs"])
      for (const specifier of [TEST_HOST, `${TEST_HOST}/oracle`]) {
        const code = `export const m = () => import("${specifier}")`
        const messages = await reported(code, file)
        expect(
          messages.map((m) => m.ruleId),
          `${file}: ${code}`
        ).toEqual(["template/import-grants"])
        expect(messages[0]?.message).toContain("template.oracle-package")
      }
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
      await expectRefused("imports", file, dynamic, "testing entry")
    }
    await expectAllowed("imports", "test/x.test.ts", use(entry))
    await expectAllowed("imports", "test/x.test.ts", dynamic)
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

  it("lets only agent-oauth.ts import agent-tenants", async () => {
    const dynamic = (specifier: string) =>
      `export const m = () => import("${specifier}")`
    for (const form of [use, dynamic]) {
      for (const [file, specifier] of [
        ["src/routes/x.tsx", "../server/agent-tenants"],
        ["src/server/data-fn.ts", "./agent-tenants"],
        ["src/server/data-fn.ts", "./agent-tenants.ts?raw"],
        ["src/server.ts", "./server/agent-tenants"],
      ] as const)
        await expectRefused(
          "imports",
          file,
          form(specifier),
          "template.agent-tenants-import"
        )
      await expectAllowed(
        "imports",
        "src/server/agent-oauth.ts",
        form("./agent-tenants")
      )
    }
  })

  it("applies the import grants to dynamic import() too", async () => {
    const dynamic = (specifier: string) =>
      `export const m = () => import("${specifier}")`
    const cases: [string, string, string][] = [
      ["src/server/auth.ts", "#instrument", "#instrument"],
      ["src/server/data-fn.ts", "./ssr-transport", "src/router.tsx"],
      ["src/server/auth.ts", "../../scripts/dev-user.mjs", "Scripts"],
    ]
    for (const [file, specifier, text] of cases)
      await expectRefused("imports", file, dynamic(specifier), text)
    for (const [file, specifier, group] of [
      ["src/routes/x.tsx", "pg", "driver"],
      ["src/server/data-fn.ts", "postgres", "driver"],
      ["src/routes/x.tsx", "simetra/server", "server"],
      // Тестовий вхід і `import()` — з пакетом правил
      ["src/routes/x.tsx", TESTING_ENTRY, "testing"],
      ["scripts/x.mjs", TESTING_ENTRY, "testing"],
    ] as const)
      await expectRefused(group, file, dynamic(specifier), RULES[group])
    await expectAllowed("driver", "src/server/runtime.ts", dynamic("pg"))
    await expectAllowed("server", "src/server/x.ts", dynamic("simetra/server"))
    await expectAllowed(
      "imports",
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
      "test/auth-options.test.ts",
      "test/dev-user.db.test.ts",
      "test/seed.db.test.ts",
      "test/self-sign-up.db.test.ts",
      "test/sign-in-code.db.test.ts",
    ])
      await expectRefused("outside", file, code, "template.outside-import")
  })

  it("lets only run-process.mjs start processes and keeps the platform packages out of scripts", async () => {
    const codes = async (code: string, file: string) =>
      (await reported(code, file))
        .filter((m) => m.ruleId === RULES.imports)
        .map((m) => /\((template\.[a-z-]+)\)\.$/.exec(m.message)?.[1])
    const process = ["template.child-process"]
    const platform = ["template.script-platform-import"]
    const table: [string, string, string[]][] = [
      ["scripts/x.mjs", "child_process", process],
      ["scripts/x.mjs", "node:child_process", process],
      ["src/server/x.ts", "node:child_process", process],
      ["scripts/run-process.mjs", "node:child_process", []],
      ["test/x.test.ts", "node:child_process", []],
      ["scripts/x.mjs", "simetra", platform],
      ["scripts/x.mjs", "simetra/model", platform],
      ["scripts/x.mjs", "@simetrajs/designer", platform],
      ["scripts/x.mjs", "@simetrajs/designer/any", platform],
      ["scripts/run-process.mjs", "simetra/model", platform],
      ["scripts/x.mjs", "simetra-extra", []],
      ["scripts/x.mjs", "./simetra-bin.mjs", []],
      ["test/x.test.ts", "simetra/model", []],
      ["src/server/x.ts", "simetra/server", []],
    ]
    for (const [file, specifier, expected] of table)
      for (const code of [
        use(specifier),
        `export const m = () => import("${specifier}")`,
      ])
        expect(await codes(code, file), `${file}: ${code}`).toEqual(expected)
  }, 60_000)

  // Форми таблиці спеки моделі інтерфейсу §5.12 із пакета `simetra/eslint`
  it("reports every interface form once in a client file", async () => {
    const forms: [string, string][] = [
      ["no-direct-network", 'export const a = () => fetch("/x")'],
      [
        "no-use-optimistic",
        'import { useOptimistic } from "react"\nexport const a = useOptimistic',
      ],
      [
        "no-suppress-hydration-warning",
        "export const a = <time suppressHydrationWarning />",
      ],
      ["no-math-random", "export const a = Math.random()"],
      ["scroll-only-in-list", "export const a = <div onScroll={() => 1} />"],
      ["scroll-only-in-list", use("@tanstack/react-virtual")],
      ["no-db-driver", use("pg")],
      ["no-server-entry", use("simetra/server")],
      ["no-testing-entry", use(TESTING_ENTRY)],
    ]
    for (const [id, code] of forms) {
      const messages = await reported(code, "src/routes/x.tsx")
      expect(
        messages.map((m) => m.ruleId),
        code
      ).toEqual([`simetra/${id}`])
    }
  })

  it("lets only the sign-in and signal-token modules reach the network", async () => {
    const code = 'export const a = () => fetch("/x")'
    const ids = async (file: string, source = code) =>
      (await reported(source, file)).map((m) => m.ruleId)
    for (const file of [
      "src/session-actions.ts",
      "src/signal-tokens-client.ts",
    ]) {
      expect(await ids(file), file).toEqual([])
      // Виняток — лише мережа: решта правил пакета у файлі діє
      expect(await ids(file, "export const a = Math.random()"), file).toEqual([
        "simetra/no-math-random",
      ])
    }
    expect(await ids("src/host-session.ts")).toEqual([
      "simetra/no-direct-network",
    ])
  })

  // Перелік файлів — по одному на кожен блок конфігу: жоден не має втратити
  // заборони. `true` — імпорт відхилено рівно одним повідомленням
  it("keeps the driver, server and testing entry bans on a file of every config block", async () => {
    // [файл, драйвер заборонено, simetra/server заборонено]
    const table: [string, boolean, boolean][] = [
      ["src/routes/x.tsx", true, true],
      ["src/server/x.ts", true, false],
      ["src/server/x.tsx", true, true],
      ["src/server.ts", true, false],
      ["src/server/runtime.ts", false, false],
      ["src/server/auth-db.ts", false, false],
      ["src/server/data-fn.ts", true, false],
      ["src/server/data-request.ts", true, false],
      ["src/server/ssr-transport.ts", true, false],
      ["src/server/agent-tenants.ts", true, false],
      ["src/server/s3-store.ts", true, false],
      ["src/data-transport.ts", true, true],
      ["src/router.tsx", true, true],
      ["src/client.tsx", true, true],
      ["test/x.test.ts", false, false],
      // Платформа в скрипті — відмова таблиці `IMPORT_BANS`
      ["scripts/x.mjs", false, true],
    ]
    const dynamic = (specifier: string) =>
      `export const m = () => import("${specifier}")`
    const actual: string[] = []
    const expected: string[] = []
    for (const [file, driver, server] of table) {
      const cases: [string, string, boolean][] = [
        ["pg", use("pg"), driver],
        ["pg import()", dynamic("pg"), driver],
        ["server", use("simetra/server"), server],
        ["server import()", dynamic("simetra/server"), server],
      ]
      for (const [label, code, refused] of cases) {
        expected.push(`${file} ${label}: ${refused ? 1 : 0}`)
        actual.push(`${file} ${label}: ${(await reported(code, file)).length}`)
      }
      // У скрипті тестовий вхід — ще й пакет платформи: дві заборони
      expected.push(`${file} testing: ${file === "scripts/x.mjs" ? 2 : 1}`)
      actual.push(
        `${file} testing: ${(await reported(use(TESTING_ENTRY), file)).length}`
      )
    }
    expect(actual).toEqual(expected)
  })
})
