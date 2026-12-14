import { principalKeyIssueSchema } from "simetra/model"
import { invitationSecretHash, newInvitationSecret } from "./invitation-secret"

/**
 * Ключ принципала (ADR-0162, спека ключів §5.3): той самий генератор, що й
 * секрет запрошення (32 байти криптостійкого генератора, base64url без
 * доповнення), з префіксом `smk_`. У базу йде лише `sha256` тексту ключа.
 */

const PREFIX = "smk_"

/** Новий ключ принципала. */
export const newPrincipalKey = (): string => `${PREFIX}${newInvitationSecret()}`

/**
 * hex `sha256` UTF-8 тексту ключа: параметр `decode($n, 'hex')` функцій
 * ключів і значення claim `principal_key` сесії.
 */
export const principalKeyHash = (key: string): Promise<string> =>
  invitationSecretHash(key)

/** Чи текст має форму ключа — та сама схема T0, що й рядок видачі. */
export const isPrincipalKeyText = (key: unknown): key is string =>
  principalKeyIssueSchema.shape.key.safeParse(key).success
