import { afterEach, describe, expect, it, vi } from "vitest"
import {
  agentOauthKeys,
  appOrigin,
  authSecret,
  authSettings,
  fileLimits,
  fileStorageConfig,
  signalsConfig,
  uploadPeakBytes,
} from "../src/server/config"
import { agentOauthKeyEnv } from "./agent-oauth-keys"
import { generateKey, mismatchedKey } from "./signal-keys"

afterEach(() => vi.unstubAllEnvs())

describe("appOrigin", () => {
  it("returns a canonical origin as is", () => {
    vi.stubEnv("SIMETRA_APP_ORIGIN", "https://a.test")
    expect(appOrigin()).toBe("https://a.test")
    vi.stubEnv("SIMETRA_APP_ORIGIN", "http://127.0.0.1:3000")
    expect(appOrigin()).toBe("http://127.0.0.1:3000")
  })

  it.each(["https://a.test/", "https://a.test/x", "null", "a.test", ""])(
    "refuses to start on %j",
    (value) => {
      vi.stubEnv("SIMETRA_APP_ORIGIN", value)
      expect(() => appOrigin()).toThrow(/SIMETRA_APP_ORIGIN/)
    }
  )

  it("refuses to start without the variable", () => {
    vi.stubEnv("SIMETRA_APP_ORIGIN", undefined)
    expect(() => appOrigin()).toThrow(/SIMETRA_APP_ORIGIN/)
  })
})

describe("authSecret", () => {
  it("throws in production without a secret", () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.stubEnv("BETTER_AUTH_SECRET", undefined)
    expect(() => authSecret()).toThrow(/BETTER_AUTH_SECRET/)
    vi.stubEnv("BETTER_AUTH_SECRET", "")
    expect(() => authSecret()).toThrow(/BETTER_AUTH_SECRET/)
  })

  it("returns the secret in production", () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.stubEnv("BETTER_AUTH_SECRET", "s3cret")
    expect(authSecret()).toBe("s3cret")
  })

  it("allows no secret outside production", () => {
    vi.stubEnv("NODE_ENV", "development")
    vi.stubEnv("BETTER_AUTH_SECRET", undefined)
    expect(authSecret()).toBeUndefined()
  })
})

