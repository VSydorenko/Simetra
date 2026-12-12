import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { loginSecrets, stackUrl } from "../../../../scripts/db-stack.mjs"
import {
  runObjectPatterns,
  runTag,
  testDatabaseName,
} from "../../../simetra/test/db/connection"
import { runContainerLabels } from "../../../simetra/test/db/external"
import { setupFor } from "../../../simetra/test/db/stack-guard"
import {
  INVITATIONS,
  policyDomain,
  profileLayer,
  tenantSelfService,
} from "../../../simetra/test/support"
import {
  exec,
  installConsumer,
  packWorkspace,
  REPO,
  removeTemps,
} from "./support"

// Сценарій пакування входу `@simetrajs/designer/testing` (спека тестового
// входу §5): стороння тека з tarball-ів проходить сценарій і негативні тести.
// Потребує свіжого `pnpm build:packages` і стека `postgres`.

const TEMPLATE = join(REPO, "packages/create-simetra-app/template")
const FIXTURES = join(import.meta.dirname, "testing-consumer")
const ENTRY = "@simetrajs/designer/testing"
// Сторож чекає зайнятий стек до 45 хв (`LOCK_WAIT_MS`), далі — запас на старт
const GUARD_WAIT_MS = 50 * 60_000
const SCENARIO_MS = 540_000

let consumer: string

/**
 * Оточення дочірнього процесу в теці споживача: без `NODE_PATH` монорепо,
 * інакше Node знайшов би пакет, якого споживач не ставив, і сценарій ішов би
 * не на tarball-ах.
 */
function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra }
  delete env.NODE_PATH
  return env
}

/**
 * Споживач: tarball-и, Better Auth і `pg` фабрики, лінт шаблону — з піном
 * самого шаблону, щоб сценарій ішов на тих версіях, які отримає застосунок.
 */
beforeAll(async () => {
  const tarballs = await packWorkspace()
  const template = JSON.parse(
    await readFile(join(TEMPLATE, "package.json"), "utf8")
  ) as Record<"dependencies" | "devDependencies", Record<string, string>>
  const pin = (field: keyof typeof template, name: string): string => {
    const version = template[field][name]
    if (version === undefined)
      throw new Error(`the template does not pin ${name}`)
    return version
  }
  const files: Record<string, string> = {
    "eslint.config.js": await readFile(
      join(TEMPLATE, "eslint.config.js"),
      "utf8"
    ),
    "mail-file.ts": await readFile(
      join(TEMPLATE, "src/server/mail-file.ts"),
      "utf8"
    ),
  }
  for (const file of ["auth.mjs", "scenario.mjs"])
    files[file] = await readFile(join(FIXTURES, file), "utf8")
  // Проєкт із видом скоупу `org`: `addMember` потрібен скоуп, а метадані
  // шаблону його не мають
  for (const [path, content] of policyDomain(
    tenantSelfService(),
    INVITATIONS,
    profileLayer()
  ))
    files[join("metadata", path)] = content
  consumer = await installConsumer(
    [tarballs.simetra, tarballs.designer],
    "npm",
    {
      dependencies: {
        "better-auth": pin("dependencies", "better-auth"),
        pg: pin("dependencies", "pg"),
        eslint: pin("devDependencies", "eslint"),
        "typescript-eslint": pin("devDependencies", "typescript-eslint"),
        typescript: pin("devDependencies", "typescript"),
      },
      files,
    }
  )
})

afterAll(removeTemps)

/** Імпорт входу дочірнім процесом Node у теці споживача. */
const importEntry = (nodeEnv: string) =>
  exec(
    process.execPath,
    ["--input-type=module", "-e", `await import(${JSON.stringify(ENTRY)})`],
    { cwd: consumer, env: childEnv({ NODE_ENV: nodeEnv }) }
  )

describe("the testing entry under NODE_ENV=production", () => {
  // Спека тестового входу §4, п. 3: відмова — під час імпорту, ще до першого виклику
  it("refuses to load with testing.production", async () => {
    await expect(importEntry("production")).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("testing.production"),
    })
  })

  it("loads outside production (control)", async () => {
    await expect(importEntry("test")).resolves.toBeDefined()
  })
})

