// Обробники маршрутів сигналів (`docs/architecture/host-template.md`
// «Маршрути сигналів»), виділені з файлових маршрутів
// для тесту без рантайму Start (як `handleDataRequest`). Файл маршруту лише
// передає запит: так маршрут не тягне в клієнтський граф `auth`, пул і рантайм.
import { CommandFailure } from "simetra/model"
import {
  SignalTokenError,
  type ChannelGrant,
  type SignalTokens,
} from "simetra/server/signals"
import { journal } from "./journal"
import { guardRequest } from "./request-guard"
import { requestContextOf, requestFieldsOf } from "./request-context"
import { getRuntime } from "./runtime"
import { getSignalTokens } from "./signal-tokens"

function failure(status: number, reason: string): Response {
  return Response.json({ reason }, { status })
}

/**
 * Сигнали вимкнені (шаблон host-а «Маршрути сигналів»): маршрути не існують,
 * нічого не читається.
 */
function off(): Response {
  return new Response(null, { status: 404 })
}

/**
 * Статус відмови порту й рантайму. Текст винятку клієнту не йде: лише
 * код причини, а подробиці — у журнал.
 */
function refusalOf(error: unknown, request?: Request): Response {
  if (error instanceof SignalTokenError) {
    switch (error.code) {
      case "signals.no-user":
        return failure(401, "no-user")
      case "signals.no-signing-key":
      case "signals.no-mature-key":
        // Штатна фаза ротації чи відсутній ключ: тривога, не помилка клієнта
        journal().host("host.signal-tokens-unavailable", "warn", {
          ...(request === undefined ? {} : requestFieldsOf(request)),
          code: error.code,
        })
        return failure(503, "unavailable")
    }
  } else if (error instanceof CommandFailure) {
    switch (error.error.code) {
      case "command.invalid":
        return failure(400, "invalid")
      case "command.unauthenticated":
        return failure(401, "unauthenticated")
    }
  }
  journal().host(
    "host.signal-route",
    "error",
    request === undefined ? undefined : requestFieldsOf(request),
    error
  )
  return failure(500, "internal")
}

type Parsed =
  | { ok: true; subject: string; channels: unknown }
  | { ok: false; response: Response }

async function parseBody(request: Request): Promise<Parsed> {
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return { ok: false, response: failure(400, "invalid") }
  }
  if (
    typeof body !== "object" ||
    body === null ||
    typeof (body as { subject?: unknown }).subject !== "string"
  ) {
    return { ok: false, response: failure(400, "invalid") }
  }
  const { subject, channels } = body as { subject: string; channels?: unknown }
  return { ok: true, subject, channels }
}

/**
 * Спільний хід обох маршрутів токенів: вимкнено → 404, вартовий (походження →
 * сесія), тіло, збіг `subject` із `claims.sub` (шаблон host-а «Маршрути
 * сигналів») і лише тоді свіжа
 * авторизація каналів (`docs/architecture/realtime.md` «Авторизація каналу») та
 * підпис над її грантом.
 */
async function handleTokens(
  request: Request,
  channelsOf: (parsed: Extract<Parsed, { ok: true }>) => unknown,
  sign: (tokens: SignalTokens, grant: ChannelGrant) => Promise<unknown>
): Promise<Response> {
  try {
    const tokens = await getSignalTokens()
    if (tokens === undefined) return off()
    const guard = await guardRequest(request)
    if (!guard.ok) return guard.response
    const parsed = await parseBody(request)
    if (!parsed.ok) return parsed.response
    // Токен — лише для суб'єкта, якого тримає рантайм: розбіжність до рантайму
    if (parsed.subject !== guard.claims.sub) {
      return failure(401, "session-changed")
    }
    const channels = channelsOf(parsed)
    if (
      !Array.isArray(channels) ||
      channels.some((channel) => typeof channel !== "string")
    ) {
      return failure(400, "invalid")
    }
    const runtime = (await getRuntime()).withRequest(requestContextOf(request))
    // Грант на кожен запит (реалтайм «Авторизація каналу»); `sub` токена бере
    // порт із гранту, не з `claims.sub`
    const grant = await runtime.authorizeChannels(
      guard.claims,
      channels as string[]
    )
    return Response.json(await sign(tokens, grant))
  } catch (error) {
    return refusalOf(error, request)
  }
}

/** `POST /simetra/signals/connection-token`: з'єднання з порожнім списком каналів. */
export function handleConnectionToken(request: Request): Promise<Response> {
  return handleTokens(
    request,
    () => [],
    async (tokens, grant) => {
      const { token, expiresAt } = await tokens.connectionToken(grant)
      return { token, expiresAt: expiresAt.toISOString() }
    }
  )
}

/** `POST /simetra/signals/channel-tokens`: токени рівно каналів гранту. */
export function handleChannelTokens(request: Request): Promise<Response> {
  return handleTokens(
    request,
    (parsed) => parsed.channels,
    async (tokens, grant) => ({
      tokens: (await tokens.channelTokens(grant)).map(
        ({ channel, token, expiresAt }) => ({
          channel,
          token,
          expiresAt: expiresAt.toISOString(),
        })
      ),
    })
  )
}

/**
 * `GET SIGNALS_JWKS_PATH`: публічні ключі для Centrifugo (сервер-сервер), без
 * походження й сесії; приватних членів порт не віддає.
 */
export async function handleJwks(request?: Request): Promise<Response> {
  try {
    const tokens = await getSignalTokens()
    if (tokens === undefined) return off()
    return Response.json(tokens.jwks())
  } catch (error) {
    return refusalOf(error, request)
  }
}
