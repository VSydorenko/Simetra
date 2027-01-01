import { describe, expect, it } from "vitest"
import { MESSAGES } from "simetra/compiler"
import {
  copyDifferences,
  FINGERPRINT_SECTIONS,
  FINGERPRINT_VERSION,
  type CatalogFingerprint,
  type CopyFacts,
  type FingerprintSection,
} from "simetra/schema"

/**
 * Перелік розбіжностей копії (спека промоції §8.4) за фактами двох баз. Самі
 * факти читає справжня база — `apply-copy-tool.db.test.ts` designer; тут ті, що
 * на одному сервері не різняться.
 */
const catalog = (...changed: FingerprintSection[]): CatalogFingerprint => ({
  version: FINGERPRINT_VERSION,
  sections: Object.fromEntries(
    FINGERPRINT_SECTIONS.map((s) => [s, changed.includes(s) ? "other" : "same"])
  ) as Record<FingerprintSection, string>,
})
const extension = (
  over: Partial<CopyFacts["extensions"][number]> = {}
): CopyFacts["extensions"][number] => ({
  name: "pg_trgm",
  version: "1.6",
  schema: "extensions",
  relocatable: true,
  offered: ["1.5", "1.6"],
  updates: [],
  ...over,
})
const facts = (over: Partial<CopyFacts> = {}): CopyFacts => ({
  server: {
    major: 17,
    encoding: "UTF8",
    collate: "C",
    ctype: "C",
    localeProvider: "i",
    locale: "uk",
    collationVersion: "153.1",
  },
  role: "owner",
  planRole: { superuser: false, bypassrls: true },
  ledgerHead: "a",
  fingerprint: catalog(),
  extensions: [extension()],
  checkOffered: true,
  usableSchemas: ["extensions"],
  lockLimits: {
    max_locks_per_transaction: 128,
    max_connections: 90,
    max_prepared_transactions: 10,
  },
  ...over,
})
const plan = { role: "owner", plpgsqlCheck: "installed" } as const
const differences = (
  copy: Partial<CopyFacts>,
  {
    temporary = false,
    target = facts(),
    plpgsqlCheck = "installed" as "installed" | "transient",
  } = {}
) => copyDifferences({ ...plan, plpgsqlCheck }, target, facts(copy), temporary)
const hint = (d: ReturnType<typeof differences>[number]) => {
  const { hint } = MESSAGES[d.code]
  return typeof hint === "function" ? hint(d.params ?? {}) : hint
}

