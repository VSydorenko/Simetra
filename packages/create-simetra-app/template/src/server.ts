import {
  createServerEntry,
  createStartHandler,
  defaultStreamHandler,
} from "@tanstack/react-start/server"
import { LIMIT_REASONS, PAYLOAD_MAX_BYTES } from "simetra/model"
import { fileStorageConfig } from "simetra/server"
import { agentOauthKeys, withAgentOauth } from "simetra/shell/agent-oauth"
import {
  appOrigin,
  authSecret,
  fileLimits,
  signalsConfig,
} from "./server/config"
import { withAgentEntry } from "./server/agent-entry"
import { journal } from "./server/journal"
import { assertAuthStartable } from "./server/start-checks"
import { BodyTooLarge, bodyExceeded, limitBody } from "./server/body-limit"
import { REQUEST_ID_HEADER } from "./server/request-context"
import { serverHash } from "./server/runtime"
// Server Function потрапляє в маніфест збірки лише через граф модулів. Явний
// імпорт тримає `dataFn` у production-збірці незалежно від того, хто з клієнтського
// коду його кличе, тож перевірки правила походження на HTTP-шляху завжди
// мають що перевіряти
import "./server/data-fn"

// Відмова старту (`docs/architecture/host-template.md` «Будова»): хибне
// оточення має зупинити сервер при імпорті entry, а не першим запитом.
//
// Рівень журналу перевіряється тут, як решта конфігу; `journal.full-mode`
// видається на старті процесу
journal()
appOrigin()
authSecret()
agentOauthKeys(process.env)
// Способи входу (Р-D5-1, Р-D5-2)
assertAuthStartable()
// Форма й пара ключів (`x` до `d`) перевіряються синхронно, як решта конфігу
signalsConfig()
// Файли опційні; часткова множина змінних S3 чи хибний ліміт — відмова старту
fileStorageConfig(process.env)
fileLimits()

// Заголовок, який читає Better Auth (`ipAddressHeaders` у `auth.ts`)
const CLIENT_IP_HEADER = "x-simetra-client-ip"

type Fetch<Rest extends unknown[]> = (
  request: Request,
  ...rest: Rest
) => Response | Promise<Response>

/**
 * Відмова межі тіла. Заголовок `Request-Id` ставиться тут, бо `decorate`
 * пропускає асети, а `POST /assets/*` теж доходить до межі тіла: тіло й
 * заголовок завжди несуть той самий `requestId`.
 */
function refusal(requestId: string, request: Request): Response {
  journal().host(
    "host.data-refusal",
    "info",
    {
      code: "command.invalid",
      http: { status: 413 },
      attributes: { reason: LIMIT_REASONS.payloadTooLarge },
    },
    undefined,
    request
  )
  return Response.json(
    {
      ok: false,
      error: { code: "command.invalid", reason: LIMIT_REASONS.payloadTooLarge },
      serverHash,
      requestId,
    },
    {
      status: 413,
      headers: { "cache-control": "no-store", "request-id": requestId },
    }
  )
}

/** Адреса сокета: `request.ip` (srvx) або сокет Node. */
function socketAddress(request: Request): string | undefined {
  const raw = request as Request & {
    ip?: string
    runtime?: { node?: { req?: { socket?: { remoteAddress?: string } } } }
  }
  return raw.ip ?? raw.runtime?.node?.req?.socket?.remoteAddress
}

/**
 * Адреса клієнта за `SIMETRA_CLIENT_IP_SOURCE` (шаблон host-а «Серверний
 * entry»): `socket` (за
 * замовчуванням) чи ім'я заголовка довіреного проксі.
 */
function clientAddress(request: Request): string | undefined {
  const source = (process.env.SIMETRA_CLIENT_IP_SOURCE ?? "").trim()
  if (source === "" || source.toLowerCase() === "socket") {
    return socketAddress(request)
  }
  return request.headers.get(source)?.trim() || undefined
}

/**
 * Копія запиту зі своїми `x-simetra-client-ip` і `x-simetra-request-id`;
 * клієнтські значення стираються завжди.
 */
