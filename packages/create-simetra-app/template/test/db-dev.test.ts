import { describe, expect, it } from "vitest"
import { signalsConfig } from "../src/server/config"
import { devEnvironment, renderEnvFile } from "../scripts/db-dev.mjs"
import { generateSignalsKeys } from "../scripts/signals-keys.mjs"

describe("dev stack environment", () => {
  it("names the login roles of the postgres profile and keeps passwords out of argv-sized DSN hazards", async () => {
    const env = await devEnvironment({
      port: 54555,
      passwords: { owner: "aa", auth: "bb", runtime: "cc", signals: "dd" },
    })
    expect(env.SIMETRA_OWNER_DATABASE_URL).toBe(
      "postgresql://simetra_owner:aa@127.0.0.1:54555/app"
    )
    expect(env.SIMETRA_RUNTIME_DATABASE_URL).toMatch(
      /^postgresql:\/\/simetra_runtime:cc@/
    )
    expect(env.SIMETRA_SIGNALS_DATABASE_URL).toMatch(/:dd@127\.0\.0\.1:54555/)
    // Паролі за замовчуванням — hex: у DSN їх кодувати не треба
    const fresh = await devEnvironment()
    expect(fresh.SIMETRA_OWNER_DEV_PASSWORD).toMatch(/^[0-9a-f]{36}$/)
    expect(fresh.SIMETRA_OWNER_DEV_PASSWORD).not.toBe(
      fresh.SIMETRA_AUTH_DEV_PASSWORD
    )
  })

  it("writes one NAME=value line per variable", async () => {
    const text = renderEnvFile(await devEnvironment())
    const lines = text.split("\n").filter((l) => l !== "" && l[0] !== "#")
    expect(lines.every((l) => /^[A-Z_]+=./.test(l))).toBe(true)
  })

  it("generates keys that the host accepts as SIMETRA_SIGNALS_KEYS", async () => {
    const before = { ...process.env }
    try {
      process.env.SIMETRA_SIGNALS_KEYS = await generateSignalsKeys()
      process.env.SIMETRA_SIGNALS_URL =
        "ws://127.0.0.1:8000/connection/websocket"
      const parsed = signalsConfig()
      expect(parsed?.keys).toHaveLength(1)
      expect(parsed?.keys[0]?.privateJwk.crv).toBe("Ed25519")
    } finally {
      process.env = before
    }
  })

  it("the generated env file value of the keys loads through the same parser", async () => {
    const env = await devEnvironment()
    const quoted = env.SIMETRA_SIGNALS_KEYS
    expect(quoted.startsWith("'") && quoted.endsWith("'")).toBe(true)
    expect(JSON.parse(quoted.slice(1, -1))).toHaveLength(1)
  })
})