describe("the template lint in the consumer", () => {
  const RULES = {
    static: "@typescript-eslint/no-restricted-imports",
    dynamic: "no-restricted-syntax",
  }
  const SOURCE =
    `import { createTestMailbox } from "${ENTRY}"\n` +
    `export const mailbox = createTestMailbox\n` +
    `export const load = () => import("${ENTRY}")\n`

  interface LintResult {
    filePath: string
    messages: { ruleId: string | null; fatal?: boolean; message: string }[]
  }

  /** Повідомлення лінту за правилами: файл — відносно теки споживача. */
  async function lint(
    file: string
  ): Promise<Record<keyof typeof RULES, string[]>> {
    await writeFile(join(consumer, file), SOURCE)
    const bin = join(consumer, "node_modules/.bin/eslint")
    // Код 1 — знайдені помилки; звіт тоді в stdout винятку
    const stdout = await exec(bin, ["--format", "json", file], {
      cwd: consumer,
      env: childEnv(),
    }).then(
      (r) => r.stdout,
      (e: { code?: number; stdout?: string }) => {
        if (e.code !== 1 || e.stdout === undefined) throw e
        return e.stdout
      }
    )
    const [result] = JSON.parse(stdout) as LintResult[]
    const messages = result?.messages ?? []
    const broken = messages.filter((m) => m.fatal || m.ruleId === null)
    if (broken.length > 0)
      throw new Error(
        `${file}: lint did not run: ${broken.map((m) => m.message).join("; ")}`
      )
    return {
      static: messages
        .filter((m) => m.ruleId === RULES.static)
        .map((m) => m.message),
      dynamic: messages
        .filter((m) => m.ruleId === RULES.dynamic)
        .map((m) => m.message),
    }
  }

  beforeAll(async () => {
    for (const dir of ["src/routes", "src/server", "test"])
      await mkdir(join(consumer, dir), { recursive: true })
  })

  // Спека тестового входу §4, п. 2: звичайний файл `src/`, не-TS розширення (`allowJs`) і файл із грантом
  it.each(["src/routes/entry.tsx", "src/entry.jsx", "src/server/runtime.ts"])(
    "%s may import the entry neither statically nor dynamically",
    async (file) => {
      const found = await lint(file)
      expect(found.static).toEqual([expect.stringContaining("testing entry")])
      expect(found.dynamic).toEqual([expect.stringContaining("testing entry")])
    }
  )

  it("a test file imports the entry both ways (control)", async () => {
    expect(await lint("test/entry.test.ts")).toEqual({
      static: [],
      dynamic: [],
    })
  })
})

