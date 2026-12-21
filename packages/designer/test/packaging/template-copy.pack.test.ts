import { glob, mkdtemp, readFile, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { stackUrl } from "../../../../scripts/db-stack.mjs"
import provideTemplateDbEnv from "../../../create-simetra-app/scripts/template-db-env"
import { runObjectPatterns, runTag } from "../../../simetra/test/db/connection"
import { setupFor } from "../../../simetra/test/db/stack-guard"
import {
  consumerEnv,
  exec,
  installTemplate,
  packWorkspace,
  REPO,
  removeTemps,
  TEMPLATE,
} from "./support"

// Гейт копії шаблону (Р-974-6): копія `template/` поза монорепо, встановлена
// з tarball-ів, проходить свої `typecheck`, `lint`, `test` і `test:db` без
// правок. Імпорт чи рядковий шлях, що виходить за шаблон, у копії нікуди не
// веде — тут він і червоніє. Потребує свіжого `pnpm build:packages` і стека
// `postgres`.

// Сторож чекає зайнятий стек до 45 хв (`LOCK_WAIT_MS`), далі — запас на старт
const GUARD_WAIT_MS = 50 * 60_000
const INSTALL_MS = 600_000
const STEP_MS = 300_000
const DB_MS = 900_000

let copy: string
let reports: string

beforeAll(async () => {
  copy = await installTemplate(await packWorkspace())
  reports = await mkdtemp(join(tmpdir(), "simetra-template-reports-"))
}, INSTALL_MS)

afterAll(async () => {
  await removeTemps()
  if (reports !== undefined) await rm(reports, { recursive: true, force: true })
})

/**
 * Оточення скрипта в копії — як у споживача: без налаштувань pnpm репо, без
 * `NODE_PATH` монорепо (Node знайшов би пакет, якого копія не ставила) і без
 * змінних vitest гейту (вкладений vitest узяв би їх за власні).
 */
function childEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(consumerEnv()).filter(
      ([k]) => k !== "NODE_PATH" && !/^VITEST/.test(k)
    )
  )
}

/** Скрипт копії; збій несе код виходу й хвіст виводу. */
async function run(
  script: string,
  args: string[],
  timeout: number
): Promise<string | undefined> {
  try {
    await exec("pnpm", ["run", script, ...args], {
      cwd: copy,
      env: childEnv(),
      timeout,
      maxBuffer: 64 * 1024 * 1024,
    })
    return undefined
  } catch (error) {
    const e = error as {
      code?: number | string
      signal?: string
      stdout?: string
      stderr?: string
    }
    const tail = `${e.stdout ?? ""}\n${e.stderr ?? ""}`.slice(-4000)
    return `pnpm run ${script} exited with ${e.signal ?? e.code}:\n${tail}`
  }
}

interface ProjectRun {
  /** Файли звіту відносно копії, за абеткою. */
  files: string[]
  total: number
  passed: number
  skipped: number
  /** Тести, що не пройшли, зі статусом. */
  notPassed: string[]
  failure: string | undefined
}

/** Проєкт vitest копії через її скрипт, зі звітом JSON. */
async function runProject(script: "test" | "test:db"): Promise<ProjectRun> {
  const out = join(reports, `${script.replace(":", "-")}.json`)
  const failure = await run(
    script,
    ["--reporter=json", `--outputFile=${out}`],
    script === "test" ? STEP_MS : DB_MS
  )
  const report = JSON.parse(
    await readFile(out, "utf8").catch(() => {
      throw new Error(failure ?? `pnpm run ${script} wrote no report`)
    })
  ) as {
    numTotalTests: number
    numPassedTests: number
    numPendingTests: number
    numTodoTests: number
    testResults: {
      name: string
      assertionResults: { fullName: string; status: string }[]
    }[]
  }
  return {
    files: report.testResults.map((r) => relative(copy, r.name)).sort(),
    total: report.numTotalTests,
    passed: report.numPassedTests,
    skipped: report.numPendingTests + report.numTodoTests,
    notPassed: report.testResults.flatMap((r) =>
      r.assertionResults
        .filter((a) => a.status !== "passed")
        .map((a) => `${a.status}: ${relative(copy, r.name)} > ${a.fullName}`)
    ),
    failure,
  }
}

