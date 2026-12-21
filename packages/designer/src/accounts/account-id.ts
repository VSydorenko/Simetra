import { AccountsError } from "./errors"

// Той самий вираз, з яким Better Auth 1.7.12 за `generateId: "uuid"` приймає
// явний id (`@better-auth/core` `dist/db/adapter/get-id-field.mjs`): інший id
// адаптер мовчки замінює новим, і зовнішні ключі даних втратили б посилання
const ACCEPTED_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/** Whether Better Auth keeps `id` as given under `generateId: "uuid"`. */
export function isAcceptedAccountId(id: string): boolean {
  return ACCEPTED_ID.test(id)
}

/**
 * Throws `accounts.id-not-accepted` unless {@link isAcceptedAccountId}; the
 * message names no value.
 */
export function assertAccountId(id: string): void {
  if (!isAcceptedAccountId(id))
    throw new AccountsError(
      "accounts.id-not-accepted",
      "Refused: an account `id` must be a UUID of version 1 to 5 with an RFC 9562 variant, or Better Auth would replace it with a new one and data keys would lose their reference. Use such a UUID or omit `id`. Nothing changed."
    )
}
