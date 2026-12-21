import { readFileSync } from "node:fs"
import { getAuthTables } from "better-auth/db"
import type { Pool } from "pg"
import { describe, expect, it } from "vitest"
import { authOptions } from "../src/server/auth"
import type { MailTransport } from "../src/server/mail"
import { authSchemaOptions } from "../scripts/auth-options.mjs"

// `db-setup` мігрує схему за опціями скрипта, а рантайм працює за
// `src/server/auth.ts`: розбіжність у формі схеми лишила б рантайм без
// таблиці (так було з `rateLimit`). Звірку з `testAuthOptions` пакета
// `simetra` веде unit-тест `create-simetra-app` (`scripts/`): вона має сенс
// лише в монорепо.
const pool = {} as Pool
const ORIGIN = "https://app.test"
const mail: MailTransport = { send: () => Promise.resolve() }
// Усі плагіни рантайму: `emailOTP` додається лише з `email-code`
const runtimeOptions = authOptions(
  pool,
  ORIGIN,
  "secret",
  { signUp: "closed", password: true, emailCode: true, providers: [] },
  mail
)

/** Форма схеми: таблиця → її колонки. */
function shape(options: Parameters<typeof getAuthTables>[0]) {
  return Object.fromEntries(
    Object.entries(getAuthTables(options))
      .map(([key, table]) => [
        `${key}:${table.modelName}`,
        Object.entries(table.fields)
          .map(([field, attribute]) => `${field}:${attribute.type}`)
          .sort(),
      ])
      .sort(([a], [b]) => String(a).localeCompare(String(b)))
  )
}

describe("script Better Auth options", () => {
  const runtime = shape(runtimeOptions)

  it("shape the same schema as the runtime options", () => {
    expect(
      shape(authSchemaOptions(pool, { origin: ORIGIN, secret: "secret" }))
    ).toEqual(runtime)
    expect(
      shape(
        authSchemaOptions(pool, {
          origin: ORIGIN,
          secret: "secret",
          signUp: true,
        })
      )
    ).toEqual(runtime)
  })

  // `emailOTP` таблиць не додає: форма схеми цієї розбіжності не бачить
  it("carry the plugin set of the runtime", () => {
    const ids = (options: { plugins: { id: string }[] }) =>
      options.plugins.map((plugin) => plugin.id).sort()
    const runtime = ids(runtimeOptions)
    expect(runtime).toEqual(["anonymous", "email-otp"])
    expect(
      ids(authSchemaOptions(pool, { origin: ORIGIN, secret: "secret" }))
    ).toEqual(runtime)
  })

  it("include the rate-limit table that the runtime limiter uses", () => {
    expect(Object.keys(runtime).some((k) => k.startsWith("rateLimit"))).toBe(
      true
    )
  })

  // Імпорт облікових записів пише їх ядром, не маршрутами: реєстрація в
  // опціях скрипта вимкнена, а скрипт імпорту не вмикає її аргументом `signUp`
  it("keep sign-up disabled by default and the import script never enables it", () => {
    const options = authSchemaOptions(pool, {
      origin: ORIGIN,
      secret: "secret",
    })
    expect(options.emailAndPassword.disableSignUp).toBe(true)
    const script = readFileSync(
      new URL("../scripts/import-accounts.mjs", import.meta.url),
      "utf8"
    )
    expect(script).not.toMatch(/signUp/)
  })
})
