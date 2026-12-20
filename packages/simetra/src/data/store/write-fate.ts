import type { CommandError, WriteFate } from "simetra/model"

// Доля ефекту запису на клієнті (`docs/architecture/client-write.md` «Помилки»): одне місце, що читає поле
// `fate` збереженої помилки запису, і одне, що ставить `not_applied` помилці,
// яку клієнт будує до виклику порту. Хибне `not_applied` дає дубль запису,
// тож його ставить лише `notSent` — місце, що доводить: `run` не пішов.

/**
 * The fate of a write error the client holds: its `fate`, or `unknown` when
 * it carries none — the write may stand.
 */
export const fateOf = (error: CommandError): WriteFate =>
  error.fate ?? "unknown"

/**
 * A write error the client builds before the server port is called: nothing
 * was sent, so nothing was written (`not_applied`).
 */
export const notSent = <E extends CommandError>(error: E): E => ({
  ...error,
  fate: "not_applied",
})

/**
 * What a write attempt knows of its `run` when the runtime closes over it:
 * whether it was ever handed to the source (never reset) and the fate of the
 * last answer to it (`undefined` while none came since the last send).
 */
export interface SendTrace {
  readonly sent: boolean
  readonly answered: WriteFate | undefined
}

/**
 * The fate a close settles an attempt with (`docs/architecture/client-write.md` «Помилки»): never handed to
 * the source — `not_applied`; answered — the fate of that answer (`applied`
 * for an `ok`); handed over without an answer — `unknown`.
 */
export const fateAtClose = (trace: SendTrace): WriteFate =>
  !trace.sent ? "not_applied" : (trace.answered ?? "unknown")
