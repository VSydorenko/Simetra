import {
  createMcpHandler,
  McpServer,
  type AuthInfo,
  type StandardSchemaWithJSON,
} from "@modelcontextprotocol/server"
import {
  agentTokenInfoSchema,
  type AgentCallEvent,
  type CallContext,
  type AgentTokenInfo,
  type OnAgentCall,
  type RuntimeCatalog,
  type SessionClaims,
  type VerifyAgentToken,
} from "simetra/model"
import {
  agentError,
  agentResultToMcp,
  type AgentTool,
  type AgentToolCatalog,
  type AgentToolResult,
  callContextOf,
} from "simetra/server"

/** Options of {@link createMcpEntry}. */
export interface McpEntryOptions {
  /** The agent tool catalog the entry serves. */
  catalog: AgentToolCatalog
  /** The runtime catalog of the application: its scope kinds decide whether a pin is required. */
  runtimeCatalog: RuntimeCatalog
  /** The canonical MCP resource URL (RFC 8707), e.g. `https://app.example/mcp`. */
  resource: string
  /** The issuer URL of the host's authorization server, published in the PRM. */
  authorizationServer: string
  /** The host's agent-token port. */
  verifyAgentToken: VerifyAgentToken
  /** The host's sink for agent call events. */
  onAgentCall: OnAgentCall
  /** The origin of the application; a request with another `Origin` is refused. */
  appOrigin: string
  /** The HMAC-SHA-256 key of the input hash in call events, at least 32 bytes. */
  inputHashKey: Uint8Array
  /**
   * The `requestId` of an HTTP request, e.g. the one the template boundary
   * made. One per HTTP request, also for a JSON-RPC batch. Without it, or for
   * a value outside the field pattern or a throw, the entry makes a UUID.
   */
  requestIdOf?: (request: Request) => string
}

/** The MCP entry: a Fetch handler of the MCP route and its PRM. */
export interface McpEntry {
  fetch(request: Request): Promise<Response>
  /** The paths the host routes to `fetch`. */
  readonly paths: {
    readonly mcp: string
    readonly protectedResourceMetadata: string
  }
}

// Ключ `authInfo.extra`: SDK передає `authInfo` фабриці як є, тож claims
// перевіреного запиту доходять до інструментів лише з цього запиту.
const IDENTITY = "simetra.agent"
// Ключ `authInfo.extra`: id повідомлень цього запиту, на яких спрацював колбек
// інструмента; решта викликів `tools/call` дістає подію від входу.
const RAN = "simetra.agentCallbacks"
// Ключ `authInfo.extra`: контекст виклику цього HTTP-запиту (один на пакет).
const CONTEXT = "simetra.callContext"

type MessageId = string | number

// Граматика імені інструмента MCP: ім'я поза нею — текст абонента, і в журнал
// воно не йде (§5.4: без тексту входу).
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/

interface AgentIdentity {
  claims: SessionClaims
  token: AgentTokenInfo
}

const MIN_KEY_BYTES = 32

/**
 * Creates the MCP entry over an agent tool catalog. Every request to the MCP
 * path is refused with 401 unless the host's token port verifies it for this
 * resource, for a signed-in user, with a pin when the application has scope
 * kinds. Throws on the `supabase` database profile.
 */
