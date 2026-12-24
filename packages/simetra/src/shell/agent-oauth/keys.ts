// Portions copied from munin-mcp (https://github.com/VSydorenko/munin-mcp, gateway/src/oauth/keys.ts)
// Copyright 2026 Volodymyr Sydorenko
// Licensed under Apache-2.0. Modified: keys come from the environment (or, when the host allows it, are ephemeral per process) instead of being derived from a master key; moved from the host template into the simetra package: events go to a DiagnosticSink.
import {
  createHash,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from "node:crypto"
import type { DiagnosticSink } from "simetra/model"
import type { AgentOauthKeys } from "./contract"
import { emitHostEvent } from "./journal"

export interface ProviderKeys {
  cookieKeys: string[]
  /** Приватний JWKS для `oidc-provider` (на `/jwks` бібліотека віддає лише публічні частини). */
  jwks: { keys: Record<string, string>[] }
}

let ephemeral: AgentOauthKeys | undefined

/**
 * Ключі процесу — лише з дозволу host-а (`keys: "process"`, Р-1358-1). Після
 * рестарту видані токени й cookie недійсні — клієнт підключається знову;
 * попередження одне на процес.
 */
export function ephemeralKeys(sink: DiagnosticSink): AgentOauthKeys {
  if (ephemeral !== undefined) return ephemeral
  // Подія несе лише ім'я: текст про змінні й перезапуск клієнтів ШІ був у
  // рядку журналу, а тепер його місце — розділ журналу host-template (Р-Ж4-6)
  emitHostEvent(sink, "host.agent-oauth-ephemeral-keys", "warn")
  const jwk = generateKeyPairSync("ed25519").privateKey.export({
    format: "jwk",
  })
  ephemeral = {
    cookieKeys: [randomBytes(32).toString("base64url")],
    signingKey: { kty: "OKP", crv: "Ed25519", x: jwk.x!, d: jwk.d! },
  }
  return ephemeral
}

/** Ключі для конфігу бібліотеки. */
export function providerKeys({
  cookieKeys,
  signingKey,
}: AgentOauthKeys): ProviderKeys {
  // RFC 7638: обов'язкові члени OKP у лексикографічному порядку
  const kid = createHash("sha256")
    .update(
      JSON.stringify({
        crv: signingKey.crv,
        kty: signingKey.kty,
        x: signingKey.x,
      })
    )
    .digest("base64url")
  return {
    cookieKeys,
    jwks: { keys: [{ ...signingKey, kid, use: "sig", alg: "EdDSA" }] },
  }
}

// Своя мітка HKDF: ключ хешу входу (Р-F4-9) виводиться з ключа cookie, але
// не збігається з ним, тож журнал подій не дає матеріалу для підробки cookie
const INPUT_HASH_INFO = "simetra/agent-call/input-hash"

/** Ключ HMAC хешу входу в подіях виклику агента: підключ поточного ключа cookie. */
export function agentInputHashKey({ cookieKeys }: AgentOauthKeys): Uint8Array {
  const [current] = cookieKeys
  return new Uint8Array(
    hkdfSync("sha256", current!, new Uint8Array(0), INPUT_HASH_INFO, 32)
  )
}
