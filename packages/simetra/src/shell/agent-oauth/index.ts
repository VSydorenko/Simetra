// Вхід легкий: `oidc-provider` і `srvx` — необов'язкові peer, тож ядро
// вантажиться справжнім `import()` лише у `createAgentOauth`
import type { AgentOauth, AgentOauthOptions } from "./contract"

export type {
  AgentGrantView,
  AgentInteraction,
  AgentInteractionView,
  AgentOauth,
  AgentOauthKeys,
  AgentOauthOptions,
  AgentOauthPool,
  AgentOauthQueryable,
  InteractionOutcome,
} from "./contract"
export { agentOauthKeys } from "./key-env"
export { withAgentOauth } from "./mount"
export { AGENT_MCP_PATH, isAgentEntryPath } from "./paths"

/**
 * Creates the agent authorization server. Loads `oidc-provider` and `srvx`,
 * starts the sweep timer. Call once per process. Rejects before it starts
 * anything on an `origin` that is not canonical, on bad `keys`, and in
 * production without `keys`.
 */
export async function createAgentOauth(
  o: AgentOauthOptions
): Promise<AgentOauth> {
  const { startAgentOauth } = await import("./core")
  return startAgentOauth(o)
}
