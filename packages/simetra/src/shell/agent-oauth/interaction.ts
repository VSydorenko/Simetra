// Portions copied from munin-mcp (https://github.com/VSydorenko/munin-mcp, gateway/src/oauth/login.ts, gateway/src/oauth/grants.ts)
// Copyright 2026 Volodymyr Sydorenko
// Licensed under Apache-2.0. Modified: the pairing login is replaced by the Better Auth session bridge; functions over Request instead of screens; a CSRF token bound to the interaction and the user; the tenant of the grant and re-authorisation of the (client, user, tenant) triple; grants are listed and revoked from agent_grants for the session user only; no pair state machine; moved from the host template into the simetra package: the pool is a structural type and the public types live in contract.ts; revoking a grant checks the request origin first.
// API взаємодії сервера авторизації агентів для екранів F5 (спека П4-F
// §5.4, Р-F4-12). Сервер авторизації передає той, хто монтує сторінку.
/// <reference path="./oidc-provider.d.ts" />
import { createHmac, timingSafeEqual } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"
import type Provider from "oidc-provider"
import { errors, type InteractionModel } from "oidc-provider"
import { UUID_TEXT } from "simetra/model"
import { checkRequestOrigin, requestOriginOf } from "simetra/server"
import { toFetchHandler } from "srvx/node"
import type {
  AgentGrantView,
  AgentInteraction,
  AgentInteractionView,
  AgentOauthOptions,
  AgentOauthPool,
  AgentTenant,
  InteractionOutcome,
} from "./contract"
import { agentConnectUid } from "./paths"
import { pinnedToOrigin } from "./request-guard"
import { GRANT_TTL_SECONDS, insertAgentGrant, revokeGrant } from "./store"

/** Перевірена сесія людини. */
type SessionUser = NonNullable<
  Awaited<ReturnType<AgentOauthOptions["verifySession"]>>
>

/** Функція host-а, що дає тенанти людини. */
export type TenantsOf = (user: SessionUser) => Promise<readonly AgentTenant[]>

export interface AgentInteractionOptions {
  provider: Provider
  /** Пул ролі auth: `agent_oauth` і `better_auth`. */
  pool: AgentOauthPool
  /** Канонічне походження застосунку. */
  origin: string
  /** Ключі cookie сервера авторизації: перший підписує токен CSRF, будь-який його перевіряє. */
  cookieKeys: readonly string[]
  /** Сесія Better Auth за заголовками запиту. */
  verifySession: AgentOauthOptions["verifySession"]
  /** Тенанти людини; `null` — застосунок без видів скоупу (Р-1309-1). */
  tenants: TenantsOf | null
}

function refusal(
  status: number,
  error: string,
  description?: string
): Response {
  return Response.json(
    description === undefined
      ? { error }
      : { error, error_description: description },
    { status, headers: { "cache-control": "no-store" } }
  )
}

const refused = <T>(
  status: number,
  error: string,
  description?: string
): InteractionOutcome<T> => ({
  ok: false,
  response: refusal(status, error, description),
})

const hostOf = (url: unknown): string =>
  typeof url === "string" ? (URL.parse(url)?.host ?? "") : ""

/**
 * Список host-а — межа довіри: з нього береться закріплення гранту, тож
 * хибна форма — виняток до будь-якого запису. Далі йдуть лише перевірені копії
 * полів контракту.
 */
export function checkedTenants(value: unknown): AgentTenant[] {
  // Розгортання робить пропуск у списку `undefined`
  const list = Array.isArray(value) ? [...value].map(tenantCopy) : [undefined]
  if (!list.every((tenant) => tenant !== undefined))
    throw new Error(
      "the tenants function of AgentOauth.interaction did not return a list of { id, label }: id must be the UUID of the scope and label a string. Return an array of such objects, empty for a user without a tenant. (agent-oauth.tenant-list-invalid)"
    )
  return list
}

/** Копія полів, прочитаних один раз, тож перевірене значення і є результатом. */
function tenantCopy(value: unknown): AgentTenant | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const { id, label } = value as Record<string, unknown>
  return typeof id === "string" &&
    UUID_TEXT.test(id) &&
    typeof label === "string"
    ? { id, label }
    : undefined
}

