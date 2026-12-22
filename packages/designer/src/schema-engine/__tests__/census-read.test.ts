import { describe, expect, it } from "vitest"
import { PROVIDER_SCHEMAS } from "simetra/model"
import {
  PROVIDER_ASSUMED_SCHEMAS,
  PROVIDER_UNMANAGED_EXTENSIONS,
  type EngineScope,
} from "simetra/schema"
import { readCensus, readUnpopulatedViews } from "../census-read"

/** Підставний клієнт: запит не виконується, лише запам'ятовуються параметри. */
function recordingDb() {
  const calls: unknown[][] = []
  const db = {
    query: async (_sql: string, params: unknown[]) => {
      calls.push(params)
      return { rows: [] }
    },
  }
  return { db: db as unknown as Parameters<typeof readCensus>[0], calls }
}

describe("census query parameters", () => {
  it("passes the preset of the provider", async () => {
    const { db, calls } = recordingDb()
    const scope: EngineScope = { schemas: ["app"] }
    await readCensus(db, scope)
    expect(calls).toEqual([
      [
        ["app"],
        PROVIDER_SCHEMAS,
        PROVIDER_UNMANAGED_EXTENSIONS,
        PROVIDER_ASSUMED_SCHEMAS,
      ],
    ])
  })
})

describe("unpopulated views are named in the unit identity language", () => {
  it("quotes the parts that need it, as the unit of the model does", async () => {
    const db = {
      query: async () => ({
        rows: [
          { schema: "app", name: "plain" },
          { schema: "App", name: "Mixed.Case" },
          { schema: "app", name: "a,b" },
        ],
      }),
    }
    const ids = await readUnpopulatedViews(
      db as unknown as Parameters<typeof readUnpopulatedViews>[0],
      { schemas: ["app"] }
    )
    expect(ids).toEqual([
      "materializedView:app.plain",
      'materializedView:"App"."Mixed.Case"',
      'materializedView:app."a,b"',
    ])
  })
})