describe("the differences of a copy", () => {
  it("finds none in an equal copy, and none when only the owners differ", () => {
    expect(differences({})).toEqual([])
    expect(differences({ fingerprint: catalog("owner") })).toEqual([])
  })

  const other = {
    major: 18,
    encoding: "LATIN1",
    collate: "x",
    ctype: "x",
    localeProvider: "c",
    locale: null,
    collationVersion: null,
  }
  it("names every server fact, and the facts of the database in one item", () => {
    const found = differences({ server: other })
    expect(
      found.map((d) => [d.code, d.params!.fact ?? d.params!.facts])
    ).toEqual([
      ["apply.copy-server-differs", "major"],
      [
        "apply.copy-database-differs",
        "encoding, collate, ctype, localeProvider, locale",
      ],
    ])
    expect(hint(found[1]!)).toContain("if it is not 153.1 in the new database")
  })

  it("gives every property of the target's database for each provider", () => {
    const options = (server: Partial<CopyFacts["server"]>) =>
      differences(
        { server: { ...facts().server, ...server, collate: "x" } },
        { target: facts({ server: { ...facts().server, ...server } }) }
      ).map((d) => d.params!.options)
    const rest = "ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C' LOCALE_PROVIDER"
    expect(options({})).toEqual([`${rest} icu ICU_LOCALE 'uk'`])
    expect(options({ localeProvider: "b", locale: "C" })).toEqual([
      `${rest} builtin BUILTIN_LOCALE 'C'`,
    ])
    expect(options({ localeProvider: "c", locale: null })).toEqual([
      `${rest} libc`,
    ])
  })

  it("leaves the version of the collation to the server when nothing else differs", () => {
    const found = differences({
      server: { ...facts().server, collationVersion: "150.0" },
    })
    expect(found.map((d) => [d.code, d.params!.fact])).toEqual([
      ["apply.copy-server-differs", "collationVersion"],
    ])
  })

  it("tells other powers of the role of the plan", () => {
    const powers = (superuser: boolean, bypassrls: boolean) => ({
      planRole: { superuser, bypassrls },
    })
    const [found, ...rest] = differences(powers(true, true))
    expect(rest).toEqual([])
    expect(found!.code).toBe("apply.copy-role-attributes")
    expect(hint(found!)).toContain("`ALTER ROLE owner NOSUPERUSER BYPASSRLS;`")
    expect(differences(powers(false, false)).map((d) => d.code)).toEqual([
      "apply.copy-role-attributes",
    ])
    // Суперкористувач обходить RLS і без ознаки
    expect(
      differences(powers(true, false), { target: facts(powers(true, true)) })
    ).toEqual([])
    // Ролі немає зовсім — про неї каже `apply.copy-role`
    expect(differences({ planRole: null })).toEqual([])
  })

  it.each([
    [
      { version: "1.5", updates: ["1.6"] },
      "ALTER EXTENSION pg_trgm UPDATE TO '1.6';",
    ],
    [
      { schema: "public" },
      "CREATE SCHEMA IF NOT EXISTS extensions; ALTER EXTENSION pg_trgm SET SCHEMA extensions;",
    ],
    [
      { schema: "public", relocatable: false },
      "CREATE SCHEMA IF NOT EXISTS extensions; DROP EXTENSION pg_trgm; CREATE EXTENSION pg_trgm SCHEMA extensions VERSION '1.6';",
    ],
    [
      { version: "1.7" },
      "DROP EXTENSION pg_trgm; CREATE EXTENSION pg_trgm SCHEMA extensions VERSION '1.6';",
    ],
    [{ version: "1.7", offered: ["1.7"] }, undefined],
  ])(
    "compares the version and the schema of an extension: %j",
    (own, commands) => {
      const found = differences({ extensions: [extension(own)] })
      expect(found.map((d) => [d.code, d.params!.commands])).toEqual([
        ["apply.copy-extension-differs", commands],
      ])
      expect(hint(found[0]!)).toContain(
        commands ?? "on a server with the same set of extensions"
      )
    }
  )

  it("creates no schema for an extension in pg_catalog", () => {
    const [found] = differences(
      { extensions: [] },
      {
        target: facts({
          extensions: [extension({ name: "pg_cron", schema: "pg_catalog" })],
        }),
      }
    )
    expect(hint(found!)).toContain("`CREATE EXTENSION pg_cron SCHEMA")
    expect(hint(found!)).not.toContain("CREATE SCHEMA")
  })

  it("compares the size of the lock table, not its separate settings", () => {
    const limits = (locks: number, connections: number) => ({
      lockLimits: {
        max_locks_per_transaction: locks,
        max_connections: connections,
        max_prepared_transactions: 0,
      },
    })
    expect(differences(limits(64, 200))).toEqual([])
    const [less, ...rest] = differences(limits(64, 150))
    expect(rest).toEqual([])
    expect(less).toMatchObject({
      code: "apply.copy-lock-limits",
      params: { target: 12_800, copy: 9_600 },
    })
    // 12 800 / 150, вгору
    expect(hint(less!)).toContain("max_locks_per_transaction = 86;")
  })

  it("tells other owners from another catalog", () => {
    const codes = (...changed: FingerprintSection[]) =>
      differences({ fingerprint: catalog(...changed) }).map((d) => d.code)
    expect(codes("owner", "acl")).toEqual(["apply.copy-owners"])
    expect(codes("acl")).toEqual(["apply.copy-stale"])
    expect(codes("owner", "acl", "columns")).toEqual(["apply.copy-stale"])
  })

  it("needs plpgsql_check on the server of the copy when the plan installs it for the check", () => {
    const transient = { plpgsqlCheck: "transient" as const }
    expect(differences({ checkOffered: true }, transient)).toEqual([])
    expect(
      differences({ checkOffered: false }, transient).map((d) => d.code)
    ).toEqual(["apply.extension-unavailable"])
  })

  it("asks for no right the target does not give", () => {
    expect(
      differences(
        { usableSchemas: [] },
        { target: facts({ usableSchemas: [] }) }
      )
    ).toEqual([])
  })

  it("gives no command for a temporary copy, only the way out", () => {
    const [found] = differences({ extensions: [] }, { temporary: true })
    expect(hint(found!)).toContain("--copy-url-env <VAR>")
    expect(hint(found!)).not.toContain("CREATE EXTENSION")
    // Позначка «тимчасова» не стає на місце значення самої копії
    const [version] = differences(
      { server: { ...facts().server, collationVersion: "150.0" } },
      { temporary: true }
    )
    expect(version!.message).toContain("collationVersion is 150.0")
  })
})
