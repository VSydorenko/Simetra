// Окремо від `data-fn.ts`: файл Server Function потрапляє в клієнтський граф
// (через `dataTransport`), і експортована тут функція тягла б у клієнтську
// збірку `auth`, пул і каталог рантайму. Компілятор Start прибирає з клієнта
// лише те, що не експортується.
import {
  LIMIT_REASONS,
  type DataResponse,
  type WireCommandError,
} from "simetra/model"
import { refusedBeforeCall } from "simetra/server"
import { onDataResponse } from "#instrument"
import { journal } from "./journal"
import { guardRequest } from "./request-guard"
import { requestContextOf } from "./request-context"
import { getDataHandler, serverHash } from "./runtime"

// Відмова до обробника: конверт запису несе `fate: "not_applied"` тією самою
// функцією модуля долі T3 — до бази запит не дійшов.
function refusal(
  envelope: unknown,
  error: WireCommandError,
  requestId: string
): DataResponse {
  return {
    ok: false,
    error: refusedBeforeCall(envelope, error),
    serverHash,
    requestId,
  }
}

async function respond(
  request: Request,
  envelope: unknown
): Promise<DataResponse> {
  // Один контекст на виклик: відмови шаблону й обробник несуть той самий `requestId`
  const context = requestContextOf(request)
  let handle: Awaited<ReturnType<typeof getDataHandler>>
  let guard: Awaited<ReturnType<typeof guardRequest>>
  try {
    // Походження й сесія — спільний вартовий
    // (`docs/architecture/host-template.md` «Server Function даних»)
    guard = await guardRequest(request, { envelope })
    if (!guard.ok) {
      // Відмова вартового — відповідь, а не збій: `info` (Р-Ж4-7)
      const code =
        guard.reason === "origin"
          ? "command.forbidden"
          : "command.unauthenticated"
      journal().host(
        "host.data-refusal",
        "info",
        {
          code,
          ...(guard.reason === "origin"
            ? { attributes: { reason: LIMIT_REASONS.origin } }
            : {}),
        },
        undefined,
        request
      )
      return refusal(
        envelope,
        code === "command.forbidden"
          ? { code, reason: LIMIT_REASONS.origin }
          : { code },
        context.requestId
      )
    }
    handle = await getDataHandler()
  } catch (error) {
    // Текст винятку клієнту не йде
    journal().host("host.data-function", "error", undefined, error, request)
    return refusal(envelope, { code: "command.internal" }, context.requestId)
  }
  // Обробник ще раз застосує правило походження першим кроком. Його виняток
  // конвертом не стає: запит уже передано, тож клієнт бачить «відповіді
  // немає» й читає запис як `unknown`. Текст винятку клієнту не йде — далі
  // кидається новий виняток без нього, оригінал — у журнал.
  try {
    return await handle(guard.claims, envelope, guard.origin, context)
  } catch (error) {
    journal().host("host.data-function", "error", undefined, error, request)
    throw new Error("data function failed")
  }
}

/** Відповідь Server Function даних; виділено для тесту без рантайму Start. */
export async function handleDataRequest(
  request: Request,
  envelope: unknown
): Promise<DataResponse> {
  const response = await respond(request, envelope)
  onDataResponse(response)
  return response
}
