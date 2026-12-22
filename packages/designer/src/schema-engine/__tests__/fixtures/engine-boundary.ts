import { type EngineScope } from "simetra/schema"
import { type DatabaseProvider } from "simetra/model"

/**
 * Межа порту: керовані схеми й провайдер; DB-тест передає профіль прогону,
 * без нього — `postgres`.
 */
export const scopeOf = (
  schemas: string | readonly string[] = [],
  provider: DatabaseProvider = "postgres"
): EngineScope => ({
  schemas: typeof schemas === "string" ? [schemas] : schemas,
  provider,
})
