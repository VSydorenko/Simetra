/**
 * Канонічний образ входу хука, за яким він мемоїзує вигляд: `bigint` і його
 * цілий текст — один ключ, як і одна форма вигляду.
 */
export function viewKey(object: string, parts: readonly unknown[]): string {
  return JSON.stringify([object, ...parts], (_, v: unknown) =>
    typeof v === "bigint" ? String(v) : v
  )
}
