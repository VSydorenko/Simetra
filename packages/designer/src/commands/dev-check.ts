import { defineCommand } from "citty"
import pg from "pg"
import type { RunResult } from "../cli/command"
import { DEFAULT_DATABASE_URL_ENV } from "../tools/hints"
import {
  assertDevelopmentDatabase,
  assertLocalHost,
} from "../testing/development"
import { TestingError } from "../testing/errors"

// Перевірка бази розробника для скриптів шаблону (`dev-user`, `seed`,
// `db-setup`): та сама реалізація, що в запобіжнику даних і вході `testing`,
// а не копія в шаблоні. DSN — лише зі змінної: argv видно в `ps`.
export default defineCommand({
  meta: {
    name: "dev-check",
    description: `Refuse unless ${DEFAULT_DATABASE_URL_ENV} points at a development database on this machine (loopback or a unix socket, and the database-level setting simetra.environment = 'development')`,
  },
  args: {
    "host-only": {
      type: "boolean",
      description:
        "Check only the host, without connecting (the flag is not set yet)",
    },
  },
  async run({ args }) {
    const result = await runDevCheck(
      { hostOnly: args["host-only"] === true },
      process.env
    )
    process.stdout.write(result.stdout)
    process.stderr.write(result.stderr)
    process.exitCode = result.exitCode
  },
})

/**
 * Не викликає `process.exit`: тести проганяють команду в процесі. Відмова —
 * код 1 і код `testing.*` у stderr; рядок підключення в текст не потрапляє.
 */
export async function runDevCheck(
  o: { hostOnly: boolean },
  env: NodeJS.ProcessEnv
): Promise<RunResult> {
  const fail = (exitCode: 1 | 2, line: string): RunResult => ({
    exitCode,
    stdout: "",
    stderr: `simetra dev-check: ${line}\n`,
  })
  const dsn = env[DEFAULT_DATABASE_URL_ENV]
  if (dsn === undefined || dsn === "")
    return fail(2, `${DEFAULT_DATABASE_URL_ENV} is not set`)
  try {
    // Хост — до з'єднання: інакше пароль пішов би на чужий сервер
    assertLocalHost(dsn)
    if (!o.hostOnly) {
      const client = new pg.Client({ connectionString: dsn })
      // Обрив backend між запитами не має валити процес
      client.on("error", () => {})
      try {
        await client.connect()
        await assertDevelopmentDatabase(client)
      } finally {
        await client.end().catch(() => {})
      }
    }
  } catch (error) {
    if (error instanceof TestingError)
      return fail(1, `${error.code}: ${error.message}`)
    // Текст драйвера не несе пароля, а без нього причину не знайти
    return fail(
      1,
      `cannot check the database: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  return {
    exitCode: 0,
    stdout: o.hostOnly
      ? "The database host is on this machine.\n"
      : "The database is a development database on this machine.\n",
    stderr: "",
  }
}
