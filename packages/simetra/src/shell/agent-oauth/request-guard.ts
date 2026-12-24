// Захист шляхів сервера авторизації (спека П4-F §5.4, Р-1308-12): увесь тут,
// а не в `withAgentOauth`, тож host, який кличе `AgentOauth.fetch` напряму,
// має той самий захист.
import { AGENT_MCP_PATH, isAgentOauthPath } from "./paths"

type Handler = (request: Request) => Response | Promise<Response>

// Внутрішній заголовок entry host-а з адресою клієнта: до бібліотеки не доходить
const CLIENT_IP_HEADER = "x-simetra-client-ip"

// Типи гранту, чий ресурс перевіряється до бібліотеки (Р-F4-7 і рішення
// архітекторки): бібліотека вживає код (`consumeGrantSource`) і токен
// оновлення (`refreshToken.consume()`) раніше, ніж розв'язує ресурс, тож її
// відмова `invalid_target` спалила б їх, а повтор клієнта відкликав би грант
const PRECHECKED_GRANT_TYPES = new Set(["authorization_code", "refresh_token"])

function invalidTarget(): Response {
  return Response.json(
    {
      error: "invalid_target",
      error_description: `resource must be ${AGENT_MCP_PATH} of this application, at most once`,
    },
    { status: 400, headers: { "cache-control": "no-store" } }
  )
}

// Межа читання тіла самої бібліотеки (`lib/shared/selective_body.js`): більше
// за неї бібліотека однаково відмовила б, тож ядро не читає далі
const TOKEN_BODY_LIMIT = 56 * 1024

// Опис — лише символи `error_description` RFC 6749 §5.2 (без лапок і `\`)
function tokenBodyTooLarge(): Response {
  return Response.json(
    {
      error: "invalid_request",
      error_description: `the /token request body is over ${TOKEN_BODY_LIMIT} bytes, the limit of this endpoint; send only the OAuth parameters of the grant (agent-oauth.token-body-too-large)`,
    },
    { status: 413, headers: { "cache-control": "no-store" } }
  )
}

/**
 * Тіло запиту, не більше за межу; `undefined` — межу перейдено, решту потоку
 * скасовано. Лічаться байти потоку, бо `content-length` може брехати. Помилка
 * потоку (менша межа host-а) іде далі тим самим об'єктом: відповідає на неї host.
 */
async function readWithinLimit(
  body: ReadableStream<Uint8Array>
): Promise<Buffer<ArrayBuffer> | undefined> {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let received = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return Buffer.concat(chunks, received)
    received += value.byteLength
    if (received > TOKEN_BODY_LIMIT) {
      // Відмову вже вирішено: збій скасування її не змінює і не затримує
      reader.cancel().catch(() => undefined)
      return undefined
    }
    chunks.push(value)
  }
}

/**
 * Перевірка `resource` на `/token` над прочитаним тілом. Кілька `resource` чи
 * чужий — відмова без виклику бібліотеки; без `resource` — рішення бібліотеки
 * (`useGrantedResource`).
 */
function tokenResourceRefusal(
  contentType: string | null,
  body: Buffer,
  resource: string
): Response | undefined {
  const type = contentType ?? ""
  if (!type.toLowerCase().startsWith("application/x-www-form-urlencoded"))
    return undefined
  const form = new URLSearchParams(new TextDecoder().decode(body))
  if (!PRECHECKED_GRANT_TYPES.has(form.get("grant_type") ?? ""))
    return undefined
  const requested = form.getAll("resource")
  if (requested.length > 1) return invalidTarget()
  if (requested.length === 1 && requested[0] !== resource)
    return invalidTarget()
  return undefined
}

/**
 * Запит, закріплений за походженням застосунку (рішення архітекторки): адреси
 * кінцевих точок бібліотека будує з `Host` і `X-Forwarded-*` запиту, тож
 * клієнтські стираються, а свої ставляться від канонічного походження. Адреси
 * клієнта ядро не читає й не ставить (Р-1308-3): частоту за адресою тримає
 * вхід host-а. `read` — тіло, яке ядро вже прочитало: потік запиту вдруге не
 * читається, а довжина в заголовках стає довжиною цих байтів.
 */
export function pinnedToOrigin(
  request: Request,
  origin: string,
  read?: Buffer<ArrayBuffer>
): Request {
  const canonical = new URL(origin)
  const url = new URL(request.url)
  const headers = new Headers()
  for (const [name, value] of request.headers) {
    if (name.startsWith("x-forwarded-") || name === "forwarded") continue
    if (name === CLIENT_IP_HEADER) continue
    headers.append(name, value)
  }
  headers.set("host", canonical.host)
  headers.set("x-forwarded-proto", canonical.protocol.slice(0, -1))
  if (read !== undefined) {
    headers.delete("transfer-encoding")
    headers.set("content-length", String(read.byteLength))
  }
  const hasBody =
    request.body !== null &&
    request.method !== "GET" &&
    request.method !== "HEAD"
  return new Request(`${canonical.origin}${url.pathname}${url.search}`, {
    method: request.method,
    headers,
    body: read ?? (hasBody ? request.body : null),
    duplex: "half",
    signal: request.signal,
  } as RequestInit & { duplex: "half" })
}

/**
 * Обробник шляхів сервера авторизації: увесь захист — до `library`. Шлях
 * звіряється точно, бо маршрутизатор бібліотеки не розрізняє регістру й
 * відкидає кінцевий `/`: `/TOKEN` дійшов би до неї повз перевірку `resource`.
 */
export function guardedFetch(
  origin: string,
  library: Handler
): (request: Request) => Promise<Response> {
  return async (request) => {
    const { pathname } = new URL(request.url)
    if (!isAgentOauthPath(pathname)) return new Response(null, { status: 404 })
    // Лише `POST`: на інших методах `/token` бібліотека тіла не читає
    if (pathname !== "/token" || request.method !== "POST")
      return library(pinnedToOrigin(request, origin))
    if (Number(request.headers.get("content-length")) > TOKEN_BODY_LIMIT)
      return tokenBodyTooLarge()
    if (request.body === null) return library(pinnedToOrigin(request, origin))
    const body = await readWithinLimit(request.body)
    if (body === undefined) return tokenBodyTooLarge()
    const refusal = tokenResourceRefusal(
      request.headers.get("content-type"),
      body,
      `${origin}${AGENT_MCP_PATH}`
    )
    return refusal ?? library(pinnedToOrigin(request, origin, body))
  }
}