describe("signalsConfig", () => {
  const url = "wss://signals.test/connection/websocket"

  it("is undefined when neither variable is set", () => {
    vi.stubEnv("SIMETRA_SIGNALS_URL", undefined)
    vi.stubEnv("SIMETRA_SIGNALS_KEYS", undefined)
    expect(signalsConfig()).toBeUndefined()
  })

  it("parses the url and the keys with dates", async () => {
    const key = await generateKey("k1")
    vi.stubEnv("SIMETRA_SIGNALS_URL", url)
    vi.stubEnv(
      "SIMETRA_SIGNALS_KEYS",
      JSON.stringify([{ ...key, retiredAt: "2021-01-01T00:00:00.000Z" }])
    )
    const config = signalsConfig()
    expect(config?.url).toBe(url)
    expect(config?.keys[0]?.kid).toBe("k1")
    expect(config?.keys[0]?.addedAt).toEqual(new Date("2020-01-01T00:00:00Z"))
    expect(config?.keys[0]?.retiredAt).toEqual(new Date("2021-01-01T00:00:00Z"))
  })

  it("refuses the url without the keys and the keys without the url", async () => {
    const key = await generateKey("k1")
    vi.stubEnv("SIMETRA_SIGNALS_URL", url)
    vi.stubEnv("SIMETRA_SIGNALS_KEYS", undefined)
    expect(() => signalsConfig()).toThrow(/together/)
    vi.stubEnv("SIMETRA_SIGNALS_URL", undefined)
    vi.stubEnv("SIMETRA_SIGNALS_KEYS", JSON.stringify([key]))
    expect(() => signalsConfig()).toThrow(/together/)
  })

  it.each(["http://signals.test", "signals.test", "https://a.test"])(
    "refuses a non-websocket url %j",
    async (value) => {
      vi.stubEnv("SIMETRA_SIGNALS_URL", value)
      vi.stubEnv(
        "SIMETRA_SIGNALS_KEYS",
        JSON.stringify([await generateKey("k")])
      )
      expect(() => signalsConfig()).toThrow(/SIMETRA_SIGNALS_URL/)
    }
  )

  it("refuses invalid JSON without echoing the value", () => {
    vi.stubEnv("SIMETRA_SIGNALS_URL", url)
    vi.stubEnv("SIMETRA_SIGNALS_KEYS", '[{"d":"secret-material"')
    expect(() => signalsConfig()).toThrow(/not valid JSON/)
    expect(() => signalsConfig()).not.toThrow(/secret-material/)
  })

  it("refuses malformed keys arrays and key members", async () => {
    const key = await generateKey("k1")
    vi.stubEnv("SIMETRA_SIGNALS_URL", url)
    const cases = [
      "{}",
      "[]",
      JSON.stringify([{ ...key, kid: "" }]),
      JSON.stringify([
        { ...key, privateJwk: { ...key.privateJwk, kty: "RSA" } },
      ]),
      JSON.stringify([
        { ...key, privateJwk: { ...key.privateJwk, crv: "P-256" } },
      ]),
      JSON.stringify([{ ...key, privateJwk: { kty: "OKP", crv: "Ed25519" } }]),
      JSON.stringify([{ ...key, addedAt: "not a date" }]),
      JSON.stringify([{ ...key, retiredAt: 5 }]),
      JSON.stringify([5]),
    ]
    for (const value of cases) {
      vi.stubEnv("SIMETRA_SIGNALS_KEYS", value)
      expect(() => signalsConfig(), value.slice(0, 40)).toThrow(
        /SIMETRA_SIGNALS_KEYS/
      )
    }
  })

  it("refuses x that does not match d without echoing key material", async () => {
    const key = await mismatchedKey("k1")
    vi.stubEnv("SIMETRA_SIGNALS_URL", url)
    vi.stubEnv("SIMETRA_SIGNALS_KEYS", JSON.stringify([key]))
    expect(() => signalsConfig()).toThrow(/"k1".*x must match d/)
    expect(() => signalsConfig()).not.toThrow(key.privateJwk.d)
  })

  it.each(["5", "2020", "Jan 1 2020", "2020-01-01", "2020-01-01T00:00:00"])(
    "refuses a non-ISO date %j",
    async (value) => {
      const key = await generateKey("k1")
      vi.stubEnv("SIMETRA_SIGNALS_URL", url)
      vi.stubEnv(
        "SIMETRA_SIGNALS_KEYS",
        JSON.stringify([{ ...key, addedAt: value }])
      )
      expect(() => signalsConfig()).toThrow(/ISO date/)
    }
  )

  it("refuses a repeated kid", async () => {
    const key = await generateKey("same")
    vi.stubEnv("SIMETRA_SIGNALS_URL", url)
    vi.stubEnv("SIMETRA_SIGNALS_KEYS", JSON.stringify([key, key]))
    expect(() => signalsConfig()).toThrow(/repeated/)
  })
})

describe("agentOauthKeys (Р-F4-1)", () => {
  const COOKIE = "SIMETRA_AGENT_OAUTH_COOKIE_KEYS"
  const SIGNING = "SIMETRA_AGENT_OAUTH_SIGNING_KEY"

  it("throws in production without both variables", () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.stubEnv(COOKIE, undefined)
    vi.stubEnv(SIGNING, "")
    expect(() => agentOauthKeys()).toThrow(
      `${COOKIE} and ${SIGNING} are required in production`
    )
  })

  it("is undefined outside production without both variables", () => {
    vi.stubEnv("NODE_ENV", "development")
    vi.stubEnv(COOKIE, undefined)
    vi.stubEnv(SIGNING, undefined)
    expect(agentOauthKeys()).toBeUndefined()
  })

  it("parses both variables", async () => {
    const env = await agentOauthKeyEnv()
    vi.stubEnv(COOKIE, env.cookieKeys)
    vi.stubEnv(SIGNING, env.signingKey)
    const jwk = JSON.parse(env.signingKey) as Record<string, string>
    expect(agentOauthKeys()).toEqual({
      cookieKeys: JSON.parse(env.cookieKeys),
      signingKey: { kty: "OKP", crv: "Ed25519", x: jwk.x, d: jwk.d },
    })
  })

  it("refuses one variable without the other in any environment", async () => {
    const env = await agentOauthKeyEnv()
    vi.stubEnv("NODE_ENV", "development")
    vi.stubEnv(COOKIE, env.cookieKeys)
    vi.stubEnv(SIGNING, undefined)
    expect(() => agentOauthKeys()).toThrow(/set together or not at all/)
    vi.stubEnv(COOKIE, undefined)
    vi.stubEnv(SIGNING, env.signingKey)
    expect(() => agentOauthKeys()).toThrow(/set together or not at all/)
  })

  it.each([
    ["not JSON", "{"],
    ["an empty array", "[]"],
    ["a short key", JSON.stringify(["short"])],
    ["a non-string key", JSON.stringify([42])],
  ])("refuses cookie keys that are %s", async (_name, value) => {
    const env = await agentOauthKeyEnv()
    vi.stubEnv(COOKIE, value)
    vi.stubEnv(SIGNING, env.signingKey)
    expect(() => agentOauthKeys()).toThrow(COOKIE)
  })

  it("refuses a malformed or mismatched signing key without echoing key material", async () => {
    const env = await agentOauthKeyEnv()
    const other = JSON.parse((await agentOauthKeyEnv()).signingKey) as {
      x: string
    }
    const jwk = JSON.parse(env.signingKey) as { x: string; d: string }
    vi.stubEnv(COOKIE, env.cookieKeys)
    for (const value of [
      "{",
      "[]",
      JSON.stringify({ kty: "RSA", x: jwk.x, d: jwk.d }),
      JSON.stringify({ kty: "OKP", crv: "Ed25519", x: jwk.x }),
      JSON.stringify({ ...jwk, x: other.x }),
    ]) {
      vi.stubEnv(SIGNING, value)
      let message = ""
      try {
        agentOauthKeys()
      } catch (error) {
        message = (error as Error).message
      }
      expect(message).toContain(SIGNING)
      expect(message).not.toContain(jwk.d)
    }
  })
})

