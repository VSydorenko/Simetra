import { describe, expect, it, vi } from "vitest"
import { compile } from "simetra/compiler"
import { verbatimUnits } from "../../compiler/compile"
import { engineScope } from "simetra/schema"
import {
  acceptDebt,
  customTable,
  metaFiles,
  project,
} from "../../compiler/__tests__/helpers"

// Правило членства функції `WHEN` в оголошеному розширенні видно лише тоді,
// коли `extensions` — власна схема провайдера, а нині вона нею не є. Схему
// додано підставою, щоб правило мало оракул до #316.
vi.mock("../apply/provider-trigger-boundary", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../apply/provider-trigger-boundary")>()
  return {
    ...actual,
    PROVIDER_ASSUMED_SCHEMAS: [
      ...actual.PROVIDER_ASSUMED_SCHEMAS,
      "extensions",
    ],
  }
})

const EXT =
  "CREATE EXTENSION IF NOT EXISTS fuzzystrmatch WITH SCHEMA extensions;\n"

async function triggerOutOfScope(trigger: string): Promise<string[]> {
  const files = (sql: string) =>
    metaFiles({
      "project.meta.json": project({ defaultSchema: "app" }),
      "custom-tables/Note/Note.meta.json": customTable("Note"),
      "sql/app/units.sql": sql,
    })
  const base = await compile(await acceptDebt(files("")))
  expect(base.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  const units = await verbatimUnits(files(trigger))
  const { diagnostics } = await engineScope({
    ...base.model!,
    sqlUnits: [
      ...base.model!.sqlUnits,
      ...units.map((u) => ({ ...u, module: "" })),
    ],
  })
  return diagnostics.map((d) => `${d.code} ${String(d.params.object)}`)
}

describe("a WHEN function in a provider-owned extension schema", () => {
  it.each([
    {
      name: "a function of a declared extension in WHEN is a member, inside the boundary",
      sql: `${EXT}CREATE TRIGGER probe AFTER UPDATE ON better_auth."user" FOR EACH ROW WHEN (extensions.soundex(new.email) <> '') EXECUTE FUNCTION app.on_user();\n`,
      expected: [],
    },
    {
      name: "the same schema, a function that is no extension member, is outside",
      sql: `${EXT}CREATE TRIGGER probe AFTER UPDATE ON better_auth."user" FOR EACH ROW WHEN (extensions.app_made(new.email)) EXECUTE FUNCTION app.on_user();\n`,
      expected: ['engine.out-of-scope trigger:better_auth."user".probe'],
    },
    {
      name: "a known extension function without a declared extension is outside",
      sql: `CREATE TRIGGER probe AFTER UPDATE ON better_auth."user" FOR EACH ROW WHEN (extensions.soundex(new.email) <> '') EXECUTE FUNCTION app.on_user();\n`,
      expected: ['engine.out-of-scope trigger:better_auth."user".probe'],
    },
  ])("$name", async ({ sql, expected }) => {
    expect(await triggerOutOfScope(sql)).toEqual(expected)
  })
})
