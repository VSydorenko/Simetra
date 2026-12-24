import { createHash, randomBytes, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import pg from "pg"
import { quoteIdent } from "simetra/model"
import { callContextOf, defaultSink } from "simetra/server"
import { testKeys } from "../../src/shell/agent-oauth/__tests__/support"
import type {
  AgentInteraction,
  AgentInteractionView,
  AgentOauth,
  AgentOauthKeys,
  AgentOauthOptions,
  AgentTenant,
} from "../../src/shell/agent-oauth/contract"
import { agentOauthOver } from "../../src/shell/agent-oauth/core"
import { withAgentOauth } from "../../src/shell/agent-oauth/mount"
import {
  agentConnectPath,
  agentConnectUid,
} from "../../src/shell/agent-oauth/paths"
import {
  createAgentOauthProvider,
  type AgentOauthProviderOptions,
} from "../../src/shell/agent-oauth/provider"
import { authLoginRole } from "./auth"
import { testAuth } from "./better-auth"
import {
  superuserClient,
  testSuperuserUrl,
  withSessionOptions,
} from "./connection"
import { taggedModelDatabase } from "./tagged-model-database"

/**
 * Стенд сервера авторизації агентів: власна тегована база зі схемою Better
 * Auth, таблиці `agent_oauth` зі `schema.sql` пакета від ролі auth, сервер
 * документів CIMD. Запити йдуть справжнім шляхом пакета: `withAgentOauth` →
 * `AgentOauth.fetch` з усім захистом → `oidc-provider`.
 * Сторінка взаємодії стенду віддає API взаємодії ядра під
 * `/agent/connect/<uid>`, `/api/auth/*` — Better Auth: браузер тесту
 * (`Browser`) ходить туди зі своїм cookie-jar, як справжній.
 */
export const ORIGIN = "https://app.test"
export const RESOURCE = `${ORIGIN}/mcp`

const SHELL = "../../src/shell/agent-oauth"

export const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(
    readFileSync(
      new URL(`${SHELL}/__tests__/fixtures/cimd/${name}.json`, import.meta.url),
      "utf8"
    )
  ) as Record<string, unknown>

/** `requestId` межі, як у host-і: заголовок, який ставить його entry. */
export const requestIdOf = (request: Request): string =>
  callContextOf({
    requestId: request.headers.get("x-simetra-request-id") ?? undefined,
  }).requestId

type Provider = ReturnType<typeof createAgentOauthProvider>
type VerifySession = AgentOauthOptions["verifySession"]

type Tenants = Parameters<AgentOauth["interaction"]>[0]["tenants"]

/** Тенанти, спільні для людей стенда: список host-а, який тест міняє на ходу. */
export class TenantList {
  private items: AgentTenant[] = []
  /** Новий тенант у списку; повертає його `id`. */
  add(label = "Tenant"): string {
    const id = randomUUID()
    this.items.push({ id, label })
    return id
  }
  remove(id: string): void {
    this.items = this.items.filter((t) => t.id !== id)
  }
  /** Функція host-а для `Stand.app`. */
  readonly of = async (): Promise<readonly AgentTenant[]> => this.items
}

/** Те, що потрібно браузеру: Fetch-обробник застосунку. */
export type FetchHandler = (request: Request) => Promise<Response>

/** Застосунок стенду: Fetch-обробник плюс його ядро й API взаємодії. */
export type App = FetchHandler & {
  provider: Provider
  core: AgentOauth
  api: AgentInteraction
}

export interface Credentials {
  userId: string
  email: string
  password: string
}

export interface Stand {
  /** Пул ролі auth для ядра; Better Auth стенду має власний. */
  pool: pg.Pool
  /** Суперкористувач на базі стенда: наглядач тесту (`pg_stat_activity`). */
  admin: pg.Client
  keys: AgentOauthKeys
  docs: Map<string, string>
  hits: Map<string, number>
  provider(o?: Partial<AgentOauthProviderOptions>): Provider
  /** `tenants` — функція host-а (Р-1309-1); типово `null`, застосунок без видів скоупу. */
  app(
    provider: Provider,
    o?: {
      tenants?: Tenants
      /** Підміна сесії Better Auth (тест збою моста); типово — справжня. */
      verifySession?: VerifySession
    }
  ): App
  /** Користувач Better Auth із паролем (вхід — `Browser.signIn`). */
  signUp(): Promise<Credentials>
  /** Новий браузер, у якому щойно зареєстрований користувач увійшов. */
  browser(app: App): Promise<Browser>
  /** Сесійний верифікатор людини над Better Auth стенду. */
  verifySession: VerifySession
  close(): Promise<void>
}

/** Стенд файлу тестів; `close` — в `afterAll`. */
export async function startStand(): Promise<Stand> {
  const db = taggedModelDatabase("agent_oauth")
  // Що відкрито, закривається у зворотному порядку, база — останньою; збій
  // одного кроку решти не зупиняє, інакше база лишилася б на стеку
  const opened: (() => Promise<unknown>)[] = [() => db.drop()]
  const close = async (): Promise<void> => {
    const failures: unknown[] = []
    for (const step of opened.splice(0).reverse())
      await step().catch((error: unknown) => failures.push(error))
    if (failures.length > 0) throw failures[0]
  }
  try {
    await db.create()
    return await standOn(db.database, opened, close)
  } catch (error) {
    // Стенда ще немає, тож `afterAll` його не прибере
    await close().catch(() => {})
    throw error
  }
}

/** Таблиці ядра зі `schema.sql` пакета від ролі auth, як крок `db-setup` host-а. */
async function migrateAgentOauth(
  admin: pg.Client,
  authUrl: string
): Promise<void> {
  // Схему з власником auth у проді створює `simetra roles`
  await admin.query(
    `CREATE SCHEMA agent_oauth AUTHORIZATION ${quoteIdent(authLoginRole())}`
  )
  const ddl = readFileSync(
    new URL(`${SHELL}/schema.sql`, import.meta.url),
    "utf8"
  )
  const client = new pg.Client({ connectionString: authUrl })
  await client.connect()
  try {
    // Другий запуск доводить ідемпотентність: host повторює крок після оновлення
    await client.query(ddl)
    await client.query(ddl)
  } finally {
    await client.end()
  }
}

async function standOn(
  database: string,
  opened: (() => Promise<unknown>)[],
  close: () => Promise<void>
): Promise<Stand> {
  const admin = await superuserClient(database)
  opened.push(() => admin.end())
  const url = new URL(testSuperuserUrl())
  url.pathname = `/${database}`
  const authUrl = withSessionOptions(
    url.toString(),
    `-c role=${authLoginRole()}`
  )
  await migrateAgentOauth(admin, authUrl)
  const pool = new pg.Pool({ connectionString: authUrl })
  opened.push(() => pool.end())
  const { auth, close: closeAuth } = testAuth(authUrl)
  opened.push(closeAuth)

  const docs = new Map<string, string>()
  const hits = new Map<string, number>()
  const docServer = http.createServer((req, res) => {
    const path = req.url ?? ""
    hits.set(path, (hits.get(path) ?? 0) + 1)
    const body = docs.get(path)
    res.statusCode = body === undefined ? 404 : 200
    res.setHeader("content-type", "application/json")
    res.end(body ?? "{}")
  })
  await new Promise<void>((r) => docServer.listen(0, "127.0.0.1", r))
  opened.push(async () => docServer.close())
  const docPort = (docServer.address() as AddressInfo).port
  // Транспорт-підміна: `https://host/path` → локальний сервер документів
  const substituteFetch = (async (input: string | URL | Request) => {
    const u = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url
    )
    return fetch(`http://127.0.0.1:${docPort}/${u.host}${u.pathname}`)
  }) as typeof fetch

  const keys = testKeys()
  let seq = 0
  // Адаптер сесії host-а: `sub` нижнім регістром, анонімність — булева
  const verifySession: VerifySession = async (headers) => {
    const session = await auth.api.getSession({ headers })
    if (session === null) return null
    return {
      sub: session.user.id.toLowerCase(),
      is_anonymous: session.user.isAnonymous === true,
    }
  }
  const stand: Stand = {
    pool,
    admin,
    keys,
    docs,
    hits,
    provider: (o = {}) =>
      createAgentOauthProvider({
        origin: ORIGIN,
        pool,
        keys,
        diagnostics: defaultSink,
        fetch: substituteFetch,
        ...o,
      }),
    app: (provider, o = {}) => {
      const core = agentOauthOver(
        provider,
        {
          origin: ORIGIN,
          pool,
          verifySession: o.verifySession ?? verifySession,
        },
        keys
      )
      const api = core.interaction({ tenants: o.tenants ?? null })
      const handler = withAgentOauth(
        async (request: Request) => {
          const { pathname } = new URL(request.url)
          if (pathname.startsWith("/api/auth/")) return auth.handler(request)
          if (agentConnectUid(pathname) !== undefined)
            return interactionPage(api, request)
          return new Response("not found", { status: 404 })
        },
        async () => core
      )
      return Object.assign(handler, { provider, core, api })
    },
    signUp: async () => {
      const email = `u${++seq}-${randomBytes(4).toString("hex")}@example.test`
      const password = randomBytes(12).toString("base64url")
      const r = await auth.api.signUpEmail({
        body: { email, password, name: "T" },
      })
      return { userId: r.user.id, email, password }
    },
    browser: async (app) => {
      const browser = new Browser(app)
      await browser.signIn(await stand.signUp())
      return browser
    },
    verifySession,
    close,
  }
  return stand
}

