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
  "file-forbidden":
    "The upload is not allowed: the object in the path must be the UUID of a catalog with file storage, and the user needs the create right in the scope with room left in its storage quota. Check the object id, the scope and the user's rights. (file-forbidden)",
  "file-header-invalid":
    "The X-Simetra-File header is invalid: it must be base64url (at most 8192 characters) of a JSON object with a string name and optional scope and fields, and nothing else; the server generates the row id. Encode the metadata in this form and repeat the upload. (file-header-invalid)",
  "file-encoding-not-allowed":
    "The upload body is encoded: the route counts the raw bytes against the object's size limit, so only the identity Content-Encoding is accepted. Send the file bytes uncompressed. (file-encoding-not-allowed)",
  "file-type-not-allowed":
    "The Content-Type of the upload is not accepted by the object: the type must be one of the object's storage media types, written as type/subtype. Send the file with an accepted Content-Type. (file-type-not-allowed)",
  "file-too-large":
    "The file is larger than the object accepts: the body may not exceed the maxBytes of the object's storage. Send a smaller file. (file-too-large)",
  "files-busy":
    "The server is busy with other uploads: the number of concurrent uploads per user and the upload buffer of the process are limited. Wait for your other uploads to finish and retry. (files-busy)",
  "file-window-expired":
    "The upload took too long: the file row must be created within the attach window after the bytes start to arrive, and the stored bytes were removed. Retry the upload over a faster connection or with a smaller file. (file-window-expired)",
  "file-upload-aborted":
    "The upload body ended with an error before it was complete: the file row is created only from a body read to its end, and the received bytes were removed. Repeat the upload and keep the connection open until the response. (file-upload-aborted)",
  "file-not-found":
    "No file was found: the path must be /api/files/<object UUID>/<row UUID> of a catalog with file storage and a file row the session's user may read. Check both ids and the user's rights to the row. (file-not-found)",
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
