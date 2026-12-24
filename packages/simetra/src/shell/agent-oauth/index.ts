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
  AgentTenant,
  InteractionOutcome,
} from "./contract"
export { agentOauthKeys } from "./key-env"
export { withAgentOauth } from "./mount"
export { AGENT_MCP_PATH, isAgentEntryPath } from "./paths"

/**
 * Creates the agent authorization server. Loads `oidc-provider` and `srvx`,
 * starts the sweep timer. Call once per process. Rejects before it starts
 * anything on an `origin` that is not canonical and on bad or missing `keys`,
 * in any environment. Only the host decides what production is: it allows keys
 * made by the process with `processKeys`, in development only, because after a
 * restart the clients have to connect again.
 *
 * @example
 * const agentOauth = await createAgentOauth({
 *   origin,
 *   pool,
 *   keys: agentOauthKeys(process.env, {
 *     processKeys: process.env.NODE_ENV !== "production",
 *   }),
 *   verifySession,
 * })
 */
export async function createAgentOauth(
  o: AgentOauthOptions
): Promise<AgentOauth> {
  const { startAgentOauth } = await import("./core")
  return startAgentOauth(o)
}
