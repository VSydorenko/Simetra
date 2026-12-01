/**
 * Секрет запрошення (спека запрошень §4, крок 1): 32 байти криптостійкого
 * генератора, текст — їхній base64url без доповнення (43 символи); у базу йде
 * лише `sha256` тексту. Web Crypto, а не `node:crypto`: зона чистоти T3
 * пускає з Node лише `node:async_hooks` (спека П4 Рт17).
 */

const SECRET_BYTES = 32

/** Текст секрету: 43 символи base64url — та сама форма, що `invitationIssueSchema`. */
export const SECRET_TEXT = /^[A-Za-z0-9_-]{43}$/

/** base64url без доповнення. */
function base64url(bytes: Uint8Array): string {
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "")
}

/** Новий секрет запрошення. */
export function newInvitationSecret(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(SECRET_BYTES)))
}

/**
 * `sha256` UTF-8 тексту секрету в hex — параметр `decode($n, 'hex')`: порт
 * передає лише текстові параметри.
 */
export async function invitationSecretHash(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(secret)
  )
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0")
  ).join("")
}
