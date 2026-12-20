// Єдиний модуль, що читає внутрішній заголовок `requestId` межі (Р-Ж3-1):
// entry `server.ts` завжди перезаписує його, тож значення клієнта не діє.
// Решта серверного коду шаблону бере контекст запиту лише звідси.
import type { CallContext } from "simetra/model"
import { callContextOf } from "simetra/server"

/** Внутрішній заголовок, яким entry несе `requestId` маршрутам. */
export const REQUEST_ID_HEADER = "x-simetra-request-id"

/**
 * Контекст виклику для запиту, що пройшов entry: `requestId` межі й вхідний
 * `traceparent` (лише як батьківський контекст). Без заголовка (обробник
 * поза entry, тест) функція межі T3 дає свіжий UUID.
 */
export function requestContextOf(request: Request): CallContext {
  return callContextOf({
    requestId: request.headers.get(REQUEST_ID_HEADER) ?? undefined,
    traceparent: request.headers.get("traceparent") ?? undefined,
  })
}
