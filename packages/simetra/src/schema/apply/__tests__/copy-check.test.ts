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
  ledgerHead: "a",
  fingerprint: catalog(),
  extensions: [{ name: "pg_trgm", version: "1.6", schema: "extensions" }],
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

  it("names every server fact, and tells a fact of the database from one of the server", () => {
    const found = differences({
      server: {
        major: 18,
        encoding: "LATIN1",
        collate: "x",
        ctype: "x",
        localeProvider: "b",
        locale: "C",
        collationVersion: null,
      },
    })
    expect(found.map((d) => [d.code, d.params!.option])).toEqual([
      ["apply.copy-server-differs", undefined],
      ["apply.copy-database-differs", "ENCODING 'UTF8'"],
      ["apply.copy-database-differs", "LC_COLLATE 'C'"],
      ["apply.copy-database-differs", "LC_CTYPE 'C'"],
      ["apply.copy-database-differs", "LOCALE_PROVIDER icu"],
      ["apply.copy-database-differs", "ICU_LOCALE 'uk'"],
      ["apply.copy-server-differs", undefined],
    ])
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