/**
 * Токен CSRF — HMAC ключем cookie від `uid` і `jti` взаємодії та `sub` людини:
 * показ згоди діє лише для тієї самої людини (Р-1309-2).
 */
function csrfToken(
  key: string,
  interaction: InteractionModel,
  sub: string
): string {
  return createHmac("sha256", key)
    .update(`${interaction.uid}.${interaction.jti}.${sub}`)
    .digest("base64url")
}

function csrfValid(
  keys: readonly string[],
  interaction: InteractionModel,
  sub: string,
  presented: unknown
): boolean {
  if (typeof presented !== "string") return false
  const given = Buffer.from(presented)
  return keys.some((key) => {
    const expected = Buffer.from(csrfToken(key, interaction, sub))
    return given.length === expected.length && timingSafeEqual(given, expected)
  })
}

// Повторна авторизація трійки (клієнт, користувач, тенант) відкликає
// попередні гранти; «без тенанта» — теж значення трійки, звідси `IS NOT DISTINCT FROM`.
// Лише старші за власний (`created_at`, за рівності — `grant_id`): дві згоди
// трійки одночасно інакше відкликали б одна одну; так лишається новіша, без блокувань
export async function revokeTriple(
  pool: AgentOauthPool,
  grantId: string,
  userId: string,
  clientId: string,
  tenant: string | null
): Promise<void> {
  const { rows } = await pool.query(
    `SELECT g.grant_id
     FROM agent_oauth.agent_grants g
     JOIN agent_oauth.agent_grants own ON own.grant_id = $4
     WHERE g.user_id = $1 AND g.client_id = $2 AND g.tenant IS NOT DISTINCT FROM $3::uuid
       AND g.revoked_at IS NULL
       AND (g.created_at, g.grant_id) < (own.created_at, own.grant_id)`,
    [userId, clientId, tenant, grantId]
  )
  for (const row of rows as { grant_id: string }[])
    await revokeGrant(pool, row.grant_id)
}