describe("the consumer scenario on the postgres stack", () => {
  let releaseStack: (() => Promise<void>) | undefined
  let unflagged: string | undefined
  let report: Record<string, unknown>

  const adminUrl = (database: string) =>
    stackUrl("postgres", "postgres", database)

  async function admin(sql: string): Promise<pg.QueryResultRow[]> {
    const client = new pg.Client({ connectionString: adminUrl("postgres") })
    await client.connect()
    try {
      return (await client.query(sql)).rows
    } finally {
      await client.end()
    }
  }

  /** Бази з тегом цього прогону, крім бази обслуговування без ознаки. */
  const runDatabases = async (): Promise<string[]> =>
    (await admin("SELECT datname FROM pg_database ORDER BY 1"))
      .map((r) => r.datname as string)
      .filter(
        (name) =>
          name !== unflagged && runObjectPatterns(runTag()).databases.test(name)
      )

  // Той самий сторож, що в DB-проєктах: вільний стек пулу, тег прогону в
  // env (дочірній процес його успадковує в `PGAPPNAME`) і звірка стека
  // наприкінці. Лише тут: решта тестів пакування стека не потребує. Окремий
  // хук: сторож чекає зайнятий стек довше за типову межу хука пакування
  beforeAll(async () => {
    releaseStack = await setupFor("postgres")()
  }, GUARD_WAIT_MS)

  beforeAll(async () => {
    // База обслуговування без ознаки — для відмови `prepareRunTemplate` і
    // `createRunDatabase`; ознаку бази `postgres` стека не чіпаємо
    unflagged = testDatabaseName("noflag")
    await admin(`CREATE DATABASE "${unflagged}"`)

    await exec(
      join(consumer, "node_modules/.bin/simetra"),
      ["compile", "metadata", "--out", "generated"],
      { cwd: consumer, env: childEnv() }
    )
    const reportFile = join(consumer, "report.json")
    await exec(process.execPath, ["scenario.mjs"], {
      cwd: consumer,
      env: childEnv({
        ...loginSecrets(),
        NODE_ENV: "test",
        SCENARIO_ADMIN_URL: adminUrl("postgres"),
        SCENARIO_UNFLAGGED_ADMIN_URL: adminUrl(unflagged),
        SCENARIO_TAG: runTag(),
        SCENARIO_LABELS: JSON.stringify(labelsOf(runTag())),
        SCENARIO_REPORT: reportFile,
      }),
      // Тайм-аут хука дочірнього процесу не вбиває: без власної межі він
      // створював би бази вже після прибирання й звільнення стека
      timeout: SCENARIO_MS,
    })
    report = JSON.parse(await readFile(reportFile, "utf8")) as Record<
      string,
      unknown
    >
  }, SCENARIO_MS + 60_000)

  afterAll(async () => {
    try {
      if (releaseStack === undefined) return
      // Дочірній процес, убитий тайм-аутом, не дійде до свого `finally`:
      // прибираємо бази лише свого тегу, а звірку стека робить сторож
      for (const name of [...(await runDatabases()), unflagged ?? ""]) {
        if (name === "") continue
        await admin(
          `ALTER DATABASE "${name}" WITH IS_TEMPLATE false ALLOW_CONNECTIONS true`
        )
        await admin(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
      }
    } finally {
      await releaseStack?.()
    }
  })

  it("a creates the tenant, b added with a role reads it and lists the scope", () => {
    const { users, org, member } = report as {
      users: { a: string; b: string }
      org: string
      member: string
    }
    expect(users.a).not.toBe(users.b)
    expect(org).toEqual(expect.any(String))
    // До `addMember` b кореня не бачить: читання після нього доводить роль
    expect(report.readBefore).toEqual([])
    expect(report.readAfter).toEqual([org])
    expect(report.workspaces).toEqual([{ scope: org, member }])
  })

  it("getSession of the app accepts the test session", () => {
    const { users } = report as { users: { b: string } }
    expect(report.sessionUser).toBe(users.b)
  })

  it("the mailbox reads the letter the template transport wrote, case-insensitively", () => {
    expect(report.mail).toMatchObject({
      to: "B@Example.Test",
      subject: "Sign-in code",
      text: "123456",
    })
    expect(report.mailAfterClear).toBeNull()
  })

  it("a factory holding another pool is refused with testing.auth-pool and writes no user", () => {
    expect(report.authPool).toEqual({ code: "testing.auth-pool", users: 0 })
  })

  it("every function of spec §3 refuses a database without the flag", () => {
    expect(report.refusals).toEqual({
      prepareRunTemplate: "testing.not-development",
      createRunDatabase: "testing.not-development",
      createTestUser: "testing.not-development",
      createTestSession: "testing.not-development",
      createTestRuntime: "testing.not-development",
      addMember: "testing.not-development",
      startSignalStand: "testing.not-development",
    })
    // Відмова — до запису: ні користувача, ні учасника, ні рядка сесії
    const { users, members, sessions } = report.refusedWrites as {
      users: number
      members: number
      sessions: { before: number; after: number }
    }
    // Одна звірка: червоний показує всі записи, що пройшли, а не лише перший
    expect({ users, members, sessions: sessions.after }).toEqual({
      users: 0,
      members: 0,
      sessions: sessions.before,
    })
  })

  it("drop() leaves no database of the run behind", async () => {
    expect(await runDatabases()).toEqual([])
  })
})

/** Мітки контейнера прогону в формі `labels` стенда сигналів. */
function labelsOf(tag: string): Record<string, string> {
  const args = runContainerLabels(tag, "postgres")
  const labels: Record<string, string> = {}
  for (let i = 1; i < args.length; i += 2) {
    const [key, value] = args[i]!.split("=", 2) as [string, string]
    labels[key] = value
  }
  return labels
}
