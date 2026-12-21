// База прогону для DB-тестів шаблону (Р-974-5): копія шаблону прогону, який
// готує `global-setup.ts`, і адмін-DSN до неї того самого суперкористувача —
// наглядач тесту й зняття ознаки розробника для кейсів відмови. Лише
// публічний вхід і власна тека: шаблон збирається поза монорепо.
import {
  createRunDatabase,
  type RunDatabase,
} from "@simetrajs/designer/testing"
import pg from "pg"
import { inject } from "vitest"
import { maintenanceUrl } from "./global-setup"

function superuserUrl(): string {
  const url = process.env.SIMETRA_SUPERUSER_DATABASE_URL
  // globalSetup уже відмовив би без змінної; воркер її успадковує
  if (url === undefined || url === "")
    throw new Error("SIMETRA_SUPERUSER_DATABASE_URL is not set")
  return url
}

/**
 * Нова база прогону для файлу тестів: тег прогону (`SIMETRA_TEST_TAG`) в
 * імені дає прибиральнику й сторожу впізнати її як базу цього прогону.
 */
export function openRunDatabase(): Promise<RunDatabase> {
  return createRunDatabase({
    adminUrl: maintenanceUrl(superuserUrl()),
    template: inject("runTemplate"),
    tag: process.env.SIMETRA_TEST_TAG || undefined,
  })
}

/** DSN суперкористувача до бази `database` того самого сервера. */
export function adminDsn(database: string): string {
  const url = new URL(superuserUrl())
  url.pathname = `/${database}`
  return url.toString()
}

/** `fn` на з'єднанні суперкористувача з базою `database`. */
export async function asAdmin<T>(
  database: string,
  fn: (client: pg.Client) => Promise<T>
): Promise<T> {
  const client = new pg.Client({ connectionString: adminDsn(database) })
  await client.connect()
  try {
    return await fn(client)
  } finally {
    await client.end()
  }
}

/**
 * Ставить чи знімає ознаку розробника рівня бази: база прогону народжується з
 * нею, а кейс відмови потребує бази без неї.
 */
export function setDevelopmentFlag(
  database: string,
  on: boolean
): Promise<void> {
  const db = `"${database.replaceAll('"', '""')}"`
  return asAdmin("postgres", async (client) => {
    await client.query(
      on
        ? `ALTER DATABASE ${db} SET simetra.environment = 'development'`
        : `ALTER DATABASE ${db} RESET simetra.environment`
    )
  })
}