/**
 * Сторінка взаємодії стенду (екрани — F5): GET — дані згоди, POST — згода
 * чи відмова з тенантом і токеном CSRF у JSON. Лише обгортка над API ядра.
 */
export async function interactionPage(
  api: AgentInteraction,
  request: Request
): Promise<Response> {
  if (request.method === "GET") {
    const details = await api.interactionDetails(request)
    return details.ok ? Response.json(details.value) : details.response
  }
  const body = (await request.json()) as {
    action: "consent" | "abort"
    csrf: string
    tenant?: string
  }
  return body.action === "abort"
    ? api.abortInteraction(request, { csrf: body.csrf })
    : api.submitConsent(request, { csrf: body.csrf, tenant: body.tenant })
}

/**
 * Cookie-jar з `Path`: браузер шле cookie лише на шлях, для якого її
 * поставлено; cookie з тим самим ім'ям і різними шляхами (дві взаємодії)
 * живуть поряд.
 */
export class Jar {
  private readonly map = new Map<
    string,
    { name: string; value: string; path: string }
  >()
  take(res: Response): void {
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(";")
      const eq = pair!.indexOf("=")
      const name = pair!.slice(0, eq).trim()
      const value = pair!.slice(eq + 1).trim()
      const attr = (key: string) =>
        attrs
          .map((a) => a.trim())
          .find((a) => a.toLowerCase().startsWith(`${key}=`))
          ?.slice(key.length + 1)
      const path = attr("path") ?? "/"
      const key = `${name}\u0000${path}`
      if (
        value === "" ||
        attr("max-age") === "0" ||
        /expires=Thu, 01 Jan 1970/i.test(line)
      )
        this.map.delete(key)
      else this.map.set(key, { name, value, path })
    }
  }
  header(url: string): string {
    const { pathname } = new URL(url, ORIGIN)
    return [...this.map.values()]
      .filter(
        (c) =>
          pathname === c.path ||
          pathname.startsWith(`${c.path.replace(/\/$/, "")}/`)
      )
      .map((c) => `${c.name}=${c.value}`)
      .join("; ")
  }
}

