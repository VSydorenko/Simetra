// Публічні типи входу. Окремо від важких модулів: декларації входу не мають
// тягнути типів `oidc-provider`, якого споживач міг не встановити
import type { DiagnosticSink, VerifyAgentToken } from "simetra/model"

/**
 * What the core needs of a `pg` pool of the auth role; `pg.Pool` fits.
 * The pool must keep the default type parsers of `pg`: the core reads
 * `boolean` as a boolean, `timestamptz` as a `Date` and `jsonb` parsed.
 */
export interface AgentOauthQueryable {
  query(
    text: string,
    values?: unknown[]
  ): Promise<{ rows: unknown[]; rowCount: number | null }>
}

/** A pool of {@link AgentOauthQueryable}: `connect` gives one connection for a transaction. */
export interface AgentOauthPool extends AgentOauthQueryable {
  connect(): Promise<AgentOauthQueryable & { release(): void }>
}

/** The keys of the authorization server; {@link agentOauthKeys} reads them from the environment. */
export interface AgentOauthKeys {
  /** The first key signs cookies, the others only verify them (rotation). */
  cookieKeys: string[]
  signingKey: { kty: "OKP"; crv: "Ed25519"; x: string; d: string }
}

/** Options of {@link createAgentOauth}. */
export interface AgentOauthOptions {
  /**
   * The canonical origin of the application (`isCanonicalOrigin` of
   * `simetra/server`), also the issuer.
   */
  origin: string
  /** The pool of the auth role: the schemas `agent_oauth` and `better_auth`. */
  pool: AgentOauthPool
  /**
   * Take them from {@link agentOauthKeys}:
   * `agentOauthKeys(process.env, { processKeys: process.env.NODE_ENV !== "production" })`.
   * `"process"`: the host allows keys made by the process, for development
   * only. The core then reports a warning event, and after a restart the
   * clients have to connect again. The core never judges production by itself:
   * without a value it refuses to start in any environment.
   */
  keys: AgentOauthKeys | "process"
  /**
   * The signed-in user of the request, or `null`. `sub` is the `id` of the user
   * in `better_auth`: a lower-case UUID, the same text the database returns.
   * With another spelling (upper case) the consent succeeds, but every token of
   * that grant is refused.
   */
  verifySession(
    headers: Headers
  ): Promise<{ sub: string; is_anonymous: boolean } | null>
  /** The sink of the `host.agent-oauth-*` events; default: `defaultSink` of `simetra/server`. */
  diagnostics?: DiagnosticSink
}

/** One tenant the consent screen offers. */
export interface AgentTenant {
  /** The scope UUID: the value the grant is pinned to. */
  id: string
  /** The name the screen shows. */
  label: string
}

/** The agent authorization server of one process. */
export interface AgentOauth {
  /**
   * The paths of the authorization server, matched exactly; any other path is
   * 404 before the library. Holds every guard of them: the request is pinned
   * to `origin`, client `X-Forwarded-*` and `Forwarded` are dropped,
   * `resource` on `/token` is checked before the library, 413 over the limit
   * of its body (56 KB). An error of the request body stream is thrown as is.
   * The core does not limit the rate of requests: that is the duty of the host.
   */
  fetch(request: Request): Promise<Response>
  /**
   * The agent-token port of `createMcpEntry`. `requiresTenant`: the
   * application has scope kinds, so a token without a pin is refused.
   */
  verifyAgentToken(o: { requiresTenant: boolean }): VerifyAgentToken
  /**
   * The interaction API of the consent screens and the list of connected clients.
   *
   * `tenants` gives the tenants of the signed-in user, and `null` says that the
   * application has no scope kinds; any other value throws
   * `agent-oauth.tenants-invalid`. The list is both the choice on the screen
   * and the check of the consent: the core calls the function again on every
   * consent, and a tenant outside the list gets no grant. An empty list is a
   * user without a tenant, who cannot connect an agent. An error of the
   * function is thrown as is; a result that is not a list of
   * {@link AgentTenant} throws `agent-oauth.tenant-list-invalid`. Neither
   * writes anything.
   *
   * @example
   * const interaction = agentOauth.interaction({
   *   tenants: async (user) => {
   *     // `inProcess` skips the request origin rule. It is right here: the core
   *     // calls this function in the server process with a verified session,
   *     // and the call only reads. Keep it in a module no HTTP route calls.
   *     const scopes = await runtime.workspaces(user, { inProcess: true })
   *     return scopes.map(({ scope }) => ({ id: scope, label: scope }))
   *   },
   * })
   */
  interaction(o: {
    tenants:
      | ((user: {
          sub: string
          is_anonymous: boolean
        }) => Promise<readonly AgentTenant[]>)
      | null
  }): AgentInteraction
  /** The `inputHashKey` of `createMcpEntry`. */
  inputHashKey(): Uint8Array
}

/** The data of the consent screen; the client is identified by hosts, not by what it says about itself. */
export interface AgentInteractionView {
  uid: string
  clientId: string
  /** The host of the client metadata document (`client_id`). */
  clientHost: string
  /** The host of `redirect_uri` of this request. */
  redirectUriHost: string
  /** Stated by the client and not verified: the screen must mark these fields so. */
  clientProvided: { name?: string; clientUri?: string; logoUri?: string }
  /**
   * The tenants the user may connect the agent to; empty: the user has none,
   * so a consent is refused. `null`: the application has no scope kinds.
   */
  tenants: readonly AgentTenant[] | null
  /**
   * The CSRF token `submitConsent` and `abortInteraction` require; valid only
   * for the user it was shown to.
   */
  csrf: string
}

/** One connected client of the signed-in user. */
export interface AgentGrantView {
  grantId: string
  clientId: string
  clientHost: string
  tenant: string | null
  lastUsedAt: Date
  createdAt: Date
  expiresAt: Date
}

/** A value, or the refusal response to send as is. */
export type InteractionOutcome<T> =
  { ok: true; value: T } | { ok: false; response: Response }

/**
 * `interactionDetails`, `submitConsent` and `abortInteraction` work only on the
 * path `/agent/connect/<uid>`: the interaction cookie is bound to it, so a
 * Server Function never receives it. `listAgentGrants` and `revokeAgentGrant`
 * work on any path. Every method needs the session of a user: without one, or
 * with an anonymous one, the answer is 401 `sign_in_required`.
 */
export interface AgentInteraction {
  /** The data of the consent screen. */
  interactionDetails(
    request: Request
  ): Promise<InteractionOutcome<AgentInteractionView>>
  /**
   * Consent of the signed-in user: a new grant and a redirect to the client.
   * `tenant` is an `id` of {@link AgentInteractionView.tenants}: without it the
   * answer is 400 `tenant_required`, outside the list 403 `tenant_not_member`;
   * in an application without scope kinds any tenant is 400
   * `tenant_not_allowed`. A refusal leaves the interaction as it was.
   */
  submitConsent(
    request: Request,
    input: { tenant?: string | null; csrf: string }
  ): Promise<Response>
  /** The user declined: the client receives `access_denied`. */
  abortInteraction(request: Request, input: { csrf: string }): Promise<Response>
  /** The live grants of the signed-in user. */
  listAgentGrants(
    request: Request
  ): Promise<InteractionOutcome<AgentGrantView[]>>
  /**
   * Revokes a grant of the signed-in user; a foreign and a missing grant get
   * the same refusal (404). The request origin is checked first, before the
   * session: pass the request of the browser with its `Origin` and
   * `Sec-Fetch-Site` headers, or the answer is 403.
   */
  revokeAgentGrant(
    request: Request,
    grantId: string
  ): Promise<InteractionOutcome<void>>
}
