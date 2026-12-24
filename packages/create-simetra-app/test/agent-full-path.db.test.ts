// Повний шлях агента в шаблоні (спека П4-F §5.6): клієнт MCP підключається до
// застосунку й діє від імені людини в межах одного тенанта. Рівень DB, бо
// ролі, RLS, `db:setup` і команди unit-тест не доводить.
//
// Справжні: вхід `template/src/server.ts`, `runDbSetup` (через
// `prepareDatabase`), Better Auth, сервер авторизації, рантайм, права, ролі
// входу бази. Підмінено:
// 1. метадані — шаблон плюс вид скоупу `org` (`agent-full-path/metadata`);
//    теку дає мок `simetra.config.ts`;
// 2. каталог рантайму — його дає `simetra compile` тих самих метаданих;
// 3. мережу документа CIMD — `node:https` і `node:dns`, політика адрес діє;
// 4. обробник Start — тестові сторінки `/agent/connect/<uid>` і справжній
//    обробник Better Auth;
// 5. `nitro/context` — `waitUntil` запиту.
// Межа: зібраного сервера Nitro й справжніх екранів прогін не доводить, їх
// покриває приймальний e2e (#392). Повз HTTP ідуть дані самої людини
// (`getRuntime()` під її сесією) й відкликання (`agentInteraction()`); корені
// тенантів пише власник бази. Шлях агента — увесь через вхід.
import { randomUUID } from "node:crypto"
import {
  Client,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from "@modelcontextprotocol/client"
import { addMember } from "@simetrajs/designer/testing"
import type pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  Browser,
  ORIGIN,
  RESOURCE,
  refresh,
  type FetchHandler,
} from "../../simetra/test/db/agent-oauth-stand"
import { superuserClient } from "../../simetra/test/db/connection"
import committedCatalog from "../template/generated/runtime-catalog.json"
import { useJournalCapture } from "../template/test/journal-capture"
import {
  AgentCredentials,
  publishClient,
  startCimdNetwork,
  type CimdNetwork,
} from "./agent-full-path/client"
import {
  openHost,
  prepareRun,
  type PreparedRun,
  type TemplateHost,
} from "./agent-full-path/host"

const CLIENT_ID = "https://agent.example/oauth/client.json"
const REDIRECT_URI = "https://agent.example/callback"
const DEAL = { kind: "Catalog", name: "Deal" } as const
// Список згоди впорядковано за `id`: тенант гранту в ньому не перший, інакше
// вибраний не відрізнити від першого
const TENANTS = {
  other: "11111111-1111-4111-8111-111111111111",
  own: "22222222-2222-4222-8222-222222222222",
  foreign: "33333333-3333-4333-8333-333333333333",
}

const journal = useJournalCapture({}, { reset: false })

let run: PreparedRun | undefined
let host: TemplateHost | undefined
let network: CimdNetwork | undefined
// Наглядач: суперкористувач читає таблиці повз ролі застосунку
let observer: pg.Client | undefined

beforeAll(async () => {
  network = await startCimdNetwork()
  run = await prepareRun(ORIGIN)
  observer = await superuserClient(run.database)
}, 180_000)

afterAll(async () => {
  // Кожен крок — навіть після збою попереднього: база мусить зникнути
  const steps = [
    () => host?.close(),
    () => observer?.end(),
    () => run?.close(),
    () => network?.close(),
  ]
  const failures: unknown[] = []
  for (const step of steps)
    await Promise.resolve(step()).catch((error: unknown) =>
      failures.push(error)
    )
  if (failures.length > 0) throw failures[0]
}, 60_000)

const rowsOf = async <T extends pg.QueryResultRow>(
  sql: string,
  params: unknown[] = []
) => (await observer!.query<T>(sql, params)).rows