/**
 * Браузер людини: cookie-jar за `Path` і сесія Better Auth. Запити йдуть у
 * застосунок без ручних cookie; `with` — той самий браузер на іншому
 * застосунку (інші `tenants`).
 */
export class Browser<A extends FetchHandler = App> {
  userId: string | undefined
  constructor(
    readonly app: A,
    readonly jar = new Jar()
  ) {}
  with<B extends FetchHandler>(app: B): Browser<B> {
    const other = new Browser(app, this.jar)
    other.userId = this.userId
    return other
  }
  async fetch(url: string, init: RequestInit = {}): Promise<Response> {
    const target = new URL(url, ORIGIN).href
    const headers = new Headers(init.headers)
    const cookie = this.jar.header(target)
    if (cookie !== "") headers.set("cookie", cookie)
    const res = await this.app(
      new Request(target, { ...init, headers, redirect: "manual" })
    )
    this.jar.take(res)
    return res
  }
  private auth(path: string, body: unknown): Promise<Response> {
    return this.fetch(`/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify(body),
    })
  }
  async signIn(c: Pick<Credentials, "email" | "password">): Promise<void> {
    const res = await this.auth("/sign-in/email", c)
    if (res.status !== 200)
      throw new Error(`sign-in: ${res.status} ${await res.text()}`)
    this.userId = ((await res.json()) as { user: { id: string } }).user.id
  }
  async signInAnonymous(): Promise<void> {
    const res = await this.auth("/sign-in/anonymous", {})
    if (res.status !== 200)
      throw new Error(`anonymous sign-in: ${res.status} ${await res.text()}`)
    this.userId = ((await res.json()) as { user: { id: string } }).user.id
  }
  async signOut(): Promise<void> {
    const res = await this.auth("/sign-out", {})
    if (res.status !== 200)
      throw new Error(`sign-out: ${res.status} ${await res.text()}`)
    this.userId = undefined
  }
}

export const pkce = () => {
  const verifier = randomBytes(32).toString("base64url")
  return {
    verifier,
    challenge: createHash("sha256").update(verifier).digest("base64url"),
  }
}

export interface Flow {
  browser: Browser<FetchHandler>
  verifier: string
  uid: string
  clientId: string
  redirectUri: string
}

export function authorizeUrl(
  o: { clientId: string; redirectUri: string; scope?: string },
  challenge: string,
  extra: Record<string, string> = {}
): string {
  return `${ORIGIN}/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: o.clientId,
    redirect_uri: o.redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st",
    scope: o.scope ?? "mcp offline_access",
    resource: RESOURCE,
    ...extra,
  })}`
}

export async function authorize(
  app: FetchHandler,
  o: { clientId: string; redirectUri: string; scope?: string; prompt?: string },
  browser: Browser<FetchHandler> = new Browser(app)
): Promise<{ res: Response; flow?: Flow }> {
  const { verifier, challenge } = pkce()
  const res = await browser.fetch(
    authorizeUrl(
      o,
      challenge,
      o.prompt === undefined ? {} : { prompt: o.prompt }
    )
  )
  const uid = agentConnectUid(res.headers.get("location") ?? "")
  if (res.status !== 303 || uid === undefined) return { res }
  return { res, flow: { browser, verifier, uid, ...o } }
}

/** Сторінка взаємодії потоку: GET — дані згоди з токеном CSRF. */
export async function interactionView(flow: Flow) {
  const res = await flow.browser.fetch(agentConnectPath(flow.uid))
  if (res.status !== 200)
    throw new Error(`interaction: ${res.status} ${await res.text()}`)
  return (await res.json()) as AgentInteractionView
}

/** POST сторінки взаємодії від імені браузера потоку (чи іншого). */
export function postInteraction(
  flow: Flow,
  body: { action: "consent" | "abort"; csrf?: string; tenant?: string },
  browser: Browser<FetchHandler> = flow.browser
): Promise<Response> {
  return browser.fetch(agentConnectPath(flow.uid), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
}

/** Перехід на `resume` після згоди: код у переспрямуванні на `redirect_uri`. */
export async function resume(flow: Flow, consent: Response): Promise<string> {
  if (consent.status !== 303)
    throw new Error(`consent: ${consent.status} ${await consent.text()}`)
  const r = await flow.browser.fetch(consent.headers.get("location") ?? "")
  const callback = new URL(r.headers.get("location") ?? "about:blank")
  const code = callback.searchParams.get("code")
  if (r.status !== 303 || code === null)
    throw new Error(`resume: ${r.status} ${callback.href}`)
  return code
}

export async function tokenPost(
  app: FetchHandler,
  form: Record<string, string | string[]>
): Promise<{ status: number; body: Record<string, unknown> }> {
  const params = new URLSearchParams()
  for (const [k, v] of Object.entries(form))
    for (const one of [v].flat()) params.append(k, one)
  const res = await app(
    new Request(`${ORIGIN}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: params.toString(),
    })
  )
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  }
}