export function createAgentInteraction(
  o: AgentInteractionOptions
): AgentInteraction {
  const { provider, pool } = o

  /**
   * Взаємодія — лише за cookie цього браузера (`interactionDetails`), і лише
   * на її власній сторінці: cookie має шлях `/agent/connect/<uid>`, а `uid`
   * шляху мусить бути тим самим. Інакше — відмова, а взаємодію не зачеплено.
   */
  async function withInteraction(
    request: Request,
    act: (
      interaction: InteractionModel,
      req: IncomingMessage,
      res: ServerResponse
    ) => Promise<Response>
  ): Promise<Response> {
    const uid = agentConnectUid(new URL(request.url).pathname)
    if (uid === undefined) return refusal(404, "interaction_not_found")
    const underInteraction = async (
      req: IncomingMessage,
      res: ServerResponse
    ): Promise<Response> => {
      let interaction: InteractionModel
      try {
        interaction = await provider.interactionDetails(req, res)
      } catch (e) {
        if (e instanceof errors.SessionNotFound)
          return refusal(404, "interaction_not_found")
        throw e
      }
      if (interaction.uid !== uid) return refusal(404, "interaction_not_found")
      return act(interaction, req, res)
    }
    // Бібліотеці потрібні лише cookie: тіло вже прочитав маршрут сторінки
    const bare = pinnedToOrigin(
      new Request(request.url, {
        method: request.method,
        headers: request.headers,
      }),
      o.origin
    )
    let out: Response | undefined
    let failure: { error: unknown } | undefined
    const handled = await toFetchHandler(
      async (req: IncomingMessage, res: ServerResponse) => {
        // Жоден виняток не виходить у srvx: його `fetchNodeHandler` пише в
        // stderr увесь запит разом із cookie взаємодії й сесії Better Auth
        try {
          out = await underInteraction(req, res)
        } catch (error) {
          failure = { error }
        }
        // Відповідь `act` без запису бібліотеки: Node-відповідь лише закривається
        if (!res.writableEnded) res.end()
      }
    )(bare)
    if (failure !== undefined) throw failure.error
    if (out === undefined) throw new Error("agent interaction: no outcome")
    // `Set-Cookie` бібліотеки (взаємодія, `resume`) переходить у відповідь
    if (out.status !== 303) return out
    const headers = new Headers(out.headers)
    for (const cookie of handled.headers.getSetCookie())
      headers.append("set-cookie", cookie)
    return new Response(null, { status: 303, headers })
  }

  const redirect = (location: string): Response =>
    new Response(null, {
      status: 303,
      headers: { location, "cache-control": "no-store" },
    })

  // Неповернутий результат попередньої згоди цієї взаємодії: його грант
  // клієнт ще не отримав і вже не отримає — відкликаємо, щоб не висів у списку
  async function dropPendingGrant(interaction: InteractionModel) {
    const pending = interaction.result?.consent?.grantId
    if (pending !== undefined) await revokeGrant(pool, pending)
  }

  /** Людина сесії запиту; без сесії, з анонімною чи без `sub` — `undefined`. */
  async function sessionUser(
    request: Request
  ): Promise<SessionUser | undefined> {
    const claims = await o.verifySession(request.headers)
    // Host без типів може не дати `sub`: без нього людини немає
    return claims === null ||
      claims.is_anonymous ||
      typeof claims.sub !== "string"
      ? undefined
      : claims
  }

  /** Свіжий список host-а: показ і згода кличуть його кожне само (Р-1309-2). */
  async function tenantsOf(user: SessionUser): Promise<AgentTenant[] | null> {
    return o.tenants === null ? null : checkedTenants(await o.tenants(user))
  }

  /** Дані для екрана згоди. */
  async function interactionDetails(
    request: Request
  ): Promise<InteractionOutcome<AgentInteractionView>> {
    let view: AgentInteractionView | undefined
    const response = await withInteraction(request, async (interaction) => {
      const user = await sessionUser(request)
      if (user === undefined) return refusal(401, "sign_in_required")
      const clientId = String(interaction.params.client_id ?? "")
      const client = await provider.Client.find(clientId)
      if (client === undefined) return refusal(400, "invalid_client")
      view = {
        uid: interaction.uid,
        clientId,
        clientHost: hostOf(clientId),
        redirectUriHost: hostOf(interaction.params.redirect_uri),
        clientProvided: {
          ...(client.clientName === undefined
            ? {}
            : { name: client.clientName }),
          ...(client.clientUri === undefined
            ? {}
            : { clientUri: client.clientUri }),
          ...(client.logoUri === undefined ? {} : { logoUri: client.logoUri }),
        },
        tenants: await tenantsOf(user),
        csrf: csrfToken(o.cookieKeys[0]!, interaction, user.sub),
      }
      return new Response(null, { status: 204 })
    })
    return view === undefined
      ? { ok: false, response }
      : { ok: true, value: view }
  }

  /**
   * Згода: новий грант для користувача поточної сесії Better Auth запиту
   * (не попередньої особи взаємодії) і переспрямування на `resume`. Будь-яка
   * відмова лишає взаємодію як є: підроблений POST не обриває чужого входу.
   */
  async function submitConsent(
    request: Request,
    input: { tenant?: string | null; csrf: string }
  ): Promise<Response> {
    return withInteraction(request, async (interaction, req, res) => {
      const user = await sessionUser(request)
      if (user === undefined) return refusal(401, "sign_in_required")
      if (!csrfValid(o.cookieKeys, interaction, user.sub, input.csrf))
        return refusal(403, "invalid_csrf")
      const clientId = interaction.params.client_id
      const resource = interaction.params.resource
      if (typeof clientId !== "string" || typeof resource !== "string")
        return refusal(400, "invalid_request")
      const tenants = await tenantsOf(user)
      const asked = input.tenant ?? null
      // Закріплення — `id` зі списку host-а, а не значення запиту
      let tenant: string | null = null
      if (tenants === null) {
        if (asked !== null) return refusal(400, "tenant_not_allowed")
      } else {
        if (asked === null) return refusal(400, "tenant_required")
        const member = tenants.find(({ id }) => id === asked)
        if (member === undefined) return refusal(403, "tenant_not_member")
        tenant = member.id
      }

      await dropPendingGrant(interaction)
      const accountId = user.sub
      const grant = new provider.Grant({ accountId, clientId })
      grant.addOIDCScope("offline_access")
      grant.addResourceScope(resource, "mcp")
      const grantId = await grant.save()
      let returnTo: string
      try {
        await insertAgentGrant(pool, {
          grantId,
          userId: accountId,
          clientId,
          tenant,
          expiresAt: new Date(Date.now() + GRANT_TTL_SECONDS * 1000),
        })
        returnTo = await provider.interactionResult(
          req,
          res,
          { login: { accountId }, consent: { grantId } },
          { mergeWithLastSubmission: false }
        )
        await revokeTriple(pool, grantId, accountId, clientId, tenant)
      } catch (e) {
        // Грант не дійшов до клієнта: відкат тією ж функцією відкликання
        await revokeGrant(pool, grantId)
        throw e
      }
      return redirect(returnTo)
    })
  }

  /** Відмова від підключення: клієнт отримує `access_denied`. */
  async function abortInteraction(
    request: Request,
    input: { csrf: string }
  ): Promise<Response> {
    return withInteraction(request, async (interaction, req, res) => {
      const user = await sessionUser(request)
      if (user === undefined) return refusal(401, "sign_in_required")
      if (!csrfValid(o.cookieKeys, interaction, user.sub, input.csrf))
        return refusal(403, "invalid_csrf")
      await dropPendingGrant(interaction)
      const returnTo = await provider.interactionResult(
        req,
        res,
        {
          error: "access_denied",
          error_description: "The user declined the connection",
        },
        { mergeWithLastSubmission: false }
      )
      return redirect(returnTo)
    })
  }

  /**
   * Підключення користувача сесії: не відкликані, не прострочені й з `Grant`,
   * що ще є в сховищі. Строки — годинник JS, як в адаптера (Р-F4-11).
   */
  async function listAgentGrants(
    request: Request
  ): Promise<InteractionOutcome<AgentGrantView[]>> {
    const user = await sessionUser(request)
    if (user === undefined) return refused(401, "sign_in_required")
    const { rows } = await pool.query(
      `SELECT g.grant_id, g.client_id, g.tenant, g.last_used_at, g.created_at, g.expires_at
       FROM agent_oauth.agent_grants g
       WHERE g.user_id = $1 AND g.revoked_at IS NULL AND g.expires_at > $2
         AND EXISTS (
           SELECT 1 FROM agent_oauth.models m
           WHERE m.model = 'Grant' AND m.grant_id = g.grant_id
             AND (m.expires_at IS NULL OR m.expires_at > $2))
       ORDER BY g.created_at DESC, g.grant_id`,
      [user.sub, new Date()]
    )
    type Row = {
      grant_id: string
      client_id: string
      tenant: string | null
      last_used_at: Date
      created_at: Date
      expires_at: Date
    }
    return {
      ok: true,
      value: (rows as Row[]).map((r) => ({
        grantId: r.grant_id,
        clientId: r.client_id,
        clientHost: hostOf(r.client_id),
        tenant: r.tenant,
        lastUsedAt: r.last_used_at,
        createdAt: r.created_at,
        expiresAt: r.expires_at,
      })),
    }
  }

  /**
   * Відкликання власного гранту; чужий і відсутній — однакова відмова.
   * Походження запиту перевіряється першим, до читання сесії (Р-1308-5).
   */
  async function revokeAgentGrant(
    request: Request,
    grantId: string
  ): Promise<InteractionOutcome<void>> {
    if (checkRequestOrigin(requestOriginOf(request, o.origin), undefined))
      return refused(
        403,
        "request_origin_refused",
        "the request does not come from the application origin; a grant is revoked only by a same-origin request: pass the request of the browser with its Origin and Sec-Fetch-Site headers"
      )
    const user = await sessionUser(request)
    if (user === undefined) return refused(401, "sign_in_required")
    const { rowCount } = await pool.query(
      "SELECT 1 FROM agent_oauth.agent_grants WHERE grant_id = $1 AND user_id = $2 AND revoked_at IS NULL",
      [grantId, user.sub]
    )
    if (rowCount !== 1) return refused(404, "grant_not_found")
    await revokeGrant(pool, grantId)
    return { ok: true, value: undefined }
  }

  return {
    interactionDetails,
    submitConsent,
    abortInteraction,
    listAgentGrants,
    revokeAgentGrant,
  }
}
