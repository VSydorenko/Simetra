import {
  CommandFailure,
  type CallContext,
  type SessionClaims,
} from "simetra/model"
import {
  AGENT_TOOLS,
  createAgentCore,
  createToolCaller,
  DEFAULT_MAX_RESULT_CHARS,
  isWriteTool,
  type AgentCore,
  type AgentCorePermissions,
  type AgentTool,
  type AgentToolResult,
} from "./agent"
import { failureError } from "./agent/errors"
import type { CommandRuntime } from "./runtime"

export interface AgentToolCatalogOptions {
  runtime: CommandRuntime
  /** Given at creation, not per call: no write path goes around the guard. */
  permissions?: AgentCorePermissions
  /** Size limit of a result text in characters; default 44 000. */
  maxResultChars?: number
}

/**
 * The agent tool catalog: the tool layer (`tools`, `call`) over the core
 * (`describe`, `read`, `report`, `execute`, data in JSON form).
 */
export interface AgentToolCatalog extends AgentCore {
  readonly tools: readonly AgentTool[]
  call(
    session: SessionClaims,
    name: string,
    input: unknown,
    /**
     * The call context of the host boundary: the core runs over
     * `runtime.withRequest(context)`. Without it the runtime makes its own
     * `requestId` per call. An invalid context is a `command.invalid` result.
     */
    context?: CallContext
  ): Promise<AgentToolResult>
}

// Фабрика приймає `CommandRuntime`, а не внутрішню структурну межу ядра:
// публічний тип не тягне за собою `AgentRuntime`.
export function createAgentToolCatalog(
  options: AgentToolCatalogOptions
): AgentToolCatalog {
  const { runtime } = options
  const maxResultChars = options.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS
  const callerOver = (over: CommandRuntime) =>
    createToolCaller({
      core: createAgentCore({
        runtime: over,
        permissions: options.permissions,
      }),
      catalog: () => over.catalog,
      maxResultChars,
    })
  const plain = callerOver(runtime)
  return {
    ...createAgentCore({ runtime, permissions: options.permissions }),
    tools: AGENT_TOOLS,
    call: async (session, name, input, context) => {
      if (context === undefined) return plain(session, name, input)
      let view: CommandRuntime
      try {
        view = runtime.withRequest(context)
      } catch (error) {
        // Відмова контексту — до `execute`: для запису нічого не надіслано.
        if (error instanceof CommandFailure)
          return failureError(
            error,
            isWriteTool(name) ? "not_applied" : undefined
          )
        throw error
      }
      return callerOver(view)(session, name, input)
    },
  }
}
