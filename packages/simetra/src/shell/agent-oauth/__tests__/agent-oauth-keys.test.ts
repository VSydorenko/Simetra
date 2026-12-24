import { hkdfSync } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { agentOauthKeys } from "../key-env"
import { agentInputHashKey } from "../keys"
import { eventsNamed, fullSink, testKeyEnv, testKeys } from "./support"

afterEach(() => vi.unstubAllEnvs())

describe("agentOauthKeys (Р-F4-1)", () => {
  const COOKIE = "SIMETRA_AGENT_OAUTH_COOKIE_KEYS"
  const SIGNING = "SIMETRA_AGENT_OAUTH_SIGNING_KEY"

  it("throws in production without both variables", () => {
    expect(() =>
      agentOauthKeys({ NODE_ENV: "production", [SIGNING]: "" })
    ).toThrow(`${COOKIE} and ${SIGNING} are required in production`)
  })

  it("is undefined outside production without both variables", () => {
    expect(agentOauthKeys({ NODE_ENV: "development" })).toBeUndefined()
  })

  it("parses both variables", () => {
    const env = testKeyEnv()
    const jwk = JSON.parse(env.signingKey) as Record<string, string>
    expect(
      agentOauthKeys({ [COOKIE]: env.cookieKeys, [SIGNING]: env.signingKey })
    ).toEqual({
      cookieKeys: JSON.parse(env.cookieKeys),
      signingKey: { kty: "OKP", crv: "Ed25519", x: jwk.x, d: jwk.d },
    })
  })

  it("refuses one variable without the other in any environment", () => {
    const env = testKeyEnv()
    const NODE_ENV = "development"
    expect(() =>
      agentOauthKeys({ NODE_ENV, [COOKIE]: env.cookieKeys })
    ).toThrow(/set together or not at all/)
    expect(() =>
      agentOauthKeys({ NODE_ENV, [SIGNING]: env.signingKey })
    ).toThrow(/set together or not at all/)
  })

  it.each([
    ["not JSON", "{"],
    ["an empty array", "[]"],
    ["a short key", JSON.stringify(["short"])],
    ["a non-string key", JSON.stringify([42])],
  ])("refuses cookie keys that are %s", (_name, value) => {
    expect(() =>
      agentOauthKeys({ [COOKIE]: value, [SIGNING]: testKeyEnv().signingKey })
    ).toThrow(COOKIE)
  })

  // Початок тексту — що не так, кінець — код; між ними правило й виправлення
  it.each<[string, Record<string, string>, RegExp]>([
    [
      "production without both variables",
      { NODE_ENV: "production" },
      /^\S+ and \S+ are required in production: .+ \(agent-oauth\.keys-required\)$/,
    ],
    [
      "production without the signing key",
      { NODE_ENV: "production", [COOKIE]: "[]" },
      /must be set together or not at all: .+ Set SIMETRA_AGENT_OAUTH_SIGNING_KEY too.+ \(agent-oauth\.keys-required\)$/,
    ],
    [
      "development without the cookie keys",
      { NODE_ENV: "development", [SIGNING]: "{}" },
      /must be set together or not at all: .+ Set SIMETRA_AGENT_OAUTH_COOKIE_KEYS too.+ \(agent-oauth\.keys-required\)$/,
    ],
    [
      "cookie keys that are not JSON",
      { [COOKIE]: "not-json-value", [SIGNING]: "{}" },
      /^SIMETRA_AGENT_OAUTH_COOKIE_KEYS is not valid JSON: .+ \(agent-oauth\.keys-invalid\)$/,
    ],
    [
      "a signing key that is not JSON",
      { [COOKIE]: "[]", [SIGNING]: "not-json-value" },
      /^SIMETRA_AGENT_OAUTH_SIGNING_KEY is not valid JSON: .+ \(agent-oauth\.keys-invalid\)$/,
    ],
  ])("names the rule, the fix and the code for %s", (_name, env, text) => {
    let message = ""
    try {
      agentOauthKeys(env)
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toMatch(text)
    expect(message).not.toContain("not-json-value")
  })

  it("names no cookie key in the refusal", () => {
    const cookie = "cookie-key-of-31-characters-abc"
    let message = ""
    try {
      agentOauthKeys({
        [COOKIE]: JSON.stringify([cookie]),
        [SIGNING]: testKeyEnv().signingKey,
      })
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain("(agent-oauth.keys-invalid)")
    expect(message).not.toContain(cookie)
  })

  it("refuses a malformed or mismatched signing key without echoing key material", () => {
    const env = testKeyEnv()
    const other = testKeys().signingKey
    const jwk = JSON.parse(env.signingKey) as { x: string; d: string }
    for (const value of [
      "{",
      "[]",
      JSON.stringify({ kty: "RSA", x: jwk.x, d: jwk.d }),
      JSON.stringify({ kty: "OKP", crv: "Ed25519", x: jwk.x }),
      JSON.stringify({ ...jwk, x: other.x }),
    ]) {
      let message = ""
      try {
        agentOauthKeys({ [COOKIE]: env.cookieKeys, [SIGNING]: value })
      } catch (error) {
        message = (error as Error).message
      }
      expect(message).toContain(SIGNING)
      expect(message).not.toContain(jwk.d)
    }
  })
})

describe("agentInputHashKey", () => {
  it("is an HKDF subkey of the current cookie key with its own label", () => {
    const keys = testKeys()
    const key = agentInputHashKey(keys, fullSink())
    expect(key.byteLength).toBe(32)
    expect(Buffer.from(key)).toEqual(
      Buffer.from(
        hkdfSync(
          "sha256",
          keys.cookieKeys[0]!,
          new Uint8Array(0),
          "simetra/agent-call/input-hash",
          32
        )
      )
    )
    expect(Buffer.from(key).toString("base64url")).not.toBe(keys.cookieKeys[0])
    expect(Buffer.from(key).includes(Buffer.from(keys.cookieKeys[0]!))).toBe(
      false
    )
  })
})

// Ефемерні ключі — стан модуля: кожен випадок бере свіжий екземпляр
describe("host.agent-oauth-ephemeral-keys", () => {
  const NAME = "host.agent-oauth-ephemeral-keys"
  beforeEach(() => void vi.resetModules())

  it("warns once per process and carries no key material", async () => {
    const { providerKeys } = await import("../keys")
    const sink = fullSink()
    const first = providerKeys(undefined, sink)
    expect(providerKeys(undefined, sink)).toEqual(first)
    expect(eventsNamed(sink, NAME)).toMatchObject([
      { event: { severity: "warn" } },
    ])
    const written = JSON.stringify(sink.mock.calls)
    for (const secret of [...first.cookieKeys, first.jwks.keys[0]!.d!]) {
      expect(secret).not.toBe("")
      expect(written).not.toContain(secret)
    }
  })

  it("is silent with keys from the environment", async () => {
    const { providerKeys } = await import("../keys")
    const sink = fullSink()
    providerKeys(testKeys(), sink)
    expect(eventsNamed(sink, NAME)).toEqual([])
  })

  it("makes no keys in production, also after it made them", async () => {
    const { providerKeys } = await import("../keys")
    const sink = fullSink()
    vi.stubEnv("NODE_ENV", "production")
    expect(() => providerKeys(undefined, sink)).toThrow(
      /agent-oauth\.keys-required/
    )
    // Порада веде до форми, яку бачить і збірка з підставленим літералом
    expect(() => providerKeys(undefined, sink)).toThrow(
      "agentOauthKeys({ ...process.env, NODE_ENV: process.env.NODE_ENV })"
    )
    expect(sink).not.toHaveBeenCalled()
    vi.stubEnv("NODE_ENV", "development")
    providerKeys(undefined, sink)
    vi.stubEnv("NODE_ENV", "production")
    expect(() => providerKeys(undefined, sink)).toThrow(
      /agent-oauth\.keys-required/
    )
  })
})
