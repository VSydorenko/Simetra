// Один власник форми HTTP-відмови сирого маршруту шаблону (Р-ПГ5Б-6): вартовий,
// маршрути сигналів і файлів відмовляють однаково — статус, тіло
// `{ reason, message, requestId }`, заголовок `Request-Id`. Відмова (статус
// < 500) — відповідь, а не збій, тож подія `host.route-refusal` рівня `info`
// (Р-Ж4-7); збій 5xx журналює свою подію `warn`/`error` сам, друга була б
// дублем.
import { journal } from "./journal"
import { requestContextOf } from "./request-context"

// Текст за «Messages for agents» (AGENTS.md): що не так, правило, виправлення,
// код — сама причина. Одне місце для всіх маршрутів, щоб тексти не розійшлися
const MESSAGES = {
  origin:
    "The request did not come from the application's own origin: a route that reads the session accepts only same-origin requests. Send it from the application page with a same-origin fetch. (origin)",
  unauthenticated:
    "The request has no session of a signed-in user: this route needs a non-anonymous session. Sign in and repeat the request with the session cookie. (unauthenticated)",
  "no-user":
    "The user of the session no longer exists: signal tokens are issued only to an existing user. Sign in again and request a new token. (no-user)",
  invalid:
    "The request is invalid: the body must be a JSON object with a string subject and, for channel tokens, an array of channel names the runtime accepts. Fix the body and repeat the request. (invalid)",
  "session-changed":
    "The subject of the request is not the user of the current session: signal credentials are issued only to the user of the session. Recreate the runtime for the current session and repeat the request. (session-changed)",
  unavailable:
    "Signal tokens are unavailable: there is no signing key, or no mature key during a key rotation. Retry later; if it persists, the operator checks the signal keys. (unavailable)",
  "files-not-configured":
    "File storage is not configured: this route needs the S3 variables, and none of them is set. Set SIMETRA_S3_ENDPOINT, SIMETRA_S3_BUCKET, SIMETRA_S3_ACCESS_KEY_ID, SIMETRA_S3_SECRET_ACCESS_KEY and SIMETRA_S3_REGION together, or run `pnpm db:dev up --files` in development. (files-not-configured)",
  internal:
    "The server failed to handle the request: the failure is in the journal under this requestId. Retry later, or give the requestId to the operator. (internal)",
} as const

/** A stable code of a route refusal; its text lives in this module. */
export type RouteRefusalReason = keyof typeof MESSAGES

/**
 * HTTP refusal of a raw template route: `status`, body
 * `{ reason, message, requestId }`, header `Request-Id`. A status below 500
 * also emits the `info` event `host.route-refusal` with `http.status` and
 * `attributes.reason`; a 5xx failure is journaled by its caller.
 */
export function routeRefusal(
  request: Request,
  status: number,
  reason: RouteRefusalReason
): Response {
  const { requestId } = requestContextOf(request)
  if (status < 500) {
    journal().host(
      "host.route-refusal",
      "info",
      { http: { status }, attributes: { reason } },
      undefined,
      request
    )
  }
  return Response.json(
    { reason, message: MESSAGES[reason], requestId },
    { status, headers: { "request-id": requestId } }
  )
}
