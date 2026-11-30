import { createHash, randomBytes } from "node:crypto"

/**
 * Секрет запрошення, як його дає T3 (спека запрошень §4): 32 байти з
 * криптостійкого генератора, текст — їхній base64url, у базу йде лише
 * `sha256` тексту. Байти лишаються, щоб пошук бачив і їхні кодування.
 */
export interface InvitationSecret {
  bytes: Buffer
  text: string
  hash: Buffer
}

export function invitationSecret(): InvitationSecret {
  const bytes = randomBytes(32)
  const text = bytes.toString("base64url")
  return { bytes, text, hash: createHash("sha256").update(text).digest() }
}

/**
 * Чи несе текст секрет: його байти чи хеш у hex, base64 чи base64url (текст
 * секрету — base64url його байтів).
 */
export function leaksSecret(
  text: string,
  secrets: readonly InvitationSecret[]
): boolean {
  return secrets.some((s) =>
    [s.bytes, s.hash].some((value) =>
      (["hex", "base64", "base64url"] as const).some((encoding) =>
        text.includes(value.toString(encoding))
      )
    )
  )
}
