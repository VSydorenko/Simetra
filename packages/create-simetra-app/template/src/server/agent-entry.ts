// Вхід MCP у Fetch-entry (спека П4-F §5.4, Р-F4-5): `/mcp` і PRM поряд із
// сервером авторизації, а не маршрутом Start. Модуль легкий: адаптер MCP,
// каталог інструментів, порт токена й `oidc-provider` вантажаться справжнім
// `import()` на першому запиті свого шляху (знахідка 7 F0).
import { isAgentEntryPath } from "./agent-oauth/paths"
import { requestContextOf } from "./request-context"

type Fetch<Rest extends unknown[]> = (
  request: Request,
  ...rest: Rest
) => Response | Promise<Response>

type Handler = (request: Request) => Promise<Response>

async function loadEntry(): Promise<Handler> {
  const [
    { createMcpEntry },
    { createAgentToolCatalog },
    { getRuntime },
    { getAuthPool },
    { agentOauthKeys, appOrigin },
    { agentOauthProvider },
    { agentInputHashKey },
    { createVerifyAgentToken },
    { AGENT_MCP_PATH },
    { journal },
  ] = await Promise.all([
    import("simetra/shell/mcp"),
    import("simetra/server"),
    import("./runtime"),
    import("./auth-db"),
    import("./config"),
    import("./agent-oauth/provider"),
    import("./agent-oauth/keys"),
    import("./agent-oauth/verify-token"),
    import("./agent-oauth/paths"),
    import("./journal"),
  ])
  // Той самий рантайм процесу, що й у Server Function даних: агент не має
  // свого шляху до бази
  const runtime = await getRuntime()
  const origin = appOrigin()
  const entry = createMcpEntry({
    catalog: createAgentToolCatalog({ runtime }),
    runtimeCatalog: runtime.catalog,
    resource: `${origin}${AGENT_MCP_PATH}`,
    // Issuer сервера авторизації — походження застосунку (`provider.ts`)
    authorizationServer: origin,
    verifyAgentToken: createVerifyAgentToken({
      provider: agentOauthProvider(),
      pool: getAuthPool(),
      // Той самий прапорець каталогу, що й в адаптера (Р-F4-4): застосунок з
      // видами скоупу вимагає закріплення
      requiresTenant: runtime.catalog.scopeKinds,
    }),
    // Один приймач процесу: `agent.call` іде тим самим журналом, що й `host.*`
    diagnostics: journal().sink,
    appOrigin: origin,
    requestIdOf: (request) => requestContextOf(request).requestId,
    inputHashKey: agentInputHashKey(agentOauthKeys()),
  })
  return (request) => entry.fetch(request)
}

/**
 * Шляхи входу MCP ідуть в адаптер, решта — у `inner`. `load` підставляє
 * тест (сховище стенду, каталог без застосованої бази).
 */
export function withAgentEntry<Rest extends unknown[]>(
  inner: Fetch<Rest>,
  load: () => Promise<Handler> = loadEntry
): (request: Request, ...rest: Rest) => Promise<Response> {
  let handler: Promise<Handler> | undefined
  return async (request, ...rest) => {
    const { pathname } = new URL(request.url)
    if (!isAgentEntryPath(pathname)) return inner(request, ...rest)
    // Невдале завантаження (зокрема старт рантайму) не кешується: наступний
    // запит пробує знову
    handler ??= load().catch((error: unknown) => {
      handler = undefined
      throw error
    })
    return (await handler)(request)
  }
}