/** Два тенанти людини, третій — іншої людини. */
async function seedPeople(prepared: PreparedRun) {
  const { createDevUser } = await import("../template/scripts/dev-user.mjs")
  const person = async (email: string) => {
    const { password } = (await createDevUser({
      dsn: prepared.dsns.SIMETRA_AUTH_DATABASE_URL,
      email,
      name: email,
      origin: ORIGIN,
      secret: process.env.BETTER_AUTH_SECRET,
    })) as { password: string }
    const [row] = await rowsOf<{ id: string }>(
      'SELECT id::text FROM better_auth."user" WHERE email = $1',
      [email]
    )
    return { id: row!.id, email, password }
  }
  const human = await person("human@example.test")
  const stranger = await person("stranger@example.test")
  const { withClient } = await import("../scripts/lib/app-database.mts")
  // Корінь без творця: як сід шаблону, рядок пише власник бази
  await withClient(prepared.dsns.SIMETRA_OWNER_DATABASE_URL, async (owner) => {
    for (const [name, id] of Object.entries(TENANTS))
      await owner.query(
        "INSERT INTO app.organization (id, description) VALUES ($1, $2)",
        [id, name]
      )
  })
  for (const [user, scope] of [
    [human, TENANTS.own],
    [human, TENANTS.other],
    [stranger, TENANTS.foreign],
  ] as const)
    await addMember(
      // Дія йде лише від власника бази; решти ролей входу вона не бере
      {
        urls: { owner: prepared.dsns.SIMETRA_OWNER_DATABASE_URL },
      } as Parameters<typeof addMember>[0],
      {
        project: prepared.metadata,
        scopeKind: "org",
        scope,
        user,
        roles: ["OrgAdmin"],
      }
    )
  return { human, stranger }
}

/** Дані від імені людини: рантайм шаблону під її сесією Better Auth. */
async function dataOf(browser: Browser<FetchHandler>) {
  const { getRuntime } = await import("../template/src/server/runtime")
  const { verifySession } = await import("../template/src/server/auth")
  const runtime = await getRuntime()
  const claims = await verifySession(
    new Headers({ cookie: browser.jar.header("/") })
  )
  if (claims === null) throw new Error("the person has no session")
  return {
    claims,
    runtime,
    deals: async () =>
      (
        await runtime.read(claims, {
          object: DEAL,
          orderBy: [{ attribute: "description", direction: "asc" }],
          limit: 10,
        })
      ).rows,
    create: async (org: string, description: string) =>
      (
        await runtime.run(claims, {
          action: "create",
          object: DEAL,
          id: randomUUID(),
          values: { org, description },
        })
      ).operations[0]!.row!,
    update: async (id: string, expectedVersion: number, description: string) =>
      (
        await runtime.run(claims, {
          action: "update",
          object: DEAL,
          id,
          expectedVersion,
          values: { description },
        })
      ).operations[0]!.row!,
  }
}

const textOf = (result: { content: unknown }) =>
  JSON.parse((result.content as { text: string }[])[0]!.text) as Record<
    string,
    unknown
  >

const grants = () =>
  rowsOf<{ grant_id: string; tenant: string; revoked: boolean }>(
    "SELECT grant_id, tenant::text, revoked_at IS NOT NULL AS revoked FROM agent_oauth.agent_grants ORDER BY created_at"
  )

/** Доказ, що кожна підміна шапки діє на модулі шаблону. */
async function expectSubstitutions(prepared: PreparedRun, app: TemplateHost) {
  expect(
    await rowsOf(
      "SELECT to_regclass('app.deal') IS NOT NULL AS deal, to_regclass('agent_oauth.agent_grants') IS NOT NULL AS grants"
    )
  ).toEqual([{ deal: true, grants: true }])
  const { serverHash, getRuntime } =
    await import("../template/src/server/runtime")
  expect(serverHash).toBe(prepared.catalog.snapshotHash)
  expect(serverHash).not.toBe(committedCatalog.snapshotHash)
  expect((await getRuntime()).catalog.scopeKinds).toBe(true)
  const { defer } = await import("../template/src/server/defer")
  const work = Promise.resolve()
  defer(work)
  expect(app.deferred).toContain(work)
  const page = await app.entry(new Request(`${ORIGIN}/no-such-page`))
  expect(await page.text()).toBe("test pages")
}