export interface Login {
  userId: string
  grantId: string
  code: string
  flow: Flow
  tokens: Record<string, unknown>
}

/**
 * Підключення агента так, як його проходить людина: `/authorize` → сторінка
 * взаємодії (дані згоди й токен CSRF) → згода → `resume` → обмін коду.
 * Cookie — лише з jar браузера за `Path`, вручну нічого не шлеться.
 */
export async function connectAgent(
  browser: Browser,
  o: {
    clientId: string
    redirectUri: string
    scope?: string
    /** `prompt=consent` лишає `offline_access` у scope гранту й токена оновлення. */
    prompt?: string
    tenant?: string
    /** Без обміну коду: тест обмінює його сам. */
    noExchange?: boolean
  }
): Promise<Login> {
  const { app } = browser
  const { res, flow } = await authorize(app, o, browser)
  if (flow === undefined)
    throw new Error(`authorize: ${res.status} ${await res.text()}`)
  const view = await interactionView(flow)
  const code = await resume(
    flow,
    await postInteraction(flow, {
      action: "consent",
      csrf: view.csrf,
      ...(o.tenant === undefined ? {} : { tenant: o.tenant }),
    })
  )
  const grantId = (await app.provider.AuthorizationCode.find(code))?.grantId
  if (grantId === undefined || browser.userId === undefined)
    throw new Error("connectAgent: no grant behind the code")
  const login = { userId: browser.userId, grantId, code, flow, tokens: {} }
  if (o.noExchange) return login
  const t = await exchange(app, login)
  if (t.status !== 200) throw new Error(`token: ${JSON.stringify(t.body)}`)
  return { ...login, tokens: t.body }
}

export const exchange = (
  app: FetchHandler,
  login: Pick<Login, "code" | "flow">,
  resource: string | string[] = RESOURCE
) =>
  tokenPost(app, {
    grant_type: "authorization_code",
    code: login.code,
    code_verifier: login.flow.verifier,
    client_id: login.flow.clientId,
    redirect_uri: login.flow.redirectUri,
    resource,
  })

export const refresh = (
  app: FetchHandler,
  clientId: string,
  refreshToken: string,
  resource: string | string[] | undefined = RESOURCE
) =>
  tokenPost(app, {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: clientId,
    ...(resource === undefined ? {} : { resource }),
  })

export async function grantRow(
  pool: pg.Pool,
  grantId: string
): Promise<{ revoked_at: Date | null; tenant: string | null } | undefined> {
  const { rows } = await pool.query(
    "SELECT revoked_at, tenant FROM agent_oauth.agent_grants WHERE grant_id = $1",
    [grantId]
  )
  return rows[0] as
    { revoked_at: Date | null; tenant: string | null } | undefined
}