export function createMcpEntry(options: McpEntryOptions): McpEntry {
  const { provider } = options.runtimeCatalog
  // Вхід агентів спирається на сервер авторизації профілю `postgres`; на
  // іншому профілі (зокрема замороженому `supabase`, ADR-0117) відмова на
  // створенні, а не мовчазне 401 на кожному запиті.
  if (provider !== "postgres")
    throw new Error(
      `The MCP entry is not available on the "${provider}" database profile; agent sign-in needs the postgres profile`
    )
  if (options.inputHashKey.byteLength < MIN_KEY_BYTES)
    throw new Error(
      `The MCP entry needs an inputHashKey of at least ${MIN_KEY_BYTES} bytes`
    )

  const { resource } = options
  const resourceUrl = new URL(resource)
  const mcpPath = resourceUrl.pathname
  const prmPath = `/.well-known/oauth-protected-resource${mcpPath === "/" ? "" : mcpPath}`
  // Адреса PRM — від канонічного ресурсу, а не від `Host` запиту: інакше
  // підставлений заголовок вів би клієнта на чужий документ.
  const prmUrl = `${resourceUrl.origin}${prmPath}`
  const appOrigin = new URL(options.appOrigin).origin
  // Р-F4-4: прапорець компілятор виводить тією самою умовою, що й читач
  // закріплення; правила над об'єктами каталогу тут немає.
  const requiresPin = options.runtimeCatalog.scopeKinds
  const hashKey = crypto.subtle.importKey(
    "raw",
    options.inputHashKey as Uint8Array<ArrayBuffer>,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  )
  // Помилка ключа не має стати необробленою відмовою до першого виклику.
  hashKey.catch(() => {})

  const prm = JSON.stringify({
    resource,
    authorization_servers: [options.authorizationServer],
    scopes_supported: ["mcp"],
    bearer_methods_supported: ["header"],
  })

  const unauthorized = () =>
    new Response(null, {
      status: 401,
      headers: {
        "WWW-Authenticate": `Bearer resource_metadata="${prmUrl}", scope="mcp"`,
      },
    })

  const handler = createMcpHandler(
    (ctx) => {
      const identity = ctx.authInfo?.extra?.[IDENTITY] as
        AgentIdentity | undefined
      const ran = ctx.authInfo?.extra?.[RAN] as MessageId[] | undefined
      const context = ctx.authInfo?.extra?.[CONTEXT] as CallContext | undefined
      // Екземпляр без перевіреної особи не створюється: шлях повз ворота
      // токена — дефект, а не анонімний виклик.
      if (identity === undefined || ran === undefined || context === undefined)
        throw new Error("MCP request without a verified agent identity")
      return buildServer(options, identity, ran, hashKey, context)
    },
    { legacy: "stateless", responseMode: "json" }
  )

  async function verify(request: Request): Promise<AgentIdentity | null> {
    const match = /^Bearer ([^\s]+)$/i.exec(
      request.headers.get("authorization") ?? ""
    )
    if (match === null) return null
    // Збій порту — відмова, а не 500: без перевіреної особи доступу немає.
    let output: unknown
    try {
      output = await options.verifyAgentToken(match[1]!, resource)
    } catch {
      return null
    }
    const parsed = agentTokenInfoSchema.safeParse(output)
    if (!parsed.success) return null
    const token = parsed.data
    if (!token.aud.includes(resource)) return null
    if (token.isAnonymous) return null
    if (requiresPin && token.pin === undefined) return null
    // `pin` — лише з порту: claims збираються поле за полем, і чуже поле
    // виходу порту в сесію не потрапляє.
    const claims: SessionClaims = {
      sub: token.sub,
      act: { sub: token.clientId },
      is_anonymous: false,
      ...(token.pin === undefined ? {} : { pin: token.pin }),
    }
    return { claims, token }
  }

  return {
    paths: { mcp: mcpPath, protectedResourceMetadata: prmPath },
    async fetch(request) {
      const { pathname } = new URL(request.url)
      if (pathname === prmPath) {
        if (request.method !== "GET" && request.method !== "HEAD")
          return new Response(null, { status: 405, headers: { Allow: "GET" } })
        return new Response(prm, {
          headers: { "Content-Type": "application/json" },
        })
      }
      if (pathname !== mcpPath) return new Response(null, { status: 404 })
      // Захист від DNS rebinding: браузерний запит чужого сайту не доходить
      // навіть до порту токена. Без `Origin` — серверний клієнт, він проходить.
      const origin = request.headers.get("origin")
      if (origin !== null && origin !== appOrigin)
        return new Response("Forbidden origin", { status: 403 })
      const identity = await verify(request)
      if (identity === null) return unauthorized()
      const ran: MessageId[] = []
      const authInfo: AuthInfo = {
        token: "",
        clientId: identity.token.clientId,
        scopes: [],
        resource: resourceUrl,
        extra: {
          [IDENTITY]: identity,
          [RAN]: ran,
          [CONTEXT]: contextOf(request, options.requestIdOf),
        },
      }
      const toolCalls = await toolCallsOf(request)
      const started = Date.now()
      const response = await handler.fetch(request, { authInfo })
      if (toolCalls.length > 0) {
        // Відповідь іде клієнтові одразу; подія чекає кінця копії: тоді всі
        // колбеки цього запиту вже спрацювали.
        const copy = response.clone()
        void (async () => {
          const codes = await errorCodesOf(copy)
          const durationMs = Date.now() - started
          for (const message of toolCalls) {
            const at = message.id === undefined ? -1 : ran.indexOf(message.id)
            if (at >= 0) {
              // Подію цього виклику дав колбек; повтор id у пакеті — по одному
              ran.splice(at, 1)
              continue
            }
            const code =
              message.id === undefined ? undefined : codes.get(message.id)
            await emit(options.onAgentCall, {
              time: new Date(started).toISOString(),
              durationMs,
              tool: message.name,
              inputHash: await inputHash(hashKey, message.input),
              status: "error",
              ...(code === undefined ? {} : { errorCode: code }),
              ...identityFields(identity),
            })
          }
        })().catch(() => {})
      }
      return response
    },
  }
}

