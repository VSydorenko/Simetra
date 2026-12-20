import { LIMIT_REASONS, type CommandError } from "simetra/model"
import { settledMutation } from "./mutation-status"
import type { ClosedError, CloseReason, Mutation } from "./types"
import { notSent } from "./write-fate"

// Окремий модуль, а не `overlay.ts`: закриту мутацію будує й React-міст
// (`useWriter` без рантайму), і лічильник id мусить бути один на обидва входи
// `simetra/data` — без копії журналу в спільному чанку.
let mutationSeq = 0

/** The id of a new mutation, unique across every runtime of the page. */
export const nextMutationId = (): string => `m${++mutationSeq}`

/**
 * The refusal a mutation settles with once its runtime is closed: the same
 * error the transport wrapper gives a request after the close. Only a changed
 * session is `unauthenticated`; the rest, `connection-refused` included (the
 * signal transport lost its credentials for good, the session itself did not
 * change), is `unavailable`.
 */
export function closedError(reason: CloseReason): ClosedError {
  return reason === "session-changed"
    ? {
        code: "command.unauthenticated",
        reason: LIMIT_REASONS.sessionChanged,
      }
    : { code: "command.unavailable", reason: LIMIT_REASONS.disposed }
}

/** A refusal with a code of the close error (the closed write policy). */
export const isClosedError = (error: CommandError): error is ClosedError =>
  error.code === "command.unavailable" ||
  error.code === "command.unauthenticated"

/** A mutation of a closed runtime: settled with the close, never sent (`not_applied`). */
export function closedMutation(reason: CloseReason): Mutation {
  return settledMutation(nextMutationId(), {
    ok: false,
    error: notSent(closedError(reason)),
  })
}
