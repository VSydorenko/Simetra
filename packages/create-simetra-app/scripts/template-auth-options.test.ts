import type { Pool } from "pg"
import { describe, expect, it } from "vitest"
import { testAuthOptions } from "../../simetra/test/db/better-auth"
import { authOptions } from "../template/src/server/auth"
import type { MailTransport } from "../template/src/server/mail"

// Звірка між пакетами (Р-974-5): DB-тести `simetra` мігрують схему Better Auth
// за `testAuthOptions`, а шаблон працює за `authOptions`. Звірка має сенс лише
// в монорепо, тож живе тут, а не в шаблоні, який збирається поза ним.
const pool = {} as Pool
const mail: MailTransport = { send: () => Promise.resolve() }

describe("simetra test Better Auth options", () => {
  it("carry the plugin set of the template runtime", () => {
    const ids = (options: { plugins: { id: string }[] }) =>
      options.plugins.map((plugin) => plugin.id).sort()
    // Усі плагіни рантайму: `emailOTP` додається лише з `email-code`
    const runtime = ids(
      authOptions(
        pool,
        "https://app.test",
        "secret",
        { signUp: "closed", password: true, emailCode: true, providers: [] },
        mail
      )
    )
    expect(runtime).toEqual(["anonymous", "email-otp"])
    expect(ids(testAuthOptions(pool))).toEqual(runtime)
  })
})
