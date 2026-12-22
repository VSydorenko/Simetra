// Екземпляр Better Auth для `simetra accounts-import` (прапорець `--auth`):
// команда пише облікові записи ядром Better Auth з опціями застосунку.
import { betterAuth } from "better-auth"
import pg from "pg"
import { authSchemaOptions, withAuthOptions } from "./auth-options.mjs"

/** `databaseUrl` — роль `simetra_auth`; `close` закриває пул екземпляра. */
export function openAccountAuth(databaseUrl) {
  const pool = new pg.Pool({
    connectionString: withAuthOptions(databaseUrl),
    max: 2,
  })
  // Обрив з'єднання між запитами не має валити процес
  pool.on("error", () => {})
  // Реєстрація вимкнена: імпорт пише облікові записи ядром, не маршрутами
  const auth = betterAuth(
    authSchemaOptions(pool, {
      origin: process.env.SIMETRA_APP_ORIGIN ?? "http://localhost:3000",
      secret: process.env.BETTER_AUTH_SECRET,
    })
  )
  return { auth, close: () => pool.end() }
}
