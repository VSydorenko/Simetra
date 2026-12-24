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

/**
 * Перевірка `resource` на `/token` над клоном тіла (уже за межею тіла entry:
 * перевищення дає 413 entry, а не помилку OAuth). Кілька `resource` чи чужий —
 * відмова без виклику бібліотеки; без `resource` — рішення бібліотеки
 * (`useGrantedResource`).
 */
async function tokenResourceRefusal(
  request: Request,
  resource: string
): Promise<Response | undefined> {
  if (request.method !== "POST") return undefined
  const type = request.headers.get("content-type") ?? ""
  if (!type.toLowerCase().startsWith("application/x-www-form-urlencoded"))
    return undefined
  const form = new URLSearchParams(await request.clone().text())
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
 * вхід host-а.
 */
export function pinnedToOrigin(request: Request, origin: string): Request {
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
  const hasBody =
    request.body !== null &&
    request.method !== "GET" &&
    request.method !== "HEAD"
  return new Request(`${canonical.origin}${url.pathname}${url.search}`, {
    method: request.method,
    headers,
    body: hasBody ? request.body : null,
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
    if (pathname === "/token") {
      const refusal = await tokenResourceRefusal(
        request,
        `${origin}${AGENT_MCP_PATH}`
      )
      if (refusal !== undefined) return refusal
    }
    return library(pinnedToOrigin(request, origin))
  }
}
