// Один власник форми HTTP-відмови сирого маршруту шаблону (Р-ПГ5Б-6): вартовий,
// маршрути сигналів і файлів відмовляють однаково — статус, тіло
// `{ reason, requestId }`, заголовок `Request-Id` і подія `host.route-refusal`.
// Відмова — відповідь, а не збій, тож подія рівня `info` (Р-Ж4-7).
import { journal } from "./journal"
import { requestContextOf } from "./request-context"

/**
 * HTTP refusal of a raw template route: `status`, body `{ reason, requestId }`,
 * header `Request-Id`, and an `info` event `host.route-refusal` with
 * `http.status` and `attributes.reason`. `reason` is a stable code, never a
 * value from the request.
 */
export function routeRefusal(
  request: Request,
  status: number,
  reason: string
): Response {
  const { requestId } = requestContextOf(request)
  journal().host(
    "host.route-refusal",
    "info",
    { http: { status }, attributes: { reason } },
    undefined,
    request
  )
  return Response.json(
    { reason, requestId },
    { status, headers: { "request-id": requestId } }
  )
}