describe("the full path of an agent", () => {
  it("connects by OAuth, acts for a person inside one tenant and stops after the revocation", async () => {
    host = await openHost(run!, ORIGIN)
    const { entry } = host
    await expectSubstitutions(run!, host)
    const { human, stranger } = await seedPeople(run!)

    // Клієнт без токена: 401 веде його через PRM до сервера авторизації
    const metadata = publishClient(network!, CLIENT_ID, REDIRECT_URI)
    const credentials = new AgentCredentials(CLIENT_ID, REDIRECT_URI, metadata)
    const trace: string[] = []
    const newTransport = () =>
      new StreamableHTTPClientTransport(new URL(RESOURCE), {
        authProvider: credentials,
        fetch: async (url, init) => {
          const request = new Request(url, init)
          const response = await entry(request)
          const { pathname } = new URL(request.url)
          trace.push(`${request.method} ${pathname} ${response.status}`)
          return response
        },
      })
    const newClient = () => new Client({ name: "agent", version: "0.0.0" })
    const transport = newTransport()
    await expect(newClient().connect(transport)).rejects.toBeInstanceOf(
      UnauthorizedError
    )
    expect(trace).toEqual([
      "POST /mcp 401",
      "GET /.well-known/oauth-protected-resource/mcp 200",
      "GET /.well-known/oauth-authorization-server 200",
    ])
    const { authorizationUrl } = credentials
    expect(authorizationUrl?.searchParams.get("client_id")).toBe(CLIENT_ID)

    // `/authorize` → сторінка згоди; без входу вона нічого не показує
    const browser = new Browser(entry)
    const authorized = await browser.fetch(authorizationUrl!.href)
    expect(authorized.status).toBe(303)
    expect(network!.loaded).toEqual([CLIENT_ID])
    // Політика адрес діє й під підміною мережі: такий самий документ на хості з
    // приватною адресою не завантажується
    const privateId = "https://private.example/oauth/client.json"
    publishClient(network!, privateId, REDIRECT_URI)
    network!.addresses.set("private.example", "10.0.0.1")
    const privateUrl = new URL(authorizationUrl!)
    privateUrl.searchParams.set("client_id", privateId)
    expect((await new Browser(entry).fetch(privateUrl.href)).status).toBe(400)
    expect(network!.loaded).toEqual([CLIENT_ID])

    const page = authorized.headers.get("location")!
    expect(page).toMatch(/\/agent\/connect\/[^/]+$/)
    expect((await browser.fetch(page)).status).toBe(401)
    await browser.signIn(human)
    const shown = await browser.fetch(page)
    expect(shown.status).toBe(200)
    const view = (await shown.json()) as { csrf: string; tenants: unknown[] }
    expect(view).toMatchObject({ clientId: CLIENT_ID })
    expect(view.tenants).toEqual([
      { id: TENANTS.other, label: "other" },
      { id: TENANTS.own, label: "own" },
    ])

    // І-1: згода на свій тенант діє; у тій самій взаємодії чужий тенант, який
    // справді має свого учасника, гранту не дає й першого не чіпає
    const strangerBrowser = new Browser(entry)
    await strangerBrowser.signIn(stranger)
    const strangerData = await dataOf(strangerBrowser)
    expect(
      await strangerData.runtime.workspaces(strangerData.claims, {
        inProcess: true,
      })
    ).toMatchObject([{ scope: TENANTS.foreign }])
    const consent = (tenant: string) =>
      browser.fetch(page, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ csrf: view.csrf, tenant }),
      })
    const agreed = await consent(TENANTS.own)
    expect(agreed.status).toBe(303)
    const [grant] = await grants()
    const refused = await consent(TENANTS.foreign)
    expect([refused.status, await refused.text()]).toEqual([
      403,
      '{"error":"tenant_not_member"}',
    ])
    expect(await grants()).toEqual([
      { grant_id: grant!.grant_id, tenant: TENANTS.own, revoked: false },
    ])
    expect(
      await rowsOf(
        "SELECT grant_id FROM agent_oauth.models WHERE model = 'Grant'"
      )
    ).toEqual([{ grant_id: grant!.grant_id }])

    // Код іде клієнтові; далі він говорить із MCP власним токеном
    const resumed = await browser.fetch(agreed.headers.get("location")!)
    expect(resumed.status).toBe(303)
    const callback = new URL(resumed.headers.get("location")!)
    expect(callback.href.startsWith(`${REDIRECT_URI}?`)).toBe(true)
    expect(callback.searchParams.get("state")).toBe(credentials.state())
    await transport.finishAuth(callback.searchParams)
    const client = newClient()
    await client.connect(newTransport())

    // Рядки: по одному в кожному тенанті, людина бачить рівно свої два
    const person = await dataOf(browser)
    const own = await person.create(TENANTS.own, "own deal")
    const other = await person.create(TENANTS.other, "other deal")
    await strangerData.create(TENANTS.foreign, "foreign deal")
    const refs = (rows: Record<string, unknown>[]) => rows.map((r) => r.ref)
    expect(refs(await person.deals())).toEqual([other.ref, own.ref])

    // І-5, читання: агент бачить лише тенант гранту
    const agentRead = await client.callTool({
      name: "read",
      arguments: { query: { object: DEAL, limit: 10 } },
    })
    expect(agentRead.isError).not.toBe(true)
    expect(
      refs((textOf(agentRead).data as { rows: Record<string, unknown>[] }).rows)
    ).toEqual([own.ref])

    // Запис командою у своєму тенанті
    const agentWrite = (row: Record<string, unknown>, description: string) =>
      client.callTool({
        name: "write",
        arguments: {
          operations: [
            {
              action: "update",
              object: DEAL,
              id: row.ref,
              expectedVersion: row.version,
              values: { description },
            },
          ],
        },
      })
    journal.lines.length = 0
    const written = await agentWrite(own, "own deal by agent")
    expect(textOf(written)).toMatchObject({ state: "done" })
    expect(await person.deals()).toMatchObject([
      { ref: other.ref },
      { ref: own.ref, description: "own deal by agent" },
    ])
    const calls = journal.named("agent.call")
    expect(calls).toHaveLength(1)
    expect(calls[0]!.Attributes).toMatchObject({
      outcome: "ok",
      "agent.tool": "write",
      "actor.kind": "agent",
      "actor.agentClient": CLIENT_ID,
      "actor.userId": human.id,
      "actor.pin": TENANTS.own,
    })

    // І-5, запис: той самий рядок людина змінює, а агент із його поточною
    // версією дістає відмову прав
    await person.update(
      other.ref as string,
      other.version as number,
      "other deal by person"
    )
    const before = (await person.deals()).find((r) => r.ref === other.ref)!
    expect(before.description).toBe("other deal by person")
    const denied = await agentWrite(before, "other deal by agent")
    expect(denied.isError).toBe(true)
    expect(textOf(denied)).toMatchObject({
      code: "command.forbidden",
      fate: "not_applied",
      error: { code: "command.forbidden", reason: "no-right" },
    })
    expect((await person.deals()).find((r) => r.ref === other.ref)).toEqual(
      before
    )

    // І-6: до відкликання оновлення проходить і токен доступу діє
    const renewed = await refresh(
      entry,
      CLIENT_ID,
      credentials.saved!.refresh_token!
    )
    expect(renewed.status).toBe(200)
    const tokens = renewed.body as {
      access_token: string
      refresh_token: string
    }
    expect(tokens.refresh_token).not.toBe(credentials.saved!.refresh_token)
    // Звичайний запит: SDK на 401 сам оновлював би токен
    const listTools = async () =>
      (
        await entry(
          new Request(RESOURCE, {
            method: "POST",
            headers: {
              authorization: `Bearer ${tokens.access_token}`,
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/list",
              params: {},
            }),
          })
        )
      ).status
    expect(await listTools()).toBe(200)
    const { agentInteraction } =
      await import("../template/src/server/agent-oauth")
    const revoked = await (
      await agentInteraction()
    ).revokeAgentGrant(
      new Request(`${ORIGIN}/agents`, {
        method: "POST",
        headers: {
          cookie: browser.jar.header("/agents"),
          origin: ORIGIN,
          "sec-fetch-site": "same-origin",
        },
      }),
      grant!.grant_id
    )
    expect(revoked.ok).toBe(true)
    expect(await listTools()).toBe(401)
    // Найновіший, ще не вжитий токен: повтор ужитого сам відкликав би грант
    expect(await refresh(entry, CLIENT_ID, tokens.refresh_token)).toMatchObject(
      { status: 400, body: { error: "invalid_grant" } }
    )
    await client.close()
  }, 120_000)
})
