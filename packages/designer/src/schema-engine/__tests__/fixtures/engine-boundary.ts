import { type EngineScope } from "simetra/schema"

/** Межа порту: керовані схеми. */
export const scopeOf = (
  schemas: string | readonly string[] = []
): EngineScope => ({
  schemas: typeof schemas === "string" ? [schemas] : schemas,
})
