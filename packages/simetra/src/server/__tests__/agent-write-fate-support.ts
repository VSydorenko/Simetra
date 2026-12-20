import { isRetryable, type CommandError, type WriteFate } from "simetra/model"
import { expect } from "vitest"
import {
  AGENT_OUTCOMES,
  AGENT_TOOLS,
  isWriteTool,
  type AgentOutcome,
  type AgentToolError,
} from "../agent"

/** The write tools of the catalog, from their annotations. */
export const WRITE_TOOLS = AGENT_TOOLS.filter((t) => isWriteTool(t.name)).map(
  (t) => t.name
)

/**
 * The invariant of a write-tool error (journal «Сервер» spec §5.3): `fate` is
 * always set; `applied` and `unknown` are `verify`; `not_applied` is `retry`
 * exactly when T0 `isRetryable` holds, otherwise the outcome of the code.
 * `expected` is the literal oracle of the row; the rule is checked next to it.
 */
export function expectWriteFate(
  result: Pick<AgentToolError, "code" | "fate" | "outcome">,
  expected: { code: string; fate: WriteFate; outcome: AgentOutcome }
): void {
  expect(result.fate).toBeDefined()
  expect({
    code: result.code,
    fate: result.fate,
    outcome: result.outcome,
  }).toEqual(expected)
  // Вхід предиката — поля верхнього рівня результату, не вкладений `error`:
  // відмова контексту несе вкладену помилку без долі. Коди `catalog.*` не є
  // кодами `CommandError` і повтору не мають.
  const retryable =
    !result.code.startsWith("catalog.") &&
    isRetryable({ code: result.code, fate: result.fate } as CommandError)
  expect(result.outcome).toBe(
    result.fate === "not_applied"
      ? retryable
        ? "retry"
        : AGENT_OUTCOMES[result.code]
      : "verify"
  )
}