describe("authSettings", () => {
  const clear = () => {
    for (const name of [
      "SIMETRA_SIGN_UP",
      "SIMETRA_SIGN_IN_METHODS",
      "SIMETRA_OAUTH_GOOGLE_CLIENT_ID",
      "SIMETRA_OAUTH_GOOGLE_CLIENT_SECRET",
      "SIMETRA_OAUTH_GITHUB_CLIENT_ID",
      "SIMETRA_OAUTH_GITHUB_CLIENT_SECRET",
    ]) {
      vi.stubEnv(name, undefined)
    }
  }

  it("defaults to a closed sign-up and password only", () => {
    clear()
    expect(authSettings()).toEqual({
      signUp: "closed",
      password: true,
      emailCode: false,
      providers: [],
    })
  })

  it("reads an empty SIMETRA_SIGN_UP as closed", () => {
    clear()
    vi.stubEnv("SIMETRA_SIGN_UP", "")
    expect(authSettings().signUp).toBe("closed")
  })

  it("reads sign-up, methods and provider credentials", () => {
    clear()
    vi.stubEnv("SIMETRA_SIGN_UP", "open")
    vi.stubEnv("SIMETRA_SIGN_IN_METHODS", "email-code, github")
    vi.stubEnv("SIMETRA_OAUTH_GITHUB_CLIENT_ID", "gh-id")
    vi.stubEnv("SIMETRA_OAUTH_GITHUB_CLIENT_SECRET", "gh-secret")
    expect(authSettings()).toEqual({
      signUp: "open",
      password: false,
      emailCode: true,
      providers: [
        { id: "github", clientId: "gh-id", clientSecret: "gh-secret" },
      ],
    })
  })

  it.each([
    ["SIMETRA_SIGN_UP", "maybe", /SIMETRA_SIGN_UP/],
    ["SIMETRA_SIGN_IN_METHODS", "password,facebook", /SIMETRA_SIGN_IN_METHODS/],
    ["SIMETRA_SIGN_IN_METHODS", "password,", /SIMETRA_SIGN_IN_METHODS/],
    ["SIMETRA_SIGN_IN_METHODS", ",", /SIMETRA_SIGN_IN_METHODS/],
    // Типовий пароль дає лише відсутня змінна: порожній перелік — відмова
    // старту (`docs/architecture/host-template.md` «Будова»), а не мовчки
    // ввімкнений пароль
    ["SIMETRA_SIGN_IN_METHODS", "", /SIMETRA_SIGN_IN_METHODS/],
    ["SIMETRA_SIGN_IN_METHODS", "  ", /SIMETRA_SIGN_IN_METHODS/],
    ["SIMETRA_SIGN_IN_METHODS", " , ", /SIMETRA_SIGN_IN_METHODS/],
  ])("refuses %s=%j", (name, value, pattern) => {
    clear()
    vi.stubEnv(name, value)
    expect(() => authSettings()).toThrow(pattern)
  })

  it.each([
    "SIMETRA_OAUTH_GOOGLE_CLIENT_ID",
    "SIMETRA_OAUTH_GOOGLE_CLIENT_SECRET",
  ])(
    "refuses a provider without %s and does not leak the other value",
    (missing) => {
      clear()
      vi.stubEnv("SIMETRA_SIGN_IN_METHODS", "google")
      vi.stubEnv("SIMETRA_OAUTH_GOOGLE_CLIENT_ID", "visible-id")
      vi.stubEnv("SIMETRA_OAUTH_GOOGLE_CLIENT_SECRET", "top-secret")
      vi.stubEnv(missing, undefined)
      let message = ""
      try {
        authSettings()
      } catch (error) {
        message = (error as Error).message
      }
      expect(message).toContain(missing)
      expect(message).not.toContain("top-secret")
    }
  )

  it("does not demand credentials of a provider that is not enabled", () => {
    clear()
    vi.stubEnv("SIMETRA_SIGN_IN_METHODS", "password")
    expect(() => authSettings()).not.toThrow()
  })
})