/**
 * Файли тестів джерельного шаблону — незалежним глобом, а не за `include`
 * копії: звужений `include` інакше дав би зелений прогін меншого набору.
 */
async function sourceTests(db: boolean): Promise<string[]> {
  const files: string[] = []
  const patterns = db
    ? ["**/*.db.test.ts"]
    : ["test/**/*.test.ts", "src/**/*.test.ts"]
  for await (const file of glob(patterns, {
    cwd: TEMPLATE,
    exclude: (path) => /(^|\/)node_modules$/.test(path),
  }))
    if (db || !file.endsWith(".db.test.ts")) files.push(file)
  return files.sort()
}

/** Прогін проєкту без хибного зеленого: набір файлів і кожен тест пройшов. */
async function expectGreen(run: ProjectRun, db: boolean): Promise<void> {
  expect(run.files).toEqual(await sourceTests(db))
  expect(run.notPassed).toEqual([])
  expect(run.skipped).toBe(0)
  expect(run.total).toBeGreaterThan(0)
  expect(run.passed).toBe(run.total)
  expect(run.failure).toBeUndefined()
}

describe("the template copy installed from the tarballs", () => {
  it("lives outside the repo and carries no .env of the working tree", async () => {
    const real = await realpath(copy)
    expect(relative(await realpath(REPO), real).startsWith("..")).toBe(true)
    const envFiles: string[] = []
    for await (const file of glob("**/.env*", {
      cwd: copy,
      exclude: (path) => /(^|\/)node_modules$/.test(path),
    }))
      envFiles.push(file)
    expect(envFiles).toEqual([])
  })

  it(
    "typecheck is green",
    async () => {
      expect(await run("typecheck", [], STEP_MS)).toBeUndefined()
    },
    STEP_MS + 60_000
  )

  it(
    "lint is green",
    async () => {
      expect(await run("lint", [], STEP_MS)).toBeUndefined()
    },
    STEP_MS + 60_000
  )

  it(
    "test runs every unit test file of the template and each test passes",
    async () => {
      await expectGreen(await runProject("test"), false)
    },
    STEP_MS + 60_000
  )
})

describe("the template copy on the postgres stack", () => {
  let releaseStack: (() => Promise<void>) | undefined

  async function admin(sql: string): Promise<pg.QueryResultRow[]> {
    const client = new pg.Client({
      connectionString: stackUrl("postgres", "postgres", "postgres"),
    })
    await client.connect()
    try {
      return (await client.query(sql)).rows
    } finally {
      await client.end()
    }
  }

  // Сторож пулу в процесі гейту: вільний стек, тег прогону в env (дочірній
  // процес його успадковує) і звірка стека наприкінці. Окремий хук: сторож
  // чекає зайнятий стек довше за типову межу хука пакування
  beforeAll(async () => {
    releaseStack = await setupFor("postgres")()
    // Контракт середовища тестів шаблону — той самий міст, що в монорепо
    // (Р-974-3): URL суперкористувача стека, паролі ролей і тег прогону
    provideTemplateDbEnv()
  }, GUARD_WAIT_MS)

  afterAll(async () => {
    try {
      if (releaseStack === undefined) return
      // Дочірній процес, убитий тайм-аутом, не дійде до свого teardown:
      // прибираємо бази лише свого тегу, а звірку стека робить сторож
      const pattern = runObjectPatterns(runTag()).databases
      const left = (await admin("SELECT datname FROM pg_database"))
        .map((r) => r.datname as string)
        .filter((name) => pattern.test(name))
      for (const name of left) {
        await admin(
          `ALTER DATABASE "${name}" WITH IS_TEMPLATE false ALLOW_CONNECTIONS true`
        )
        await admin(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
      }
    } finally {
      await releaseStack?.()
    }
  })

  it(
    "test:db runs every database test file of the template and each test passes",
    async () => {
      await expectGreen(await runProject("test:db"), true)
    },
    DB_MS + 60_000
  )
})
