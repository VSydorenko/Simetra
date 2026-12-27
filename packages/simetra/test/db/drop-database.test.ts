import { describe, expect, it } from "vitest"
import { dropTestDatabase } from "./drop-database"

const PLAIN = "DROP DATABASE IF EXISTS c"
const FORCED = `${PLAIN} WITH (FORCE)`

/** Кожен запит бере свій код відмови з черги; порожня черга — успіх. */
function refusing(...codes: string[]) {
  const sql: string[] = []
  return {
    sql,
    query: async (text: string) => {
      sql.push(text)
      const code = codes.shift()
      if (code !== undefined)
        throw Object.assign(new Error(`refused ${code}`), { code })
      return { rows: [{ pid: 7, role: "app", app: "leaky" }] }
    },
  }
}

describe("dropTestDatabase", () => {
  it.each<[string, string[], string[]]>([
    ["nobody in the way", [], [FORCED]],
    ["an autovacuum worker", ["42501"], [FORCED, PLAIN]],
    ["a client that came back", ["55006"], [FORCED, PLAIN]],
    ["both in turn", ["42501", "55006"], [FORCED, PLAIN, FORCED]],
  ])("%s", async (_, codes, sql) => {
    const client = refusing(...codes)
    await dropTestDatabase(client, "c")
    expect(client.sql).toEqual(sql)
  })

  it("names the database and who is in it when the retries are over", async () => {
    const client = refusing(...Array<string>(4).fill("55006"))
    const failed = dropTestDatabase(client, "c")
    await expect(failed).rejects.toThrow(
      '"c" is still on the stack: refused 55006'
    )
    await expect(failed).rejects.toThrow('pid 7 (app, "leaky")')
    // Чотири спроби і запит про тих, хто лишився
    expect(client.sql).toHaveLength(5)
  })

  it("does not repeat another error", async () => {
    const client = refusing("3D000")
    await expect(dropTestDatabase(client, "c")).rejects.toThrow("refused 3D000")
    expect(client.sql).toEqual([FORCED])
  })
})
