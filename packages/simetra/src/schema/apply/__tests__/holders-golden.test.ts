import { readFileSync } from "node:fs"
import { beforeAll, describe, expect, it } from "vitest"
import {
  canonicalSnapshot,
  compile,
  type CompiledModel,
} from "simetra/compiler"
import type { ApplyDatabase, ApplyTransaction } from "../port"
import {
  runRightsMaintenance,
  type RightsMaintenanceRequest,
} from "../rights-maintenance"
import { objectRefs, rightsSourceInput } from "../rights-sources"
import {
  INVITATIONS,
  PROJECT_FILE,
  adminRoles,
  adoptedSourcesDomain,
  cappedRoles,
  commandCoreLayer,
  policyDomain,
  secondScopeKind,
  withoutUsers,
  writeRoles,
  type Layer,
} from "../../../compiler/__tests__/fixtures/rights"
import { uuid } from "../../../compiler/__tests__/helpers"

/**
 * Перехідний золотий тест задачі 1 ПМ1b (І10): рефакторинг будівника носіїв
 * не змінює згенерованого SQL. Файл зафіксовано на базі; останній коміт
 * задачі прибирає і тест, і файл.
 */

const GOLDEN = new URL("./holders-golden.sql", import.meta.url)

const PRINCIPALS: Layer = {
  [PROJECT_FILE]: {
    database: { provider: "postgres" },
    principals: { keyExpiresInDays: 90, entryKeyExpiresInHours: 24 },
  },
}

// Гілки будівника: довідник членства, прийняте джерело членства, вид скоупу
// без членства (`WHERE false`), глобальний рівень, без «Користувачів», з
// таблицею факту рівня службових і без неї, роль з `maxHolders`.
const FIXTURES: [string, () => Map<string, string>][] = [
  [
    "policy",
    () =>
      policyDomain(
        adminRoles(),
        commandCoreLayer(),
        writeRoles(),
        cappedRoles(),
        secondScopeKind(),
        INVITATIONS
      ),
  ],
  [
    "policy-principals",
    () =>
      policyDomain(
        adminRoles(),
        commandCoreLayer(),
        writeRoles(),
        cappedRoles(),
        INVITATIONS,
        PRINCIPALS
      ),
  ],
  ["adopted", () => adoptedSourcesDomain()],
  ["adopted-principals", () => adoptedSourcesDomain(PRINCIPALS)],
  ["without-users", () => adoptedSourcesDomain(withoutUsers())],
]

const ACTIONS: RightsMaintenanceRequest[] = [
  { action: "firstGlobalAssignment", user: uuid(9701), role: "GlobalAdmin" },
  { action: "restoreGlobalFullAccess", user: uuid(9701) },
  {
    action: "tenantFullAccess",
    scopeKind: "org",
    scope: uuid(9702),
    user: uuid(9701),
    role: "OrgAdmin",
  },
]

/** Записувальний фейк: відповідає за псевдонімом колонки, як у `rights-maintenance.test.ts`. */
function recording(hash: string) {
  const sent: string[] = []
  const ids = [uuid(9704), uuid(9705), uuid(9706)]
  let next = 0
  const rows = (sql: string): Record<string, unknown>[] => {
    const alias = [
      "locked",
      "hash",
      "invalid",
      "assigned",
      "holder",
      "root",
      "member",
      "effective",
      "violation",
      "development",
      "id",
    ].find((name) => sql.includes(` AS ${name}`))
    switch (alias) {
      case "locked":
        return [{ locked: true }]
      case "hash":
        return [{ hash }]
      case "invalid":
        return [{ invalid: false, service: false }]
      case "root":
      case "effective":
        return [{ x: 1 }]
      case "violation":
        return [{ violation: null }]
      case "development":
        return [{ development: true }]
      case "id":
        return [{ id: ids[next++]! }]
      default:
        return []
    }
  }
  const tx: ApplyTransaction = {
    async query<R extends Record<string, unknown>>(sql: string): Promise<R[]> {
      sent.push(sql)
      return rows(sql) as R[]
    },
    extract() {
      throw new Error("maintenance never extracts")
    },
  }
  const dbs: ApplyDatabase = {
    statement: () => Promise.reject(new Error("no statement expected")),
    transaction: (_db, _end, fn) => fn(tx),
  }
  return { dbs, sent }
}

const models = new Map<string, CompiledModel>()
beforeAll(async () => {
  for (const [name, files] of FIXTURES) {
    const result = await compile(files())
    expect(
      result.diagnostics.filter((d) => d.severity === "error"),
      name
    ).toEqual([])
    models.set(name, result.model!)
  }
})

async function golden(): Promise<{ text: string; t2: string[] }> {
  const units = new Map<string, string>()
  const t2: string[] = []
  for (const [name, model] of models) {
    // Лише одиниці з рядками носіїв: кожна форма будівника несе `AS archetype`.
    for (const unit of model.sqlUnits.filter((u) =>
      u.sql.includes(" AS archetype")
    ))
      units.set(`${unit.identity}\n${unit.sql}`, unit.sql)
    // Без застосованого знімка — довідники бажаної моделі, з ним — старі
    // (застосований знімок тієї самої моделі).
    for (const [path, applied] of [
      ["desired", undefined],
      ["old", canonicalSnapshot(model)],
    ] as const) {
      const input = rightsSourceInput(
        model.contracts,
        model.physical,
        model.project.naming.attributeCase,
        objectRefs(model.objects),
        applied
      )
      for (const [i, catalog] of input.catalogs.entries())
        t2.push(
          `-- ${name} rightsSourceInput ${path} ${i}\n${catalog.holdersSql}`
        )
    }
    if (model.contracts.users === undefined) continue
    for (const request of ACTIONS) {
      const fake = recording(model.hash)
      // Відмова (роль чи вид, яких фікстура не має) — теж результат: зріз
      // бере лише надіслані запити носіїв.
      await runRightsMaintenance(
        fake.dbs,
        { url: "postgres://golden.test/db" },
        model,
        request
      ).catch(() => undefined)
      for (const [i, sql] of fake.sent.entries())
        if (sql.includes(" AS holder") || sql.includes(" AS effective"))
          t2.push(`-- ${name} maintenance ${request.action} ${i}\n${sql}`)
    }
  }
  const t1 = [...units.keys()].sort()
  return { text: [...t1, ...t2].join("\n\n;;\n\n") + "\n", t2 }
}

describe("holder rows golden (ПМ1b task 1, І10)", () => {
  it("keeps the generated holder SQL byte-identical", async () => {
    const { text, t2 } = await golden()
    // Не порожній зріз: гілка `maxHoldersSql`, носії плану й обидві
    // перевірки обслуговування справді потрапили до файлу.
    expect(text).toContain("ELSIF v_pending.kind = 'max-holders' THEN")
    expect(text).toContain("HAVING count(DISTINCT h.actor) > l.max_holders")
    expect(t2.some((s) => s.includes("rightsSourceInput desired"))).toBe(true)
    expect(t2.some((s) => s.includes("rightsSourceInput old"))).toBe(true)
    expect(t2.some((s) => s.includes(" AS holder"))).toBe(true)
    expect(t2.some((s) => s.includes(" AS effective"))).toBe(true)
    expect(text).toBe(readFileSync(GOLDEN, "utf8"))
  })
})
