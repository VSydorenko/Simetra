// Окремо від `data-fn.ts`: файл Server Function потрапляє в клієнтський граф
// (через `dataTransport`), і експортована тут функція тягла б у клієнтську
// збірку `auth`, пул і каталог рантайму. Компілятор Start прибирає з клієнта
// лише те, що не експортується.
import { LIMIT_REASONS, type DataResponse } from "simetra/model"
import { onDataResponse } from "#instrument"
import { journal } from "./journal"
import { guardRequest } from "./request-guard"
import { requestContextOf } from "./request-context"
import { getDataHandler, serverHash } from "./runtime"

function refusal(
  error: Extract<DataResponse, { ok: false }>["error"],
  requestId: string
) {
  return { ok: false, error, serverHash, requestId } satisfies DataResponse
}

async function respond(
  request: Request,
  envelope: unknown
): Promise<DataResponse> {
  // Один контекст на виклик: відмови шаблону й обробник несуть той самий `requestId`
  const context = requestContextOf(request)
  try {
    // Походження й сесія — спільний вартовий
    // (`docs/architecture/host-template.md` «Server Function даних»)
    const guard = await guardRequest(request, envelope)
    if (!guard.ok) {
      // Відмова вартового — відповідь, а не збій: `info` (Р-Ж4-7)
      const code =
        guard.reason === "origin"
          ? "command.forbidden"
          : "command.unauthenticated"
      journal().host("host.data-refusal", "info", {
        requestId: context.requestId,
        code,
        ...(guard.reason === "origin"
          ? { attributes: { reason: LIMIT_REASONS.origin } }
          : {}),
      })
      return refusal(
        code === "command.forbidden"
          ? { code, reason: LIMIT_REASONS.origin }
          : { code },
        context.requestId
      )
    }
    // Обробник ще раз застосує правило походження першим кроком
    return await (
      await getDataHandler()
    )(guard.claims, envelope, guard.origin, context)
  } catch (error) {
    // Текст винятку клієнту не йде
    journal().host(
      "host.data-function",
      "error",
      { requestId: context.requestId },
      error
    )
    return refusal({ code: "command.internal" }, context.requestId)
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
