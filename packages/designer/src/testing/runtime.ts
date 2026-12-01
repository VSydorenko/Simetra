// Рантайм команд прогону (спека тестового входу §2–§3): операції від імені
// користувача в процесі, без CLI й HTTP, на пулі входу рантайму бази, яку
// перевірено до створення рантайму.
import pg from "pg"
import type {
  CommandResult,
  Operation,
  ReadQuery,
  ReadResultOf,
  SessionClaims,
} from "simetra/model"
import {
  createCommandRuntime,
  fromPgPool,
  type CommandRunOptions,
  type CommandRuntime,
  type CommandRuntimeOptions,
  type Workspace,
} from "simetra/server"
import { assertDevelopmentDatabase, assertLocalHost } from "./development"
import type { RunDatabase } from "./run-database"

/** Operations on behalf of one user, see {@link TestRuntime.as}. */
export interface TestUserRuntime {
  /** `CommandRuntime.run` with the user's session. */
  run(
    input: Operation | readonly Operation[],
    options?: CommandRunOptions
  ): Promise<CommandResult>
  /** `CommandRuntime.read` with the user's session. */
  read<Q extends ReadQuery>(query: Q): Promise<ReadResultOf<Q>>
  /** `CommandRuntime.workspaces` with the user's session, in process. */
  workspaces(): Promise<Workspace[]>
}

/** The command runtime of a run database, made by {@link createTestRuntime}. */
export interface TestRuntime {
  readonly runtime: CommandRuntime
  /**
   * The runtime on behalf of `user` (for example a `TestUser`): claims
   * `{ sub, is_anonymous: false }`, `sub` lowercased as the template's
   * session adapter does.
   */
  as(user: { id: string }): TestUserRuntime
  /** Ends the runtime pool; call it before dropping the run database. */
  close(): Promise<void>
}

/**
 * Creates the command runtime (`createCommandRuntime` of `simetra/server`)
 * of the run database `db` on a pool of its runtime login, in process.
 * `catalog` is the runtime catalog (`runtime-catalog.json`) of the applied
 * model. Before the runtime is created the run database is checked as a
 * development database on a connection of that pool. Throws
 * {@link TestingError} `testing.not-local` or `testing.not-development`; the
 * runtime's own refusals (`CommandFailure`) pass as they are.
 */
export async function createTestRuntime(o: {
  db: Pick<RunDatabase, "urls">
  catalog: unknown
  objectModules?: CommandRuntimeOptions["objectModules"]
}): Promise<TestRuntime> {
  // Хост — до з'єднання: пароль входу рантайму не йде на чужий сервер
  assertLocalHost(o.db.urls.runtime)
  const pool = new pg.Pool({ connectionString: o.db.urls.runtime })
  // Обрив простого клієнта не має валити процес тестів: причина дійде запитом
  pool.on("error", () => {})
  try {
    // Пул веде на одну базу за одним DSN: перевірене з'єднання — та сама
    // база, у яку писатимуть інші з'єднання пулу
    const client = await pool.connect()
    try {
      await assertDevelopmentDatabase(client)
    } finally {
      client.release()
    }
    const runtime = await createCommandRuntime({
      database: fromPgPool(pool),
      catalog: o.catalog,
      ...(o.objectModules === undefined
        ? {}
        : { objectModules: o.objectModules }),
    })
    return {
      runtime,
      as(user) {
        const claims: SessionClaims = {
          sub: user.id.toLowerCase(),
          is_anonymous: false,
        }
        return {
          run: (input, options) => runtime.run(claims, input, options),
          read: (query) => runtime.read(claims, query),
          workspaces: () => runtime.workspaces(claims, { inProcess: true }),
        }
      },
      close: () => pool.end(),
    }
  } catch (error) {
    await pool.end()
    throw error
  }
}
