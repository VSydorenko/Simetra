import { createHmac, randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import type { AgentInteraction, AgentTenant } from "../contract"
import { revokeTriple } from "../interaction"
import { insertAgentGrant } from "../store"
import {
  authorize,
  Browser,
  connectAgent,
  fixture,
  grantRow,
  interactionView,
  ORIGIN,
  postInteraction,
  refresh,
  RESOURCE,
  resume,
  startStand,
  TenantList,
  type Flow,
  type Login,
  type Stand,
} from "../../../../test/db/agent-oauth-stand"

/**
 * Міст входу й API взаємодії сервера авторизації агентів (спека П4-F §5.4,
 * Р-F4-12): особа гранту — сесія Better Auth запиту, взаємодія — лише за
 * cookie браузера на її сторінці, токен CSRF, тенант зі списку host-а,
 * повторна авторизація трійки, список і відкликання лише своїх грантів.
 * DB-тест: грант, сесія й cookie живуть у `agent_oauth` і `better_auth`.
 * Відмову 401 на `/mcp` судить `agent-entry.db.test.ts`; тут — те, що порт
 * читає: `Grant`, рядок `agent_grants`, записи токенів.
 */
let stand: Stand
let provider: ReturnType<Stand["provider"]>
let app: ReturnType<Stand["app"]>
let tenantApp: ReturnType<Stand["app"]>
const tenants = new TenantList()

const CLIENT = "https://claude.ai/oauth/claude-code-client-metadata"
const LOOPBACK = "http://localhost:53123/callback"
const client = { clientId: CLIENT, redirectUri: LOOPBACK }

beforeAll(async () => {
  stand = await startStand()
  stand.docs.set(
    "/claude.ai/oauth/claude-code-client-metadata",
    JSON.stringify(fixture("claude-code"))
  )
  provider = stand.provider()
  app = stand.app(provider)
  tenantApp = stand.app(provider, { tenants: tenants.of })
}, 180_000)
afterAll(() => stand?.close(), 60_000)

/** Живі рядки `agent_grants` користувача. */
async function liveGrants(userId: string): Promise<string[]> {
  const { rows } = await stand.pool.query(
    "SELECT grant_id FROM agent_oauth.agent_grants WHERE user_id = $1 AND revoked_at IS NULL",
    [userId]
  )
  return (rows as { grant_id: string }[]).map((r) => r.grant_id)
}

/** Грант мертвий так, як його бачить порт: немає `Grant`, токенів, рядок відкликано. */
async function expectRevoked(l: Login): Promise<void> {
  expect(await provider.Grant.find(l.grantId)).toBeUndefined()
  expect((await grantRow(stand.pool, l.grantId))?.revoked_at).not.toBeNull()
  expect(
    await provider.AccessToken.find(l.tokens.access_token as string)
  ).toBeUndefined()
  expect(
    (await refresh(app, CLIENT, l.tokens.refresh_token as string)).body.error
  ).toBe("invalid_grant")
}

async function expectAlive(l: Login): Promise<void> {
  expect(await provider.Grant.find(l.grantId)).toBeDefined()
  expect((await grantRow(stand.pool, l.grantId))?.revoked_at).toBeNull()
  expect(
    await provider.AccessToken.find(l.tokens.access_token as string)
  ).toBeDefined()
}

/** Записи `Grant` користувача в сховищі: грант без рядка `agent_grants` теж видно. */
async function storedGrants(userId: string): Promise<string[]> {
  const { rows } = await stand.pool.query(
    "SELECT grant_id FROM agent_oauth.models WHERE model = 'Grant' AND payload->>'accountId' = $1",
    [userId]
  )
  return (rows as { grant_id: string }[]).map((r) => r.grant_id)
}

async function expectRefusal(
  response: Response,
  status: number,
  error: string
): Promise<void> {
  // Одним порівнянням і текстом: успішна згода має порожнє тіло, а не JSON
  expect([response.status, await response.text()]).toEqual([
    status,
    JSON.stringify({ error }),
  ])
}

async function startFlow(browser: Browser): Promise<Flow> {
  const { res, flow } = await authorize(browser.app, client, browser)
  if (flow === undefined) throw new Error(`authorize: ${res.status}`)
  return flow
}

const consent = async (
  flow: Flow,
  o: { tenant?: string; csrf?: string } = {},
  browser?: Browser
) =>
  postInteraction(
    flow,
    {
      action: "consent",
      csrf: o.csrf ?? (await interactionView(flow)).csrf,
      ...(o.tenant === undefined ? {} : { tenant: o.tenant }),
    },
    browser
  )

/** Запит від імені сесії браузера (для `listAgentGrants`; для відкликання — із `SAME_ORIGIN`). */
const sessionRequest = (
  browser: Browser,
  headers: Record<string, string> = {}
) =>
  new Request(`${ORIGIN}/`, {
    headers: { ...headers, cookie: browser.jar.header(`${ORIGIN}/`) },
  })

/** Заголовки, які браузер ставить на запит зі сторінки застосунку. */
const SAME_ORIGIN = { origin: ORIGIN, "sec-fetch-site": "same-origin" }

/** Відмова `revokeAgentGrant`: статус судиться, щоб одна відмова не сховала іншої. */
async function expectRevokeRefused(
  api: AgentInteraction,
  request: Request,
  grantId: string,
  status: number,
  error: string
): Promise<void> {
  const out = await api.revokeAgentGrant(request, grantId)
  if (out.ok) throw new Error("revokeAgentGrant: the grant was revoked")
  expect(out.response.status).toBe(status)
  expect(await out.response.json()).toMatchObject({ error })
}

async function listed(browser: Browser): Promise<string[]> {
  const out = await browser.app.api.listAgentGrants(sessionRequest(browser))
  if (!out.ok) throw new Error(`list: ${out.response.status}`)
  return out.value.map((g) => g.grantId)
}

describe("interactionDetails", () => {
  it("names the client by hosts, marks what the client says about itself, keeps the cookie on the page path", async () => {
    const browser = await stand.browser(app)
    const flow = await startFlow(browser)
    const view = await interactionView(flow)
    expect(view).toMatchObject({
      uid: flow.uid,
      clientId: CLIENT,
      clientHost: "claude.ai",
      redirectUriHost: "localhost:53123",
      clientProvided: { name: "Claude Code", clientUri: "https://claude.ai" },
      tenants: null,
    })
    expect(view.csrf).toMatch(/^[\w-]{43}$/)
    // Поза сторінкою взаємодії браузер cookie взаємодії не шле
    expect(browser.jar.header(`${ORIGIN}/_serverFn/x`)).not.toContain(
      "_interaction="
    )
    // Навіть з cookie взаємодії, надісланою вручну, інший шлях — відмова
    const elsewhere = await app.api.interactionDetails(
      new Request(`${ORIGIN}/_serverFn/x`, {
        headers: {
          cookie: browser.jar.header(`${ORIGIN}/agent/connect/${flow.uid}`),
        },
      })
    )
    expect(elsewhere.ok).toBe(false)
    // І на сторінці іншої взаємодії: `uid` шляху мусить бути взаємодією cookie
    const other = await startFlow(browser)
    const crossed = await app.api.interactionDetails(
      new Request(`${ORIGIN}/agent/connect/${other.uid}`, {
        headers: {
          cookie: browser.jar.header(`${ORIGIN}/agent/connect/${flow.uid}`),
        },
      })
    )
    expect(crossed.ok).toBe(false)
    expect(
      (
        await app.api.interactionDetails(
          new Request(`${ORIGIN}/agent/connect/${flow.uid}`, {
            headers: {
              cookie: browser.jar.header(`${ORIGIN}/agent/connect/${flow.uid}`),
            },
          })
        )
      ).ok
    ).toBe(true)
  }, 60_000)
})

describe("submitConsent", () => {
  it("an anonymous or missing session gets 401 and no grant; the same interaction then works for a signed-in user", async () => {
    const browser = await stand.browser(app)
    const flow = await startFlow(browser)
    // Токен показу людини: відмову нижче дає лише відсутність її сесії
    const { csrf } = await interactionView(flow)
    const expectSignIn = async () => {
      for (const response of [
        await consent(flow, { csrf }),
        await postInteraction(flow, { action: "abort", csrf }),
        await browser.fetch(`/agent/connect/${flow.uid}`),
      ])
        await expectRefusal(response, 401, "sign_in_required")
    }
    const human = browser.userId!
    await browser.signOut()
    await expectSignIn()
    await browser.signInAnonymous()
    await expectSignIn()
    expect(await liveGrants(browser.userId!)).toEqual([])
    expect(await storedGrants(browser.userId!)).toEqual([])
    expect(await storedGrants(human)).toEqual([])
    const user = await stand.signUp()
    await browser.signIn(user)
    const code = await resume(flow, await consent(flow))
    const grantId = (await provider.AuthorizationCode.find(code))?.grantId
    expect(await liveGrants(user.userId)).toEqual([grantId])
  }, 60_000)

  it("a cookie of another browser, a missing CSRF token or one of another interaction give no grant", async () => {
    const victim = await stand.browser(app)
    const flow = await startFlow(victim)
    const csrf = (await interactionView(flow)).csrf
    // Інший браузер із власною сесією й правильним токеном CSRF чужої
    // взаємодії: без cookie взаємодії `uid` шляху нічого не дає
    const attacker = await stand.browser(app)
    const foreign = await consent(flow, { csrf }, attacker)
    expect(foreign.status).toBe(404)
    expect(await liveGrants(attacker.userId!)).toEqual([])
    const missing = await postInteraction(flow, { action: "consent" })
    expect(missing.status).toBe(403)
    // Друга взаємодія в тому самому браузері: обидві cookie живуть за своїм шляхом
    const flow2 = await startFlow(victim)
    const crossed = await consent(flow2, { csrf })
    expect(crossed.status).toBe(403)
    expect(await liveGrants(victim.userId!)).toEqual([])
    // Токен CSRF — HMAC ключем cookie від `uid`, `jti` (у бібліотеці це одне
    // значення) і `sub` людини: без ключа його не підробити, а чужий браузер вище мав правильний
    expect(csrf).toBe(
      createHmac("sha256", stand.keys.cookieKeys[0]!)
        .update(`${flow.uid}.${flow.uid}.${victim.userId!}`)
        .digest("base64url")
    )

    // Контроль: власний токен кожної взаємодії дає грант (другий — повторна
    // авторизація трійки, тож живе лише він)
    const code2 = await resume(flow2, await consent(flow2))
    const first = (await provider.AuthorizationCode.find(code2))?.grantId
    expect(await liveGrants(victim.userId!)).toEqual([first])
    const code = await resume(flow, await consent(flow, { csrf }))
    const second = (await provider.AuthorizationCode.find(code))?.grantId
    expect(await liveGrants(victim.userId!)).toEqual([second])
  }, 60_000)

  it("user A signs out, B signs in in the same browser: the grant of the new consent is B's", async () => {
    const browser = await stand.browser(app)
    const a = browser.userId!
    const first = await connectAgent(browser, client)
    expect((await provider.Grant.find(first.grantId))?.accountId).toBe(a)
    // Сесія OP знищена після `resume`: особа A не переходить у наступний вхід
    const { rows } = await stand.pool.query(
      "SELECT count(*)::int AS n FROM agent_oauth.models WHERE model = 'Session' AND payload->>'accountId' = $1",
      [a]
    )
    expect(rows[0].n).toBe(0)

    // Друга взаємодія: A погоджує, але `resume` не проходить, виходить, B входить
    const flow = await startFlow(browser)
    expect((await consent(flow)).status).toBe(303)
    // Згода A — повторна авторизація трійки: перше підключення A відкликано
    const [pending] = await liveGrants(a)
    expect(pending).not.toBe(first.grantId)
    await browser.signOut()
    const b = await stand.signUp()
    await browser.signIn(b)
    const code = await resume(flow, await consent(flow))
    const grantId = (await provider.AuthorizationCode.find(code))?.grantId
    expect((await provider.Grant.find(grantId!))?.accountId).toBe(b.userId)
    expect((await grantRow(stand.pool, grantId!))?.revoked_at).toBeNull()
    expect(await liveGrants(b.userId)).toEqual([grantId])
    // Неповернута згода A відкликана разом зі своїм `Grant`
    expect(await liveGrants(a)).toEqual([])
    expect(await provider.Grant.find(pending!)).toBeUndefined()

    // І повний цикл B у тому самому браузері
    const again = await connectAgent(browser, client)
    expect((await provider.Grant.find(again.grantId))?.accountId).toBe(b.userId)
  }, 60_000)

  it("signing out of Better Auth does not break the connection: refresh works", async () => {
    const browser = await stand.browser(app)
    const l = await connectAgent(browser, client)
    await browser.signOut()
    const r = await refresh(app, CLIENT, l.tokens.refresh_token as string)
    expect(r.status, JSON.stringify(r.body)).toBe(200)
  }, 60_000)
})

describe("the tenant of the consent (Р-1309-1…4)", () => {
  // Що відповідає функція host-а: випадок міняє її між показом і згодою
  let answer: () => Promise<unknown>
  let switched: ReturnType<Stand["app"]>
  beforeAll(() => {
    switched = stand.app(provider, {
      tenants: () => answer() as Promise<readonly AgentTenant[]>,
    })
  })

  /** Згода на `tenant` без `resume`: її грант — ще не повернутий клієнтові. */
  async function pendingConsent(target: typeof app, tenant: string) {
    const browser = await stand.browser(target)
    const userId = browser.userId!
    const flow = await startFlow(browser)
    const { csrf } = await interactionView(flow)
    const given = await consent(flow, { tenant, csrf })
    expect(given.status).toBe(303)
    const [grantId, ...rest] = await liveGrants(userId)
    expect(rest).toEqual([])
    return {
      browser,
      flow,
      csrf,
      /** Відмови нічого не записали й не зачепили: грант єдиний і доходить до клієнта. */
      expectUntouched: async () => {
        expect(await liveGrants(userId)).toEqual([grantId])
        expect(await storedGrants(userId)).toEqual([grantId])
        const code = await resume(flow, given)
        expect((await provider.AuthorizationCode.find(code))?.grantId).toBe(
          grantId
        )
      },
    }
  }

  it("shows the tenants of the host function, asked for the signed-in user; the grant is pinned to the chosen one", async () => {
    const id = randomUUID()
    const asked: unknown[] = []
    const host = {
      // Функція може читати свій стан через `this`; зайве поле до екрана не йде
      rows: [{ id, label: "Acme", note: "internal" }],
      async tenants(this: { rows: AgentTenant[] }, user: unknown) {
        asked.push(user)
        return this.rows
      },
    }
    const browser = await stand.browser(tenantApp)
    const flow = await startFlow(browser)
    const page = `${ORIGIN}/agent/connect/${flow.uid}`
    const api = tenantApp.core.interaction(host)
    const request = () =>
      new Request(page, { headers: { cookie: browser.jar.header(page) } })
    const details = await api.interactionDetails(request())
    if (!details.ok) throw new Error(`details: ${details.response.status}`)
    expect(details.value.tenants).toEqual([{ id, label: "Acme" }])
    const given = await api.submitConsent(request(), {
      csrf: details.value.csrf,
      tenant: id,
    })
    expect(given.status).toBe(303)
    const user = { sub: browser.userId, is_anonymous: false }
    expect(asked).toEqual([user, user])
    const [grantId] = await liveGrants(browser.userId!)
    expect((await grantRow(stand.pool, grantId!))?.tenant).toBe(id)
  }, 60_000)

  it("a tenant outside the list gives no grant and leaves the pending one alive", async () => {
    const pending = await pendingConsent(tenantApp, tenants.add())
    for (const tenant of [randomUUID(), "not-a-uuid", ""])
      await expectRefusal(
        await consent(pending.flow, { tenant, csrf: pending.csrf }),
        403,
        "tenant_not_member"
      )
    await expectRefusal(
      await consent(pending.flow, { csrf: pending.csrf }),
      400,
      "tenant_required"
    )
    await pending.expectUntouched()
  }, 60_000)

  it("a refused abort leaves the pending grant alive", async () => {
    const { browser, flow, csrf, expectUntouched } = await pendingConsent(
      tenantApp,
      tenants.add()
    )
    await expectRefusal(
      await postInteraction(flow, { action: "abort", csrf: "wrong" }),
      403,
      "invalid_csrf"
    )
    await browser.signOut()
    await expectRefusal(
      await postInteraction(flow, { action: "abort", csrf }),
      401,
      "sign_in_required"
    )
    await expectUntouched()
  }, 60_000)

  it("a failed or malformed list throws before anything is written", async () => {
    const id = randomUUID()
    const good = async () => [{ id, label: "T" }]
    answer = good
    const pending = await pendingConsent(switched, id)
    const send = (tenant?: string) =>
      consent(pending.flow, { tenant, csrf: pending.csrf })

    const down = new Error("membership store down")
    answer = () => Promise.reject(down)
    await expect(send(id)).rejects.toBe(down)
    await expect(send()).rejects.toBe(down)
    await expect(interactionView(pending.flow)).rejects.toBe(down)

    for (const [list, tenant] of [
      [undefined, id],
      [undefined, undefined],
      // Тенант запиту є в списку: відмову дає лише форма `id`
      [[{ id: "not-a-uuid", label: "T" }], "not-a-uuid"],
    ] as const) {
      answer = async () => list
      await expect(send(tenant)).rejects.toThrow(
        /\(agent-oauth\.tenant-list-invalid\)$/
      )
    }
    await pending.expectUntouched()
  }, 60_000)

  it("an empty list is a user without a tenant, not an application without scope kinds", async () => {
    answer = async () => []
    const browser = await stand.browser(switched)
    const flow = await startFlow(browser)
    const view = await interactionView(flow)
    expect(view.tenants).toEqual([])
    await expectRefusal(await consent(flow), 400, "tenant_required")
    await expectRefusal(
      await consent(flow, { tenant: randomUUID() }),
      403,
      "tenant_not_member"
    )
    expect(await storedGrants(browser.userId!)).toEqual([])
  }, 60_000)

  it("an application without scope kinds takes a consent without a tenant and refuses one with it", async () => {
    const browser = await stand.browser(app)
    const flow = await startFlow(browser)
    await expectRefusal(
      await consent(flow, { tenant: randomUUID() }),
      400,
      "tenant_not_allowed"
    )
    expect(await storedGrants(browser.userId!)).toEqual([])
    await resume(flow, await consent(flow))
    const [grantId] = await liveGrants(browser.userId!)
    expect((await grantRow(stand.pool, grantId!))?.tenant).toBeNull()
  }, 60_000)

  it("a tenant removed from the list after the screen was shown is refused", async () => {
    const tenant = tenants.add()
    const browser = await stand.browser(tenantApp)
    const flow = await startFlow(browser)
    const view = await interactionView(flow)
    expect(view.tenants?.map((t) => t.id)).toContain(tenant)
    tenants.remove(tenant)
    await expectRefusal(
      await consent(flow, { tenant, csrf: view.csrf }),
      403,
      "tenant_not_member"
    )
    expect(await storedGrants(browser.userId!)).toEqual([])
  }, 60_000)

  it.each([
    ["a tenant both users have", true],
    ["no scope kinds", false],
  ])(
    "the screen shown to one user does not work for another (%s)",
    async (_name, scoped) => {
      const target = scoped ? tenantApp : app
      const tenant = scoped ? { tenant: tenants.add() } : {}
      const browser = await stand.browser(target)
      const flow = await startFlow(browser)
      const { csrf } = await interactionView(flow)
      await browser.signOut()
      const second = await stand.signUp()
      await browser.signIn(second)
      await expectRefusal(
        await consent(flow, { ...tenant, csrf }),
        403,
        "invalid_csrf"
      )
      await expectRefusal(
        await postInteraction(flow, { action: "abort", csrf }),
        403,
        "invalid_csrf"
      )
      expect(await storedGrants(second.userId)).toEqual([])
      // Контроль: власний показ другої людини дає її грант
      await resume(flow, await consent(flow, tenant))
      expect(await liveGrants(second.userId)).toHaveLength(1)
    },
    60_000
  )
})

describe("abortInteraction", () => {
  it("needs the CSRF token, returns access_denied to the client and gives no grant", async () => {
    const browser = await stand.browser(app)
    const flow = await startFlow(browser)
    expect((await postInteraction(flow, { action: "abort" })).status).toBe(403)
    const csrf = (await interactionView(flow)).csrf
    const aborted = await postInteraction(flow, { action: "abort", csrf })
    expect(aborted.status).toBe(303)
    const r = await browser.fetch(aborted.headers.get("location")!)
    const callback = new URL(r.headers.get("location")!)
    expect(callback.searchParams.get("error")).toBe("access_denied")
    expect(callback.searchParams.get("code")).toBeNull()
    expect(await liveGrants(browser.userId!)).toEqual([])
  }, 60_000)
})

describe("re-authorisation of the (client, user, tenant) triple", () => {
  it("without a tenant: revokes the previous grant, the old token is dead", async () => {
    const browser = await stand.browser(app)
    const old = await connectAgent(browser, client)
    const fresh = await connectAgent(browser, client)
    await expectRevoked(old)
    await expectAlive(fresh)
  }, 60_000)

  it("with a tenant: revokes the previous grant of that tenant only", async () => {
    const browser = await stand.browser(tenantApp)
    const t1 = tenants.add()
    const old = await connectAgent(browser, { ...client, tenant: t1 })
    const other = await connectAgent(browser, {
      ...client,
      tenant: tenants.add(),
    })
    const fresh = await connectAgent(browser, { ...client, tenant: t1 })
    await expectRevoked(old)
    await expectAlive(other)
    await expectAlive(fresh)
  }, 60_000)
})

describe("concurrent consents of one triple", () => {
  /** Грант так, як його записує `submitConsent`, з заданим `created_at`. */
  async function consentGrant(userId: string, createdAt: Date) {
    const grant = new provider.Grant({ accountId: userId, clientId: CLIENT })
    grant.addOIDCScope("offline_access")
    grant.addResourceScope(RESOURCE, "mcp")
    const grantId = await grant.save()
    await insertAgentGrant(stand.pool, {
      grantId,
      userId,
      clientId: CLIENT,
      tenant: null,
      expiresAt: new Date(Date.now() + 86_400_000),
    })
    await stand.pool.query(
      "UPDATE agent_oauth.agent_grants SET created_at = $2 WHERE grant_id = $1",
      [grantId, createdAt]
    )
    return grantId
  }

  it.each([
    ["created_at differs", 1000],
    ["created_at is equal: grant_id decides", 0],
  ])(
    "%s: the newer grant's revoke runs first, the older one's after; the newer lives",
    async (_name, gapMs) => {
      const { userId } = await stand.signUp()
      const at = Date.now()
      const first = await consentGrant(userId, new Date(at - gapMs))
      const second = await consentGrant(userId, new Date(at))
      // Порядок — як його бачить Postgres: за рівного `created_at` вирішує
      // `grant_id` у колації бази, а не порівняння рядків JS
      const { rows } = await stand.pool.query(
        `SELECT grant_id FROM agent_oauth.agent_grants
         WHERE grant_id = ANY($1) ORDER BY created_at, grant_id`,
        [[first, second]]
      )
      const [older, newer] = (rows as { grant_id: string }[]).map(
        (r) => r.grant_id
      ) as [string, string]
      if (gapMs > 0) expect([older, newer]).toEqual([first, second])
      // Обидві згоди вже записали рядок; відкликання трійки — у зворотному порядку
      await revokeTriple(stand.pool, newer, userId, CLIENT, null)
      await revokeTriple(stand.pool, older, userId, CLIENT, null)
      expect(await provider.Grant.find(newer)).toBeDefined()
      expect((await grantRow(stand.pool, newer))?.revoked_at).toBeNull()
      expect(await provider.Grant.find(older)).toBeUndefined()
      expect((await grantRow(stand.pool, older))?.revoked_at).not.toBeNull()
    },
    60_000
  )
})

describe("listAgentGrants and revokeAgentGrant", () => {
  it("user B neither sees nor revokes a grant of user A", async () => {
    const a = await stand.browser(app)
    const b = await stand.browser(app)
    const la = await connectAgent(a, client)
    const lb = await connectAgent(b, client)
    expect(await listed(a)).toEqual([la.grantId])
    expect(await listed(b)).toEqual([lb.grantId])
    await expectRevokeRefused(
      app.api,
      sessionRequest(b, SAME_ORIGIN),
      la.grantId,
      404,
      "grant_not_found"
    )
    await expectAlive(la)
    expect(await listed(a)).toEqual([la.grantId])
    // Без сесії — ні списку, ні відкликання
    const anon = new Request(`${ORIGIN}/`, { headers: SAME_ORIGIN })
    expect((await app.api.listAgentGrants(anon)).ok).toBe(false)
    await expectRevokeRefused(
      app.api,
      anon,
      la.grantId,
      401,
      "sign_in_required"
    )
    await expectAlive(la)
  }, 60_000)

  it("revokes the grant of the pair, the others live; the list shows only grants still in the store", async () => {
    const browser = await stand.browser(tenantApp)
    const [t1, t2, t3] = [tenants.add(), tenants.add(), tenants.add()]
    const l1 = await connectAgent(browser, { ...client, tenant: t1 })
    const l2 = await connectAgent(browser, { ...client, tenant: t2 })
    const l3 = await connectAgent(browser, { ...client, tenant: t3 })
    const list = await tenantApp.api.listAgentGrants(sessionRequest(browser))
    expect(list.ok && list.value.find((g) => g.grantId === l1.grantId)).toEqual(
      expect.objectContaining({
        clientId: CLIENT,
        clientHost: "claude.ai",
        tenant: t1,
        lastUsedAt: expect.any(Date),
        createdAt: expect.any(Date),
        expiresAt: expect.any(Date),
      })
    )
    const out = await tenantApp.api.revokeAgentGrant(
      sessionRequest(browser, SAME_ORIGIN),
      l1.grantId
    )
    expect(out.ok).toBe(true)
    await expectRevoked(l1)
    await expectAlive(l2)
    expect((await listed(browser)).sort()).toEqual(
      [l2.grantId, l3.grantId].sort()
    )
    // Рядок живий, але `Grant` зник зі сховища — у списку його немає
    await stand.pool.query(
      "DELETE FROM agent_oauth.models WHERE model = 'Grant' AND grant_id = $1",
      [l3.grantId]
    )
    expect(await listed(browser)).toEqual([l2.grantId])
  }, 60_000)
})

describe("revokeAgentGrant: request origin check (Р-1308-5)", () => {
  // Сесія й грант справжні й власні, тож 403 дає лише перевірка походження
  it("refuses a request that is not of the application before the session is read", async () => {
    const browser = await stand.browser(app)
    const login = await connectAgent(browser, client)
    const verifySession = vi.fn(stand.verifySession)
    const { api } = stand.app(provider, { verifySession })
    const cases: [string, Record<string, string>][] = [
      ["a foreign Origin", { origin: "https://evil.test" }],
      [
        "a foreign Origin with Sec-Fetch-Site: same-origin",
        { ...SAME_ORIGIN, origin: "https://evil.test" },
      ],
      [
        "the own Origin with Sec-Fetch-Site: cross-site",
        { ...SAME_ORIGIN, "sec-fetch-site": "cross-site" },
      ],
      ["neither header", {}],
    ]
    for (const [name, headers] of cases) {
      const out = await api.revokeAgentGrant(
        sessionRequest(browser, headers),
        login.grantId
      )
      expect(out.ok ? "revoked" : out.response.status, name).toBe(403)
      if (!out.ok)
        expect(await out.response.json(), name).toMatchObject({
          error: "request_origin_refused",
        })
    }
    expect(verifySession).not.toHaveBeenCalled()
    await expectAlive(login)
    // Перелік перевірки не має: лише читання
    expect((await api.listAgentGrants(sessionRequest(browser))).ok).toBe(true)
    // Контроль: той самий запит із заголовками застосунку відкликає
    verifySession.mockClear()
    const out = await api.revokeAgentGrant(
      sessionRequest(browser, SAME_ORIGIN),
      login.grantId
    )
    expect(out.ok).toBe(true)
    expect(verifySession).toHaveBeenCalledOnce()
    await expectRevoked(login)
  }, 60_000)
})

describe("a failure inside the bridge", () => {
  // srvx ловить виняток Node-обробника й пише в stderr увесь запит із
  // cookie взаємодії й сесії; міст мусить віддати виняток сам, без журналу
  it("reaches the caller as the original error and never logs the request cookies", async () => {
    const browser = await stand.browser(app)
    const flow = await startFlow(browser)
    const csrf = (await interactionView(flow)).csrf
    const page = `${ORIGIN}/agent/connect/${flow.uid}`
    const cookie = browser.jar.header(page)
    const secrets = cookie.split("; ").map((c) => c.slice(c.indexOf("=") + 1))
    expect(secrets.length).toBeGreaterThan(1)
    const sessionDown = new Error("session store down")
    const broken = stand.app(provider, {
      verifySession: () => Promise.reject(sessionDown),
    })
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {})
    const storeDown = new Error("client store down")
    const find = vi.spyOn(provider.Client, "find").mockRejectedValue(storeDown)
    try {
      await expect(
        broken.api.submitConsent(new Request(page, { headers: { cookie } }), {
          csrf,
        })
      ).rejects.toBe(sessionDown)
      await expect(
        app.api.interactionDetails(new Request(page, { headers: { cookie } }))
      ).rejects.toBe(storeDown)
      const logged = JSON.stringify(
        errorLog.mock.calls.map((args) =>
          args.map((a) => (a instanceof Error ? a.stack : a))
        ),
        (_k, v: unknown) =>
          v instanceof Request ? [...v.headers].flat().join(" ") : v
      )
      for (const secret of secrets) expect(logged).not.toContain(secret)
      expect(errorLog).not.toHaveBeenCalled()
    } finally {
      find.mockRestore()
      errorLog.mockRestore()
    }
    expect(await liveGrants(browser.userId!)).toEqual([])
  }, 60_000)
})
