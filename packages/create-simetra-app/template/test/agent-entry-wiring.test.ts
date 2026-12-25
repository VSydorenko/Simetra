import { runtimeCatalogSchema } from "simetra/model"
import type { Workspace } from "simetra/server"
import type { AgentOauth, AgentOauthOptions } from "simetra/shell/agent-oauth"
import type { McpEntryOptions } from "simetra/shell/mcp"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import generatedCatalog from "../generated/runtime-catalog.json"
import { stubAgentOauthKeys } from "./agent-oauth-keys"
import { useJournalCapture } from "./journal-capture"

vi.mock("@tanstack/react-start/server", () => ({
  createServerEntry: (entry: unknown) => entry,
  createStartHandler: () => () => new Response("start"),
  defaultStreamHandler: () => undefined,
}))
// Рантайм без бази: PRM і відмова без токена до порту й рантайму не доходять,
// але `loadEntry` будує вхід над ним так, як у робочому процесі
const state = vi.hoisted(() => ({
  scopeKinds: false,
  requiresTenant: [] as boolean[],
  // Порт, що пропускає будь-який токен: до хендлера MCP доходить виклик інструмента
  accept: false,
  // Що зв'язування шаблону передало ядру й входу MCP
  oauthOptions: [] as AgentOauthOptions[],
  inputHashKeys: [] as Uint8Array[],
  entryOptions: [] as McpEntryOptions[],
  interactions: [] as Parameters<AgentOauth["interaction"]>[0][],
  workspaces: vi.fn(),
}))
vi.mock("../src/server/runtime", () => ({
  serverHash: "hash",
  getRuntime: async () => {
    const catalog = runtimeCatalogSchema.parse(generatedCatalog)
    // Прапорець каталогу, яким компілятор позначає проєкт з видами скоупу: його
    // задає кейс, а не метадані шаблону
    const runtime: Record<string, unknown> = {
      catalog: { ...catalog, scopeKinds: state.scopeKinds },
      ...runtimeStub,
      // Вид на виклик (`withRequest`) зберігає ті самі підміни
      withRequest: () => runtime,
    }
    return runtime
  },
}))
const runtimeStub = {
  read: async () => ({ rows: [] }),
  run: async () => ({ operations: [], changes: [], epoch: "e" }),
  workspaces: state.workspaces,
}
// Порт бачить прапорець, який `loadEntry` вивів із каталогу рантайму: ядро
// пакета справжнє, підмінено лише порт токена
vi.mock("simetra/shell/agent-oauth", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("simetra/shell/agent-oauth")>()
  return {
    ...real,
    createAgentOauth: async (
      o: Parameters<typeof real.createAgentOauth>[0]
    ) => {
      state.oauthOptions.push(o)
      const core = await real.createAgentOauth(o)
      return {
        ...core,
        inputHashKey: () => {
          const key = core.inputHashKey()
          state.inputHashKeys.push(key)
          return key
        },
        interaction: (o: Parameters<AgentOauth["interaction"]>[0]) => {
          state.interactions.push(o)
          return core.interaction(o)
        },
        verifyAgentToken: (port: { requiresTenant: boolean }) => {
          state.requiresTenant.push(port.requiresTenant)
          if (state.accept) {
            return async () => ({
              sub: "00000000-0000-4000-8000-000000000001",
              isAnonymous: false,
              clientId: "https://client.test/cimd.json",
              aud: ["https://app.test/mcp"],
            })
          }
          return core.verifyAgentToken(port)
        },
      }
    },
  }
})

// Адаптер MCP справжній: обгортка лише запам'ятовує його параметри
vi.mock("simetra/shell/mcp", async (importOriginal) => {
  const real = await importOriginal<typeof import("simetra/shell/mcp")>()
  return {
    ...real,
    createMcpEntry: (o: McpEntryOptions) => {
      state.entryOptions.push(o)
      return real.createMcpEntry(o)
    },
  }
})

const ORIGIN = "https://app.test"

// Події `agent.call` журналу процесу не мають іти у вивід тесту
useJournalCapture()

beforeEach(async () => {
  vi.resetModules()
  await stubAgentOauthKeys()
  vi.stubEnv("SIMETRA_APP_ORIGIN", ORIGIN)
  // Пул створюється, але з'єднання не відкривається: до порту запит не доходить
  vi.stubEnv("SIMETRA_AUTH_DATABASE_URL", "postgres://auth@127.0.0.1:1/none")
  // Сервер авторизації процесу стартує таймер прибирання: підроблений, щоб
  // тест його бачив і не лишав після себе
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
  state.scopeKinds = false
  state.requiresTenant.length = 0
  state.accept = false
  state.oauthOptions.length = 0
  state.inputHashKeys.length = 0
  state.entryOptions.length = 0
  state.interactions.length = 0
  state.workspaces.mockReset()
})
afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
})

async function entry() {
  return (await import("../src/server")).default as unknown as {
    fetch: (request: Request) => Promise<Response>
  }
}

