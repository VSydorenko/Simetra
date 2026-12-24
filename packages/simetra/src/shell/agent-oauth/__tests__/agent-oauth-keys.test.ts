import { hkdfSync } from "node:crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { agentOauthKeys } from "../key-env"
import { agentInputHashKey } from "../keys"
import { eventsNamed, fullSink, testKeyEnv, testKeys } from "./support"

describe("agentOauthKeys (Р-F4-1)", () => {
  const COOKIE = "SIMETRA_AGENT_OAUTH_COOKIE_KEYS"
  const SIGNING = "SIMETRA_AGENT_OAUTH_SIGNING_KEY"

  // Дозвіл — рівно `true`: рядок з оточення host-а істинний, а дозволом не є
  it.each<[string, { processKeys: boolean } | undefined]>([
    ["no permission", undefined],
    ["processKeys: false", { processKeys: false }],
    ["a truthy string", { processKeys: "false" as unknown as boolean }],
    ["a truthy number", { processKeys: 1 as unknown as boolean }],
  ])("refuses to do without both variables with %s", (_name, allow) => {
    for (const NODE_ENV of [undefined, "development", "production"])
      expect(() => agentOauthKeys({ NODE_ENV, [SIGNING]: "" }, allow)).toThrow(
        /^SIMETRA_AGENT_OAUTH_COOKIE_KEYS and SIMETRA_AGENT_OAUTH_SIGNING_KEY are required in production: .+ Set both variables .+ in development only, .+ processKeys: true .+ \(agent-oauth\.keys-required\)$/
      )
  })

  it("gives the permission of the host without both variables, whatever NODE_ENV says", () => {
    for (const NODE_ENV of [undefined, "development", "production"])
      expect(
        agentOauthKeys({ NODE_ENV, [COOKIE]: "" }, { processKeys: true })
      ).toBe("process")
  })

  it.each<[string, { processKeys: boolean } | undefined]>([
    ["with the permission", { processKeys: true }],
    ["without it", undefined],
  ])("parses both variables %s", (_name, allow) => {
    const env = testKeyEnv()
    const jwk = JSON.parse(env.signingKey) as Record<string, string>
    expect(
      agentOauthKeys(
        { [COOKIE]: env.cookieKeys, [SIGNING]: env.signingKey },
        allow
      )
    ).toEqual({
      cookieKeys: JSON.parse(env.cookieKeys),
      signingKey: { kty: "OKP", crv: "Ed25519", x: jwk.x, d: jwk.d },
    })
  })

  it("refuses one variable without the other, also with the permission", () => {
    const env = testKeyEnv()
    const allow = { processKeys: true }
    expect(() => agentOauthKeys({ [COOKIE]: env.cookieKeys }, allow)).toThrow(
      /set together or not at all/
    )
    expect(() => agentOauthKeys({ [SIGNING]: env.signingKey }, allow)).toThrow(
      /set together or not at all/
    )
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
      "the cookie keys without the signing key",
      { [COOKIE]: "[]" },
      /must be set together or not at all: .+ Set SIMETRA_AGENT_OAUTH_SIGNING_KEY too.+ \(agent-oauth\.keys-required\)$/,
    ],
    [
      "the signing key without the cookie keys",
      { [SIGNING]: "{}" },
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
    const key = agentInputHashKey(keys)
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
    const { ephemeralKeys } = await import("../keys")
    const sink = fullSink()
    const first = ephemeralKeys(sink)
    expect(ephemeralKeys(sink)).toEqual(first)
    expect(eventsNamed(sink, NAME)).toMatchObject([
      { event: { severity: "warn" } },
    ])
    const written = JSON.stringify(sink.mock.calls)
    for (const secret of [...first.cookieKeys, first.signingKey.d]) {
      expect(secret).not.toBe("")
      expect(written).not.toContain(secret)
    }
  })
})
