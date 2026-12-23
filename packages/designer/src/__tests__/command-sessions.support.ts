import pg from "pg"
import {
  COMMAND_SETTING,
  PLATFORM_ROLES,
  SESSION_CLAIMS_SETTING,
  type CommandContext,
} from "simetra/model"
import {
  claimsFor,
  setLocalSetting,
  superuserClient,
} from "../../../simetra/test/support"

/** Сесії команд для тестів, де дві транзакції чекають одна на одну. */

export async function session(url: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  return client
}

/**
 * Початок команди в сесії: `BEGIN` → claims → контекст → роль команд, як
 * `runCommand`. Транзакцію завершує той, хто кличе: замок має пережити крок.
 */
export async function openCommand(
  client: pg.Client,
  user: string,
  context: CommandContext,
  isolation = "READ COMMITTED"
): Promise<void> {
  await client.query(`BEGIN ISOLATION LEVEL ${isolation}`)
  await setLocalSetting(
    client,
    SESSION_CLAIMS_SETTING,
    JSON.stringify(claimsFor("user", user))
  )
  await setLocalSetting(client, COMMAND_SETTING, JSON.stringify(context))
  await client.query(`SET LOCAL ROLE ${PLATFORM_ROLES.command}`)
}

/** Помилка Postgres кроку чи `undefined`: відмова — очікуваний результат. */
export async function failureOf(step: Promise<unknown>): Promise<unknown> {
  try {
    await step
    return undefined
  } catch (error) {
    if (!(error instanceof pg.DatabaseError)) throw error
    return error
  }
}

/**
 * Спостерігач замків — суперкористувач стека: подію очікування бекенда
 * `pg_stat_activity` показує лише ролям з правами його входу, а сесії адреси
 * тестів на `postgres` входять суперкористувачем, тож власник бачив би `NULL`
 * і замка не дочекався б.
 */
export async function withObserver<T>(fn: (observer: pg.Client) => Promise<T>) {
  const observer = await superuserClient()
  try {
    return await fn(observer)
  } finally {
    await observer.end()
  }
}
