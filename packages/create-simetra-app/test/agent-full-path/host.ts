// Застосунок шаблону в процесі тесту: база від справжнього `runDbSetup`,
// справжній вхід `template/src/server.ts` і підміни, перелічені в шапці
// `agent-full-path.db.test.ts`. Модулі шаблону беруться лише динамічно й
// після підмін: вони читають каталог і конфіг при імпорті.
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"
import pg from "pg"
import { vi, type MockInstance } from "vitest"
import { loginSecrets } from "../../../../scripts/db-stack.mjs"
import type { FetchHandler } from "../../../simetra/test/db/agent-oauth-stand"
import {
  superuserClient,
  testDatabaseName,
  testSuperuserUrl,
} from "../../../simetra/test/db/connection"
import { dropTestDatabase } from "../../../simetra/test/db/drop-database"
import type { AppDsns } from "../../scripts/lib/app-database.mts"

const TEMPLATE = resolve(import.meta.dirname, "../../template")
const inTemplate = (path: string) => join(TEMPLATE, path)

const SECRET = "simetra-agent-full-path-secret-0123456789"

/**
 * Метадані прогону: шаблон плюс добавка тесту. Поля проєкту добавки — окремий
 * файл, а не `project.meta.json`: інакше `compile --all` узяв би теку добавки
 * за цілий проєкт.
 */
async function writeMetadata(target: string): Promise<void> {
  await cp(inTemplate("metadata"), target, { recursive: true })
  await cp(join(import.meta.dirname, "metadata"), target, { recursive: true })
  const project = join(target, "project.meta.json")
  const fields = async (file: string) =>
    JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>
  await writeFile(
    project,
    JSON.stringify({
      ...(await fields(project)),
      ...(await fields(join(import.meta.dirname, "project-addition.json"))),
    })
  )
}

export interface PreparedRun {
  database: string
  /** Тека метаданих прогону. */
  metadata: string
  catalog: { snapshotHash: string }
  dsns: AppDsns
  close(): Promise<void>
}

/** Метадані, каталоги від `simetra compile` і база від `runDbSetup`. */
export async function prepareRun(origin: string): Promise<PreparedRun> {
  const root = await mkdtemp(join(tmpdir(), "simetra-agent-full-path-"))
  const database = testDatabaseName("agent_path")
  const close = async (): Promise<void> => {
    try {
      const admin = await superuserClient()
      try {
        await dropTestDatabase(admin, database)
      } finally {
        await admin.end()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
  try {
    const metadata = join(root, "metadata")
    await writeMetadata(metadata)
    vi.doMock(inTemplate("simetra.config.ts"), () => ({
      default: {
        metadataDir: relative(TEMPLATE, metadata),
        generatedDir: "generated",
      },
    }))
    const { generateCatalogs } =
      await import("../../template/scripts/generate-catalogs.mjs")
    await generateCatalogs(join(root, "generated"))
    const catalog = JSON.parse(
      await readFile(join(root, "generated/runtime-catalog.json"), "utf8")
    ) as PreparedRun["catalog"]
    vi.doMock(inTemplate("generated/runtime-catalog.json"), () => ({
      default: catalog,
    }))
    const { appDsns, prepareDatabase, withDatabase } =
      await import("../../scripts/lib/app-database.mts")
    const dsns = appDsns(testSuperuserUrl(), database, loginSecrets())
    await prepareDatabase({
      database,
      maintenanceUrl: withDatabase(testSuperuserUrl(), "postgres"),
      dsns,
      origin,
      secret: SECRET,
    })
    return { database, metadata, catalog, dsns, close }
  } catch (error) {
    await close().catch(() => {})
    throw error
  }
}

export interface TemplateHost {
  /** Вхід шаблону: те, що в production дає Nitro. */
  entry: FetchHandler
  /** Відкладена робота, яку `defer` шаблону віддав у `waitUntil`. */
  deferred: Promise<unknown>[]
  /** Закриває пули, які відкрив шаблон; далі базу можна прибрати. */
  close(): Promise<void>
}

/** Імпортує вхід шаблону над базою прогону. */
export async function openHost(
  run: PreparedRun,
  origin: string
): Promise<TemplateHost> {
  const { agentOauthKeyEnv } =
    await import("../../scripts/lib/app-database.mts")
  for (const [key, value] of Object.entries({
    SIMETRA_APP_ORIGIN: origin,
    BETTER_AUTH_SECRET: SECRET,
    SIMETRA_RUNTIME_DATABASE_URL: run.dsns.SIMETRA_RUNTIME_DATABASE_URL,
    SIMETRA_AUTH_DATABASE_URL: run.dsns.SIMETRA_AUTH_DATABASE_URL,
    ...agentOauthKeyEnv(),
  }))
    vi.stubEnv(key, value)

  // Шаблон не віддає своїх пулів, тож тест запам'ятовує їх на з'єднанні
  const pools = new Set<pg.Pool>()
  const connect = pg.Pool.prototype.connect as (...args: unknown[]) => unknown
  const spy = vi.spyOn(pg.Pool.prototype, "connect") as unknown as MockInstance<
    typeof connect
  >
  spy.mockImplementation(function (this: pg.Pool, ...args) {
    pools.add(this)
    return connect.apply(this, args)
  })

  const deferred: Promise<unknown>[] = []
  // Обидва модулі видно лише з теки шаблону, тож підміна — за шляхом файлу
  vi.doMock(inTemplate("node_modules/nitro/dist/runtime/context.mjs"), () => ({
    useRequest: () => ({
      waitUntil: (work: Promise<unknown>) => void deferred.push(work),
    }),
  }))
  vi.doMock(
    inTemplate("node_modules/@tanstack/react-start/dist/esm/server.js"),
    () => ({
      createServerEntry: (entry: unknown) => entry,
      createStartHandler: () => pages,
      defaultStreamHandler: undefined,
      getRequest: () => {
        throw new Error("no Start request in this run")
      },
    })
  )
  const { default: server } = (await import(inTemplate("src/server.ts"))) as {
    default: { fetch: FetchHandler }
  }
  return {
    entry: server.fetch,
    deferred,
    close: async () => {
      const settled = await Promise.allSettled(deferred)
      spy.mockRestore()
      await Promise.all(
        [...pools].filter((pool) => !pool.ended).map((pool) => pool.end())
      )
      // Після пулів: збій фонової роботи валить прогін, а не лишає з'єднання
      const failed = settled.find((work) => work.status === "rejected")
      if (failed !== undefined) throw failed.reason
    },
  }
}

/**
 * Замість обробника Start: `/api/auth/*` — справжній Better Auth шаблону, а
 * `/agent/connect/<uid>` — показ і згода через справжній `agentInteraction()`
 * (екранів F5 ще немає). Решта шляхів — 404 із міткою, за якою видно підміну.
 */
async function pages(request: Request): Promise<Response> {
  const { pathname } = new URL(request.url)
  const [{ getAuth }, { agentInteraction }] = await Promise.all([
    import("../../template/src/server/auth"),
    import("../../template/src/server/agent-oauth"),
  ])
  if (pathname.startsWith("/api/auth/")) return getAuth().handler(request)
  if (!pathname.startsWith("/agent/connect/"))
    return new Response("test pages", { status: 404 })
  const interaction = await agentInteraction()
  if (request.method === "GET") {
    const details = await interaction.interactionDetails(request)
    return details.ok ? Response.json(details.value) : details.response
  }
  return interaction.submitConsent(
    request,
    (await request.json()) as { csrf: string; tenant: string }
  )
}