function withBoundaryHeaders(request: Request, requestId: string): Request {
  const headers = new Headers(request.headers)
  headers.delete(CLIENT_IP_HEADER)
  headers.set(REQUEST_ID_HEADER, requestId)
  const address = clientAddress(request)
  if (address !== undefined) headers.set(CLIENT_IP_HEADER, address)
  const hasBody =
    request.body !== null &&
    request.method !== "GET" &&
    request.method !== "HEAD"
  return new Request(request.url, {
    method: request.method,
    headers,
    body: hasBody ? request.body : null,
    duplex: "half",
    signal: request.signal,
  } as RequestInit & { duplex: "half" })
}

// Точний шлях завантаження: один непорожній сегмент об'єкта, без хвоста
const UPLOAD_PATH = /^\/api\/files\/[^/]+$/

/**
 * Whether the entry leaves the request body without `PAYLOAD_MAX_BYTES`: only
 * `POST /api/files/<object>` with exactly one path segment. The upload route
 * bounds its body by `maxBytes` of the object itself.
 */
export function bypassesBodyLimit(request: Request): boolean {
  return (
    request.method === "POST" && UPLOAD_PATH.test(new URL(request.url).pathname)
  )
}

function isAsset(request: Request): boolean {
  return new URL(request.url).pathname.startsWith("/assets/")
}

/**
 * Кеш і безпекові заголовки неасетних відповідей (шаблон host-а «Серверний
 * entry»); `sign-out` чистить кеш клієнта. CSP маршруту лишається, а
 * `cache-control` маршруту — лише з `no-store` (Р-ПГ5Б-9): відповідь файлу
 * несе власні.
 */
function decorate(
  request: Request,
  response: Response,
  requestId: string
): Response {
  if (isAsset(request)) return response
  const headers = new Headers(response.headers)
  const html = (headers.get("content-type") ?? "").includes("text/html")
  // Свій `cache-control` маршруту лишається лише із `no-store`: `no-cache`
  // (SSE відповіді MCP SDK) дозволяє кешу зберегти приватну відповідь
  if (!/\bno-store\b/i.test(headers.get("cache-control") ?? "")) {
    headers.set("cache-control", html ? "private, no-store" : "no-store")
  }
  if (html) headers.append("vary", "Cookie")
  headers.set("request-id", requestId)
  headers.set("x-content-type-options", "nosniff")
  headers.set("referrer-policy", "same-origin")
  // Окрема політика, а не директива в політиці маршруту: кожна політика діє
  // незалежно, тож `frame-ancestors` маршруту (у будь-якому місці, зокрема в
  // його другій політиці через кому) заборону вбудовування не послабить
  headers.append("content-security-policy", "frame-ancestors 'none'")
  const { pathname } = new URL(request.url)
  if (
    pathname === "/api/auth/sign-out" &&
    response.status >= 200 &&
    response.status < 300
  ) {
    headers.set("clear-site-data", '"cache"')
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

/** Обгортка обробника Start: адреса клієнта, `requestId`, межа тіла, заголовки. Винесено для тесту. */
export function createEntryFetch<Rest extends unknown[]>(inner: Fetch<Rest>) {
  return async (request: Request, ...rest: Rest): Promise<Response> => {
    // Один `requestId` на запит, до межі тіла; значення клієнта не діє
    const requestId = crypto.randomUUID()
    // Копія з `requestId` межі: з неї журнал бере поля запиту відмови
    const bounded = withBoundaryHeaders(request, requestId)
    let limited: Request
    try {
      limited = bypassesBodyLimit(bounded)
        ? bounded
        : limitBody(bounded, PAYLOAD_MAX_BYTES)
    } catch (error) {
      if (error instanceof BodyTooLarge) {
        return decorate(request, refusal(requestId, bounded), requestId)
      }
      throw error
    }
    let response: Response
    try {
      response = await inner(limited, ...rest)
    } catch (error) {
      if (error instanceof BodyTooLarge || bodyExceeded(limited)) {
        return decorate(request, refusal(requestId, bounded), requestId)
      }
      throw error
    }
    if (bodyExceeded(limited)) {
      return decorate(request, refusal(requestId, bounded), requestId)
    }
    return decorate(request, response, requestId)
  }
}

export default createServerEntry({
  fetch: createEntryFetch(
    withAgentEntry(
      withAgentOauth(createStartHandler(defaultStreamHandler), async () =>
        (await import("./server/agent-oauth")).agentOauth()
      )
    )
  ),
})