function buildServer(
  options: McpEntryOptions,
  identity: AgentIdentity,
  ran: MessageId[],
  hashKey: Promise<CryptoKey>,
  context: CallContext
): McpServer {
  const server = new McpServer({
    name: "simetra",
    version: options.runtimeCatalog.snapshotHash,
  })
  for (const tool of options.catalog.tools) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: passThrough(tool),
        annotations: tool.annotations,
      },
      async (input: unknown, ctx) => {
        ran.push(ctx.mcpReq.id)
        const started = Date.now()
        const result = await callCatalog(
          options.catalog,
          identity,
          tool,
          input,
          context
        )
        void emit(options.onAgentCall, {
          time: new Date(started).toISOString(),
          durationMs: Date.now() - started,
          tool: tool.name,
          inputHash: await inputHash(hashKey, input),
          ...outcome(result),
          ...identityFields(identity),
        })
        // Тип `AgentMcpResult` уже має форму `CallToolResult`; копія потрібна
        // лише для індексної сигнатури типу SDK.
        return { ...agentResultToMcp(result, context.requestId) }
      }
    )
  }
  return server
}

// Контекст на HTTP-запит: `requestId` хоста (виняток хоста = недійсне значення
// → UUID, це робить `callContextOf`) і `traceparent` заголовка.
function contextOf(
  request: Request,
  requestIdOf: McpEntryOptions["requestIdOf"]
): CallContext {
  let requestId: unknown
  try {
    requestId = requestIdOf?.(request)
  } catch {
    requestId = undefined
  }
  return callContextOf({
    requestId,
    traceparent: request.headers.get("traceparent") ?? undefined,
  })
}

function identityFields(
  identity: AgentIdentity
): Pick<AgentCallEvent, "sub" | "actor" | "pin"> {
  return {
    sub: identity.claims.sub,
    actor: identity.token.clientId,
    ...(identity.token.pin === undefined ? {} : { pin: identity.token.pin }),
  }
}

// Кожне повідомлення `tools/call` запиту — одне чи елемент пакета. Подію
// входу дістає те, на якому колбек інструмента не спрацював (§5.4: подія на
// кожен виклик): ім'я поза каталогом, відмова SDK формою запиту, пакет.
async function toolCallsOf(
  request: Request
): Promise<{ id?: MessageId; name: string; input: unknown }[]> {
  if (request.method !== "POST") return []
  let body: unknown
  try {
    body = await request.clone().json()
  } catch {
    return []
  }
  return (Array.isArray(body) ? body : [body]).flatMap((message: unknown) => {
    if (typeof message !== "object" || message === null) return []
    const { id, method, params } = message as Record<string, unknown>
    if (method !== "tools/call") return []
    const { name, arguments: input } =
      typeof params === "object" && params !== null
        ? (params as Record<string, unknown>)
        : {}
    return [
      {
        ...(typeof id === "string" || typeof id === "number" ? { id } : {}),
        name:
          typeof name === "string" && TOOL_NAME.test(name) ? name : "<invalid>",
        // Вхід хешується так само, як у колбеку: SDK дає `{}` без входу.
        input: input ?? {},
      },
    ]
  })
}