describe("fileStorageConfig", () => {
  const S3 = {
    SIMETRA_S3_ENDPOINT: "http://127.0.0.1:3900",
    SIMETRA_S3_BUCKET: "files",
    SIMETRA_S3_ACCESS_KEY_ID: "key-id",
    SIMETRA_S3_SECRET_ACCESS_KEY: "secret-key-value",
    SIMETRA_S3_REGION: "garage",
  }
  const setAll = (except?: string) => {
    for (const [name, value] of Object.entries(S3))
      vi.stubEnv(name, name === except ? undefined : value)
  }

  it("is undefined when none of the variables is set", () => {
    for (const name of Object.keys(S3)) vi.stubEnv(name, undefined)
    expect(fileStorageConfig()).toBeUndefined()
  })

  it("reads the five variables", () => {
    setAll()
    expect(fileStorageConfig()).toEqual({
      endpoint: S3.SIMETRA_S3_ENDPOINT,
      bucket: "files",
      accessKeyId: "key-id",
      secretAccessKey: "secret-key-value",
      region: "garage",
    })
  })

  it.each(Object.keys(S3))(
    "refuses a set without %s with a stable code and no values",
    (missing) => {
      setAll(missing)
      let message = ""
      try {
        fileStorageConfig()
      } catch (error) {
        message = (error as Error).message
      }
      expect(message).toContain(missing)
      expect(message).toContain("(files-config-incomplete)")
      expect(message).not.toContain("secret-key-value")
    }
  )

  it("treats an empty variable as not set", () => {
    setAll()
    vi.stubEnv("SIMETRA_S3_REGION", "")
    expect(() => fileStorageConfig()).toThrow(/files-config-incomplete/)
  })

  it("refuses an endpoint that is not an http(s) URL", () => {
    setAll()
    vi.stubEnv("SIMETRA_S3_ENDPOINT", "garage:3900")
    expect(() => fileStorageConfig()).toThrow(/\(files-config-invalid\)/)
  })
})

describe("fileLimits", () => {
  const NAMES = [
    "SIMETRA_FILES_CONCURRENT_UPLOADS",
    "SIMETRA_FILES_BUFFER_BUDGET_BYTES",
    "SIMETRA_FILES_ATTACH_WINDOW_SECONDS",
  ]
  const clear = () => {
    for (const name of NAMES) vi.stubEnv(name, undefined)
  }

  it("has defaults, with a window of at most ten minutes", () => {
    clear()
    expect(fileLimits()).toEqual({
      concurrentUploadsPerUser: 4,
      bufferBudgetBytes: 256 * 1024 * 1024,
      attachWindowMs: 600_000,
    })
  })

  it("reads the options from the environment", () => {
    clear()
    vi.stubEnv("SIMETRA_FILES_CONCURRENT_UPLOADS", "2")
    vi.stubEnv("SIMETRA_FILES_BUFFER_BUDGET_BYTES", "1048576")
    vi.stubEnv("SIMETRA_FILES_ATTACH_WINDOW_SECONDS", "30")
    expect(fileLimits()).toEqual({
      concurrentUploadsPerUser: 2,
      bufferBudgetBytes: 1_048_576,
      attachWindowMs: 30_000,
    })
  })

  it.each([
    ["SIMETRA_FILES_CONCURRENT_UPLOADS", "0"],
    ["SIMETRA_FILES_CONCURRENT_UPLOADS", "two"],
    ["SIMETRA_FILES_BUFFER_BUDGET_BYTES", "-1"],
    ["SIMETRA_FILES_BUFFER_BUDGET_BYTES", "1.5"],
    ["SIMETRA_FILES_ATTACH_WINDOW_SECONDS", "601"],
  ])("refuses %s=%s with a stable code", (name, value) => {
    clear()
    vi.stubEnv(name, value)
    expect(() => fileLimits()).toThrow(
      new RegExp(`${name}.*\\(files-limit-invalid\\)`)
    )
  })

  it("counts the peak of one upload as twice maxBytes", () => {
    expect(uploadPeakBytes(1000)).toBe(2000)
  })
})
