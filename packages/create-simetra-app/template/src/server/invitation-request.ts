// Окремо від `invitation-fn.ts` з тієї самої причини, що й `data-request.ts`:
// файл Server Function потрапляє в клієнтський граф, а ця логіка тягне `auth`
// і рантайм.
import { CommandFailure, type WriteFate } from "simetra/model"
import {
  thrownFate,
  type AcceptedInvitation,
  type Workspace,
} from "simetra/server"
import { journal, journalErrorName } from "./journal"
import { guardRequest } from "./request-guard"
import { requestContextOf } from "./request-context"
import { getRuntime } from "./runtime"

/** Відповідь без тексту сервера: клієнт бачить лише код відмови. */
export type InvitationResponse<T> =
  { ok: true; value: T } | { ok: false; code: string }

/**
 * Відповідь прийняття — методу запису: відмова несе ще й долю запиту (спека
 * журналу «Сервер» §5.3), за якою клієнт вирішує, чи можна повторити.
 */
export type AcceptResponse =
  | { ok: true; value: AcceptedInvitation }
  | { ok: false; code: string; fate: WriteFate }

function refusal(code: string): { ok: false; code: string } {
  return { ok: false, code }
}

// Секрет не має потрапити у відповідь, журнал чи текст помилки: у журнал іде
// лише ім'я класу з закритого переліку й без `cause` навіть у повному режимі
// (І3), а клієнту — код. `Error.name` — текст винятку, тож ім'я береться з переліку.
function failure(
  error: unknown,
  request: Request
): { ok: false; code: string } {
  if (error instanceof CommandFailure) return refusal(error.error.code)
  journal().host(
    "host.invitation",
    "error",
    { attributes: { error: journalErrorName(error) } },
    undefined,
    request
  )
  return refusal("command.internal")
}

function secretOf(data: unknown): string | undefined {
  if (typeof data !== "object" || data === null) return undefined
  const secret = (data as { secret?: unknown }).secret
  return typeof secret === "string" && secret !== "" ? secret : undefined
}

/**
 * Прийняття запрошення. Секрет — лише з тіла `POST`; походження й сесія — через
 * `guardRequest`, а рантайму передається справжнє походження запиту (`inProcess`
 * прийняттю відмовлено).
 */
export async function handleAcceptInvitation(
  request: Request,
  data: unknown
): Promise<AcceptResponse> {
  // Усе до виклику методу — `not_applied`: запит до бази не дійшов.
  let call: () => Promise<AcceptedInvitation>
  try {
    const guard = await guardRequest(request)
    if (!guard.ok) {
      return {
        ...refusal(
          guard.reason === "origin"
            ? "command.forbidden"
            : "command.unauthenticated"
        ),
        fate: "not_applied",
      }
    }
    const secret = secretOf(data)
    if (secret === undefined) {
      return { ...refusal("command.invalid"), fate: "not_applied" }
    }
    const runtime = (await getRuntime()).withRequest(requestContextOf(request))
    call = () => runtime.acceptInvitation(guard.claims, secret, guard.origin)
  } catch (error) {
    return { ...failure(error, request), fate: "not_applied" }
  }
  try {
    return { ok: true, value: await call() }
  } catch (error) {
    // Долю ставить межа рантайму; виняток без неї доказу не має — `unknown`.
    return {
      ...failure(error, request),
      fate: thrownFate(error),
    }
  }
}

/** Робочі простори користувача сесії (спека запрошень §7). */
export async function handleWorkspaces(
  request: Request
): Promise<InvitationResponse<Workspace[]>> {
  try {
    const guard = await guardRequest(request)
    if (!guard.ok) {
      return refusal(
        guard.reason === "origin"
          ? "command.forbidden"
          : "command.unauthenticated"
      )
    }
    const runtime = (await getRuntime()).withRequest(requestContextOf(request))
    return {
      ok: true,
      value: await runtime.workspaces(guard.claims, guard.origin),
    }
  } catch (error) {
    return failure(error, request)
  }
}