// Коди JSON-RPC помилок відповіді SDK за id повідомлення: модерна нога
// відповідає JSON (об'єкт чи пакет), легасі — SSE з подією на повідомлення.
async function errorCodesOf(
  response: Response
): Promise<Map<MessageId, string>> {
  const codes = new Map<MessageId, string>()
  let text: string
  try {
    text = await response.text()
  } catch {
    return codes
  }
  const chunks = (response.headers.get("content-type") ?? "").includes(
    "event-stream"
  )
    ? text
        .split("\n")
        .filter((l) => l.startsWith("data: "))
        .map((l) => l.slice(6))
    : [text]
  for (const chunk of chunks) {
    let parsed: unknown
    try {
      parsed = JSON.parse(chunk)
    } catch {
      continue
    }
    for (const entry of Array.isArray(parsed) ? parsed : [parsed]) {
      const { id, error } = (entry ?? {}) as {
        id?: unknown
        error?: { code?: unknown }
      }
      if (
        (typeof id === "string" || typeof id === "number") &&
        typeof error?.code === "number"
      )
        codes.set(id, String(error.code))
    }
  }
  return codes
}

// JSON Schema входу — з zod-схеми каталогу, а перевірку робить сам каталог:
// відмова SDK пройшла б повз `agentResultToMcp` і подію виклику.
function passThrough(tool: AgentTool): StandardSchemaWithJSON {
  const standard = tool.input["~standard"] as unknown as {
    jsonSchema: StandardSchemaWithJSON["~standard"]["jsonSchema"]
  }
  return {
    "~standard": {
      version: 1,
      vendor: "simetra",
      validate: (value: unknown) => ({ value }),
      jsonSchema: standard.jsonSchema,
    },
  }
}

async function callCatalog(
  catalog: AgentToolCatalog,
  identity: AgentIdentity,
  tool: AgentTool,
  input: unknown,
  context: CallContext
): Promise<AgentToolResult> {
  try {
    return await catalog.call(identity.claims, tool.name, input, context)
  } catch {
    // Текст винятку агентові не йде: він може нести значення даних чи SQL.
    return agentError(
      "command.internal",
      "The tool call failed with an internal error"
    )
  }
}

function outcome(
  result: AgentToolResult
): Pick<AgentCallEvent, "status" | "errorCode" | "rows"> {
  if ("code" in result) return { status: "error", errorCode: result.code }
  const rows = (result.data as { rows?: unknown } | undefined)?.rows
  return Array.isArray(rows)
    ? { status: "ok", rows: rows.length }
    : { status: "ok" }
}

// Збій приймача події не ламає виклику: ні синхронний виняток, ні відмова
// проміса не доходять до відповіді й не лишаються необробленими.
async function emit(sink: OnAgentCall, event: AgentCallEvent): Promise<void> {
  try {
    await sink(event)
  } catch {
    // подія — спостереження, а не частина виклику
  }
}

// Ключований хеш, а не простий SHA-256: вхід із малою множиною значень
// (id, email у фільтрі) простий хеш віддав би перебором із журналу.
async function inputHash(
  key: Promise<CryptoKey>,
  input: unknown
): Promise<string> {
  const signature = await crypto.subtle.sign(
    "HMAC",
    await key,
    new TextEncoder().encode(canonicalJson(input))
  )
  return [...new Uint8Array(signature)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
}

// Ключі об'єкта відсортовано: однаковий вхід дає однаковий хеш.
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map(
        (k) =>
          `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`
      )
      .join(",")}}`
  return JSON.stringify(value) ?? "null"
}
