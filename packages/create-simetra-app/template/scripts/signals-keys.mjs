// Ключі підпису токенів сигналів для `SIMETRA_SIGNALS_KEYS`
// (`docs/architecture/realtime.md` «Токени»): пара Ed25519, `kid` і `addedAt`;
// ключ підписує одразу.
// Приватний ключ лише у виводі — файлів скрипт не пише.
//
//   node scripts/signals-keys.mjs     # друкує значення змінної в один рядок
import { randomBytes } from "node:crypto"
import { fileURLToPath } from "node:url"

/** Значення `SIMETRA_SIGNALS_KEYS`: JSON-масив з одним новим ключем. */
export async function generateSignalsKeys(now = new Date()) {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey)
  return JSON.stringify([
    {
      kid: `key-${randomBytes(6).toString("hex")}`,
      privateJwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, d: jwk.d },
      addedAt: now.toISOString(),
    },
  ])
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  console.log(await generateSignalsKeys())