// Шлях, що йде в робочий процес: справжній `loadEntry` за `src/server.ts`
describe("the MCP entry of the server entry", () => {
  it("serves the PRM from appOrigin()", async () => {
    const response = await (
      await entry()
    ).fetch(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      resource: "https://app.test/mcp",
      authorization_servers: ["https://app.test"],
      scopes_supported: ["mcp"],
      bearer_methods_supported: ["header"],
    })
  })

  it("refuses /mcp without a token with 401 pointing to the PRM", async () => {
    const response = await (
      await entry()
    ).fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      })
    )
    expect(response.status).toBe(401)
    // Перший запит агента підняв сервер авторизації процесу з таймером прибирання
    expect(vi.getTimerCount()).toBe(1)
    expect(response.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://app.test/.well-known/oauth-protected-resource/mcp", scope="mcp"'
    )
  })

  const prm = () =>
    entry().then((e) =>
      e.fetch(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`))
    )

  it("the token port requires no pin when the catalog has scopeKinds false", async () => {
    state.scopeKinds = false
    expect((await prm()).status).toBe(200)
    expect(state.requiresTenant).toEqual([false])
  })

  it("the token port requires a pin when the catalog has scopeKinds true", async () => {
    state.scopeKinds = true
    expect((await prm()).status).toBe(200)
    expect(state.requiresTenant).toEqual([true])
  })

  it("gives the MCP result the requestId of the boundary, not a client value", async () => {
    state.accept = true
    const response = await (
      await entry()
    ).fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer t",
          // Клієнтське значення, яке entry перезапише
          "x-simetra-request-id": "boundary-id",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "describe", arguments: {} },
        }),
      })
    )
    expect(response.status).toBe(200)
    const text = await response.text()
    const id = response.headers.get("request-id")
    expect(id).not.toBe("boundary-id")
    expect(text).toContain(`"simetra/requestId":"${id}"`)
  })

  // Страж проводки: `loadEntry` віддає вхідові `journal().sink`, тож `agent.call`
  // потрапляє в stdout процесу, а не в мовчазний типовий приймач.
  it("writes agent.call to the process journal on stdout", async () => {
    state.accept = true
    const lines: string[] = []
    const write = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk: string | Uint8Array) => {
        lines.push(String(chunk))
        return true
      })
    try {
      const response = await (
        await entry()
      ).fetch(
        new Request(`${ORIGIN}/mcp`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: "Bearer t",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "describe", arguments: {} },
          }),
        })
      )
      expect(response.status).toBe(200)
      await vi.waitFor(() =>
        expect(lines.some((l) => l.includes("agent.call"))).toBe(true)
      )
      const line = JSON.parse(lines.find((l) => l.includes("agent.call"))!)
      expect(line).toMatchObject({
        EventName: "agent.call",
        Attributes: { "agent.tool": "describe", outcome: "ok" },
      })
    } finally {
      write.mockRestore()
    }
  })
})

// Один сервер авторизації на процес: інакше шляхи OAuth і вхід MCP мали б
// різні ефемерні ключі й по таймеру прибирання
describe("the authorization server of the host", () => {
  it("is one for the OAuth paths and the MCP entry", async () => {
    const server = await entry()
    const metadata = await server.fetch(
      new Request(`${ORIGIN}/.well-known/oauth-authorization-server`)
    )
    expect(metadata.status).toBe(200)
    expect(
      (
        await server.fetch(
          new Request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`)
        )
      ).status
    ).toBe(200)
    expect(vi.getTimerCount()).toBe(1)
  })

  // Тотожність об'єктів, а не їхня форма: інший пул чи інша перевірка сесії
  // мали б ту саму форму
  it("gets the auth pool and the session check of the host, the MCP entry gets its input hash key", async () => {
    await (
      await entry()
    ).fetch(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`))
    const { getAuthPool } = await import("../src/server/auth-db")
    const { verifySession } = await import("../src/server/auth")
    expect(state.oauthOptions).toHaveLength(1)
    expect(state.oauthOptions[0]!.pool).toBe(getAuthPool())
    expect(state.oauthOptions[0]!.verifySession).toBe(verifySession)
    expect(state.entryOptions).toHaveLength(1)
    expect(state.inputHashKeys).toHaveLength(1)
    expect(state.entryOptions[0]!.inputHashKey).toBe(state.inputHashKeys[0])
  })

  it("does not cache a failed start: the next call tries again", async () => {
    const { agentOauth } = await import("../src/server/agent-oauth")
    vi.stubEnv("SIMETRA_APP_ORIGIN", undefined)
    await expect(agentOauth()).rejects.toThrow(/SIMETRA_APP_ORIGIN/)
    vi.stubEnv("SIMETRA_APP_ORIGIN", ORIGIN)
    await expect(agentOauth()).resolves.toHaveProperty("fetch")
  })
})

describe("agentInteraction", () => {
  const user = {
    sub: "00000000-0000-4000-8000-000000000001",
    is_anonymous: false,
  }
  async function tenantsOption() {
    const { agentInteraction } = await import("../src/server/agent-oauth")
    expect(await agentInteraction()).toHaveProperty("submitConsent")
    expect(state.interactions).toHaveLength(1)
    return state.interactions[0]!.tenants
  }

  it("passes null for a catalog without scope kinds", async () => {
    expect(await tenantsOption()).toBeNull()
    expect(state.workspaces).not.toHaveBeenCalled()
  })

  it("gives the workspaces of the user: the label is the name of the root, the id without a name or a readable root", async () => {
    state.scopeKinds = true
    const id = (n: number) => `00000000-0000-4000-8000-00000000010${n}`
    const workspace = (n: number, root: Workspace["root"]): Workspace => ({
      scopeKind: id(9),
      scope: id(n),
      member: id(8),
      root,
    })
    state.workspaces.mockResolvedValue([
      workspace(1, { id: id(1), description: "Acme" }),
      workspace(2, null),
      workspace(3, { id: id(3), description: " " }),
      workspace(4, { id: id(4) }),
    ])
    const tenants = await tenantsOption()
    expect(state.workspaces).not.toHaveBeenCalled()
    expect(await tenants!(user)).toEqual([
      { id: id(1), label: "Acme" },
      { id: id(2), label: id(2) },
      { id: id(3), label: id(3) },
      { id: id(4), label: id(4) },
    ])
    expect(state.workspaces).toHaveBeenCalledExactlyOnceWith(user, {
      inProcess: true,
    })
  })
})
